import './helpers/isolated-home.ts'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import '../src/protocol.ts'
import { type ExecChannel, openSshExecOpener, PidLineStripper, startRemoteCommand } from '../src/worker/remote-exec.ts'
import { TailSessions } from '../src/worker/tail-sessions.ts'
import { writeFakeSsh } from './helpers/exec-ssh-server.ts'
import { assertAllGone, isRunning, readPids, waitUntil } from './helpers/processes.ts'
import { newWorker, type Worker, withRemote } from './helpers/worker.ts'

const REAL_TAIL = execFileSync('/bin/sh', ['-c', 'command -v tail'], { encoding: 'utf8' }).trim()
/** The PID line's marker as `startRemoteCommand` builds it. */
const MARKER_RE = /[0-9a-f]{16} PID /

/**
 * A temp dir with a log file and a `bin/tail` first on PATH (the worker's local spawn and the
 * in-process SSH server's exec inherit it) that records its PID and then becomes the real tail
 * (`exec`, same PID). Whatever is still alive is killed afterwards, also when an assertion failed.
 */
async function withFakeTail(fn: (ctx: { root: string; log: string; pidsFile: string }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'sftp-commander-tail-'))
  const bin = join(root, 'bin')
  await mkdir(bin)
  const pidsFile = join(root, 'pids')
  const log = join(root, 'app.log')
  await writeFile(log, 'line 1\nline 2\n')
  await writeFile(join(bin, 'tail'), `#!/bin/sh\necho $$ >> "${pidsFile}"\nexec ${REAL_TAIL} "$@"\n`)
  await chmod(join(bin, 'tail'), 0o755)
  const savedPath = process.env.PATH
  process.env.PATH = `${bin}:${savedPath}`
  try {
    await fn({ root, log, pidsFile })
  } finally {
    process.env.PATH = savedPath
    for (const pid of await readPids(pidsFile)) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // gone
      }
    }
    await rm(root, { recursive: true, force: true })
  }
}

/** Everything the worker posted as `tail.data` for this tail. */
function tailOutput(worker: Worker, tailId: string): string {
  return worker.posts
    .filter((p) => p.event === 'tail.data' && (p.payload as { tailId: string }).tailId === tailId)
    .map((p) => (p.payload as { chunk: string }).chunk)
    .join('')
}

/** Starts a tail through the worker and waits until its process runs and the file shows up. */
async function startTail(
  worker: Worker,
  input: { side: 'local' } | { side: 'remote'; hostId: string },
  log: string,
  pidsFile: string
): Promise<{ tailId: string; pid: number }> {
  const { tailId } = await worker.request('tail.start', { ...input, path: log, lines: 20 })
  await waitUntil(async () => (await readPids(pidsFile)).length >= 1, 10_000, 'tail started')
  const [pid] = await readPids(pidsFile)
  await waitUntil(() => tailOutput(worker, tailId).includes('line 2'), 10_000, 'tail output arrives')
  assert.ok(isRunning(pid), `tail ${pid} runs before the stop`)
  assert.equal(tailOutput(worker, tailId), 'line 1\nline 2\n', 'the PID line is not part of the output')
  return { tailId, pid }
}

for (const setsid of [true, false]) {
  const how = setsid ? 'process group (sshd-like setsid)' : 'process tree (no setsid)'
  test(`remote tail: tail.stop ends the remote tail process (${how}); no PID marker in the output`, async () => {
    await withFakeTail(async ({ root, log, pidsFile }) => {
      await withRemote(setsid, root, async (worker, remote) => {
        const { tailId, pid } = await startTail(worker, remote, log, pidsFile)
        await worker.request('tail.stop', { tailId })
        await assertAllGone([pid])
        assert.ok(!MARKER_RE.test(tailOutput(worker, tailId)), 'no PID marker in the output')
      })
    })
  })
}

test('remote tail: replacing the tail with another one ends the first remote process', async () => {
  await withFakeTail(async ({ root, log, pidsFile }) => {
    await withRemote(true, root, async (worker, remote) => {
      const first = await startTail(worker, remote, log, pidsFile)
      // What the panel does when another file is opened in the viewer: stop, then start.
      await worker.request('tail.stop', { tailId: first.tailId })
      await worker.request('tail.start', { ...remote, path: log, lines: 20 })
      await waitUntil(async () => (await readPids(pidsFile)).length >= 2, 10_000, 'second tail started')
      const second = (await readPids(pidsFile))[1]
      await assertAllGone([first.pid])
      assert.ok(isRunning(second), 'the new tail runs')
    })
  })
})

test('remote tail: disconnecting the host ends the remote tail process', async () => {
  await withFakeTail(async ({ root, log, pidsFile }) => {
    await withRemote(true, root, async (worker, remote) => {
      const { pid } = await startTail(worker, remote, log, pidsFile)
      await worker.request('connection.disconnect', { hostId: remote.hostId })
      await assertAllGone([pid])
    })
  })
})

test('remote tail: worker deactivate ends the remote tail process before it returns', async () => {
  await withFakeTail(async ({ root, log, pidsFile }) => {
    await withRemote(true, root, async (worker, remote) => {
      const { pid } = await startTail(worker, remote, log, pidsFile)
      await worker.deactivate()
      // (a stopped process may stay a zombie for a moment; assertAllGone allows for that)
      await assertAllGone([pid])
    })
  })
})

test('local tail: tail.stop and worker deactivate end the tail process', async () => {
  await withFakeTail(async ({ log, pidsFile }) => {
    const worker = await newWorker()
    let deactivated = false
    try {
      const first = await startTail(worker, { side: 'local' }, log, pidsFile)
      await worker.request('tail.stop', { tailId: first.tailId })
      await assertAllGone([first.pid])

      await writeFile(pidsFile, '')
      const second = await startTail(worker, { side: 'local' }, log, pidsFile)
      await worker.deactivate()
      deactivated = true
      await assertAllGone([second.pid])
    } finally {
      if (!deactivated) await worker.deactivate()
    }
  })
})

test('OpenSSH exec: a streamed remote tail is stopped for real, and its output carries no PID line', async () => {
  await withFakeTail(async ({ root, log, pidsFile }) => {
    const open = openSshExecOpener(['-T', 'host'], await writeFakeSsh(root))
    let output = ''
    const run = startRemoteCommand(open, `tail -n 20 -F ${log}`, { onOutput: (text) => (output += text) })
    await waitUntil(async () => (await readPids(pidsFile)).length >= 1 && output.includes('line 2'), 10_000, 'tail runs')
    const [pid] = await readPids(pidsFile)
    assert.equal(output, 'line 1\nline 2\n')
    await run.cancel()
    assert.equal((await run.outcome).cancelled, true)
    await assertAllGone([pid])
  })
})

test('PidLineStripper: the PID line never reaches the output, however the chunks are split', () => {
  const marker = '0123456789abcdef PID '
  const stream = `login noise\n${marker}4242\nline 1\nline 2\n`
  for (let a = 0; a <= stream.length; a++) {
    for (let b = a; b <= stream.length; b++) {
      const stripper = new PidLineStripper(marker)
      const out = [stream.slice(0, a), stream.slice(a, b), stream.slice(b)].map((c) => stripper.push(c)).join('')
      const all = out + stripper.flush()
      assert.equal(all, 'login noise\nline 1\nline 2\n', `split at ${a}/${b}`)
      assert.equal(stripper.pid, 4242)
    }
  }
  // One character at a time: nothing is passed on before the PID line is complete.
  const stripper = new PidLineStripper(marker)
  let out = ''
  for (const ch of `${marker}77\nok\n`) out += stripper.push(ch)
  assert.equal(out, 'ok\n')
  assert.equal(stripper.pid, 77)
  // No PID line within the limit: the text is passed on, the PID stays unknown.
  const noPid = new PidLineStripper(marker, 16)
  assert.equal(noPid.push('just some output without'), 'just some output without')
  assert.equal(noPid.push(' a marker\n'), ' a marker\n')
  assert.equal(noPid.pid, null)
})

test('startRemoteCommand streaming: the PID line is stripped when the channel delivers it byte by byte', async () => {
  let output = ''
  let stdoutCb: (chunk: Buffer) => void = () => undefined
  let closeCb: (code: number | null) => void = () => undefined
  let sent = ''
  const run = startRemoteCommand(
    async (command) => {
      sent = command
      const channel: ExecChannel = {
        onStdout: (cb) => (stdoutCb = cb),
        onStderr: () => undefined,
        onClose: (cb) => (closeCb = cb),
        endInput: () => undefined,
        close: () => undefined
      }
      return channel
    },
    'tail -F /var/log/x',
    { onOutput: (text) => (output += text) }
  )
  await waitUntil(() => sent !== '', 1000, 'channel opened')
  const marker = MARKER_RE.exec(sent)?.[0]
  assert.ok(marker, 'the command prints a PID line')
  for (const byte of Buffer.from(`${marker}4242\nfirst ünïcode line\n`)) stdoutCb(Buffer.from([byte]))
  closeCb(0)
  const outcome = await run.outcome
  assert.equal(output, 'first ünïcode line\n')
  assert.equal(outcome.code, 0)
})

test('TailSessions: an aborted watch (panel closed) or no watch at all stops the tail; tail.stop and stopAll too', async () => {
  const sessions = new TailSessions({ waitSliceMs: 60, unattendedGraceMs: 200 })
  const stopped: string[] = []
  const add = (id: string) => sessions.add(id, async () => void stopped.push(id))

  // A watched tail stays: each watch answers "open" after its slice.
  add('watched')
  assert.equal(await sessions.watch('watched'), true)
  assert.equal(await sessions.watch('watched'), true)
  // The tail ends by itself: an open watch learns it at once.
  const pending = sessions.watch('watched')
  sessions.ended('watched')
  assert.equal(await pending, false)
  assert.equal(await sessions.watch('watched'), false)

  // The panel closes: Orca aborts its open watch, and nobody else watches -> stopped.
  add('panel-closed')
  const controller = new AbortController()
  const waiting = sessions.watch('panel-closed', controller.signal)
  controller.abort()
  await waiting
  await new Promise((r) => setTimeout(r, 0))
  assert.deepEqual(stopped, ['panel-closed'])

  // Nobody watches at all (the panel went away between two watches) -> stopped after the grace time.
  add('unattended')
  await new Promise((r) => setTimeout(r, 350))
  assert.deepEqual(stopped, ['panel-closed', 'unattended'])

  // tail.stop, and stopAll at shutdown.
  add('a')
  await sessions.stop('a')
  add('b')
  add('c')
  await sessions.stopAll()
  assert.deepEqual(stopped, ['panel-closed', 'unattended', 'a', 'b', 'c'])
  assert.equal(sessions.size, 0)
  assert.equal(stopped.includes('watched'), false)
})
