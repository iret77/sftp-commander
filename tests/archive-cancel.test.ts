import './helpers/isolated-home.ts'
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises'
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

test('local compress is a job without time limit: the request answers at once, a run that outlives any fixed limit ends as done', async () => {
  await withFakeTools(async ({ root, bin, pidsFile }) => {
    // tar runs until the test releases it. Meanwhile a fake clock moves 15 minutes on, far beyond
    // the fixed limits this used to have (Orca's 30 s request timeout, 60 s, 120 s, 180 s): a
    // reintroduced timer-based limit fires and ends the job before tar is released.
    const release = join(root, 'release')
    await fakeTool(bin, 'tar', { thenRun: REAL_TAR, untilFile: release })
    await mkdir(join(root, 'docs'))
    await writeFile(join(root, 'docs', 'a.txt'), 'A')
    const realTimeout = globalThis.setTimeout
    const realSleep = (ms: number) => new Promise((r) => realTimeout(r, ms))
    const worker = await newWorker()
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() })
    try {
      // (performance.now is not faked)
      const started = performance.now()
      const res = await worker.request('fs.compress', {
        side: 'local',
        cwd: root,
        names: ['docs'],
        archiveName: 'bundle',
        format: 'tar.gz'
      })
      assert.ok(performance.now() - started < 1500, 'fs.compress answers at once, without waiting for tar')
      assert.equal(typeof res.jobId, 'string')
      assert.equal(res.archivePath, join(root, 'bundle.tar.gz'))
      const [tarPid] = await (async () => {
        for (let i = 0; i < 400 && (await readPids(pidsFile)).length === 0; i++) await realSleep(25)
        return readPids(pidsFile)
      })()
      assert.ok(tarPid && isRunning(tarPid), 'tar runs')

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
      mock.timers.reset()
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

/** An exec channel the test drives by hand; records whether anything was attached and closing. */
interface FakeChannel extends ExecChannel {
  closed: boolean
  attached: boolean
  stdout(text: string): void
  exit(code: number | null): void
}

function fakeChannel(): FakeChannel {
  let stdoutCb: (chunk: Buffer) => void = () => undefined
  let closeCb: (code: number | null) => void = () => undefined
  const ch: FakeChannel = {
    closed: false,
    attached: false,
    onStdout: (cb) => {
      ch.attached = true
      stdoutCb = cb
    },
    onStderr: () => undefined,
    onClose: (cb) => {
      closeCb = cb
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

for (const when of ['after cancel gave up waiting for it', 'after the job ended'] as const) {
  test(`remote exec: a channel that opens only ${when} is not adopted; its command is stopped`, async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const { open, pending } = heldOpener()
      const run = startRemoteCommand(open, 'tar -czf /srv/x.tar.gz docs', { tempPaths: ['/srv/x.tar.gz'] })
      await settle()
      assert.equal(pending.length, 1, 'the command channel is being opened')
      const cancelled = run.cancel()
      await settle()
      // cancel waits (bounded) for the command's PID, which never comes: the channel is not open.
      mock.timers.tick(30_000)
      await settle()
      const late = fakeChannel()
      if (when === 'after cancel gave up waiting for it') pending[0].open(late)
      await settle()
      mock.timers.tick(5_000)
      await settle()
      const outcome = await run.outcome
      assert.equal(outcome.cancelled, true)
      if (when === 'after the job ended') pending[0].open(late)
      await settle()

      // The late channel's command started anyway: its PID line is read, the kill helper stops it.
      late.stdout(`${MARKER_RE.exec(pending[0].command)?.[0]}4242\nlate output\n`)
      await settle()
      assert.equal(pending.length, 2, 'a kill helper is started for the late command')
      assert.ok(pending[1].command.includes('sftpb_p=4242'), 'the helper stops the late command')
      assert.ok(pending[1].command.includes(`rm -f -- '/srv/x.tar.gz'`), 'and removes its temp file')
      assert.equal(late.closed, false, 'the late channel stays open until the helper ran')
      const helper = fakeChannel()
      pending[1].open(helper)
      await settle()
      helper.exit(0)
      await settle()
      assert.equal(late.closed, true, 'the late channel is closed')
      assert.equal(helper.closed, true)
      assert.equal((await run.outcome).stdout, '', 'nothing from the late channel reaches the job')
      await cancelled
    } finally {
      mock.timers.reset()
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
