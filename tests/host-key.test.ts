import { execFileSync } from 'node:child_process'
import { createHmac, generateKeyPairSync, randomBytes } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { Server as Ssh2ServerType, utils as Ssh2Utils } from 'ssh2'
import '../src/protocol.ts'
import {
  appendKnownHost,
  checkHostKey,
  firstRevocation,
  hashKnownHostName,
  hostKeyDecision,
  hostMatches,
  knownHostsName,
  knownKeyTypes,
  orderHostKeyAlgorithms,
  parseKnownHosts,
  prepareHostKeyCheck
} from '../src/worker/known-hosts.ts'
import * as workerMod from '../dist/worker.mjs'
import { installFakeSsh } from './fake-ssh.ts'

const require = createRequire(import.meta.url)
const { Server: Ssh2Server, utils } = require('ssh2') as { Server: typeof Ssh2ServerType; utils: typeof Ssh2Utils }

function newRsaKey(): { privatePem: string; publicBlob: Buffer } {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' }
  })
  const parsed = utils.parseKey(privateKey)
  if (parsed instanceof Error) throw parsed
  return { privatePem: privateKey, publicBlob: parsed.getPublicSSH() }
}

function fakeBlob(type: string, payload: string): Buffer {
  const t = Buffer.from(type)
  const p = Buffer.from(payload)
  const len = Buffer.alloc(4)
  len.writeUInt32BE(t.length)
  const plen = Buffer.alloc(4)
  plen.writeUInt32BE(p.length)
  return Buffer.concat([len, t, plen, p])
}

function hashedWithSalt(name: string, salt: Buffer): string {
  const hash = createHmac('sha1', salt).update(name).digest()
  return `|1|${salt.toString('base64')}|${hash.toString('base64')}`
}

function hashedHost(name: string): string {
  return hashedWithSalt(name, randomBytes(20))
}

const ED_A = fakeBlob('ssh-ed25519', 'key-a')
const ED_B = fakeBlob('ssh-ed25519', 'key-b')
const RSA_A = fakeBlob('ssh-rsa', 'rsa-a')
const line = (hosts: string, blob: Buffer, marker = ''): string =>
  `${marker ? `${marker} ` : ''}${hosts} ${blob.subarray(4, 4 + blob.readUInt32BE(0)).toString()} ${blob.toString('base64')}`

// ---------------------------------------------------------------- known_hosts matcher (unit)

test('knownHostsName uses [host]:port only for non-default ports', () => {
  assert.equal(knownHostsName('Example.COM', 22), 'example.com')
  assert.equal(knownHostsName('10.0.0.5', 2222), '[10.0.0.5]:2222')
})

test('hostMatches handles plain names, comma lists, wildcards, negation and hashed entries', () => {
  assert.ok(hostMatches('example.com', 'example.com'))
  assert.ok(hostMatches('example.com', 'other.org,EXAMPLE.com,10.0.0.1'))
  assert.ok(!hostMatches('example.com', 'other.org'))
  assert.ok(hostMatches('[10.0.0.5]:2222', '[10.0.0.5]:2222'))
  assert.ok(!hostMatches('10.0.0.5', '[10.0.0.5]:2222'), 'port 22 lookup must not match a [host]:port entry')
  assert.ok(!hostMatches('[10.0.0.5]:2222', '10.0.0.5'), 'non-22 lookup must not match a bare host entry')
  assert.ok(hostMatches('web1.example.com', '*.example.com'))
  assert.ok(hostMatches('web1.example.com', 'web?.example.com'))
  assert.ok(!hostMatches('web1.example.com', '*.example.com,!web1.example.com'))
  assert.ok(!hostMatches('webXexample.com', 'web1.example.com'), 'dots are literal')
  assert.ok(hostMatches('[10.0.0.5]:2222', hashedHost('[10.0.0.5]:2222')))
  assert.ok(!hostMatches('[10.0.0.5]:2223', hashedHost('[10.0.0.5]:2222')))
  assert.ok(!hostMatches('example.com', '|1|bad|entry'))
  // Our own hashed names match like OpenSSH's (fresh salt each time).
  const hashed = hashKnownHostName('[10.0.0.5]:2222')
  assert.ok(hostMatches('[10.0.0.5]:2222', hashed))
  assert.notEqual(hashed, hashKnownHostName('[10.0.0.5]:2222'))
  assert.equal(hashKnownHostName('example.com', Buffer.alloc(20, 1)), hashedWithSalt('example.com', Buffer.alloc(20, 1)))
})

test('checkHostKey: plain, hashed and port entries match; differing key is "changed"; unknown host is "unknown"', () => {
  const entries = parseKnownHosts(
    [
      '# comment',
      '',
      line('example.com,192.0.2.1', ED_A),
      line(hashedHost('hashed.example'), ED_A),
      line('[192.0.2.9]:2222', ED_A),
      'garbage-line'
    ].join('\n')
  )
  assert.deepEqual(checkHostKey(entries, 'example.com', ED_A), { status: 'match', line: 3 })
  assert.deepEqual(checkHostKey(entries, '192.0.2.1', ED_A), { status: 'match', line: 3 })
  assert.deepEqual(checkHostKey(entries, 'hashed.example', ED_A), { status: 'match', line: 4 })
  assert.deepEqual(checkHostKey(entries, '[192.0.2.9]:2222', ED_A), { status: 'match', line: 5 })
  assert.deepEqual(checkHostKey(entries, 'example.com', ED_B), { status: 'changed', line: 3 })
  assert.deepEqual(checkHostKey(entries, 'hashed.example', ED_B), { status: 'changed', line: 4 })
  assert.deepEqual(checkHostKey(entries, '192.0.2.9', ED_A), { status: 'unknown' })
  assert.deepEqual(checkHostKey(entries, 'new.example', ED_A), { status: 'unknown' })
})

test('checkHostKey: any recorded key of a host matches; a known host presenting an unrecorded type is refused', () => {
  const entries = parseKnownHosts([line('multi.example', ED_A), line('multi.example', RSA_A)].join('\n'))
  assert.deepEqual(checkHostKey(entries, 'multi.example', ED_A), { status: 'match', line: 1 })
  assert.deepEqual(checkHostKey(entries, 'multi.example', RSA_A), { status: 'match', line: 2 })
  const edOnly = parseKnownHosts(line('ed.example', ED_A))
  assert.equal(checkHostKey(edOnly, 'ed.example', RSA_A).status, 'changed')
})

test('checkHostKey: @revoked rejects the key, @cert-authority lines are ignored', () => {
  const entries = parseKnownHosts(
    [line('*', ED_B, '@revoked'), line('*.example.com', ED_A, '@cert-authority'), line('a.example.com', ED_B)].join('\n')
  )
  assert.deepEqual(checkHostKey(entries, 'a.example.com', ED_B), { status: 'revoked', line: 1 })
  // The CA line does not make b.example.com "known".
  assert.deepEqual(checkHostKey(entries, 'b.example.com', ED_A), { status: 'unknown' })
  // A revoked line does not make a host "known" either.
  assert.deepEqual(checkHostKey(entries, 'c.example.com', ED_A), { status: 'unknown' })
})

test('known key types are offered first so the server presents its recorded key', () => {
  const entries = parseKnownHosts([line('h', RSA_A), line('h', ED_A), line('other', ED_B)].join('\n'))
  assert.deepEqual(knownKeyTypes(entries, 'h'), ['ssh-rsa', 'ssh-ed25519'])
  const available = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa']
  assert.deepEqual(orderHostKeyAlgorithms(['ssh-rsa'], available), [
    'rsa-sha2-512',
    'rsa-sha2-256',
    'ssh-rsa',
    'ssh-ed25519',
    'ecdsa-sha2-nistp256'
  ])
  assert.deepEqual(orderHostKeyAlgorithms([], available), available)
  assert.deepEqual(orderHostKeyAlgorithms(['sk-ssh-ed25519@openssh.com'], available), available)
})

test('unknown host is recorded in known_hosts (0700 dir, 0600 file) and matches afterwards; mismatch is not recorded', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sftp-commander-kh-'))
  try {
    const path = join(home, '.ssh', 'known_hosts')
    const check = await prepareHostKeyCheck('192.0.2.7', 2200, ['ssh-ed25519'], path)
    assert.equal(check.verify(ED_A).status, 'unknown')
    await assert.rejects(() => stat(path), /ENOENT/) // checking alone writes nothing
    await check.record(ED_A)
    assert.equal(await readFile(path, 'utf8'), `[192.0.2.7]:2200 ssh-ed25519 ${ED_A.toString('base64')}\n`)
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.equal((await stat(join(home, '.ssh'))).mode & 0o777, 0o700)

    const again = await prepareHostKeyCheck('192.0.2.7', 2200, ['ssh-ed25519'], path)
    assert.equal(again.verify(ED_A).status, 'match')
    assert.equal(again.verify(ED_B).status, 'changed')
    assert.equal((await readFile(path, 'utf8')).split('\n').filter(Boolean).length, 1)

    // Appending to a file without a trailing newline keeps lines separate.
    await writeFile(path, line('x.example', ED_B))
    await appendKnownHost(path, 'y.example', ED_A)
    assert.deepEqual(parseKnownHosts(await readFile(path, 'utf8')).map((e) => e.hosts), ['x.example', 'y.example'])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- end to end (real ssh2 server)

type AuthMode = 'password' | 'keyboard' | 'any'

async function startServer(mode: AuthMode): Promise<{
  port: number
  password: string
  hostKey: Buffer
  connections: () => number
  authAttempts: () => number
  keyboardAnswers: string[][]
  close: () => Promise<void>
}> {
  const key = newRsaKey()
  const password = 'host-key-test-pass'
  let connections = 0
  let authAttempts = 0
  const keyboardAnswers: string[][] = []
  const clients = new Set<{ end: () => void }>()
  const server = new Ssh2Server({ hostKeys: [key.privatePem] }, (client) => {
    connections++
    clients.add(client)
    client.on('close', () => clients.delete(client))
    client.on('authentication', (ctx) => {
      authAttempts++
      if (mode === 'any') return ctx.accept()
      if (mode === 'password') {
        if (ctx.method === 'password' && ctx.password === password) return ctx.accept()
        return ctx.reject(['password'])
      }
      if (ctx.method !== 'keyboard-interactive') return ctx.reject(['keyboard-interactive'])
      ctx.prompt(
        [
          { prompt: 'Password: ', echo: false },
          { prompt: 'Verification code: ', echo: false }
        ],
        (answers) => {
          keyboardAnswers.push(answers)
          if (answers[0] === password) ctx.accept()
          else ctx.reject(['keyboard-interactive'])
        }
      )
    })
    client.on('ready', () => {
      client.on('session', (accept) => {
        accept().on('sftp', (acceptSftp) => {
          const sftp = acceptSftp()
          const dirAttrs = { mode: 0o040755, size: 0, uid: 0, gid: 0, atime: 0, mtime: 0 }
          let listed = false
          sftp.on('REALPATH', (reqId) => sftp.name(reqId, [{ filename: '/root', longname: '/root', attrs: dirAttrs }]))
          sftp.on('STAT', (reqId) => sftp.attrs(reqId, dirAttrs))
          sftp.on('LSTAT', (reqId) => sftp.attrs(reqId, dirAttrs))
          sftp.on('OPENDIR', (reqId) => {
            listed = false
            sftp.handle(reqId, Buffer.from('d1'))
          })
          sftp.on('READDIR', (reqId) => {
            if (listed) return sftp.status(reqId, 1 /* EOF */)
            listed = true
            sftp.name(reqId, [{ filename: 'a.txt', longname: 'a.txt', attrs: { ...dirAttrs, mode: 0o100644, size: 1 } }])
          })
          sftp.on('CLOSE', (reqId) => sftp.status(reqId, 0 /* OK */))
        })
      })
    })
    client.on('error', () => undefined)
  })
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()))
  return {
    port: (server.address() as { port: number }).port,
    password,
    hostKey: key.publicBlob,
    connections: () => connections,
    authAttempts: () => authAttempts,
    keyboardAnswers,
    close: () =>
      new Promise<void>((res) => {
        for (const c of clients) c.end()
        server.close(() => res())
      })
  }
}

// A fake `ssh` without configuration first on PATH: the plugin asks `ssh -G` for host key settings,
// and the real one would read the real ~/.ssh/config.
const fakeSsh = await installFakeSsh()
after(() => fakeSsh.cleanup())

/** Runs `fn` with HOME (and so ~/.ssh/known_hosts) pointing at a fresh temp dir; the real ~/.ssh is never touched. */
async function withTempHome(fn: (home: string) => Promise<void>, extraEnv: Record<string, string | undefined> = {}): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'sftp-commander-hk-home-'))
  const env = { HOME: home, SSH_AUTH_SOCK: undefined, ...fakeSsh.env, ...extraEnv }
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    await fn(home)
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await rm(home, { recursive: true, force: true })
  }
}

async function mount() {
  return mountWorker(workerMod, {
    host: mockHost({ results: { 'statusBar.update': { ok: true }, 'notifications.show': { delivered: true } } })
  })
}

type Worker = Awaited<ReturnType<typeof mount>>

/** Mounts the worker and always deactivates it, so a failed assertion cannot leave a connection open. */
async function withWorker(fn: (worker: Worker) => Promise<void>): Promise<void> {
  const worker = await mount()
  try {
    await fn(worker)
  } finally {
    await worker.request('connection.disconnect', {}).catch(() => undefined)
    await worker.deactivate()
  }
}

async function savePasswordHost(worker: Worker, port: number, password: string) {
  const saved = await worker.request('hosts.save', {
    name: 'Host Key Test',
    hostname: '127.0.0.1',
    port,
    username: 'tester',
    authMethod: 'password',
    password,
    defaultRemotePath: '/root'
  })
  return saved.host.id
}

test('E2E: ssh2 path refuses a host whose key differs from known_hosts, before sending the password', async () => {
  const srv = await startServer('password')
  try {
    await withTempHome(async (home) => {
      const name = `[127.0.0.1]:${srv.port}`
      await mkdir(join(home, '.ssh'), { mode: 0o700 })
      await writeFile(join(home, '.ssh', 'known_hosts'), `${line(name, newRsaKey().publicBlob)}\n`, { mode: 0o600 })

      await withWorker(async (worker) => {
        const hostId = await savePasswordHost(worker, srv.port, srv.password)
        await assert.rejects(
          () => worker.request('connection.connect', { hostId }),
          (err: unknown) =>
            err instanceof Error &&
            err.message.includes(name) &&
            /changed/i.test(err.message) &&
            /man-in-the-middle/i.test(err.message)
        )
        assert.equal(srv.authAttempts(), 0, 'no credentials may reach a host with a changed key')
      })
    })
  } finally {
    await srv.close()
  }
})

test('E2E: ssh2 path refuses a host key marked @revoked', async () => {
  const srv = await startServer('password')
  try {
    await withTempHome(async (home) => {
      await mkdir(join(home, '.ssh'), { mode: 0o700 })
      await writeFile(join(home, '.ssh', 'known_hosts'), `${line('*', srv.hostKey, '@revoked')}\n`)
      await withWorker(async (worker) => {
        const hostId = await savePasswordHost(worker, srv.port, srv.password)
        await assert.rejects(() => worker.request('connection.connect', { hostId }), /revoked/i)
        assert.equal(srv.authAttempts(), 0)
      })
    })
  } finally {
    await srv.close()
  }
})

test('E2E: ssh2 path records an unknown host in known_hosts and accepts its recorded key afterwards', async () => {
  const srv = await startServer('password')
  try {
    await withTempHome(async (home) => {
      await withWorker(async (worker) => {
        const hostId = await savePasswordHost(worker, srv.port, srv.password)
        const first = await worker.request('connection.connect', { hostId })
        assert.equal(first.connection.transportMode, 'ssh2-sftp')

        const khPath = join(home, '.ssh', 'known_hosts')
        const expected = `[127.0.0.1]:${srv.port} ssh-rsa ${srv.hostKey.toString('base64')}\n`
        assert.equal(await readFile(khPath, 'utf8'), expected)
        assert.equal((await stat(khPath)).mode & 0o777, 0o600)

        const second = await worker.request('connection.connect', { hostId, forceReconnect: true })
        assert.equal(second.connection.connected, true)
        assert.equal(await readFile(khPath, 'utf8'), expected, 'a matching key is not appended again')
      })
    })
  } finally {
    await srv.close()
  }
})

test('E2E: keyboard-interactive sends the password only to the password prompt', async () => {
  const srv = await startServer('keyboard')
  try {
    await withTempHome(async () => {
      await withWorker(async (worker) => {
        const hostId = await savePasswordHost(worker, srv.port, srv.password)
        const res = await worker.request('connection.connect', { hostId })
        assert.equal(res.connection.connected, true)
        assert.deepEqual(srv.keyboardAnswers, [[srv.password, '']])
      })
    })
  } finally {
    await srv.close()
  }
})

test('E2E: when OpenSSH rejects the host key, the plugin does not fall back to an ssh2 connection', async () => {
  const srv = await startServer('any')
  const binDir = await mkdtemp(join(tmpdir(), 'sftp-commander-hk-bin-'))
  try {
    // Stand-in for `ssh` that fails exactly like OpenSSH on a changed host key.
    const fakeSsh = join(binDir, 'ssh')
    await writeFile(
      fakeSsh,
      [
        '#!/bin/sh',
        "cat >&2 <<'EOF'",
        '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
        '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @',
        '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
        'IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!',
        'Host key verification failed.',
        'EOF',
        'exit 255',
        ''
      ].join('\n')
    )
    await chmod(fakeSsh, 0o755)
    await withTempHome(
      async () => {
        await withWorker(async (worker) => {
          const saved = await worker.request('hosts.save', {
            name: 'OpenSSH Host',
            hostname: '127.0.0.1',
            port: srv.port,
            username: 'tester',
            authMethod: 'openssh',
            defaultRemotePath: '/root'
          })
          await assert.rejects(
            () => worker.request('connection.connect', { hostId: saved.host.id }),
            (err: unknown) => err instanceof Error && /changed/i.test(err.message) && /man-in-the-middle/i.test(err.message)
          )
          assert.equal(srv.connections(), 0, 'no ssh2 fallback connection may be attempted')
        })
      },
      { PATH: `${binDir}:${process.env.PATH ?? ''}` }
    )
  } finally {
    await srv.close()
    await rm(binDir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- UserKnownHostsFile none, HostKeyAlias (unit)

test('UserKnownHostsFile none: keys are checked against the global files only, and nothing is recorded anywhere', async () => {
  await withTempHome(async (home) => {
    const global = join(home, 'etc', 'ssh_known_hosts')
    await mkdir(join(home, 'etc'))
    const pinned = `${line('[192.0.2.8]:2200', ED_A)}\n`
    await writeFile(global, pinned)
    const check = await prepareHostKeyCheck('192.0.2.8', 2200, ['ssh-ed25519'], { user: [], global: [global] })
    assert.equal(check.path, null, 'no file to record new keys in')
    assert.equal(check.verify(ED_A).status, 'match', 'the global file is consulted')
    assert.equal(check.verify(ED_B).status, 'changed', 'another key than the pinned one is "changed", not "unknown"')
    const other = await prepareHostKeyCheck('192.0.2.9', 22, ['ssh-ed25519'], { user: [], global: [global] })
    assert.equal(other.verify(ED_B).status, 'unknown')
    await other.record(ED_B)
    assert.equal(await readFile(global, 'utf8'), pinned, 'the global file is never written')
    await assert.rejects(() => stat(join(home, '.ssh')), /ENOENT/) // the default user file is not used

    // With user files, the user files come first and new keys go to the first of them.
    const user = join(home, 'kh', 'user_known_hosts')
    const both = await prepareHostKeyCheck('192.0.2.8', 2200, ['ssh-ed25519'], { user: [user], global: [global] })
    assert.equal(both.path, user)
    assert.equal(both.verify(ED_A).status, 'match')
  })
})

test('HostKeyAlias replaces host and port when keys are looked up and recorded, like OpenSSH', async () => {
  await withTempHome(async (home) => {
    const user = join(home, 'kh', 'known_hosts')
    await mkdir(join(home, 'kh'))
    await writeFile(user, `${line('pinned.alias', ED_A)}\n`)
    const files = { user: [user], global: [] }
    assert.equal(knownHostsName('192.0.2.10', 2200, 'Pinned.Alias'), 'pinned.alias', 'no port suffix, lower case')
    const aliased = await prepareHostKeyCheck('192.0.2.10', 2200, ['ssh-ed25519'], files, { hostKeyAlias: 'pinned.alias' })
    assert.equal(aliased.name, 'pinned.alias')
    assert.equal(aliased.verify(ED_A).status, 'match')
    assert.equal(aliased.verify(ED_B).status, 'changed')
    const plain = await prepareHostKeyCheck('192.0.2.10', 2200, ['ssh-ed25519'], files)
    assert.equal(plain.verify(ED_A).status, 'unknown', 'without the alias the host is looked up as [host]:port')

    const fresh = await prepareHostKeyCheck('192.0.2.11', 2200, ['ssh-ed25519'], files, { hostKeyAlias: 'new.alias' })
    await fresh.record(ED_B)
    assert.deepEqual(
      parseKnownHosts(await readFile(user, 'utf8')).map((e) => e.hosts),
      ['pinned.alias', 'new.alias'],
      'a new key is recorded under the alias'
    )
  })
})

// ---------------------------------------------------------------- non-default port: retry without the port (unit)

// OpenSSH sshconnect.c check_host_key, case HOST_NEW: for a non-default port without HostKeyAlias it
// checks the key again under the plain host name (read-only, quiet) before treating the host as new.
test('non-default port: a key listed only under the plain host is accepted without recording, like OpenSSH', async () => {
  await withTempHome(async (home) => {
    const user = join(home, 'kh', 'known_hosts')
    const global = join(home, 'kh', 'ssh_known_hosts')
    await mkdir(join(home, 'kh'))
    const userText = `${line('plain.example', ED_A)}\n${line(hashedHost('hashed.example'), ED_A)}\n`
    await writeFile(user, userText)
    await writeFile(global, `${line('global.example', ED_A)}\n`)
    const files = { user: [user], global: [global] }

    const check = await prepareHostKeyCheck('Plain.Example', 2222, ['ssh-ed25519'], files)
    assert.equal(check.name, '[plain.example]:2222', 'the port-decorated name stays the lookup and record name')
    const verdict = check.verify(ED_A)
    assert.equal(verdict.status, 'match', 'found under the plain name')
    assert.deepEqual(hostKeyDecision(verdict, 'yes', true), { accept: true, record: false }, 'accepted under yes')
    assert.deepEqual(hostKeyDecision(verdict, 'accept-new', false), { accept: true, record: false }, 'nothing recorded')
    assert.equal((await prepareHostKeyCheck('hashed.example', 2222, ['ssh-ed25519'], files)).verify(ED_A).status, 'match')
    assert.equal((await prepareHostKeyCheck('global.example', 2222, ['ssh-ed25519'], files)).verify(ED_A).status, 'match')

    // UserKnownHostsFile none: OpenSSH retries before the read-only check refuses a new host.
    const readOnly = await prepareHostKeyCheck('global.example', 2222, ['ssh-ed25519'], { user: [], global: [global] })
    assert.deepEqual(hostKeyDecision(readOnly.verify(ED_A), 'yes', false, false), { accept: true, record: false })

    // Another key under the plain name does not count as changed for [host]:port (ROQUIET fails quietly).
    const other = check.verify(ED_B)
    assert.equal(other.status, 'unknown')
    assert.deepEqual(hostKeyDecision(other, 'yes', false), { accept: false, reason: 'unknown' })
    assert.deepEqual(hostKeyDecision(other, 'accept-new', false), { accept: true, record: true })
    await check.record(ED_B)
    assert.equal(await readFile(user, 'utf8'), `${userText}${line('[plain.example]:2222', ED_B)}\n`, 'recorded as [host]:port')

    // An entry for [host]:port decides alone; the plain name is not consulted.
    const pinned = await prepareHostKeyCheck('plain.example', 2222, ['ssh-ed25519'], files)
    assert.equal(pinned.verify(ED_A).status, 'changed', 'a [host]:port entry with another key is not overridden')
    assert.equal(pinned.verify(ED_B).status, 'match')

    // No retry with HostKeyAlias, and none for the default port.
    const aliased = await prepareHostKeyCheck('plain.example', 2222, ['ssh-ed25519'], files, { hostKeyAlias: 'alias.example' })
    assert.equal(aliased.verify(ED_A).status, 'unknown', 'HostKeyAlias disables the retry without the port')
    await writeFile(user, `${line('[port.example]:2222', ED_A)}\n`)
    const defaultPort = await prepareHostKeyCheck('port.example', 22, ['ssh-ed25519'], files)
    assert.equal(defaultPort.verify(ED_A).status, 'unknown', 'port 22 never looks at [host]:port entries')
  })
})

test('non-default port: a key @revoked under the plain host passes only under StrictHostKeyChecking no, like OpenSSH', async () => {
  await withTempHome(async (home) => {
    const user = join(home, 'kh', 'known_hosts')
    await mkdir(join(home, 'kh'))
    await writeFile(user, `${line('revoked.example', ED_A, '@revoked')}\n`)
    const check = await prepareHostKeyCheck('revoked.example', 2222, ['ssh-ed25519'], { user: [user], global: [] })
    const verdict = check.verify(ED_A)
    assert.equal(verdict.status, 'unknown', '[host]:port itself is not listed')
    // `no`: the retry continues "unsafe" and returns success, so nothing is recorded and password
    // authentication is disabled.
    assert.deepEqual(hostKeyDecision(verdict, 'no', false), { accept: true, record: false })
    assert.deepEqual(hostKeyDecision(verdict, 'no', true), { accept: false, reason: 'revoked' })
    // `yes` / `accept-new`: the retry fails, and the host is handled as new under [host]:port; where
    // that refuses it, the revocation is the reason.
    assert.deepEqual(hostKeyDecision(verdict, 'yes', false), { accept: false, reason: 'revoked' })
    assert.deepEqual(hostKeyDecision(verdict, 'accept-new', false, false), { accept: false, reason: 'revoked' })
    assert.deepEqual(hostKeyDecision(verdict, 'accept-new', false), { accept: true, record: true })
    assert.equal(check.verify(ED_B).status, 'unknown', 'another key is not affected by the revocation')
    assert.deepEqual(hostKeyDecision(check.verify(ED_B), 'no', false), { accept: true, record: true })
  })
})

// ---------------------------------------------------------------- CheckHostIP (#8, unit)

// OpenSSH sshconnect.c check_host_key with CheckHostIP yes: the key is also looked up under the
// peer's IP address (`[ip]:port` for another port); see src/worker/known-hosts.ts for the lines.
test('CheckHostIP (#8): a matching host whose IP lists another key is refused unless StrictHostKeyChecking is no', async () => {
  await withTempHome(async (home) => {
    const user = join(home, 'kh', 'known_hosts')
    await mkdir(join(home, 'kh'))
    await writeFile(user, `${line('host.example', ED_A)}\n${line('192.0.2.20', ED_B)}\n`)
    const files = { user: [user], global: [] }
    const check = await prepareHostKeyCheck('host.example', 22, ['ssh-ed25519'], files, { checkHostIp: true })
    const verdict = check.verify(ED_A, '192.0.2.20')
    assert.equal(verdict.status, 'match')
    assert.deepEqual(verdict.ip, { name: '192.0.2.20', status: 'changed' })
    assert.deepEqual(hostKeyDecision(verdict, 'yes', false), { accept: false, reason: 'ipChanged' })
    assert.deepEqual(hostKeyDecision(verdict, 'accept-new', false), { accept: false, reason: 'ipChanged' })
    assert.deepEqual(hostKeyDecision(verdict, 'no', true), { accept: true, record: false }, '`no` only warns, password stays allowed')

    // Without CheckHostIP (OpenSSH's default) the IP is not looked at.
    const off = await prepareHostKeyCheck('host.example', 22, ['ssh-ed25519'], files)
    assert.deepEqual(hostKeyDecision(off.verify(ED_A, '192.0.2.20'), 'yes', false), { accept: true, record: false })
    // Turned off for a loopback peer, and when the host name is the IP itself.
    assert.equal(check.verify(ED_A, '127.0.0.1').ip, undefined)
    assert.equal(check.verify(ED_A, '::1').ip, undefined)
    const literal = await prepareHostKeyCheck('192.0.2.20', 22, ['ssh-ed25519'], files, { checkHostIp: true })
    assert.equal(literal.verify(ED_B, '192.0.2.20').ip, undefined)
  })
})

test('CheckHostIP (#8): a new host is recorded as host,ip (hashed: one line each), a known host gains its IP', async () => {
  const { writeKnownHosts } = await import('../src/worker/known-hosts.ts')
  await withTempHome(async (home) => {
    const user = join(home, 'kh', 'known_hosts')
    await mkdir(join(home, 'kh'))
    await writeFile(user, '')
    const files = { user: [user], global: [] }
    const fresh = await prepareHostKeyCheck('new.example', 2222, ['ssh-ed25519'], files, { checkHostIp: true })
    const verdict = fresh.verify(ED_A, '192.0.2.21')
    assert.deepEqual(verdict.ip, { name: '[192.0.2.21]:2222', status: 'unknown' }, 'the IP name carries the port')
    const decision = hostKeyDecision(verdict, 'accept-new', false)
    assert.deepEqual(decision, { accept: true, record: true, recordIp: true })
    assert.deepEqual(hostKeyDecision(verdict, 'yes', false), { accept: false, reason: 'unknown' })
    await writeKnownHosts(fresh.plannedWrites(true, verdict.ip?.name), ED_A)
    assert.equal(await readFile(user, 'utf8'), `${line('[new.example]:2222,[192.0.2.21]:2222', ED_A)}\n`)

    const hashed = await prepareHostKeyCheck('hashed.example', 22, ['ssh-ed25519'], files, { checkHostIp: true, hashNames: true })
    const hv = hashed.verify(ED_A, '192.0.2.22')
    await writeKnownHosts(hashed.plannedWrites(true, hv.ip?.name), ED_A)
    const entries = parseKnownHosts(await readFile(user, 'utf8')).slice(1)
    assert.equal(entries.length, 2, 'host and IP hashed separately')
    assert.ok(hostMatches('hashed.example', entries[0].hosts) && hostMatches('192.0.2.22', entries[1].hosts))

    // Known host, IP not listed: the IP is added, even under yes.
    const known = await prepareHostKeyCheck('hashed.example', 22, ['ssh-ed25519'], files, { checkHostIp: true })
    const kv = known.verify(ED_A, '192.0.2.23')
    assert.deepEqual(hostKeyDecision(kv, 'yes', false), { accept: true, record: false, recordIp: true })
    assert.deepEqual(hostKeyDecision(kv, 'yes', false, false), { accept: true, record: false }, 'read-only: nothing is added')
    await writeKnownHosts(known.plannedWrites(false, kv.ip?.name), ED_A)
    assert.equal(parseKnownHosts(await readFile(user, 'utf8')).at(-1)?.hosts, '192.0.2.23')
  })
})

test('CheckHostIP (#8): the port-less retry fails on a plain IP listed with another key unless StrictHostKeyChecking is no', async () => {
  await withTempHome(async (home) => {
    const user = join(home, 'kh', 'known_hosts')
    await mkdir(join(home, 'kh'))
    await writeFile(user, `${line('retry.example', ED_A)}\n${line('192.0.2.24', ED_B)}\n`)
    const files = { user: [user], global: [] }
    const check = await prepareHostKeyCheck('retry.example', 2222, ['ssh-ed25519'], files, { checkHostIp: true })
    const verdict = check.verify(ED_A, '192.0.2.24')
    assert.equal(verdict.status, 'unknown', 'the plain host matches, but the retry fails on the IP')
    assert.deepEqual(hostKeyDecision(verdict, 'yes', false), { accept: false, reason: 'ipChanged' })
    assert.deepEqual(hostKeyDecision(verdict, 'accept-new', false), { accept: true, record: true, recordIp: true })
    assert.deepEqual(hostKeyDecision(verdict, 'no', true), { accept: true, record: false })

    // Without the conflicting IP the retry succeeds and nothing is recorded, not even the IP.
    await writeFile(user, `${line('retry.example', ED_A)}\n`)
    const clean = await prepareHostKeyCheck('retry.example', 2222, ['ssh-ed25519'], files, { checkHostIp: true })
    const cv = clean.verify(ED_A, '192.0.2.24')
    assert.equal(cv.status, 'match')
    assert.deepEqual(hostKeyDecision(cv, 'yes', false), { accept: true, record: false })
  })
})

test('E2E ssh2: CheckHostIP checks and records the address of the socket the connection runs on (#16)', async () => {
  // CheckHostIP is off for a loopback peer, and tests listen on nothing else: only the address the
  // client's socket reports is replaced; everything from there on is the production path.
  // `remoteAddress` itself cannot be redefined; it reads this method.
  type Peer = { address?: string; port?: number }
  const proto = Socket.prototype as unknown as { _getpeername: (this: Socket) => Peer }
  const real = proto._getpeername
  assert.equal(typeof real, 'function')
  const srv = await startServer('password')
  proto._getpeername = function () {
    const peer = real.call(this)
    return peer.port === srv.port ? { ...peer, address: '192.0.2.20' } : peer
  }
  try {
    await withTempHome(async (home) => {
      const kh = join(home, '.ssh', 'known_hosts')
      await mkdir(join(home, '.ssh'), { mode: 0o700 })
      const host = `[127.0.0.1]:${srv.port}`
      const ip = `[192.0.2.20]:${srv.port}`
      await fakeSsh.setConfig('default', ['user tester', 'stricthostkeychecking accept-new', 'checkhostip yes', `userknownhostsfile ${kh}`])
      await withWorker(async (worker) => {
        const hostId = await savePasswordHost(worker, srv.port, srv.password)
        const other = newRsaKey().publicBlob
        await writeFile(kh, `${line(host, srv.hostKey)}\n${line(ip, other)}\n`)
        await assert.rejects(
          () => worker.request('connection.connect', { hostId }),
          (err: unknown) => err instanceof Error && err.message.includes(ip)
        )
        // The port-less retry finds the host, but the plain address lists another key.
        await fakeSsh.setConfig('default', ['user tester', 'stricthostkeychecking true', 'checkhostip yes', `userknownhostsfile ${kh}`])
        await writeFile(kh, `${line('127.0.0.1', srv.hostKey)}\n${line('192.0.2.20', other)}\n`)
        await assert.rejects(
          () => worker.request('connection.connect', { hostId }),
          (err: unknown) => err instanceof Error && err.message.includes('192.0.2.20') && !err.message.includes(ip)
        )
        assert.equal(srv.authAttempts(), 0, 'no password for a refused host')

        await fakeSsh.setConfig('default', ['user tester', 'stricthostkeychecking accept-new', 'checkhostip yes', `userknownhostsfile ${kh}`])
        await writeFile(kh, '')
        await worker.request('connection.connect', { hostId })
        assert.equal(await readFile(kh, 'utf8'), `${line(`${host},${ip}`, srv.hostKey)}\n`)
      })
    })
  } finally {
    proto._getpeername = real
    await fakeSsh.clearConfig('default')
    await srv.close()
  }
})

test('RevokedHostKeys: a key list and a binary revocation list forbid their keys, an unreadable file every key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-commander-revoked-'))
  try {
    const [bad, good] = [newRsaKey().publicBlob, newRsaKey().publicBlob]
    const pub = (blob: Buffer) => `ssh-rsa ${blob.toString('base64')} comment\n`
    const list = join(dir, 'revoked keys')
    await writeFile(list, `# keys\n\n${pub(bad)}`)
    await writeFile(join(dir, 'bad.pub'), pub(bad))
    const krl = join(dir, 'revoked.krl')
    execFileSync('ssh-keygen', ['-k', '-f', krl, join(dir, 'bad.pub')], { stdio: 'ignore' })
    for (const file of [list, krl]) {
      assert.deepEqual(await firstRevocation([file], bad), { file, revoked: true })
      assert.equal(await firstRevocation([file], good), null)
    }
    const missing = join(dir, 'missing')
    assert.deepEqual(await firstRevocation([list, missing], good), { file: missing, revoked: false })
    assert.equal(await firstRevocation([], bad), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('E2E: ssh2 path refuses a key pinned in known_hosts but listed in RevokedHostKeys, before sending the password', async () => {
  const srv = await startServer('password')
  try {
    await withTempHome(async (home) => {
      const hosts = join(home, 'known_hosts')
      const revoked = join(home, 'revoked')
      await writeFile(hosts, `${line(`[127.0.0.1]:${srv.port}`, srv.hostKey)}\n`)
      await writeFile(revoked, `ssh-rsa ${srv.hostKey.toString('base64')}\n`)
      const config = ['user tester', 'stricthostkeychecking true', `userknownhostsfile ${hosts}`]
      await withWorker(async (worker) => {
        const hostId = await savePasswordHost(worker, srv.port, srv.password)
        await fakeSsh.setConfig('default', [...config, `revokedhostkeys ${revoked}`])
        await assert.rejects(worker.request('connection.connect', { hostId }), /revoked/)
        assert.equal(srv.authAttempts(), 0)
        await writeFile(revoked, '')
        await worker.request('connection.connect', { hostId })
        assert.ok(srv.authAttempts() > 0)
      })
    })
  } finally {
    await fakeSsh.clearConfig('default')
    await srv.close()
  }
})
