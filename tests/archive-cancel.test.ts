import './helpers/isolated-home.ts'
import childProcess, { type ChildProcessWithoutNullStreams, execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import { assert, test } from 'orca/testing'
import '../src/protocol.ts'
import { buildCompressCommand, buildExtractCommand } from '../src/worker/archive-commands.ts'
import { ArchiveJobs } from '../src/worker/archive-jobs.ts'
import {
  buildRemoteKillScript,
  collectLinesWithBudget,
  type ExecChannel,
  type ExecOpener,
  openSshExecOpener,
  startRemoteCommand
} from '../src/worker/remote-exec.ts'
import {
  CancelledError,
  type ClaimPath,
  type RunningTask,
  startLocalCommand
} from '../src/worker/running-command.ts'
import { waitForJob } from './helpers/archive-jobs.ts'
import { writeFakeSsh } from './helpers/exec-ssh-server.ts'
import { assertAllGone, isRunning, readPids, waitUntil } from './helpers/processes.ts'
import { newWorker, withRemote } from './helpers/worker.ts'

const REAL_TAR = execFileSync('/bin/sh', ['-c', 'command -v tar'], { encoding: 'utf8' }).trim()

/**
 * A temp dir with a `bin` folder of fake archive tools that is put first on PATH (the worker's
 * local shell and the in-process SSH server's exec inherit it). Each fake tool records its PID and
 * the PID of the child it starts in `pids`, so a test can check that no process is left over.
 * Everything still alive is killed and PATH restored afterwards, also when an assertion failed.
 */
async function withFakeTools(fn: (ctx: { root: string; bin: string; pidsFile: string }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'sftp-commander-cancel-'))
  const bin = join(root, 'bin')
  await mkdir(bin)
  const pidsFile = join(root, 'pids')
  const savedPath = process.env.PATH
  const savedPids = process.env.SFTPB_TEST_PIDS
  process.env.PATH = `${bin}:${savedPath}`
  process.env.SFTPB_TEST_PIDS = pidsFile
  try {
    await fn({ root, bin, pidsFile })
  } finally {
    process.env.PATH = savedPath
    if (savedPids === undefined) delete process.env.SFTPB_TEST_PIDS
    else process.env.SFTPB_TEST_PIDS = savedPids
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

/**
 * A fake `tar`/`gzip`/`find` that writes a partial output (`tar -c?f FILE` into FILE, otherwise to
 * stdout), then waits on a long `sleep` child. With `ignoreTerm` both ignore SIGTERM, so only
 * SIGKILL stops them. With `thenRun`, it waits until the file `untilFile` exists and then runs the
 * real tool instead.
 */
async function fakeTool(
  bin: string,
  name: string,
  opts: { ignoreTerm?: boolean; thenRun?: string; untilFile?: string; seconds?: number; stdout?: string } = {}
): Promise<void> {
  const lines = ['#!/bin/sh']
  if (opts.ignoreTerm) lines.push(`trap '' TERM`)
  lines.push(`echo $$ >> "$SFTPB_TEST_PIDS"`)
  if (opts.thenRun) {
    lines.push(`while [ ! -e '${opts.untilFile}' ]; do sleep 0.05; done`, `exec ${opts.thenRun} "$@"`)
  } else {
    lines.push(
      `case "$1" in -c*f) printf 'partial' > "$2" ;; *) printf '%b' ${JSON.stringify(opts.stdout ?? 'partial')} ;; esac`,
      `sleep ${opts.seconds ?? 300} &`,
      `echo $! >> "$SFTPB_TEST_PIDS"`,
      `wait`
    )
  }
  await writeFile(join(bin, name), `${lines.join('\n')}\n`)
  await chmod(join(bin, name), 0o755)
}

/** Waits until both fake processes (tool + its sleep child) are recorded and running. */
async function waitForFakeProcesses(pidsFile: string, count = 2): Promise<number[]> {
  await waitUntil(async () => (await readPids(pidsFile)).length >= count, 10_000, 'fake tool started')
  const pids = await readPids(pidsFile)
  for (const pid of pids) assert.ok(isRunning(pid), `process ${pid} runs before the cancel`)
  return pids
}

const tempFiles = async (dir: string) =>
  (await readdir(dir)).filter((n) => n.startsWith('.') && (n.includes('.tmp') || n.endsWith('.part') || n.endsWith('.list')))

/**
 * Records every process the code under test starts through `spawn`/`execFile` (the worker bundle
 * imports them from node:child_process, so the builtin's ESM exports are synced to the spies).
 */
function recordLaunches(): { launches: Array<{ file: string; options: Record<string, unknown> }>; restore: () => void } {
  const launches: Array<{ file: string; options: Record<string, unknown> }> = []
  const record = (args: unknown[]): void => {
    const options = args.slice(1).find((a): a is Record<string, unknown> => !!a && typeof a === 'object' && !Array.isArray(a))
    launches.push({ file: String(args[0]), options: options ?? {} })
  }
  const spies = (['spawn', 'execFile'] as const).map((name) => {
    const original = childProcess[name] as (...args: unknown[]) => unknown
    return mock.method(childProcess, name, function (this: unknown, ...args: unknown[]) {
      record(args)
      return original.apply(this, args)
    })
  })
  syncBuiltinESMExports()
  return {
    launches,
    restore: () => {
      for (const spy of spies) spy.mock.restore()
      syncBuiltinESMExports()
    }
  }
}

test('local compress is a job without time limit: the request answers at once, a run that outlives any fixed limit ends as done', async () => {
  await withFakeTools(async ({ root, bin, pidsFile }) => {
    // tar runs until the test releases it. Meanwhile a fake clock moves 15 minutes on, far beyond
    // the fixed limits this used to have (Orca's 30 s request timeout, 60 s, 120 s, 180 s): a
    // reintroduced timer-based limit fires and ends the job before tar is released. Node's own
    // child-process `timeout` option does not use the faked timers, so the processes the job starts
    // are also checked for it where they are launched.
    const release = join(root, 'release')
    await fakeTool(bin, 'tar', { thenRun: REAL_TAR, untilFile: release })
    await mkdir(join(root, 'docs'))
    await writeFile(join(root, 'docs', 'a.txt'), 'A')
    const realTimeout = globalThis.setTimeout
    const realClearTimeout = globalThis.clearTimeout
    const realSleep = (ms: number) => new Promise((r) => realTimeout(r, ms))
    const worker = await newWorker()
    const spawned = recordLaunches()
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() })
    try {
      // tar cannot end before the test releases it: a request that waited for tar would never
      // answer, so a real-time watchdog fails the test instead of letting it hang.
      let watchdog: ReturnType<typeof setTimeout> | undefined
      const res = await Promise.race([
        worker.request('fs.compress', {
          side: 'local',
          cwd: root,
          names: ['docs'],
          archiveName: 'bundle',
          format: 'tar.gz'
        }),
        new Promise<never>((_, reject) => {
          watchdog = realTimeout(
            () => reject(new Error('fs.compress did not answer while tar was still running: it waits for the archiver')),
            20_000
          )
        })
      ]).finally(() => realClearTimeout(watchdog))
      assert.equal(typeof res.jobId, 'string')
      assert.equal(res.archivePath, join(root, 'bundle.tar.gz'))
      const [tarPid] = await (async () => {
        for (let i = 0; i < 400 && (await readPids(pidsFile)).length === 0; i++) await realSleep(25)
        return readPids(pidsFile)
      })()
      assert.ok(tarPid && isRunning(tarPid), 'tar runs')
      const shells = spawned.launches.filter((l) => l.file === '/bin/sh')
      assert.equal(shells.length, 1, 'the job started its shell through child_process')
      for (const l of spawned.launches) {
        assert.ok(!l.options.timeout, `${l.file} is started without a child-process timeout (${String(l.options.timeout)})`)
      }

      // Like the panel: one archive.wait open at a time, a new one when it answers "running".
      let last: Awaited<ReturnType<typeof waitForJob>> | null = null
      let waiting = false
      const keepWaiting = (): void => {
        if (waiting || (last && last.status !== 'running')) return
        waiting = true
        void worker.request('archive.wait', { jobId: res.jobId }).then((state) => {
          last = state
          waiting = false
        })
      }
      for (let second = 0; second < 15 * 60; second++) {
        keepWaiting()
        mock.timers.tick(1000)
        await new Promise((r) => setImmediate(r))
        await new Promise((r) => setImmediate(r))
      }
      await realSleep(50)
      assert.ok(!last || (last as { status: string }).status === 'running', `the job is still running, not ${JSON.stringify(last)}`)
      assert.ok(isRunning(tarPid), 'tar still runs after 15 fake minutes')

      await writeFile(release, '')
      for (let i = 0; i < 400 && (!last || (last as { status: string }).status === 'running'); i++) {
        keepWaiting()
        mock.timers.tick(1000)
        await realSleep(25)
      }
      assert.deepEqual(last, { status: 'done' })
      assert.equal(execFileSync(REAL_TAR, ['-tzf', res.archivePath], { encoding: 'utf8' }).trim(), 'docs/\ndocs/a.txt')
      assert.deepEqual(await worker.request('archive.wait', { jobId: res.jobId }), { status: 'unknown' })
    } finally {
      // Release tar also when an assertion failed, so nothing waits for it.
      await writeFile(release, '').catch(() => undefined)
      mock.timers.reset()
      spawned.restore()
      await worker.deactivate()
    }
  })
})

test('local cancel stops the whole process group, removes the temp file and reports "cancelled"', async () => {
  await withFakeTools(async ({ root, bin, pidsFile }) => {
    await fakeTool(bin, 'tar')
    await mkdir(join(root, 'docs'))
    const worker = await newWorker()
    try {
      const { jobId, archivePath } = await worker.request('fs.compress', {
        side: 'local',
        cwd: root,
        names: ['docs'],
        archiveName: 'bundle',
        format: 'tar.gz'
      })
      const pids = await waitForFakeProcesses(pidsFile)
      assert.equal((await tempFiles(root)).length, 1, 'tar writes into a temp file')
      assert.deepEqual(await worker.request('archive.cancel', { jobId }), { found: true })
      assert.deepEqual(await waitForJob(worker, jobId), { status: 'cancelled' })
      await assertAllGone(pids)
      assert.deepEqual(await tempFiles(root), [])
      assert.equal((await readdir(root)).includes('bundle.tar.gz'), false, `${archivePath} not created`)
    } finally {
      await worker.deactivate()
    }
  })
})

test('local cancel: tools that ignore SIGTERM are killed after the grace period; a .gz temp file is removed', async () => {
  await withFakeTools(async ({ root, bin, pidsFile }) => {
    await fakeTool(bin, 'gzip', { ignoreTerm: true })
    await writeFile(join(root, 'data.txt.gz'), 'not really gzip')
    const worker = await newWorker()
    try {
      const { jobId, extractedTo } = await worker.request('fs.extract', {
        side: 'local',
        archivePath: join(root, 'data.txt.gz'),
        destinationDir: root,
        mode: 'overwrite'
      })
      assert.equal(extractedTo, root)
      const pids = await waitForFakeProcesses(pidsFile)
      await waitUntil(async () => (await tempFiles(root)).length === 1, 3000, 'gzip writes into a .part file')
      await worker.request('archive.cancel', { jobId })
      assert.deepEqual(await waitForJob(worker, jobId), { status: 'cancelled' })
      await assertAllGone(pids)
      assert.deepEqual(await tempFiles(root), [], 'the worker removes what the killed script could not')
      assert.equal((await readdir(root)).includes('data.txt'), false)
    } finally {
      await worker.deactivate()
    }
  })
})

test('worker deactivate cancels running archive jobs (no orphan processes, no temp files)', async () => {
  await withFakeTools(async ({ root, bin, pidsFile }) => {
    await fakeTool(bin, 'tar')
    await mkdir(join(root, 'docs'))
    const worker = await newWorker()
    let deactivated = false
    try {
      await worker.request('fs.compress', { side: 'local', cwd: root, names: ['docs'], archiveName: 'b', format: 'tar.gz' })
      const pids = await waitForFakeProcesses(pidsFile)
      await worker.deactivate()
      deactivated = true
      await assertAllGone(pids)
      assert.deepEqual(await tempFiles(root), [])
    } finally {
      if (!deactivated) await worker.deactivate()
    }
  })
})

for (const setsid of [true, false]) {
  const how = setsid ? 'process group (sshd-like setsid)' : 'process tree (no setsid)'
  test(`remote cancel over exec stops the remote ${how}; temp file removed, "cancelled"`, async () => {
    await withFakeTools(async ({ root, bin, pidsFile }) => {
      await fakeTool(bin, 'tar')
      await mkdir(join(root, 'docs'))
      await withRemote(setsid, root, async (worker, remote) => {
        const { jobId } = await worker.request('fs.compress', {
          ...remote,
          cwd: root,
          names: ['docs'],
          archiveName: 'bundle',
          format: 'tar.gz'
        })
        const pids = await waitForFakeProcesses(pidsFile)
        assert.equal((await tempFiles(root)).length, 1)
        await worker.request('archive.cancel', { jobId })
        assert.deepEqual(await waitForJob(worker, jobId), { status: 'cancelled' })
        await assertAllGone(pids)
        assert.deepEqual(await tempFiles(root), [])
        assert.equal((await readdir(root)).includes('bundle.tar.gz'), false)
      })
    })
  })
}

test('remote: disconnecting while an archive job runs stops the remote process instead of orphaning it', async () => {
  await withFakeTools(async ({ root, bin, pidsFile }) => {
    // tar ignores SIGTERM, so only the kill helper's SIGKILL stops it, and that also kills the
    // compress shell before its own cleanup trap can run: the temp file is then removed only by
    // the kill helper, which must still get to run although the connection is being closed.
    await fakeTool(bin, 'tar', { ignoreTerm: true })
    await mkdir(join(root, 'docs'))
    await withRemote(true, root, async (worker, remote) => {
      const { jobId } = await worker.request('fs.compress', {
        ...remote,
        cwd: root,
        names: ['docs'],
        archiveName: 'bundle',
        format: 'tar.gz'
      })
      const pids = await waitForFakeProcesses(pidsFile)
      assert.equal((await tempFiles(root)).length, 1, 'tar writes into a temp file')
      // disconnect answers at once; stopping the command and removing its temp file go on behind
      // it (SIGKILL after the 5 s grace period, then rm), with the connection kept open until then.
      await worker.request('connection.disconnect', { hostId: remote.hostId })
      await waitUntil(() => pids.every((p) => !isRunning(p)), 15_000, 'the remote processes are killed').catch(() =>
        assert.fail(`still running after disconnect: ${pids.filter(isRunning).join(', ')}`)
      )
      await waitUntil(async () => (await tempFiles(root)).length === 0, 15_000, 'the temp file is removed').catch(async () =>
        assert.fail(`temp file left behind after disconnect: ${(await tempFiles(root)).join(', ')}`)
      )
      assert.deepEqual(await waitForJob(worker, jobId), { status: 'cancelled' })
    })
  })
})

test('remote search: aborting, or running out of time, stops the remote find; complete lines found so far are kept', async () => {
  await withFakeTools(async ({ root, bin, pidsFile }) => {
    // Prints one hit and half of a second one, then keeps "searching".
    await fakeTool(bin, 'find', { stdout: '/srv/hit-one.txt\n/srv/hit-tw' })
    const open = openSshExecOpener(['-T', 'host'], await writeFakeSsh(root))
    // (Without `| head`: head would hold back its output in a stdio buffer, which is the tools'
    // business, not what this test is about.)
    const cmd = 'find /srv -iname "*hit*" -print'

    const controller = new AbortController()
    const aborted = collectLinesWithBudget(startRemoteCommand(open, cmd), 60_000, controller.signal)
    let pids = await waitForFakeProcesses(pidsFile)
    controller.abort()
    assert.deepEqual(await aborted, { lines: ['/srv/hit-one.txt'], cutOff: false })
    await assertAllGone(pids)

    await writeFile(pidsFile, '')
    const outOfTime = await collectLinesWithBudget(startRemoteCommand(open, cmd), 700)
    assert.deepEqual(outOfTime, { lines: ['/srv/hit-one.txt'], cutOff: true })
    pids = await readPids(pidsFile)
    assert.equal(pids.length, 2)
    await assertAllGone(pids)
  })
})

test('OpenSSH exec channels: cancel stops the remote command although closing ssh alone would not', async () => {
  await withFakeTools(async ({ root, bin, pidsFile }) => {
    await fakeTool(bin, 'tar')
    const fakeSsh = await writeFakeSsh(root)
    const open = openSshExecOpener(['-T', 'host'], fakeSsh)

    // Closing the channel alone (what the old fixed timeout did) leaves the command running.
    const ch = await open(`tar -czf ${join(root, 'x.tar.gz')} docs`)
    const orphanPids = await waitForFakeProcesses(pidsFile)
    ch.close()
    await new Promise((r) => setTimeout(r, 300))
    assert.ok(orphanPids.every(isRunning), 'closing ssh does not stop the remote command')
    for (const pid of orphanPids) process.kill(pid, 'SIGKILL')
    await writeFile(pidsFile, '')

    const run = startRemoteCommand(open, `tar -czf ${join(root, 'y.tar.gz')} docs`, {
      tempPaths: [join(root, 'y.tar.gz')]
    })
    const pids = await waitForFakeProcesses(pidsFile)
    await run.cancel()
    const outcome = await run.outcome
    assert.equal(outcome.cancelled, true)
    await assertAllGone(pids)
    assert.equal((await readdir(root)).includes('y.tar.gz'), false, 'temp path removed by the kill helper')
  })
})

/** An exec channel the test drives by hand; records attaching, the stdin it got and closing. */
interface FakeChannel extends ExecChannel {
  closed: boolean
  attached: boolean
  /** What the client wrote to the command's stdin; `inputEnded` once it sent EOF. */
  input: string
  inputEnded: boolean
  stdout(text: string): void
  exit(code: number | null): void
}

function fakeChannel(): FakeChannel {
  let stdoutCb: (chunk: Buffer) => void = () => undefined
  let closeCb: (code: number | null) => void = () => undefined
  const ch: FakeChannel = {
    closed: false,
    attached: false,
    input: '',
    inputEnded: false,
    onStdout: (cb) => {
      ch.attached = true
      stdoutCb = cb
    },
    onStderr: () => undefined,
    onClose: (cb) => {
      closeCb = cb
    },
    endInput: (text) => {
      ch.input += text
      ch.inputEnded = true
    },
    close: () => {
      ch.closed = true
    },
    stdout: (text) => stdoutCb(Buffer.from(text)),
    exit: (code) => closeCb(code)
  }
  return ch
}

/**
 * An opener whose channels open only when the test says so (`pending[i].open(channel)`), as a
 * slow ssh2 channel open does.
 */
function heldOpener(): { open: ExecOpener; pending: Array<{ command: string; open: (ch: ExecChannel) => void }> } {
  const pending: Array<{ command: string; open: (ch: ExecChannel) => void }> = []
  const open: ExecOpener = (command) => new Promise((resolve) => pending.push({ command, open: resolve }))
  return { open, pending }
}

/** Lets pending promise callbacks run (setImmediate is not faked). */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
}

const MARKER_RE = /[0-9a-f]{16} PID /

test('remote exec: the command starts only once its channel is adopted and its PID line was read', async () => {
  const { open, pending } = heldOpener()
  const output: string[] = []
  const run = startRemoteCommand(open, 'tail -F /var/log/x', { onOutput: (text) => output.push(text) })
  await settle()
  const job = fakeChannel()
  pending[0].open(job)
  await settle()
  assert.equal(job.attached, true)
  assert.equal(job.input, '', 'no go before the PID is known')
  const marker = MARKER_RE.exec(pending[0].command)?.[0]
  job.stdout(`${marker}42`)
  await settle()
  assert.equal(job.input, '', 'no go before the PID line is complete')
  job.stdout(`42\nfirst line\n`)
  await settle()
  assert.equal(job.input, 'go\n', 'the go line lets the command start')
  assert.equal(job.inputEnded, true, 'then the command gets EOF on stdin, as before')
  job.exit(0)
  const outcome = await run.outcome
  assert.deepEqual(output, ['first line\n'])
  assert.equal(outcome.code, 0)
  assert.equal(pending.length, 1, 'no kill helper for a command that ended by itself')
})

test('remote exec: a channel that opens only after the cancel is closed at once; its command never starts', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const { open, pending } = heldOpener()
    const output: string[] = []
    const run = startRemoteCommand(open, 'tar -czf /srv/x.tar.gz docs', {
      tempPaths: ['/srv/x.tar.gz'],
      onOutput: (text) => output.push(text)
    })
    await settle()
    assert.equal(pending.length, 1, 'the command channel is being opened')
    const cancelled = run.cancel()
    await settle()
    // Without a timer having to run: there is nothing to wait for, the command has not started.
    const ended = await Promise.race([run.outcome.then(() => true), settle().then(() => false)])
    assert.equal(ended, true, 'the cancel ends the job at once')
    assert.equal((await run.outcome).cancelled, true)
    await cancelled

    // The channel is acknowledged late. Its wrapper waits for the go line: closing the channel
    // ends it before the command started. It is never attached, so even output the wrapper
    // printed does not reach the job, and no kill helper is needed.
    const late = fakeChannel()
    pending[0].open(late)
    late.stdout(`${MARKER_RE.exec(pending[0].command)?.[0]}4242\nlate output\n`)
    await settle()
    late.stdout('more late output\n')
    mock.timers.tick(60_000)
    await settle()
    assert.deepEqual(output, [], 'nothing from the late channel reaches the job')
    assert.equal(late.closed, true, 'the late channel is closed')
    assert.equal(late.attached, false, 'and never adopted')
    assert.equal(late.input, '', 'its command never gets the go line')
    assert.equal(pending.length, 1, 'no kill helper is started')
  } finally {
    mock.timers.reset()
  }
})

/**
 * Exec channels that run the command in a real local `/bin/sh` (in its own process group, like
 * sshd): the channel's input goes to the shell's stdin, and closing the channel ends that stdin and
 * drops the output, without signalling the shell, as sshd does. `holdOpen` keeps the first
 * channel's open pending (the command is already running) until `ack()`; `holdStdout` holds that
 * channel's output back until `deliver()`. After `connectionLost()`, every channel's stdin ends
 * (SSH EOF) and no new channel opens.
 */
function shellOpener(opts: { holdOpen?: boolean; holdStdout?: boolean } = {}) {
  const shells: Array<{ command: string; exited: Promise<void> }> = []
  const children: ChildProcessWithoutNullStreams[] = []
  let ack: () => void = () => undefined
  const acked = opts.holdOpen ? new Promise<void>((r) => (ack = r)) : Promise.resolve()
  let deliver: () => void = () => undefined
  const delivered = opts.holdStdout ? new Promise<void>((r) => (deliver = r)) : Promise.resolve()
  let lost = false
  const open: ExecOpener = async (command) => {
    if (lost) throw new Error('connection lost')
    const first = shells.length === 0
    const child = spawn('/bin/sh', ['-c', command], { detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
    children.push(child)
    child.stdin.on('error', () => undefined)
    const exited = new Promise<void>((r) => child.once('exit', () => r()))
    shells.push({ command, exited })
    if (first) await acked
    let dropped = false
    return {
      onStdout: (cb) => {
        child.stdout.on('data', (d: Buffer) => {
          void (first ? delivered : Promise.resolve()).then(() => dropped || cb(d))
        })
      },
      onStderr: (cb) => {
        child.stderr.on('data', cb)
      },
      onClose: (cb) => {
        void exited.then(() => cb(child.exitCode))
      },
      endInput: (text) => {
        if (!child.stdin.writableEnded) child.stdin.end(text)
      },
      close: () => {
        dropped = true
        child.stdin.destroy()
      }
    }
  }
  return {
    open,
    shells,
    ack: () => ack(),
    deliver: () => deliver(),
    connectionLost: () => {
      lost = true
      for (const c of children) c.stdin.destroy()
    },
    /** Kills what is left (a failed test). */
    killAll: () => {
      for (const c of children) {
        try {
          if (c.pid) process.kill(-c.pid, 'SIGKILL')
        } catch {
          // gone
        }
      }
    }
  }
}

/** Waits for a promise without faked timers (setImmediate is not faked); fails after ~10 s. */
async function within<T>(p: Promise<T>, what: string): Promise<T> {
  let done = false
  let value: T | undefined
  void p.then((v) => {
    done = true
    value = v
  })
  const started = performance.now()
  while (!done) {
    if (performance.now() - started > 10_000) assert.fail(`timed out: ${what}`)
    await new Promise((r) => setImmediate(r))
  }
  return value as T
}

for (const window of [
  {
    name: 'the channel is acknowledged only after cancel gave up waiting for it',
    // finishes long before any kill could arrive
    command: (out: string) => `printf done > '${out}'`,
    opts: { holdOpen: true }
  },
  {
    name: 'the channel is acknowledged late and the connection drops before its cleanup ran',
    command: (out: string) => `sleep 0.3; printf done > '${out}'`,
    opts: { holdOpen: true, holdStdout: true },
    connectionLost: true
  },
  {
    name: "the channel is adopted but its PID line arrives only after cancel's deadline",
    command: (out: string) => `printf done > '${out}'`,
    opts: { holdStdout: true }
  }
]) {
  test(`remote exec: a cancelled command never starts when ${window.name}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'sftp-commander-gate-'))
    const out = join(root, 'out')
    const shell = shellOpener(window.opts)
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const run = startRemoteCommand(shell.open, window.command(out), {
        // (not `out`: the cancel's cleanup would remove the proof that the command ran)
        tempPaths: [join(root, 'temp')]
      })
      await within(
        (async () => {
          while (!shell.shells.length) await settle()
        })(),
        'the command shell started'
      )
      const cancelled = run.cancel()
      await settle()
      // (a cancel that waits for the PID gives up after its 30 s bound)
      mock.timers.tick(30_000)
      await settle()
      shell.ack()
      await settle()
      if (window.connectionLost) shell.connectionLost()
      shell.deliver()
      for (let i = 0; i < 20; i++) {
        mock.timers.tick(5_000)
        await settle()
      }
      await within(cancelled, 'cancel finished')
      assert.equal((await run.outcome).cancelled, true)
      // The command shell exits: the command after the wrapper either never ran or has finished.
      await within(shell.shells[0].exited, 'the command shell exited')
      assert.equal(existsSync(out), false, 'the cancelled command did not run')
    } finally {
      mock.timers.reset()
      shell.killAll()
      await rm(root, { recursive: true, force: true })
    }
  })
}

test('remote exec: a kill helper channel that opens after the helper gave up is closed at once', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const { open, pending } = heldOpener()
    const run = startRemoteCommand(open, 'tar -czf /srv/x.tar.gz docs')
    await settle()
    const job = fakeChannel()
    pending[0].open(job)
    await settle()
    job.stdout(`${MARKER_RE.exec(pending[0].command)?.[0]}4242\n`)
    assert.equal(job.input, 'go\n', 'the command was released')
    const cancelled = run.cancel()
    await settle()
    assert.equal(pending.length, 2, 'cancel starts the kill helper')
    // The helper channel does not open within the bound; cancel goes on without it.
    mock.timers.tick(30_000)
    await settle()
    assert.equal(job.closed, true, 'the job channel is closed')
    job.exit(null)
    await settle()
    assert.equal((await run.outcome).cancelled, true)
    await cancelled

    const lateHelper = fakeChannel()
    pending[1].open(lateHelper)
    await settle()
    assert.equal(lateHelper.closed, true, 'the late helper channel is closed at once')
    assert.equal(lateHelper.attached, false, 'and never adopted')
  } finally {
    mock.timers.reset()
  }
})

/** A task that runs until `finish` or `cancel`; counts cancel calls. */
function controllableTask(): RunningTask<{ check?: undefined }> & { finish: () => void; cancels: number } {
  let resolve: (v: { check?: undefined }) => void = () => undefined
  let reject: (e: unknown) => void = () => undefined
  const result = new Promise<{ check?: undefined }>((res, rej) => {
    resolve = res
    reject = rej
  })
  const task = {
    result,
    cancels: 0,
    finish: () => resolve({}),
    async cancel() {
      task.cancels++
      reject(new CancelledError())
    }
  }
  return task
}

test('ArchiveJobs: wait slices, panel close (aborted wait) and an unattended job cancel the work', async () => {
  const jobs = new ArchiveJobs({ waitSliceMs: 60, unattendedGraceMs: 200 })

  // A long job: each wait answers "running" after its slice, then "done" once it ends - once.
  const long = controllableTask()
  const longId = jobs.start(long)
  assert.deepEqual(await jobs.wait(longId), { status: 'running' })
  assert.deepEqual(await jobs.wait(longId), { status: 'running' })
  const pending = jobs.wait(longId)
  long.finish()
  assert.deepEqual(await pending, { status: 'done' })
  assert.deepEqual(await jobs.wait(longId), { status: 'unknown' })
  assert.equal(long.cancels, 0)

  // The panel closes: Orca aborts its open wait request, and nobody else waits -> cancelled.
  const closed = controllableTask()
  const closedId = jobs.start(closed)
  const controller = new AbortController()
  const waiting = jobs.wait(closedId, controller.signal)
  controller.abort()
  await waiting
  assert.equal(closed.cancels, 1)
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(jobs.runningCount, 0)

  // Nobody waits at all (the panel went away between two waits) -> cancelled after the grace time.
  const unattended = controllableTask()
  jobs.start(unattended)
  await new Promise((r) => setTimeout(r, 350))
  assert.equal(unattended.cancels, 1)
  assert.equal(jobs.runningCount, 0)

  // Explicit cancel, and cancelAll at shutdown.
  const a = controllableTask()
  const aId = jobs.start(a)
  assert.equal(jobs.cancel(aId), true)
  assert.deepEqual(await jobs.wait(aId), { status: 'cancelled' })
  const b = controllableTask()
  jobs.start(b)
  await jobs.cancelAll()
  assert.equal(b.cancels, 1)
  assert.equal(jobs.cancel('job-unknown'), false)
})

// ---- Cancel removes a name the command claimed (a symlink) only while it is still the command's own ----

async function withClaims(
  fn: (paths: { dir: string; mine: string; theirs: string; claims: ClaimPath[] }) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'sftpc-claim-'))
  try {
    const mine = join(dir, 'out.tar.gz')
    const theirs = join(dir, 'other.tar.gz')
    // `theirs` names the same path in the claim list, but another job's symlink is there now
    await symlink('.sftpc-claim-n1/sftpc-claim-n1', mine)
    await symlink('.sftpc-claim-n2/sftpc-claim-n2', theirs)
    const target = '.sftpc-claim-n1/sftpc-claim-n1'
    await fn({ dir, mine, theirs, claims: [{ path: mine, target }, { path: theirs, target }] })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('local cancel removes a claimed name only while it is still the command\'s own symlink', async () => {
  await withClaims(async ({ dir, claims }) => {
    // The command never runs its own cleanup (as after SIGKILL): cancel has to do it
    const command = startLocalCommand('exec sleep 300', { claims })
    await new Promise((r) => setTimeout(r, 100))
    await command.cancel()
    assert.equal((await command.outcome).cancelled, true)
    assert.deepEqual(await readdir(dir), ['other.tar.gz'], 'the own claim is removed, the foreign one kept')
  })
})

test('the remote kill helper removes a claimed name only while it is still the command\'s own symlink', async () => {
  await withClaims(async ({ dir, claims }) => {
    const sleeper = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' })
    const closed = new Promise((r) => sleeper.on('close', r))
    try {
      // Asynchronously, so Node reaps the stopped sleeper and the helper sees it gone at once
      await new Promise((done) =>
        execFile('/bin/sh', ['-c', buildRemoteKillScript(sleeper.pid as number, [], claims)], done)
      )
      await closed
      assert.deepEqual(await readdir(dir), ['other.tar.gz'], 'the own claim is removed, the foreign one kept')
    } finally {
      if (sleeper.exitCode === null && sleeper.signalCode === null) sleeper.kill('SIGKILL')
    }
  })
})

for (const userland of ['host', 'busybox']) {
  const busybox = userland === 'busybox' ? spawnSync('/bin/sh', ['-c', 'command -v busybox'], { encoding: 'utf8' }).stdout.trim() : ''
  if (userland === 'busybox' && !busybox) continue
  /** Runs the helper's claim cleanup in `dir`, for a command that has ended, after the shell code `before`. */
  const cleanUp = (dir: string, before: string[], claims: ClaimPath[]) => {
    // (no process has this PID: it is above the kernel's limit)
    const script = [...before, buildRemoteKillScript(2 ** 30, [], claims)].join('\n')
    const [shell, args] = busybox ? [busybox, ['sh', '-c', script]] : ['/bin/sh', ['-c', script]]
    return spawnSync(shell, args, { cwd: dir, encoding: 'utf8', timeout: 20_000 }).status
  }

  test(`the remote kill helper (${userland}) removes a claim where readlink does not take "--", also a relative one like an option`, async () => {
    await withClaims(async ({ dir, claims }) => {
      await symlink(claims[0].target, join(dir, '-n'))
      const noDashes = 'readlink() { [ "$1" != -- ] || return 1; command readlink "$@"; }'
      assert.equal(cleanUp(dir, [noDashes], [...claims, { path: '-n', target: claims[0].target }]), 0)
      assert.deepEqual(await readdir(dir), ['other.tar.gz'])
    })
  })

  test(`the remote kill helper (${userland}) keeps an entry that replaces the claim right after it was looked at`, async () => {
    // The competitor acts once, after the helper's first readlink of the claim.
    const replace = (by: string) =>
      `readlink() { command readlink "$@"; sftpb_rc=$?; [ -e ./done ] || { : > ./done; rm -f ./out.tar.gz; ${by}; }; return $sftpb_rc; }`
    await withClaims(async ({ dir, mine, claims }) => {
      assert.equal(cleanUp(dir, [replace('printf theirs > ./out.tar.gz')], claims.slice(0, 1)), 0)
      assert.equal(await readFile(mine, 'utf8'), 'theirs')
      assert.deepEqual((await readdir(dir)).sort(), ['done', 'other.tar.gz', 'out.tar.gz'])
    })
    // The name is taken again while the entry is aside: neither is overwritten nor deleted.
    await withClaims(async ({ dir, mine, claims }) => {
      const again = 'mv() { command mv "$@"; [ "$1" != -f ] || printf again > ./out.tar.gz; }'
      assert.equal(cleanUp(dir, [replace('printf theirs > ./out.tar.gz'), again], claims.slice(0, 1)), 0)
      assert.equal(await readFile(mine, 'utf8'), 'again')
      const aside = (await readdir(dir)).filter((n) => n.startsWith('.sftpc-'))
      assert.equal(aside.length, 1)
      assert.equal(await readFile(join(dir, aside[0]), 'utf8'), 'theirs')
    })
  })
}

test('archive plans list the claim their command creates, so cancel can remove it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftpc-claim-'))
  try {
    await writeFile(join(dir, 'data.txt'), 'payload')
    const plan = buildCompressCommand(dir, ['data.txt'], 'out', 'tar.gz', { nonce: 'n1' })
    // No hard links; the job is killed (no trap runs) right before it moves the archive over its claim
    const wrappers = ['link() { return 1; }', 'ln() { [ "$1" = -s ] || return 1; command ln "$@"; }']
    wrappers.push('mv() { if [ "$1" != --help ]; then kill -KILL $$; fi; command mv "$@"; }')
    spawnSync('/bin/sh', ['-c', [...wrappers, plan.command].join('\n')])
    assert.deepEqual(plan.claims, [{ path: join(dir, 'out.tar.gz'), target: await readlink(join(dir, 'out.tar.gz')) }])
    const gz = buildExtractCommand(join(dir, 'x.gz'), dir, false, { mode: 'keep', nonce: 'n2' })
    assert.deepEqual(gz.claims, [{ path: join(dir, 'x'), target: '.sftpc-claim-n2/sftpc-claim-n2' }])
    assert.deepEqual(buildCompressCommand(dir, ['data.txt'], 'out', 'tar.gz', { replace: true }).claims, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
