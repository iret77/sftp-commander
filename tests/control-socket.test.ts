import './helpers/isolated-home.ts'
import { execFile, spawn } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import '../src/protocol.ts'
import { publishSocket, resolveControlSocket, startControlServer } from '../src/worker/control-socket.ts'
import { newWorker, type Worker } from './helpers/worker.ts'

const CTL = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'sftp-commander-ctl.mjs')

// Every socket of this file lives in its own temp folder: never in the real runtime or config folder.
const root = await mkdtemp(join(tmpdir(), 'sftp-commander-ctl-'))
after(() => rm(root, { recursive: true, force: true }))
let socketCount = 0

/** A fresh socket path for the next worker, in a folder that does not exist yet. */
function useSocket(): string {
  const path = join(root, `s${++socketCount}`, 'control.sock')
  process.env.SFTP_COMMANDER_SOCKET = path
  return path
}

async function waitFor(
  check: () => Promise<boolean>,
  what: string,
  log?: () => readonly string[],
  timeoutMs = 5000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}${log ? `; logs: ${log().join(' | ')}` : ''}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

const isSocket = async (path: string) => (await lstat(path).catch(() => null))?.isSocket() === true

async function startedWorker(path: string): Promise<Worker> {
  const worker = await newWorker()
  await waitFor(
    async () => worker.logs.some((l) => l.includes('control socket')) && (await isSocket(path)),
    'the control socket',
    () => worker.logs
  )
  return worker
}

/** One request over the socket, as the CLI sends it. */
function call(path: string, line: string): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection(path)
    let buffered = ''
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(`${line}\n`))
    socket.on('data', (chunk: string) => {
      buffered += chunk
      const nl = buffered.indexOf('\n')
      if (nl < 0) return
      socket.destroy()
      resolvePromise(JSON.parse(buffered.slice(0, nl)))
    })
    socket.on('error', reject)
  })
}

const rpc = (path: string, method: string, params: unknown = {}) =>
  call(path, JSON.stringify({ id: 7, method, params }))

function ctl(
  args: string[],
  env: Record<string, string | undefined> = {}
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [CTL, ...args],
      { env: { ...process.env, ...env }, timeout: 30_000 },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0
        resolvePromise({ code, stdout, stderr })
      }
    )
  })
}

test('the socket lives in a private folder, answers hosts.list, panes.get and panes.navigate, and goes away on deactivate', async () => {
  const path = useSocket()
  const target = await mkdtemp(join(root, 'target-'))
  const worker = await startedWorker(path)
  try {
    assert.equal((await stat(dirname(path))).mode & 0o777, 0o700)
    assert.equal((await lstat(path)).mode & 0o777, 0o600)

    const hosts = await rpc(path, 'hosts.list')
    assert.equal(hosts.id, 7)
    assert.equal(hosts.ok, true)
    assert.ok(Array.isArray((hosts.result as { hosts: unknown[] }).hosts))

    const nav = await rpc(path, 'panes.navigate', { left: { host: 'local', path: target } })
    assert.equal(nav.ok, true)
    assert.equal((nav.result as { revision: number }).revision, 1)
    assert.ok(worker.posts.some((p) => p.event === 'panes.navigate'), 'open panels hear about it')

    const panes = await rpc(path, 'panes.get')
    assert.deepEqual((panes.result as { left: unknown }).left, {
      host: 'local',
      endpoint: { kind: 'local' },
      path: target,
      revision: 1
    })

    // Refusals come back as structured errors.
    const missing = await rpc(path, 'panes.navigate', { left: { host: 'local', path: join(target, 'missing') } })
    assert.equal(missing.ok, false)
    assert.equal((missing.error as { code: string }).code, 'not_found')
    assert.equal((missing.error as { pane: string }).pane, 'left')
    const unknown = await rpc(path, 'panes.navigate', { right: { host: 'nope', path: '/' } })
    assert.equal((unknown.error as { code: string }).code, 'unknown_host')
    assert.ok(Array.isArray((unknown.error as { knownHostIds: unknown }).knownHostIds))
    assert.equal(((await rpc(path, 'fs.delete')).error as { code: string }).code, 'unknown_method')
    assert.equal(((await call(path, 'not json')).error as { code: string }).code, 'invalid_request')
  } finally {
    await worker.deactivate()
  }
  assert.equal(await isSocket(path), false, 'deactivate removes the socket')
})

test('a socket left behind by a crashed worker is replaced', async () => {
  const path = useSocket()
  await mkdir(dirname(path), { mode: 0o700 })
  // A process that listens on the socket and is then killed leaves the socket file behind.
  const child = spawn(
    process.execPath,
    ['-e', `require('node:net').createServer().listen(${JSON.stringify(path)}, () => console.log('up'))`],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  )
  await new Promise<void>((r) => child.stdout!.once('data', () => r()))
  child.kill('SIGKILL')
  await new Promise<void>((r) => child.once('exit', () => r()))
  assert.equal(await isSocket(path), true, 'the dead listener left its socket')

  const worker = await startedWorker(path)
  try {
    const panes = await rpc(path, 'panes.get')
    assert.equal(panes.ok, true)
  } finally {
    await worker.deactivate()
  }
})

test('a live socket of another worker is never taken over, and a file that is no socket stays', async () => {
  const path = useSocket()
  await mkdir(dirname(path), { mode: 0o700 })
  const other = createServer((s) => {
    s.on('error', () => undefined)
    s.once('data', () => s.end('{"id":null,"ok":true,"result":"other"}\n'))
  })
  await new Promise<void>((r) => other.listen(path, () => r()))
  try {
    const worker = await newWorker()
    try {
      await waitFor(async () => worker.logs.some((l) => l.includes('control socket not started')), 'the refusal')
      assert.ok(worker.logs.some((l) => l.includes('already serves')))
      assert.equal((await rpc(path, 'panes.get')).result, 'other', 'the other listener still answers')
    } finally {
      await worker.deactivate()
    }
    assert.equal(await isSocket(path), true, 'deactivate leaves the other socket alone')
  } finally {
    await new Promise<void>((r) => other.close(() => r()))
  }

  const plain = useSocket()
  await mkdir(dirname(plain), { mode: 0o700 })
  await writeFile(plain, 'keep me')
  const worker = await newWorker()
  try {
    await waitFor(async () => worker.logs.some((l) => l.includes('control socket not started')), 'the refusal')
    assert.ok(worker.logs.some((l) => l.includes('is not a socket')))
    assert.equal((await lstat(plain)).isFile(), true)
  } finally {
    await worker.deactivate()
  }
})

test("only the plugin's own folder is made private; a folder the user chose keeps its permissions and is refused", async () => {
  const shared = async () => {
    const path = useSocket()
    await mkdir(dirname(path))
    await chmod(dirname(path), 0o755)
    return path
  }
  const own = await shared()
  const server = await startControlServer({ path: own, ownFolder: true }, {})
  await server.close()
  assert.equal((await stat(dirname(own))).mode & 0o777, 0o700)

  // The worker takes the path from $SFTP_COMMANDER_SOCKET
  const chosen = await shared()
  const worker = await newWorker()
  try {
    await waitFor(async () => worker.logs.some((l) => l.includes('control socket not started')), 'the refusal')
    assert.ok(worker.logs.some((l) => l.includes('must have mode 700')))
    assert.equal((await stat(dirname(chosen))).mode & 0o777, 0o755)
    assert.equal(await isSocket(chosen), false)
  } finally {
    await worker.deactivate()
  }
})

test('where sockets take no hard link, a file that appeared under the socket name is not replaced', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-commander-nolink-'))
  const server = createServer()
  try {
    const [own, path] = [join(dir, 'own'), join(dir, 'control.sock')]
    await new Promise<void>((r) => server.listen(own, r))
    const noLink = (appears: boolean) => async () => {
      if (appears) await writeFile(path, 'mine')
      throw Object.assign(new Error('not supported'), { code: 'EPERM' })
    }
    await assert.rejects(() => publishSocket(own, path, noLink(true)), /something else/)
    assert.equal(await readFile(path, 'utf8'), 'mine')
    await rm(path)
    await publishSocket(own, path, noLink(false))
    assert.ok((await lstat(path)).isSocket())
    assert.deepEqual(await readdir(dir), ['control.sock'])
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('workers that replace the same stale socket at once leave one that works, whichever of them ends', async () => {
  for (let round = 0; round < 5; round++) {
    const path = useSocket()
    await mkdir(dirname(path), { mode: 0o700 })
    // A socket file nobody listens on: its listener's own name for it is gone, so closing leaves it.
    const dead = createServer()
    await new Promise<void>((r) => dead.listen(`${path}0`, () => r()))
    await rename(`${path}0`, path)
    await new Promise<void>((r) => dead.close(() => r()))
    assert.equal(await isSocket(path), true)

    const starts = await Promise.allSettled(
      [0, 1, 2].map((i) => startControlServer({ path, ownFolder: true }, { who: async () => i }))
    )
    const servers = starts.map((s) => (s.status === 'fulfilled' ? s.value : null))
    assert.equal(servers.filter(Boolean).length, 1, 'the others are told that one serves already')
    const serving = (await rpc(path, 'who')).result as number
    for (const [i, server] of servers.entries()) if (i !== serving) await server?.close()
    assert.equal((await rpc(path, 'who')).result, serving, 'the others ending does not remove its socket')
    await servers[serving]!.close()
    assert.deepEqual(await readdir(dirname(path)), [], 'nothing stays behind')
  }
})

test('a start lock left by a crash does not keep the socket from starting', async () => {
  const path = useSocket()
  await mkdir(dirname(path), { mode: 0o700 })
  const lock = join(dirname(path), '.lock')
  const dead = createServer()
  await new Promise<void>((r) => dead.listen(`${path}0`, () => r()))
  await rename(`${path}0`, lock)
  await new Promise<void>((r) => dead.close(() => r()))
  const server = await startControlServer({ path, ownFolder: true }, { who: async () => 1 })
  assert.equal((await rpc(path, 'who')).result, 1)
  await server.close()
  assert.deepEqual(await readdir(dirname(path)), [])
})

test('a connection is closed over an overlong request or too many waiting ones, and what waits then never runs', async () => {
  const path = useSocket()
  const ran: unknown[] = []
  let release: () => void = () => undefined
  const server = await startControlServer(
    { path, ownFolder: true },
    {
      hold: (params) => {
        ran.push(params)
        return new Promise<void>((r) => (release = r))
      }
    }
  )
  const line = (params: unknown) => `${JSON.stringify({ id: 1, method: 'hold', params })}\n`
  /** Sends `text`; resolves with everything the server answers until it closes the connection. */
  const refusal = (text: string) =>
    new Promise<string>((resolvePromise, reject) => {
      const socket = createConnection(path, () => socket.write(text))
      let answer = ''
      socket.setEncoding('utf8')
      socket.setTimeout(5000, () => socket.destroy(new Error('the connection stays open')))
      socket.on('data', (chunk: string) => (answer += chunk))
      socket.on('end', () => resolvePromise(answer))
      socket.on('error', reject)
    })
  try {
    assert.match(await refusal(line('x'.repeat(70 * 1024))), /request line too long/)
    assert.deepEqual(ran, [])

    assert.match(await refusal(Array.from({ length: 100 }, (_, i) => line(i)).join('')), /too many requests waiting/)
    release()
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(ran.length <= 1, `ran: ${ran.join(', ')}`)

    // The client goes away while its second request waits for the first.
    ran.length = 0
    const socket = createConnection(path, () => socket.write(line('first') + line('second')))
    await waitFor(async () => ran.length === 1, 'the first request')
    const gone = new Promise<void>((r) => socket.once('close', () => r()))
    socket.destroy()
    await gone
    await new Promise((r) => setTimeout(r, 20))
    release()
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(ran, ['first'])
  } finally {
    release()
    await server.close()
  }
})

test('the socket path: explicit, XDG runtime folder, ~/.config, off under plugin tests', () => {
  const home = '/home/u'
  assert.deepEqual(resolveControlSocket({ SFTP_COMMANDER_SOCKET: '/t/c.sock' }, home, 'linux'), {
    enabled: true,
    path: '/t/c.sock',
    ownFolder: false
  })
  assert.equal(resolveControlSocket({ SFTP_COMMANDER_SOCKET: 'off' }, home, 'linux').enabled, false)
  assert.equal(resolveControlSocket({ SFTP_COMMANDER_SOCKET: 'rel/c.sock' }, home, 'linux').enabled, false)
  assert.deepEqual(resolveControlSocket({ XDG_RUNTIME_DIR: '/run/user/1' }, home, 'linux'), {
    enabled: true,
    path: '/run/user/1/sftp-commander/control.sock',
    ownFolder: true
  })
  assert.deepEqual(resolveControlSocket({}, home, 'darwin'), {
    enabled: true,
    path: '/home/u/.config/sftp-commander/control.sock',
    ownFolder: true
  })
  assert.equal(resolveControlSocket({ ORCA_PLUGIN_TEST_ROOT: '/p' }, home, 'linux').enabled, false)
  assert.equal(resolveControlSocket({}, home, 'win32').enabled, false)
})

test('the CLI helper sets, reads and lists through the socket and reports refusals and a missing socket', async () => {
  const path = useSocket()
  const left = await mkdtemp(join(root, 'cli-left-'))
  const right = await mkdtemp(join(root, 'cli-right-'))
  const worker = await startedWorker(path)
  const env = { SFTP_COMMANDER_SOCKET: path }
  try {
    const set = await ctl(['set', '--left-host', 'local', '--left', left, '--right-host', 'local', '--right', right, '--json'], env)
    assert.equal(set.code, 0, set.stderr)
    const setResult = JSON.parse(set.stdout)
    assert.equal(setResult.ok, true)
    assert.equal(setResult.left.path, left)
    assert.equal(setResult.right.path, right)

    const get = await ctl(['get', '--json'], env)
    assert.equal(get.code, 0)
    const panes = JSON.parse(get.stdout)
    assert.equal(panes.revision, setResult.revision)
    assert.equal(panes.left.path, left)
    assert.equal(panes.right.path, right)

    const hosts = await ctl(['hosts', '--json'], env)
    assert.equal(hosts.code, 0)
    assert.ok(Array.isArray(JSON.parse(hosts.stdout).hosts))

    const missing = await ctl(['set', '--left-host', 'local', '--left', join(left, 'nope'), '--json'], env)
    assert.equal(missing.code, 1)
    assert.equal(JSON.parse(missing.stdout).error.code, 'not_found')
    assert.equal(JSON.parse((await ctl(['get', '--json'], env)).stdout).left.path, left, 'the refusal changed nothing')

    const badUsage = await ctl(['set', '--left-host', 'local'], env)
    assert.equal(badUsage.code, 2)

    // --open: reported, not fatal, when Orca cannot show the panel; done when it can.
    const fakeOrca = join(root, 'fake-orca')
    await writeFile(fakeOrca, '#!/bin/sh\necho "no desktop window" >&2\nexit 1\n')
    await chmod(fakeOrca, 0o755)
    const notOpened = await ctl(['set', '--left', left, '--open', '--json'], { ...env, ORCA_CLI_COMMAND: fakeOrca })
    assert.equal(notOpened.code, 0)
    const notOpenedResult = JSON.parse(notOpened.stdout)
    assert.equal(notOpenedResult.panel.opened, false)
    assert.match(notOpenedResult.panel.error, /no desktop window/)

    // The plugin key is looked up: exactly the plugin whose id is sftp-commander.
    const argsLog = join(root, 'ok-orca.args')
    const okOrca = join(root, 'ok-orca')
    await writeFile(
      okOrca,
      [
        '#!/bin/sh',
        `echo "$@" >> ${JSON.stringify(argsLog)}`,
        'if [ "$2" = list ]; then',
        `  echo '{"ok":true,"result":{"plugins":[{"pluginKey":"acme.sftp-commander-extra"},{"pluginKey":"iret77.sftp-commander"}]}}'`,
        'else',
        `  echo '{"ok":true,"result":{"opened":true}}'`,
        'fi'
      ].join('\n') + '\n'
    )
    await chmod(okOrca, 0o755)
    const opened = await ctl(['set', '--left', left, '--open', '--json'], { ...env, ORCA_CLI_COMMAND: okOrca })
    const openedResult = JSON.parse(opened.stdout)
    assert.equal(openedResult.panel.opened, true)
    assert.equal(openedResult.panel.pluginKey, 'iret77.sftp-commander')
    assert.deepEqual((await readFile(argsLog, 'utf8')).trim().split('\n'), [
      'plugin list --json',
      'plugin open iret77.sftp-commander --json'
    ])
    // An explicit key skips the lookup.
    const explicit = await ctl(['set', '--left', left, '--open', '--plugin-key', 'local.sftp-commander', '--json'], {
      ...env,
      ORCA_CLI_COMMAND: okOrca
    })
    assert.equal(JSON.parse(explicit.stdout).panel.pluginKey, 'local.sftp-commander')
    assert.equal((await readFile(argsLog, 'utf8')).trim().split('\n').at(-1), 'plugin open local.sftp-commander --json')
    // Linux: Orca's package installs the command as orca-ide only.
    if (process.platform === 'linux') {
      const bin = join(root, 'linux-bin')
      await mkdir(bin)
      await rename(okOrca, join(bin, 'orca-ide'))
      const found = await ctl(['set', '--left', left, '--open', '--json'], {
        ...env,
        ORCA_CLI_COMMAND: '',
        PATH: `${bin}:/usr/bin:/bin`
      })
      assert.equal(JSON.parse(found.stdout).panel.opened, true)
    }
  } finally {
    await worker.deactivate()
  }

  // The worker is gone: the CLI says so and why a remote runtime cannot help.
  const gone = await ctl(['get', '--json'], env)
  assert.equal(gone.code, 3)
  const goneError = JSON.parse(gone.stdout).error
  assert.equal(goneError.code, 'no_control_socket')
  assert.match(goneError.message, /chat link/)
})

test('the CLI helper finds the socket where the worker opens it', async () => {
  const runtime = await mkdtemp(join(root, 'xdg-'))
  const env = { SFTP_COMMANDER_SOCKET: '', XDG_RUNTIME_DIR: runtime, ORCA_PLUGIN_TEST_ROOT: '' }
  const expected = resolveControlSocket(env, '/unused', process.platform)
  assert.equal(expected.enabled, true)
  const res = await ctl(['get', '--json'], env)
  assert.equal(res.code, 3)
  assert.equal(JSON.parse(res.stdout).error.socket, expected.enabled ? expected.path : '')
})
