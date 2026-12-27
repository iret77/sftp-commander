import { execFile } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { join, relative } from 'node:path'
import { after } from 'node:test'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { Server as Ssh2ServerType, utils as Ssh2Utils } from 'ssh2'
import '../src/protocol.ts'
import { mergeDiscoveredHosts } from '../src/worker/host-discovery.ts'
import { hostKeyDecision, hostMatches, parseKnownHosts } from '../src/worker/known-hosts.ts'
import { effectiveHostKeyPolicy, parseSshG, resolveSshConfig } from '../src/worker/ssh-config.ts'
import * as workerMod from '../dist/worker.mjs'
import { type FakeSsh, installFakeSsh } from './fake-ssh.ts'

const require = createRequire(import.meta.url)
const { Server: Ssh2Server, utils } = require('ssh2') as { Server: typeof Ssh2ServerType; utils: typeof Ssh2Utils }

// Every test runs with a fake `ssh` first on PATH and HOME in a temp dir: the real ssh, the real
// ~/.ssh and real hosts are never used.
const fake: FakeSsh = await installFakeSsh()
after(() => fake.cleanup())

// ---------------------------------------------------------------- unit: ssh -G parsing and policy

test('parseSshG reads user, StrictHostKeyChecking (as ssh -G prints it) and known_hosts files', () => {
  const sample = (strict: string) =>
    parseSshG(
      [
        'host example.invalid',
        'user deploy',
        'hostname example.invalid',
        'port 2222',
        `stricthostkeychecking ${strict}`,
        'globalknownhostsfile /etc/ssh/ssh_known_hosts /etc/ssh/ssh_known_hosts2',
        'userknownhostsfile ~/.ssh/known_hosts /srv/kh2',
        'identityfile ~/.ssh/id_ed25519',
        'hashknownhosts yes'
      ].join('\n')
    )
  const parsed = sample('accept-new')
  assert.equal(parsed.user, 'deploy')
  assert.equal(parsed.strictHostKeyChecking, 'accept-new')
  assert.equal(parsed.hashKnownHosts, true)
  assert.equal(parseSshG('hashknownhosts no').hashKnownHosts, false)
  const userFiles = parsed.userKnownHostsFiles ?? []
  assert.equal(userFiles.length, 2)
  assert.ok(!userFiles[0].startsWith('~'), '~ is expanded')
  assert.ok(userFiles[0].endsWith(join('.ssh', 'known_hosts')))
  assert.equal(userFiles[1], '/srv/kh2')
  assert.deepEqual(parsed.globalKnownHostsFiles, ['/etc/ssh/ssh_known_hosts', '/etc/ssh/ssh_known_hosts2'])
  // ssh -G prints "yes" as "true" and "no"/"off" as "false".
  assert.equal(sample('true').strictHostKeyChecking, 'yes')
  assert.equal(sample('false').strictHostKeyChecking, 'no')
  assert.equal(sample('ask').strictHostKeyChecking, 'ask')
  assert.equal(parseSshG('').strictHostKeyChecking, undefined)
  assert.equal(parseSshG('').user, undefined)
})

test('parseSshG: UserKnownHostsFile none is an empty user list, a missing line keeps the default, HostKeyAlias is read', () => {
  const none = parseSshG(
    ['userknownhostsfile none', 'globalknownhostsfile /etc/ssh/ssh_known_hosts', 'hostkeyalias Pinned.Example'].join('\n')
  )
  assert.deepEqual(none.userKnownHostsFiles, [], '"none" means no user file, not the default one')
  assert.deepEqual(none.globalKnownHostsFiles, ['/etc/ssh/ssh_known_hosts'])
  assert.equal(none.hostKeyAlias, 'pinned.example', 'used in lower case, as OpenSSH does')
  const unset = parseSshG('user deploy')
  assert.equal(unset.userKnownHostsFiles, undefined, 'not printed: the plugin default applies')
  assert.equal(unset.hostKeyAlias, undefined)
})

test('effective host key policy: yes and no are respected, ask becomes accept-new, an alias set to yes covers its fallbacks', () => {
  assert.equal(effectiveHostKeyPolicy('yes'), 'yes')
  assert.equal(effectiveHostKeyPolicy('accept-new'), 'accept-new')
  assert.equal(effectiveHostKeyPolicy('no'), 'no')
  assert.equal(effectiveHostKeyPolicy('ask'), 'accept-new')
  assert.equal(effectiveHostKeyPolicy(undefined), 'accept-new')
  assert.equal(effectiveHostKeyPolicy('ask', 'yes'), 'yes')
  assert.equal(effectiveHostKeyPolicy('no', 'yes'), 'yes')
  assert.equal(effectiveHostKeyPolicy('ask', 'no'), 'accept-new')
})

test('host key decision mirrors OpenSSH per StrictHostKeyChecking', () => {
  const match = { status: 'match', line: 1 } as const
  const unknown = { status: 'unknown' } as const
  const changed = { status: 'changed', line: 1 } as const
  const revoked = { status: 'revoked', line: 1 } as const
  for (const policy of ['yes', 'accept-new', 'no'] as const) {
    assert.deepEqual(hostKeyDecision(match, policy, true), { accept: true, record: false })
  }
  assert.deepEqual(hostKeyDecision(unknown, 'yes', false), { accept: false, reason: 'unknown' })
  assert.deepEqual(hostKeyDecision(unknown, 'accept-new', false), { accept: true, record: true })
  assert.deepEqual(hostKeyDecision(unknown, 'no', false), { accept: true, record: true })
  assert.deepEqual(hostKeyDecision(changed, 'accept-new', false), { accept: false, reason: 'changed' })
  assert.deepEqual(hostKeyDecision(revoked, 'yes', false), { accept: false, reason: 'revoked' })
  // "no": OpenSSH continues to a changed/revoked key but without password authentication.
  assert.deepEqual(hostKeyDecision(changed, 'no', false), { accept: true, record: false })
  assert.deepEqual(hostKeyDecision(revoked, 'no', false), { accept: true, record: false })
  assert.deepEqual(hostKeyDecision(changed, 'no', true), { accept: false, reason: 'changed' })
  // Without a user known_hosts file (UserKnownHostsFile none) OpenSSH's check is read-only and an
  // unknown host fails under every policy (sshconnect.c check_host_key, HOST_NEW with readonly).
  for (const policy of ['yes', 'accept-new', 'no'] as const) {
    assert.deepEqual(hostKeyDecision(unknown, policy, false, false), { accept: false, reason: 'unknownNoUserFile' })
    assert.deepEqual(hostKeyDecision(match, policy, true, false), { accept: true, record: false })
  }
  assert.deepEqual(hostKeyDecision(changed, 'no', false, false), { accept: true, record: false })
})

test('resolveSshConfig runs ssh -G with the connection options, caches per target, and yields null without ssh', async () => {
  await withEnv({}, async () => {
    await fake.setConfig('cache.invalid', ['user carol', 'stricthostkeychecking true'])
    const first = await resolveSshConfig(['-p', '2222', '-l', 'carol'], 'cache.invalid')
    assert.equal(first?.user, 'carol')
    assert.equal(first?.strictHostKeyChecking, 'yes')
    await resolveSshConfig(['-p', '2222', '-l', 'carol'], 'cache.invalid')
    const gCalls = (await fake.calls()).filter((c) => c[0] === '-G')
    assert.deepEqual(gCalls, [['-G', '-p', '2222', '-l', 'carol', 'cache.invalid']], 'one ssh -G call per target')
  })
  const emptyBin = await mkdtemp(join(tmpdir(), 'sftp-commander-no-ssh-'))
  try {
    await withEnv({ PATH: emptyBin }, async () => {
      assert.equal(await resolveSshConfig([], 'no-ssh.invalid'), null)
    })
  } finally {
    await rm(emptyBin, { recursive: true, force: true })
  }
})

test('saved OpenSSH-mode hosts never contribute the hidden default username; typed usernames are kept', () => {
  const hosts = mergeDiscoveredHosts({
    orcaHosts: [],
    orcaEnvs: [],
    sshConfigHosts: [],
    savedBindings: [
      // Older versions stored "root" for OpenSSH-mode hosts, whose dialog has no username field.
      { id: 'manual:a', name: 'alias-host', hostname: 'alias-host', username: 'root', authMethod: 'openssh', sshAlias: 'alias-host' },
      { id: 'manual:b', name: 'typed', hostname: '192.0.2.5', username: 'deploy', authMethod: 'agent' },
      { id: 'manual:c', name: 'empty', hostname: '192.0.2.6', username: '', authMethod: 'password' }
    ]
  })
  const byId = (id: string) => hosts.find((h) => h.id === id)
  assert.equal(byId('manual:a')?.username, undefined)
  assert.equal(byId('manual:b')?.username, 'deploy')
  assert.equal(byId('manual:c')?.username, undefined)
  assert.ok(!byId('manual:c')?.sourceLabel.includes('@'), 'no "@host" label without a user')
})

// ---------------------------------------------------------------- end to end through the built worker

/** Sets env vars (HOME in a fresh temp dir, the fake ssh on PATH) for the duration of `fn`. */
async function withEnv(extra: Record<string, string | undefined>, fn: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'sftp-commander-cfg-home-'))
  const env: Record<string, string | undefined> = {
    HOME: home,
    SSH_AUTH_SOCK: undefined,
    ORCA_CLI_COMMAND: undefined,
    ...fake.env,
    ...extra
  }
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  await fake.clearCalls()
  try {
    await fn(home)
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await rm(home, { recursive: true, force: true })
    await rm(fake.configDir, { recursive: true, force: true })
    await mkdir(fake.configDir)
    await fake.setConnectStderr(null)
  }
}

async function withWorker(fn: (worker: Awaited<ReturnType<typeof mount>>) => Promise<void>): Promise<void> {
  const worker = await mount()
  try {
    await fn(worker)
  } finally {
    await worker.request('connection.disconnect', {}).catch(() => undefined)
    await worker.deactivate()
  }
}

function mount() {
  return mountWorker(workerMod, {
    host: mockHost({ results: { 'statusBar.update': { ok: true }, 'notifications.show': { delivered: true } } })
  })
}

// The worker caches `ssh -G` per target and port for its process lifetime, so every test uses
// ports no earlier test in this file used.
const usedPorts = new Set<number>()

/** A local port nothing listens on, so connection attempts fail at once. */
async function closedPort(): Promise<number> {
  for (;;) {
    const server = createServer()
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()))
    const { port } = server.address() as { port: number }
    await new Promise<void>((res) => server.close(() => res()))
    if (!usedPorts.has(port)) {
      usedPorts.add(port)
      return port
    }
  }
}

/** Minimal ssh2 server that accepts any (or only password) authentication and records user names. */
async function startServer(mode: 'any' | 'password', opts: { alsoEd25519?: boolean; listenHost?: string } = {}): Promise<{
  port: number
  password: string
  hostKeyLine: (name: string) => string
  usernames: string[]
  authAttempts: () => number
  close: () => Promise<void>
}> {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' }
  })
  const parsed = utils.parseKey(privateKey)
  if (parsed instanceof Error) throw parsed
  const publicBlob = parsed.getPublicSSH()
  const password = 'ssh-config-test-pass'
  const usernames: string[] = []
  let authAttempts = 0
  const clients = new Set<{ end: () => void }>()
  // With alsoEd25519 the server offers a second, non-RSA key too (ECDSA), which ssh2 prefers to RSA
  // by default. ECDSA from node:crypto, because keys from ssh2's own generator sometimes fail to parse.
  const hostKeys: string[] = [privateKey]
  if (opts.alsoEd25519) {
    hostKeys.unshift(
      generateKeyPairSync('ec', {
        namedCurve: 'prime256v1',
        privateKeyEncoding: { type: 'sec1', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' }
      }).privateKey
    )
  }
  const server = new Ssh2Server({ hostKeys }, (client) => {
    clients.add(client)
    client.on('close', () => clients.delete(client))
    client.on('authentication', (ctx) => {
      authAttempts++
      if (!usernames.includes(ctx.username)) usernames.push(ctx.username)
      if (mode === 'any') return ctx.accept()
      if (ctx.method === 'password' && ctx.password === password) return ctx.accept()
      return ctx.reject(['password'])
    })
    client.on('ready', () => {
      client.on('session', (accept) => {
        accept().on('sftp', (acceptSftp) => {
          const sftp = acceptSftp()
          const dirAttrs = { mode: 0o040755, size: 0, uid: 0, gid: 0, atime: 0, mtime: 0 }
          sftp.on('REALPATH', (reqId) => sftp.name(reqId, [{ filename: '/home', longname: '/home', attrs: dirAttrs }]))
          sftp.on('STAT', (reqId) => sftp.attrs(reqId, dirAttrs))
          sftp.on('LSTAT', (reqId) => sftp.attrs(reqId, dirAttrs))
          sftp.on('OPENDIR', (reqId) => sftp.handle(reqId, Buffer.from('d')))
          sftp.on('READDIR', (reqId) => sftp.status(reqId, 1 /* EOF */))
          sftp.on('CLOSE', (reqId) => sftp.status(reqId, 0 /* OK */))
        })
      })
    })
    client.on('error', () => undefined)
  })
  for (;;) {
    await new Promise<void>((res) => server.listen(0, opts.listenHost ?? '127.0.0.1', () => res()))
    const { port } = server.address() as { port: number }
    if (!usedPorts.has(port)) break
    await new Promise<void>((res) => server.close(() => res()))
  }
  usedPorts.add((server.address() as { port: number }).port)
  return {
    port: (server.address() as { port: number }).port,
    password,
    hostKeyLine: (name) => `${name} ssh-rsa ${publicBlob.toString('base64')}`,
    usernames,
    authAttempts: () => authAttempts,
    close: () =>
      new Promise<void>((res) => {
        for (const c of clients) c.end()
        server.close(() => res())
      })
  }
}

const connectionCalls = async (): Promise<string[][]> => (await fake.calls()).filter((c) => c[0] !== '-G')
const targetOf = (call: string[]): string => call[call.indexOf('-s') - 1]
const strictOption = (call: string[]): string | undefined =>
  call.find((arg) => arg.startsWith('StrictHostKeyChecking='))

test('E2E OpenSSH: the user\'s StrictHostKeyChecking is respected; accept-new is only added for "ask" or an unreadable config', async () => {
  const cases: Array<{ printed: string | null; expected: string | undefined }> = [
    { printed: 'true', expected: undefined },
    { printed: 'accept-new', expected: undefined },
    { printed: 'false', expected: undefined },
    { printed: 'ask', expected: 'StrictHostKeyChecking=accept-new' },
    { printed: null, expected: 'StrictHostKeyChecking=accept-new' }
  ]
  for (const { printed, expected } of cases) {
    await withEnv({}, async () => {
      const port = await closedPort()
      if (printed) await fake.setConfig('default', ['user tester', `stricthostkeychecking ${printed}`])
      await withWorker(async (worker) => {
        const saved = await worker.request('hosts.save', {
          name: `Policy ${printed}`,
          hostname: '127.0.0.1',
          port,
          username: 'tester',
          authMethod: 'agent'
        })
        await assert.rejects(() => worker.request('connection.connect', { hostId: saved.host.id }))
      })
      const calls = await connectionCalls()
      assert.equal(calls.length, 1, `one OpenSSH attempt (${printed})`)
      assert.equal(targetOf(calls[0]), 'tester@127.0.0.1')
      assert.equal(strictOption(calls[0]), expected, `StrictHostKeyChecking option for "${printed}"`)
      // ssh -G saw the same options and target as the real invocation.
      const gCall = (await fake.calls()).find((c) => c[0] === '-G' && c[c.length - 1] === 'tester@127.0.0.1')
      assert.ok(gCall, 'ssh -G was asked for the exact target')
      const withoutStrict = calls[0].filter((a, i, arr) => a !== expected && !(a === '-o' && arr[i + 1] === expected))
      assert.deepEqual(gCall.slice(1), withoutStrict.slice(0, withoutStrict.indexOf('-s')))
    })
  }
})

test('E2E OpenSSH: StrictHostKeyChecking yes refusing an unknown host reports how to add the key in a terminal', async () => {
  await withEnv({}, async () => {
    const port = await closedPort()
    await fake.setConfig('default', ['user tester', 'stricthostkeychecking true'])
    await fake.setConnectStderr(
      'No ED25519 host key is known for 127.0.0.1 and you have requested strict checking.\r\nHost key verification failed.\r\n'
    )
    await withWorker(async (worker) => {
      const saved = await worker.request('hosts.save', {
        name: 'Strict',
        hostname: '127.0.0.1',
        port,
        username: 'tester',
        authMethod: 'agent'
      })
      await assert.rejects(
        () => worker.request('connection.connect', { hostId: saved.host.id }),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes('StrictHostKeyChecking yes') &&
          err.message.includes(`ssh -o StrictHostKeyChecking=ask -p ${port} -- tester@127.0.0.1`)
      )
    })
  })
})

test('E2E ssh2: StrictHostKeyChecking yes rejects an unknown host before authenticating and records nothing', async () => {
  const srv = await startServer('password')
  try {
    await withEnv({}, async (home) => {
      const kh1 = join(home, '.ssh', 'known_hosts')
      const kh2 = join(home, '.ssh', 'known_hosts2')
      await fake.setConfig('default', ['user tester', 'stricthostkeychecking true', `userknownhostsfile ${kh1} ${kh2}`])
      await withWorker(async (worker) => {
        const saved = await worker.request('hosts.save', {
          name: 'Strict ssh2',
          hostname: '127.0.0.1',
          port: srv.port,
          username: 'tester',
          authMethod: 'password',
          password: srv.password
        })
        await assert.rejects(
          () => worker.request('connection.connect', { hostId: saved.host.id }),
          (err: unknown) =>
            err instanceof Error &&
            err.message.includes(`[127.0.0.1]:${srv.port}`) &&
            err.message.includes(`ssh -o StrictHostKeyChecking=ask -p ${srv.port} -- tester@127.0.0.1`)
        )
        assert.equal(srv.authAttempts(), 0, 'no credentials reach an unverified host')
        await assert.rejects(() => stat(join(home, '.ssh')), /ENOENT/)

        // Once the key is recorded (in any UserKnownHostsFile), the host connects.
        await mkdir(join(home, '.ssh'), { mode: 0o700 })
        await writeFile(kh2, `${srv.hostKeyLine(`[127.0.0.1]:${srv.port}`)}\n`)
        const res = await worker.request('connection.connect', { hostId: saved.host.id, forceReconnect: true })
        assert.equal(res.connection.transportMode, 'ssh2-sftp')
        await assert.rejects(() => stat(kh1), /ENOENT/)
      })
    })
  } finally {
    await srv.close()
  }
})

test('E2E ssh2: new keys go to the first UserKnownHostsFile from ssh -G', async () => {
  const srv = await startServer('password')
  try {
    await withEnv({}, async (home) => {
      const custom = join(home, 'custom', 'known_hosts')
      await fake.setConfig('default', ['user tester', 'stricthostkeychecking ask', `userknownhostsfile ${custom}`])
      await withWorker(async (worker) => {
        const saved = await worker.request('hosts.save', {
          name: 'Custom file',
          hostname: '127.0.0.1',
          port: srv.port,
          username: 'tester',
          authMethod: 'password',
          password: srv.password
        })
        await worker.request('connection.connect', { hostId: saved.host.id })
      })
      assert.equal(await readFile(custom, 'utf8'), `${srv.hostKeyLine(`[127.0.0.1]:${srv.port}`)}\n`)
      await assert.rejects(() => stat(join(home, '.ssh', 'known_hosts')), /ENOENT/)
    })
  } finally {
    await srv.close()
  }
})

/** Runs `ssh-keygen -F name -f file` (reads only that file); null when ssh-keygen is not installed. */
function sshKeygenFind(name: string, file: string): Promise<{ found: boolean; output: string } | null> {
  return new Promise((resolve) => {
    execFile('ssh-keygen', ['-F', name, '-f', file], (err, stdout) => {
      if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') resolve(null)
      else resolve({ found: !err, output: stdout })
    })
  })
}

test('E2E ssh2: with HashKnownHosts yes new entries are hashed like OpenSSH', async () => {
  const srv = await startServer('password')
  try {
    await withEnv({}, async (home) => {
      const kh = join(home, '.ssh', 'known_hosts')
      const name = `[127.0.0.1]:${srv.port}`
      await fake.setConfig('default', [
        'user tester',
        'stricthostkeychecking ask',
        `userknownhostsfile ${kh}`,
        'hashknownhosts yes'
      ])
      await withWorker(async (worker) => {
        const saved = await worker.request('hosts.save', {
          name: 'Hashed',
          hostname: '127.0.0.1',
          port: srv.port,
          username: 'tester',
          authMethod: 'password',
          password: srv.password
        })
        await worker.request('connection.connect', { hostId: saved.host.id })
        const text = await readFile(kh, 'utf8')
        assert.ok(!text.includes('127.0.0.1'), 'the host name is not written in clear text')
        const entries = parseKnownHosts(text)
        assert.equal(entries.length, 1)
        assert.match(entries[0].hosts, /^\|1\|[A-Za-z0-9+/]{27}=\|[A-Za-z0-9+/]{27}=$/)
        assert.ok(hostMatches(name, entries[0].hosts), 'hash is HMAC-SHA1 of [host]:port')
        assert.equal(`${entries[0].hosts} ${srv.hostKeyLine('x').split(' ').slice(1).join(' ')}\n`, text)

        // The hashed entry is recognized on the next connection and not written again.
        await worker.request('connection.connect', { hostId: saved.host.id, forceReconnect: true })
        assert.equal(await readFile(kh, 'utf8'), text)

        const keygen = await sshKeygenFind(name, kh)
        if (keygen) {
          assert.ok(keygen.found, 'ssh-keygen -F finds the hashed entry')
          assert.ok(keygen.output.includes(srv.hostKeyLine('x').split(' ')[2]))
        }
      })
    })
  } finally {
    await srv.close()
  }
})

test('E2E ssh2: StrictHostKeyChecking no accepts a changed key only without password authentication, like OpenSSH', async () => {
  for (const authMethod of ['password', 'agent'] as const) {
    const srv = await startServer(authMethod === 'password' ? 'password' : 'any')
    try {
      await withEnv({}, async (home) => {
        const kh = join(home, '.ssh', 'known_hosts')
        const otherKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' })
        const otherBlob = Buffer.concat([
          Buffer.from([0, 0, 0, 11]),
          Buffer.from('ssh-ed25519'),
          Buffer.from([0, 0, 0, 32]),
          otherKey.subarray(otherKey.length - 32)
        ])
        const recorded = `[127.0.0.1]:${srv.port} ssh-ed25519 ${otherBlob.toString('base64')}\n`
        await mkdir(join(home, '.ssh'), { mode: 0o700 })
        await writeFile(kh, recorded)
        await fake.setConfig('default', ['user tester', 'stricthostkeychecking false', `userknownhostsfile ${kh}`])
        await withWorker(async (worker) => {
          const saved = await worker.request('hosts.save', {
            name: `No ${authMethod}`,
            hostname: '127.0.0.1',
            port: srv.port,
            username: 'tester',
            authMethod,
            password: authMethod === 'password' ? srv.password : undefined
          })
          if (authMethod === 'password') {
            await assert.rejects(() => worker.request('connection.connect', { hostId: saved.host.id }), /man-in-the-middle/i)
            assert.equal(srv.authAttempts(), 0, 'the password never reaches a host with a changed key')
          } else {
            const res = await worker.request('connection.connect', { hostId: saved.host.id })
            assert.equal(res.connection.transportMode, 'ssh2-sftp')
          }
        })
        assert.equal(await readFile(kh, 'utf8'), recorded, 'a changed key is never written')
      })
    } finally {
      await srv.close()
    }
  }
})

test('E2E: a host without username logs in only as the user from ssh -G, never as root', async () => {
  const srv = await startServer('any')
  try {
    await withEnv({}, async () => {
      await fake.setConfig('default', ['user alice-cfg', 'stricthostkeychecking accept-new'])
      await withWorker(async (worker) => {
        const saved = await worker.request('hosts.save', {
          name: 'No user',
          hostname: '127.0.0.1',
          port: srv.port,
          username: '',
          authMethod: 'agent'
        })
        const res = await worker.request('connection.connect', { hostId: saved.host.id })
        assert.equal(res.connection.transportMode, 'ssh2-sftp')
      })
      const targets = (await connectionCalls()).map(targetOf)
      assert.deepEqual(targets, ['alice-cfg@127.0.0.1'])
      assert.deepEqual(srv.usernames, ['alice-cfg'])
    })
  } finally {
    await srv.close()
  }
})

test('E2E: without a usable ssh configuration the local account name is used, never root', async () => {
  const srv = await startServer('any')
  const localUser = userInfo().username
  try {
    await withEnv({}, async () => {
      // No ssh -G configuration: the fake fails like an unusable ssh.
      await withWorker(async (worker) => {
        const saved = await worker.request('hosts.save', {
          name: 'No user, no config',
          hostname: '127.0.0.1',
          port: srv.port,
          username: '',
          authMethod: 'agent'
        })
        await worker.request('connection.connect', { hostId: saved.host.id })
      })
      assert.deepEqual((await connectionCalls()).map(targetOf), [`${localUser}@127.0.0.1`])
      assert.deepEqual(srv.usernames, [localUser])
    })
  } finally {
    await srv.close()
  }
})

test('E2E: an Orca VPN server without username tries one login name (from its alias) and inherits the alias\'s strict checking', async () => {
  const port = await closedPort()
  const orcaDir = await mkdtemp(join(tmpdir(), 'sftp-commander-fake-orca-'))
  try {
    // Fake Orca CLI: one connected Remote Server reachable over a VPN IP.
    const orcaCli = join(orcaDir, 'orca')
    await writeFile(join(orcaDir, 'hosts.json'), JSON.stringify({
      ok: true,
      result: { hosts: [{ kind: 'environment', name: 'vpn-box', id: 'env-1', connected: true }] }
    }))
    await writeFile(join(orcaDir, 'envs.json'), JSON.stringify({
      ok: true,
      result: { environments: [{ id: 'env-1', name: 'vpn-box', endpoints: [{ id: 'w', kind: 'websocket', endpoint: 'ws://127.0.0.2:6768' }] }] }
    }))
    await writeFile(
      orcaCli,
      `#!/bin/sh\ncase "$1 $2" in\n  "host list") cat "${orcaDir}/hosts.json" ;;\n  "environment list") cat "${orcaDir}/envs.json" ;;\n  *) exit 1 ;;\nesac\n`
    )
    await chmod(orcaCli, 0o755)

    await withEnv({ ORCA_CLI_COMMAND: orcaCli }, async (home) => {
      // The alias in ~/.ssh/config names no User; ssh -G resolves it (here: "bob").
      await mkdir(join(home, '.ssh'), { mode: 0o700 })
      await writeFile(join(home, '.ssh', 'config'), `Host vpn-box\n  HostName 127.0.0.2\n  Port ${port}\n`)
      await fake.setConfig('vpn-box', ['user bob', 'stricthostkeychecking true'])
      await fake.setConfig('default', ['user bob', 'stricthostkeychecking ask'])
      await withWorker(async (worker) => {
        await assert.rejects(() => worker.request('connection.connect', { hostId: 'orca-env:env-1' }))
      })
      const calls = await connectionCalls()
      // The VPN IP is reached through the alias with its HostName overridden, so the alias's host
      // key settings (here: strict checking) apply to it as well.
      assert.deepEqual(calls.map(targetOf), ['vpn-box', 'vpn-box'])
      assert.ok(calls[0].includes('HostName=127.0.0.2'), 'first attempt goes to the live VPN IP')
      assert.ok(calls[0].includes('ProxyJump=none'), 'directly, without the alias\'s jump host')
      assert.deepEqual(calls[0].slice(calls[0].indexOf('-l'), calls[0].indexOf('-l') + 2), ['-l', 'bob'])
      assert.ok(!calls[1].some((a) => a.startsWith('HostName=')), 'the second attempt is the plain alias')
      const gVpn = (await fake.calls()).find((c) => c[0] === '-G' && c.includes('HostName=127.0.0.2'))
      assert.equal(gVpn?.[gVpn.length - 1], 'vpn-box', 'the VPN attempt is evaluated under the alias (strict)')
      assert.equal(strictOption(calls[0]), 'StrictHostKeyChecking=yes', 'the stricter of the alias (yes) and the VPN IP (ask)')
    })
  } finally {
    await rm(orcaDir, { recursive: true, force: true })
  }
})

/** An ed25519 public key blob that the test servers never present. */
function foreignKeyBase64(): string {
  const der = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' })
  return Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from('ssh-ed25519'),
    Buffer.from([0, 0, 0, 32]),
    der.subarray(der.length - 32)
  ]).toString('base64')
}

test('E2E ssh2: with UserKnownHostsFile none a key other than the one pinned in the global file is refused before the password is sent', async () => {
  const srv = await startServer('password')
  try {
    await withEnv({}, async (home) => {
      const global = join(home, 'etc', 'ssh_known_hosts')
      await mkdir(join(home, 'etc'))
      const pinned = `[127.0.0.1]:${srv.port} ssh-ed25519 ${foreignKeyBase64()}\n`
      await writeFile(global, pinned)
      await fake.setConfig('default', [
        'user tester',
        'stricthostkeychecking accept-new',
        'userknownhostsfile none',
        `globalknownhostsfile ${global}`
      ])
      await withWorker(async (worker) => {
        const saved = await worker.request('hosts.save', {
          name: 'Global pin',
          hostname: '127.0.0.1',
          port: srv.port,
          username: 'tester',
          authMethod: 'password',
          password: srv.password
        })
        await assert.rejects(() => worker.request('connection.connect', { hostId: saved.host.id }), /man-in-the-middle/i)
      })
      assert.equal(srv.authAttempts(), 0, 'the password never reaches the impostor')
      assert.equal(await readFile(global, 'utf8'), pinned)
      await assert.rejects(() => stat(join(home, '.ssh')), /ENOENT/) // nothing is written to the default user file
    })
  } finally {
    await srv.close()
  }
})

test('E2E ssh2: with UserKnownHostsFile none an unknown host is refused even under accept-new, like OpenSSH, and a global key lets it in', async () => {
  const srv = await startServer('password')
  try {
    await withEnv({}, async (home) => {
      const global = join(home, 'etc', 'ssh_known_hosts')
      await mkdir(join(home, 'etc'))
      await writeFile(global, '')
      await fake.setConfig('default', [
        'user tester',
        'stricthostkeychecking accept-new',
        'userknownhostsfile none',
        `globalknownhostsfile ${global}`
      ])
      await withWorker(async (worker) => {
        const saved = await worker.request('hosts.save', {
          name: 'No user file',
          hostname: '127.0.0.1',
          port: srv.port,
          username: 'tester',
          authMethod: 'password',
          password: srv.password
        })
        await assert.rejects(
          () => worker.request('connection.connect', { hostId: saved.host.id }),
          (err: unknown) =>
            err instanceof Error && err.message.includes(`[127.0.0.1]:${srv.port}`) && err.message.includes('UserKnownHostsFile none')
        )
        assert.equal(srv.authAttempts(), 0, 'no credentials reach an unverified host')

        await writeFile(global, `${srv.hostKeyLine(`[127.0.0.1]:${srv.port}`)}\n`)
        const res = await worker.request('connection.connect', { hostId: saved.host.id, forceReconnect: true })
        assert.equal(res.connection.transportMode, 'ssh2-sftp')
      })
      assert.equal(await readFile(global, 'utf8'), `${srv.hostKeyLine(`[127.0.0.1]:${srv.port}`)}\n`)
      await assert.rejects(() => stat(join(home, '.ssh')), /ENOENT/) // nothing is recorded
    })
  } finally {
    await srv.close()
  }
})

test('E2E ssh2: HostKeyAlias from ssh -G: the key is looked up and recorded under the alias, without a port', async () => {
  const pinnedSrv = await startServer('password')
  const freshSrv = await startServer('password')
  try {
    await withEnv({}, async (home) => {
      const kh = join(home, 'kh', 'known_hosts')
      await mkdir(join(home, 'kh'))
      const pinned = `${pinnedSrv.hostKeyLine('pinned.alias')}\n`
      await writeFile(kh, pinned)
      await fake.setConfig('default', [
        'user tester',
        'stricthostkeychecking true',
        `userknownhostsfile ${kh}`,
        'hostkeyalias pinned.alias'
      ])
      await withWorker(async (worker) => {
        const saved = await worker.request('hosts.save', {
          name: 'Alias pinned',
          hostname: '127.0.0.1',
          port: pinnedSrv.port,
          username: 'tester',
          authMethod: 'password',
          password: pinnedSrv.password
        })
        const res = await worker.request('connection.connect', { hostId: saved.host.id })
        assert.equal(res.connection.transportMode, 'ssh2-sftp', 'StrictHostKeyChecking yes accepts the key known under the alias')
      })
      assert.equal(await readFile(kh, 'utf8'), pinned)

      await fake.setConfig('default', [
        'user tester',
        'stricthostkeychecking accept-new',
        `userknownhostsfile ${kh}`,
        'hostkeyalias new.alias'
      ])
      await withWorker(async (worker) => {
        const saved = await worker.request('hosts.save', {
          name: 'Alias new',
          hostname: '127.0.0.1',
          port: freshSrv.port,
          username: 'tester',
          authMethod: 'password',
          password: freshSrv.password
        })
        await worker.request('connection.connect', { hostId: saved.host.id })
      })
      assert.equal(await readFile(kh, 'utf8'), `${pinned}${freshSrv.hostKeyLine('new.alias')}\n`, 'recorded as "new.alias"')
    })
  } finally {
    await pinnedSrv.close()
    await freshSrv.close()
  }
})

// ---------------------------------------------------------------- #7: host key settings of a ~/.ssh/config alias
// Each test uses its own alias name, so `ssh -G` results never leak between tests.

test('stricterHostKeyPolicy: the stricter of two settings wins, ask and unknown count as accept-new', async () => {
  const { stricterHostKeyPolicy } = await import('../src/worker/ssh-config.ts')
  assert.equal(stricterHostKeyPolicy('no', 'accept-new'), 'accept-new', 'an alias set to no cannot weaken its address')
  assert.equal(stricterHostKeyPolicy('accept-new', 'no'), 'accept-new', 'an address set to no cannot weaken its alias')
  assert.equal(stricterHostKeyPolicy('ask', 'no'), 'accept-new')
  assert.equal(stricterHostKeyPolicy(undefined, 'no'), 'accept-new')
  assert.equal(stricterHostKeyPolicy('no', 'yes'), 'yes')
  assert.equal(stricterHostKeyPolicy('no', 'no'), 'no')
})

test('E2E ssh2 (#7): known_hosts files set only under the alias apply when ssh2 connects to its address; a foreign key gets no password', async () => {
  const srv = await startServer('password')
  try {
    await withEnv({}, async (home) => {
      const global = join(home, 'etc', 'ssh_known_hosts')
      const userFile = join(home, 'kh', 'known_hosts')
      await mkdir(join(home, 'etc'))
      await mkdir(join(home, 'kh'))
      const pinned = `[127.0.0.1]:${srv.port} ssh-ed25519 ${foreignKeyBase64()}\n`
      await writeFile(global, pinned)
      await writeFile(userFile, '')
      // Only the alias pins the global file and has no user file; the bare address has neither.
      await fake.setConfig('deploy-files', [
        'user tester',
        'hostname 127.0.0.1',
        `port ${srv.port}`,
        'stricthostkeychecking accept-new',
        'userknownhostsfile none',
        `globalknownhostsfile ${global}`
      ])
      await fake.setConfig('default', [
        'user tester',
        'stricthostkeychecking accept-new',
        `userknownhostsfile ${userFile}`,
        `globalknownhostsfile ${join(home, 'etc', 'empty')}`
      ])
      await withWorker(async (worker) => {
        const saved = await worker.request('hosts.save', {
          name: 'Deploy',
          hostname: '127.0.0.1',
          port: srv.port,
          username: 'tester',
          sshAlias: 'deploy-files',
          authMethod: 'password',
          password: srv.password
        })
        await assert.rejects(() => worker.request('connection.connect', { hostId: saved.host.id }), /man-in-the-middle/i)
      })
      assert.equal(srv.authAttempts(), 0, 'the password never reaches a key the alias does not pin')
      assert.equal(await readFile(userFile, 'utf8'), '', 'nothing is recorded in the address\'s user file')
      assert.equal(await readFile(global, 'utf8'), pinned)
    })
  } finally {
    await srv.close()
  }
})

test('E2E ssh2 (#7): HostKeyAlias set only under the alias is used when ssh2 connects to its address', async () => {
  const srv = await startServer('password')
  try {
    await withEnv({}, async (home) => {
      const kh = join(home, 'kh', 'known_hosts')
      await mkdir(join(home, 'kh'))
      const pinned = `${srv.hostKeyLine('pinned')}\n`
      await writeFile(kh, pinned)
      await fake.setConfig('deploy-alias', [
        'user tester',
        'hostname 127.0.0.1',
        'stricthostkeychecking true',
        `userknownhostsfile ${kh}`,
        'hostkeyalias pinned'
      ])
      await fake.setConfig('default', ['user tester', 'stricthostkeychecking true', `userknownhostsfile ${kh}`])
      await withWorker(async (worker) => {
        const saved = await worker.request('hosts.save', {
          name: 'Deploy alias',
          hostname: '127.0.0.1',
          port: srv.port,
          username: 'tester',
          sshAlias: 'deploy-alias',
          authMethod: 'password',
          password: srv.password
        })
        const res = await worker.request('connection.connect', { hostId: saved.host.id })
        assert.equal(res.connection.transportMode, 'ssh2-sftp', 'the key known under "pinned" is accepted under yes')
      })
      assert.equal(await readFile(kh, 'utf8'), pinned, 'nothing new is recorded')
    })
  } finally {
    await srv.close()
  }
})

test('E2E ssh2 (#7): without HostKeyAlias the key is looked up under the alias\'s HostName and Port, not under the address it connects to', async () => {
  const srv = await startServer('password')
  try {
    await withEnv({}, async (home) => {
      const kh = join(home, 'kh', 'known_hosts')
      await mkdir(join(home, 'kh'))
      // `ssh deploy-name` knows the host as [deploy.example]:2222 — with another key than the one
      // the server at the VPN/direct address presents.
      const foreign = `[deploy.example]:2222 ssh-ed25519 ${foreignKeyBase64()}\n`
      await writeFile(kh, foreign)
      const aliasConfig = (strict: string, file: string) => [
        'user tester',
        'hostname deploy.example',
        'port 2222',
        `stricthostkeychecking ${strict}`,
        `userknownhostsfile ${file}`
      ]
      await fake.setConfig('deploy-name', aliasConfig('accept-new', kh))
      await fake.setConfig('default', ['user tester', 'stricthostkeychecking accept-new', `userknownhostsfile ${kh}`])
      await withWorker(async (worker) => {
        const saved = await worker.request('hosts.save', {
          name: 'Deploy name',
          hostname: '127.0.0.1',
          port: srv.port,
          username: 'tester',
          sshAlias: 'deploy-name',
          authMethod: 'password',
          password: srv.password
        })
        await assert.rejects(() => worker.request('connection.connect', { hostId: saved.host.id }), /man-in-the-middle/i)
        assert.equal(srv.authAttempts(), 0, 'the password never reaches a key the alias\'s name does not have')
        assert.equal(await readFile(kh, 'utf8'), foreign, 'the address is not recorded as a new host')

        // The alias now points at another file that has the right key under the alias's name: it is
        // accepted even under yes. The configuration is read anew for every connection attempt, so
        // this edit takes effect at once (a cached evaluation would still use the old file).
        const kh2 = join(home, 'kh', 'known_hosts.new')
        await writeFile(kh2, `${srv.hostKeyLine('[deploy.example]:2222')}\n`)
        await fake.setConfig('deploy-name', aliasConfig('true', kh2))
        const res = await worker.request('connection.connect', { hostId: saved.host.id, forceReconnect: true })
        assert.equal(res.connection.transportMode, 'ssh2-sftp')
      })
    })
  } finally {
    await srv.close()
  }
})

test('parseSshG restores known_hosts paths that contain spaces (ssh -G prints them unquoted)', () => {
  const parsed = parseSshG(
    ['userknownhostsfile /tmp/SSH Pins/known_hosts ~/.ssh/known_hosts2', 'globalknownhostsfile /etc/ssh/ssh known'].join('\n')
  )
  assert.equal(parsed.userKnownHostsFiles?.[0], '/tmp/SSH Pins/known_hosts')
  assert.equal(parsed.userKnownHostsFiles?.length, 2)
  assert.deepEqual(parsed.globalKnownHostsFiles, ['/etc/ssh/ssh known'])
})

test('parseSshG: the files on disk tell where an unquoted path ends (#16)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-commander-paths-'))
  try {
    const list = (value: string) => parseSshG(`revokedhostkeys ${value}`).revokedHostKeys
    // One file whose name holds a space and a slash after it.
    const odd = join(dir, 'a ', dir, 'revoked  keys')
    await mkdir(join(odd, '..'), { recursive: true })
    await writeFile(odd, '')
    assert.deepEqual(list(odd), [odd])
    assert.deepEqual(list(`/none/x y ${odd} /none/z`), ['/none/x y', odd, '/none/z'])
    // Relative files are two entries, not one name with a space.
    const [one, two] = ['one', 'two'].map((name) => relative(process.cwd(), join(dir, name)))
    await writeFile(join(dir, 'one'), '')
    await writeFile(join(dir, 'two'), '')
    assert.deepEqual(list(`${one} ${two}`), [one, two])
    assert.deepEqual(list(`${join(dir, 'one')} ${two}`), [join(dir, 'one'), two])
    // ... unless a word may as well be the rest of the name before it, also when it names a file.
    const known = (path: string) => [join(dir, 'one'), 'hosts'].includes(path)
    assert.deepEqual(parseSshG(`userknownhostsfile ${join(dir, 'one')} hosts`, known).userKnownHostsFiles, [`${join(dir, 'one')} hosts`])
    // A missing file whose name begins like an existing one is not that file.
    assert.deepEqual(list(`${join(dir, 'one')} missing`), [`${join(dir, 'one')} missing`])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('combinedHostKeyDecision (#16): a conflict in the port-less retry is not overridden by a match under another identity', async () => {
  const { combinedHostKeyDecision } = await import('../src/worker/known-hosts.ts')
  const match = { verdict: { status: 'match' as const, line: 1 }, canRecord: true }
  const ipConflict = { status: 'unknown' as const, ipChangedWithoutPort: { line: 1, ip: '192.0.2.24' } }
  const revoked = { status: 'unknown' as const, revokedWithoutPort: { line: 1 } }
  for (const [verdict, reason] of [
    [ipConflict, 'ipChanged'],
    [revoked, 'revoked']
  ] as const) {
    const refused = { accept: false, reason, index: 0 }
    assert.deepEqual(combinedHostKeyDecision([{ verdict, canRecord: true }, match], 'yes', false), refused)
    assert.deepEqual(combinedHostKeyDecision([{ verdict, canRecord: false }, match], 'accept-new', false), refused)
    // Under accept-new OpenSSH takes the host as new.
    assert.equal(combinedHostKeyDecision([{ verdict, canRecord: true }, match], 'accept-new', false).accept, true)
  }
})

test('combinedHostKeyDecision: a pin under any identity is honoured; a key known under one identity is enough', async () => {
  const { combinedHostKeyDecision } = await import('../src/worker/known-hosts.ts')
  const match = { status: 'match' as const, line: 1 }
  const changed = { status: 'changed' as const, line: 1 }
  const unknown = { status: 'unknown' as const }
  const c = (verdict: typeof match | typeof changed | typeof unknown, canRecord = true) => ({ verdict, canRecord })
  // Alias unknown, address pinned to another key (e.g. recorded by 0.5.1): refused, under every policy that checks.
  assert.deepEqual(combinedHostKeyDecision([c(unknown), c(changed)], 'accept-new', true), { accept: false, reason: 'changed', index: 1 })
  assert.deepEqual(combinedHostKeyDecision([c(match), c(changed)], 'accept-new', false), { accept: false, reason: 'changed', index: 1 })
  // Known under one identity: accepted, recorded under the other only where a single check records.
  assert.deepEqual(combinedHostKeyDecision([c(match), c(unknown)], 'accept-new', true), { accept: true, record: [false, true] })
  assert.deepEqual(combinedHostKeyDecision([c(unknown), c(match)], 'yes', true), { accept: true, record: [false, false] })
  // Known under none: every identity must accept it.
  assert.deepEqual(combinedHostKeyDecision([c(unknown), c(unknown)], 'yes', true), { accept: false, reason: 'unknown', index: 0 })
  assert.deepEqual(combinedHostKeyDecision([c(unknown, false), c(unknown)], 'accept-new', true), {
    accept: false,
    reason: 'unknownNoUserFile',
    index: 0
  })
  assert.deepEqual(combinedHostKeyDecision([c(unknown), c(unknown)], 'accept-new', true), { accept: true, record: [true, true] })
})

test('preferredKeyTypes: key types known under more identities come first', async () => {
  const { preferredKeyTypes } = await import('../src/worker/known-hosts.ts')
  assert.deepEqual(preferredKeyTypes([[], ['ssh-rsa']]), ['ssh-rsa'])
  assert.deepEqual(preferredKeyTypes([['ssh-ed25519'], ['ssh-rsa', 'ssh-ed25519']]), ['ssh-ed25519', 'ssh-rsa'])
  assert.deepEqual(preferredKeyTypes([['ssh-rsa']]), ['ssh-rsa'])
})

test('E2E ssh2 (#7): an RSA key an earlier version recorded for the address is negotiated and accepted while the alias is not known yet', async () => {
  const srv = await startServer('password', { alsoEd25519: true })
  try {
    await withEnv({}, async (home) => {
      const kh = join(home, 'kh', 'known_hosts')
      await mkdir(join(home, 'kh'))
      const addressPin = `${srv.hostKeyLine(`[127.0.0.1]:${srv.port}`)}\n`
      await writeFile(kh, addressPin)
      await fake.setConfig('deploy-rsa', [
        'user tester',
        'hostname deploy.example',
        'stricthostkeychecking accept-new',
        `userknownhostsfile ${kh}`
      ])
      await fake.setConfig('default', ['user tester', 'stricthostkeychecking accept-new', `userknownhostsfile ${kh}`])
      await withWorker(async (worker) => {
        const saved = await worker.request('hosts.save', {
          name: 'Deploy rsa',
          hostname: '127.0.0.1',
          port: srv.port,
          username: 'tester',
          sshAlias: 'deploy-rsa',
          authMethod: 'password',
          password: srv.password
        })
        const res = await worker.request('connection.connect', { hostId: saved.host.id })
        assert.equal(res.connection.transportMode, 'ssh2-sftp', 'the server presents the pinned RSA key, not its ECDSA key')
      })
      assert.equal(
        await readFile(kh, 'utf8'),
        `${addressPin}${srv.hostKeyLine('deploy.example')}\n`,
        'the RSA key is recorded for the alias as well'
      )
    })
  } finally {
    await srv.close()
  }
})

test('E2E ssh2 (#7): a key 0.5.1 recorded for the address is still enforced when the alias\'s name is not known yet', async () => {
  const srv = await startServer('password')
  try {
    await withEnv({}, async (home) => {
      const kh = join(home, 'kh', 'known_hosts')
      await mkdir(join(home, 'kh'))
      const addressPin = `[127.0.0.1]:${srv.port} ssh-ed25519 ${foreignKeyBase64()}\n`
      await writeFile(kh, addressPin)
      await fake.setConfig('deploy-upgrade', [
        'user tester',
        'hostname deploy.example',
        'stricthostkeychecking accept-new',
        `userknownhostsfile ${kh}`
      ])
      await fake.setConfig('default', ['user tester', 'stricthostkeychecking accept-new', `userknownhostsfile ${kh}`])
      await withWorker(async (worker) => {
        const saved = await worker.request('hosts.save', {
          name: 'Deploy upgrade',
          hostname: '127.0.0.1',
          port: srv.port,
          username: 'tester',
          sshAlias: 'deploy-upgrade',
          authMethod: 'password',
          password: srv.password
        })
        await assert.rejects(() => worker.request('connection.connect', { hostId: saved.host.id }), /man-in-the-middle/i)
      })
      assert.equal(srv.authAttempts(), 0, 'the password never reaches a key the address is pinned against')
      assert.equal(await readFile(kh, 'utf8'), addressPin, 'nothing is recorded for the alias either')
    })
  } finally {
    await srv.close()
  }
})

test('E2E OpenSSH (#7): an alias\'s other addresses are reached through the alias with its host key settings, the stricter policy and the address\'s port', async () => {
  await withEnv({}, async () => {
    const port = await closedPort()
    await fake.setConfig('deploy-openssh', [
      'user tester',
      'hostname deploy.example',
      'port 2222',
      'stricthostkeychecking accept-new',
      'userknownhostsfile /tmp/SSH Pins/known_hosts',
      'globalknownhostsfile none',
      'hashknownhosts yes',
      'updatehostkeys true'
    ])
    await fake.setConfig('default', ['user tester', 'stricthostkeychecking false'])
    await withWorker(async (worker) => {
      const saved = await worker.request('hosts.save', {
        name: 'Deploy agent',
        hostname: '127.0.0.1',
        port,
        username: 'tester',
        sshAlias: 'deploy-openssh',
        authMethod: 'agent'
      })
      await assert.rejects(() => worker.request('connection.connect', { hostId: saved.host.id }))
    })
    const calls = await connectionCalls()
    assert.deepEqual(calls.map(targetOf), ['deploy-openssh', 'deploy-openssh'])
    const [alias, address] = calls
    assert.ok(!alias.some((a) => a.startsWith('HostName=') || a.startsWith('HostKeyAlias=')), 'the alias runs as configured')
    const options = address.filter((_, i) => address[i - 1] === '-o')
    for (const expected of [
      'HostName=127.0.0.1',
      'ProxyJump=none',
      'ProxyCommand=none',
      'ControlPath=none',
      'UserKnownHostsFile="/tmp/SSH Pins/known_hosts"',
      'GlobalKnownHostsFile=none',
      'HashKnownHosts=yes',
      'UpdateHostKeys=true',
      'HostKeyAlias=[deploy.example]:2222',
      'StrictHostKeyChecking=accept-new'
    ]) {
      assert.ok(options.includes(expected), `the address attempt gets ${expected} (got ${options.join(', ')})`)
    }
    assert.equal(address[address.indexOf('-p') + 1], String(port), 'the profile\'s port, not the alias\'s')
  })

  // An alias set to "no" cannot weaken an address set to accept-new; an address's own Port applies
  // when the profile names none, as it did in 0.5.1.
  await withEnv({}, async () => {
    await fake.setConfig('deploy-weak', ['user tester', 'hostname 127.0.0.9', 'port 2200', 'stricthostkeychecking false'])
    await fake.setConfig('default', ['user tester', 'port 2299', 'stricthostkeychecking accept-new'])
    await withWorker(async (worker) => {
      const saved = await worker.request('hosts.save', {
        name: 'Deploy weak',
        hostname: '127.0.0.1',
        username: 'tester',
        sshAlias: 'deploy-weak',
        authMethod: 'agent'
      })
      await assert.rejects(() => worker.request('connection.connect', { hostId: saved.host.id }))
    })
    const address = (await connectionCalls()).find((c) => c.includes('HostName=127.0.0.1'))
    assert.ok(address, 'the address is tried through the alias')
    assert.equal(strictOption(address), 'StrictHostKeyChecking=accept-new')
    assert.equal(address[address.indexOf('-p') + 1], '2299', 'the address\'s own port, not the alias\'s 2200')
  })
})

// ---------------------------------------------------------------- #11: alias identity edge cases

/** Runs one OpenSSH connection attempt for a host reached through `alias` at 127.0.0.1 and returns the address attempt's arguments. */
async function aliasAddressAttempt(alias: string, port: number): Promise<{ address: string[]; error: unknown }> {
  let error: unknown
  await withWorker(async (worker) => {
    const saved = await worker.request('hosts.save', {
      name: `Host ${alias}`,
      hostname: '127.0.0.1',
      port,
      username: 'tester',
      sshAlias: alias,
      authMethod: 'agent'
    })
    error = await worker.request('connection.connect', { hostId: saved.host.id }).then(
      () => undefined,
      (err: unknown) => err
    )
  })
  const address = (await connectionCalls()).find((c) => c.includes('HostName=127.0.0.1'))
  assert.ok(address, 'the address is tried through the alias')
  return { address, error }
}

const optionsOf = (call: string[]): string[] => call.filter((_, i) => call[i - 1] === '-o')

test('E2E OpenSSH (#11): the bare address is evaluated with the profile\'s port, so a port-specific StrictHostKeyChecking applies', async () => {
  await withEnv({}, async () => {
    const port = await closedPort()
    await fake.setConfig('deploy-probe', ['user tester', 'hostname deploy.example', 'stricthostkeychecking accept-new'])
    await fake.setConfig('default', ['user tester', 'stricthostkeychecking accept-new'])
    await aliasAddressAttempt('deploy-probe', port)
    const probe = (await fake.calls()).find((c) => c[0] === '-G' && c.at(-1) === '127.0.0.1')
    assert.ok(probe, 'the bare address is evaluated')
    assert.equal(probe[probe.indexOf('-p') + 1], String(port), `ssh -G gets -p ${port} (got ${probe.join(' ')})`)
  })
})

test('E2E OpenSSH (#8, #11): RevokedHostKeys, KnownHostsCommand and CheckHostIP of the alias are passed to its address', async () => {
  await withEnv({}, async () => {
    const port = await closedPort()
    await fake.setConfig('deploy-krl', [
      'user tester',
      'hostname deploy.example',
      'stricthostkeychecking accept-new',
      'revokedhostkeys /srv/keys/revoked.krl',
      'knownhostscommand /usr/local/bin/pins --host %H "%t"',
      'checkhostip yes'
    ])
    await fake.setConfig('default', ['user tester', 'stricthostkeychecking accept-new'])
    const { address } = await aliasAddressAttempt('deploy-krl', port)
    const options = optionsOf(address)
    assert.ok(options.includes('RevokedHostKeys=/srv/keys/revoked.krl'), `got ${options.join(', ')}`)
    assert.ok(options.includes('KnownHostsCommand=/usr/local/bin/pins --host %H "%t"'), `got ${options.join(', ')}`)
    assert.ok(options.includes('CheckHostIP=yes'), `got ${options.join(', ')}`)
  })
})

/** The real OpenSSH client (outside the fake's PATH), or undefined when it is not installed. */
async function realSsh(): Promise<string | undefined> {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (!dir || dir === fake.binDir) continue
    try {
      await stat(join(dir, 'ssh'))
      return join(dir, 'ssh')
    } catch {
      // not here
    }
  }
  return undefined
}

test('E2E OpenSSH (#11): file names with quotes, % and # reach OpenSSH unchanged (checked with the real ssh -G)', async () => {
  const ssh = await realSsh()
  assert.ok(ssh, 'the real OpenSSH client is installed')
  const userFile = '/tmp/pins "a"/100%/#k\\nown_hosts'
  const globalFile = '/etc/ssh/50%#"g"'
  let options: string[] = []
  await withEnv({}, async () => {
    const port = await closedPort()
    await fake.setConfig('deploy-quote', [
      'user tester',
      'hostname deploy.example',
      'stricthostkeychecking accept-new',
      `userknownhostsfile ${userFile}`,
      `globalknownhostsfile ${globalFile}`,
      'hostkeyalias pins "a"'
    ])
    await fake.setConfig('default', ['user tester', 'stricthostkeychecking accept-new'])
    options = optionsOf((await aliasAddressAttempt('deploy-quote', port)).address)
  })
  const pick = (key: string) => options.filter((o) => o.startsWith(`${key}=`))
  const args = ['-F', '/dev/null', '-G', ...['UserKnownHostsFile', 'GlobalKnownHostsFile', 'HostKeyAlias'].flatMap((k) => pick(k).flatMap((o) => ['-o', o])), 'x.invalid']
  const stdout = await new Promise<string>((res, rej) =>
    execFile(ssh, args, { env: { PATH: '/usr/bin:/bin', HOME: tmpdir() } }, (err, out, errOut) => (err ? rej(new Error(errOut || String(err))) : res(out)))
  )
  const printed = parseSshG(stdout)
  assert.deepEqual(printed.userKnownHostsFiles, [userFile])
  assert.deepEqual(printed.globalKnownHostsFiles, [globalFile])
  assert.equal(printed.hostKeyAlias, 'pins "a"')
})

test('combinedHostKeyDecision (#11): under StrictHostKeyChecking no a key changed or revoked under one identity is let in but recorded nowhere', async () => {
  const { combinedHostKeyDecision } = await import('../src/worker/known-hosts.ts')
  const changed = { verdict: { status: 'changed' as const, line: 1 }, canRecord: true }
  const revoked = { verdict: { status: 'revoked' as const, line: 1 }, canRecord: true }
  const unknown = { verdict: { status: 'unknown' as const }, canRecord: true }
  assert.deepEqual(combinedHostKeyDecision([changed, unknown], 'no', false), { accept: true, record: [false, false] })
  assert.deepEqual(combinedHostKeyDecision([unknown, revoked], 'no', false), { accept: true, record: [false, false] })
  assert.deepEqual(combinedHostKeyDecision([changed, unknown], 'no', true), { accept: false, reason: 'changed', index: 0 })
})

test('preferredKeyTypes (#11): pins known under as many identities follow the client\'s algorithm order, not the file order', async () => {
  const { preferredKeyTypes } = await import('../src/worker/known-hosts.ts')
  const algorithms = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa']
  // A stale RSA pin listed before a valid Ed25519 one must not make the server present its RSA key.
  assert.deepEqual(preferredKeyTypes([[], ['ssh-rsa', 'ssh-ed25519']], algorithms), ['ssh-ed25519', 'ssh-rsa'])
  // Shared across identities still wins.
  assert.deepEqual(preferredKeyTypes([['ssh-ed25519', 'ssh-rsa'], ['ssh-rsa']], algorithms), ['ssh-rsa', 'ssh-ed25519'])
})

test('E2E ssh2 (#11): two identities with the same name and file record a new key once, even if only one hashes names', async () => {
  const srv = await startServer('password')
  try {
    await withEnv({}, async (home) => {
      const kh = join(home, 'kh', 'known_hosts')
      await mkdir(join(home, 'kh'))
      await writeFile(kh, '')
      // The alias resolves to the address itself, so both identities look up [127.0.0.1]:port.
      await fake.setConfig('deploy-same', [
        'user tester',
        'hostname 127.0.0.1',
        `port ${srv.port}`,
        'stricthostkeychecking accept-new',
        `userknownhostsfile ${kh}`,
        'hashknownhosts yes'
      ])
      await fake.setConfig('default', ['user tester', 'stricthostkeychecking accept-new', `userknownhostsfile ${kh}`, 'hashknownhosts no'])
      await withWorker(async (worker) => {
        const saved = await worker.request('hosts.save', {
          name: 'Deploy same',
          hostname: '127.0.0.1',
          port: srv.port,
          username: 'tester',
          sshAlias: 'deploy-same',
          authMethod: 'password',
          password: srv.password
        })
        const res = await worker.request('connection.connect', { hostId: saved.host.id })
        assert.equal(res.connection.transportMode, 'ssh2-sftp')
      })
      const entries = parseKnownHosts(await readFile(kh, 'utf8'))
      assert.equal(entries.length, 1, 'one entry, not a hashed and a plain one')
      assert.ok(hostMatches(`[127.0.0.1]:${srv.port}`, entries[0].hosts))
    })
  } finally {
    await srv.close()
  }
})

test('E2E ssh2 (#11): the terminal command for an unknown host reaches the address this connection used, with the alias\'s settings', async () => {
  const srv = await startServer('password')
  try {
    await withEnv({}, async (home) => {
      const kh = join(home, 'kh', 'known_hosts')
      await mkdir(join(home, 'kh'))
      await writeFile(kh, '')
      await fake.setConfig('deploy-vpn', [
        'user tester',
        'hostname deploy.example',
        'port 2222',
        'stricthostkeychecking true',
        `userknownhostsfile ${kh}`
      ])
      await fake.setConfig('default', ['user tester', 'stricthostkeychecking true', `userknownhostsfile ${kh}`])
      await withWorker(async (worker) => {
        const saved = await worker.request('hosts.save', {
          name: 'Deploy vpn',
          hostname: '127.0.0.1',
          port: srv.port,
          username: 'tester',
          sshAlias: 'deploy-vpn',
          authMethod: 'password',
          password: srv.password
        })
        await assert.rejects(
          () => worker.request('connection.connect', { hostId: saved.host.id }),
          (err: unknown) => {
            const message = err instanceof Error ? err.message : String(err)
            assert.ok(message.includes('HostName=127.0.0.1'), `the command reaches the address (got ${message})`)
            assert.ok(message.includes(`-p ${srv.port}`), 'and its port')
            assert.ok(message.includes('HostKeyAlias=[deploy.example]:2222'), 'and records under the alias\'s name')
            assert.ok(message.includes(' deploy-vpn"') || message.includes(' deploy-vpn'), 'through the alias')
            return true
          }
        )
      })
      assert.equal(srv.authAttempts(), 0)
    })
  } finally {
    await srv.close()
  }
})

test('E2E OpenSSH (#11): the terminal command for a VPN address refused under strict checking does not mix the alias\'s HostName with the VPN port', async () => {
  const port = await closedPort()
  const orcaDir = await mkdtemp(join(tmpdir(), 'sftp-commander-fake-orca-'))
  try {
    // Fake Orca CLI: one connected Remote Server reachable over a VPN IP.
    const orcaCli = join(orcaDir, 'orca')
    await writeFile(join(orcaDir, 'hosts.json'), JSON.stringify({
      ok: true,
      result: { hosts: [{ kind: 'environment', name: 'vpn-strict', id: 'env-2', connected: true }] }
    }))
    await writeFile(join(orcaDir, 'envs.json'), JSON.stringify({
      ok: true,
      result: { environments: [{ id: 'env-2', name: 'vpn-strict', endpoints: [{ id: 'w', kind: 'websocket', endpoint: 'ws://127.0.0.3:6768' }] }] }
    }))
    await writeFile(
      orcaCli,
      `#!/bin/sh\ncase "$1 $2" in\n  "host list") cat "${orcaDir}/hosts.json" ;;\n  "environment list") cat "${orcaDir}/envs.json" ;;\n  *) exit 1 ;;\nesac\n`
    )
    await chmod(orcaCli, 0o755)

    await withEnv({ ORCA_CLI_COMMAND: orcaCli }, async (home) => {
      await mkdir(join(home, '.ssh'), { mode: 0o700 })
      await writeFile(join(home, '.ssh', 'config'), `Host vpn-strict\n  HostName deploy.example\n`)
      await fake.setConfig('vpn-strict', ['user bob', 'hostname deploy.example', 'stricthostkeychecking true'])
      await fake.setConfig('default', ['user bob', `port ${port}`, 'stricthostkeychecking true'])
      await fake.setConnectStderr(
        'No ED25519 host key is known for deploy.example and you have requested strict checking.\nHost key verification failed.\n'
      )
      let message = ''
      await withWorker(async (worker) => {
        await assert.rejects(
          () => worker.request('connection.connect', { hostId: 'orca-env:env-2' }),
          (err: unknown) => {
            message = err instanceof Error ? err.message : String(err)
            return true
          }
        )
      })
      const calls = await connectionCalls()
      assert.ok(calls[0].includes('HostName=127.0.0.3'), 'the VPN address is tried first')
      assert.ok(message.includes('HostName=127.0.0.3'), `the command reaches the VPN address (got ${message})`)
      assert.ok(message.includes(`-p ${port}`), 'with the VPN address\'s port')
    })
  } finally {
    await rm(orcaDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- #8: CheckHostIP

test('parseSshG (#8, #11): CheckHostIP, RevokedHostKeys and KnownHostsCommand are read as ssh -G prints them', () => {
  const parsed = parseSshG(
    ['checkhostip yes', 'revokedhostkeys /srv/a.krl /srv/b.krl', 'knownhostscommand /usr/bin/pins %H %t'].join('\n')
  )
  assert.equal(parsed.checkHostIp, true)
  assert.deepEqual(parsed.revokedHostKeys, ['/srv/a.krl', '/srv/b.krl'])
  assert.equal(parsed.knownHostsCommand, '/usr/bin/pins %H %t')
  const defaults = parseSshG('checkhostip no\nrevokedhostkeys none')
  assert.equal(defaults.checkHostIp, false)
  assert.deepEqual(defaults.revokedHostKeys, [])
  assert.equal(defaults.knownHostsCommand, undefined)
})

test('E2E OpenSSH (#8): a refusal because the IP address lists another key is reported as such', async () => {
  await withEnv({}, async () => {
    const port = await closedPort()
    await fake.setConfig('default', ['user tester', 'stricthostkeychecking accept-new', 'checkhostip yes'])
    await fake.setConnectStderr(
      [
        "Warning: the ED25519 host key for 'deploy.example' differs from the key for the IP address '192.0.2.5'",
        'Offending key for IP in /home/tester/.ssh/known_hosts:2',
        'Matching host key in /home/tester/.ssh/known_hosts:1',
        'Exiting, you have requested strict checking.',
        'Host key verification failed.',
        ''
      ].join('\n')
    )
    await withWorker(async (worker) => {
      const saved = await worker.request('hosts.save', {
        name: 'Deploy ip',
        hostname: 'deploy.example',
        port,
        username: 'tester',
        authMethod: 'agent'
      })
      await assert.rejects(
        () => worker.request('connection.connect', { hostId: saved.host.id }),
        (err: unknown) =>
          err instanceof Error && err.message.includes('192.0.2.5') && err.message.includes('CheckHostIP yes') && /DNS spoofing/.test(err.message)
      )
    })
  })
})

// ---------------------------------------------------------------- #16: the real OpenSSH client on the address route

/** Connects a host with an alias at 127.0.0.1 through the real `ssh`, reading only `config`; the alias itself is unreachable. */
async function connectWithRealSsh(home: string, port: number, config: string[]): Promise<{ mode?: string; error?: string }> {
  const ssh = await realSsh()
  assert.ok(ssh, 'the real OpenSSH client is installed')
  const bin = join(home, 'bin')
  await mkdir(bin)
  await writeFile(join(home, 'ssh_config'), `${config.join('\n')}\n`)
  await writeFile(join(bin, 'ssh'), `#!/bin/sh\nexec '${ssh}' -F '${join(home, 'ssh_config')}' "$@"\n`)
  await chmod(join(bin, 'ssh'), 0o755)
  process.env.PATH = `${bin}:${process.env.PATH}`
  let result: { mode?: string; error?: string } = {}
  await withWorker(async (worker) => {
    const saved = await worker.request('hosts.save', {
      name: 'Real ssh',
      hostname: '127.0.0.1',
      port,
      username: 'tester',
      sshAlias: 'deploy-real',
      authMethod: 'agent'
    })
    result = await worker.request('connection.connect', { hostId: saved.host.id }).then(
      (res) => ({ mode: res.connection.transportMode }),
      (err: unknown) => ({ error: err instanceof Error ? err.message : String(err) })
    )
  })
  return result
}

const realSshConfig = (kh: string, extra: string[] = []): string[] => [
  'Host deploy-real',
  '  HostName deploy.invalid',
  '  Port 2222',
  ...extra.map((line) => `  ${line}`),
  'Host *',
  '  StrictHostKeyChecking yes',
  `  UserKnownHostsFile ${kh}`,
  '  GlobalKnownHostsFile none',
  '  IdentityFile none',
  '  IdentityAgent none'
]

test('E2E OpenSSH (#16): a key pinned under the alias\'s plain host name is accepted at its address too, like by OpenSSH\'s port-less retry', async () => {
  const srv = await startServer('any')
  const other = await startServer('any')
  try {
    const attempt = async (lines: string[]): Promise<{ mode?: string; error?: string }> => {
      let result: { mode?: string; error?: string } = {}
      await withEnv({}, async (home) => {
        const kh = join(home, 'kh')
        await writeFile(kh, `${lines.join('\n')}\n`)
        result = await connectWithRealSsh(home, srv.port, realSshConfig(kh))
        assert.equal(await readFile(kh, 'utf8'), `${lines.join('\n')}\n`, 'nothing is recorded')
      })
      return result
    }
    const plain = srv.hostKeyLine('deploy.invalid')
    assert.equal((await attempt([plain])).mode, 'openssh-sftp')
    assert.equal((await attempt([srv.hostKeyLine('[deploy.invalid]:2222')])).mode, 'openssh-sftp')
    // Fails closed: a foreign key, and a line for [host]:port, which decides alone.
    const before = srv.authAttempts()
    assert.ok((await attempt([other.hostKeyLine('deploy.invalid')])).error)
    assert.ok((await attempt([plain, other.hostKeyLine('[deploy.invalid]:2222')])).error)
    assert.ok((await attempt([plain, `@revoked ${srv.hostKeyLine('[deploy.invalid]:2222')}`])).error)
    assert.equal(srv.authAttempts(), before, 'refused before any login')
  } finally {
    await srv.close()
    await other.close()
  }
})

test('E2E OpenSSH (#16): KnownHostsCommand sees the alias\'s host and port, not the address it is reached at', async () => {
  const srv = await startServer('any')
  try {
    await withEnv({}, async (home) => {
      const pins = join(home, 'pins')
      const log = join(home, 'pins.log')
      await writeFile(pins, `#!/bin/sh\necho "$*" >> '${log}'\necho '${srv.hostKeyLine('[deploy.invalid]:2222')}'\n`)
      await chmod(pins, 0o755)
      const kh = join(home, 'kh')
      await writeFile(kh, '')
      const extra = [`KnownHostsCommand ${pins} %h %p %k %n %%h`]
      assert.equal((await connectWithRealSsh(home, srv.port, realSshConfig(kh, extra))).mode, 'openssh-sftp')
      const seen = new Set((await readFile(log, 'utf8')).trim().split('\n'))
      assert.deepEqual([...seen], ['deploy.invalid 2222 deploy-real deploy-real %h'])
    })
  } finally {
    await srv.close()
  }
})
