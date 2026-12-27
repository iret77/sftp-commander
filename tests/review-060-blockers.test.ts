import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { t } from '../src/shared/i18n/index.ts'
import { hasNoReplaceRename, renameLocalNoOverwrite } from '../src/worker/local-fs.ts'
import { type ExecChannel, PidLineStripper, startRemoteCommand } from '../src/worker/remote-exec.ts'

/** A channel the test drives: what it printed, whether the go line was sent, and its close. */
function fakeChannel() {
  let out: (b: Buffer) => void = () => undefined
  let close: (code: number | null) => void = () => undefined
  const state = { input: null as string | null, closed: false }
  const ch: ExecChannel = {
    onStdout: (cb) => (out = cb),
    onStderr: () => undefined,
    onClose: (cb) => (close = cb),
    endInput: (text) => (state.input = text),
    close: () => {
      if (state.closed) return
      state.closed = true
      close(null)
    }
  }
  return { ch, state, print: (text: string) => out(Buffer.from(text)), exit: (code: number) => close(code) }
}

test('PidLineStripper: a login banner without a trailing newline does not hide the PID line', () => {
  const marker = '0123456789abcdef PID '
  const stripper = new PidLineStripper(marker)
  const out = stripper.push(`Welcome to the server${marker}4242\nresult\n`)
  assert.equal(stripper.pid, 4242)
  assert.equal(out, 'Welcome to the serverresult\n')
})

test('PidLineStripper: a traced printf before the PID line, or a PID line across the limit, still yields the PID', () => {
  const marker = '0123456789abcdef PID '
  for (const trace of [`+ printf '%s%s\\n' '${marker}' 4242\n`, `printf '%s%s\\n' '${marker}' "$$"\n`, `${marker}12x\n`, `${marker}\n`]) {
    const stream = `${trace}${marker}4242\r\nresult\n`
    for (let cut = 0; cut <= stream.length; cut++) {
      const stripper = new PidLineStripper(marker)
      const out = stripper.push(stream.slice(0, cut)) + stripper.push(stream.slice(cut))
      assert.equal(stripper.pid, 4242, `${JSON.stringify(trace)} cut at ${cut}`)
      assert.equal(out, `${trace}result\n`)
    }
  }
  const noise = 'x'.repeat(90)
  const line = `${marker}4242\n`
  for (let cut = 1; cut < line.length; cut++) {
    const stripper = new PidLineStripper(marker, 64)
    assert.equal(stripper.push(noise + line.slice(0, cut)), '', 'a PID line that has begun is awaited')
    assert.equal(stripper.push(`${line.slice(cut)}ok\n`), `${noise}ok\n`)
    assert.equal(stripper.pid, 4242)
  }
})

test('startRemoteCommand: a slow login over a new ssh connection does not use up the time for the PID line', async () => {
  const { mock } = await import('node:test')
  mock.timers.enable({ apis: ['setTimeout'] })
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
  }
  try {
    const { ch, state, print, exit } = fakeChannel()
    let wrapped = ''
    const opened: ExecChannel[] = []
    const helper = fakeChannel()
    const run = startRemoteCommand(async (cmd) => {
      wrapped ||= cmd
      const channel = { ...(opened.length ? helper.ch : ch), connectLimitMs: 120_000 }
      opened.push(channel)
      return channel
    }, 'true')
    await settle()
    mock.timers.tick(110_000)
    const marker = /[0-9a-f]{16} PID /.exec(wrapped)?.[0]
    print(`${marker}31337\n`)
    assert.equal(state.input, 'go\n', 'started after a login of 110 s')
    // The helper that stops the command logs in as slowly.
    const cancelled = run.cancel()
    await settle()
    mock.timers.tick(110_000)
    await settle()
    assert.equal(helper.state.closed, false, 'the kill helper gets its login time too')
    helper.exit(0)
    await settle()
    exit(0)
    await cancelled

    // A login that never ends is given up.
    const silent = fakeChannel()
    const never = startRemoteCommand(async () => ({ ...silent.ch, connectLimitMs: 120_000 }), 'true')
    await settle()
    mock.timers.tick(151_000)
    assert.ok((await never.outcome).stderr.includes(t('worker.ssh.commandHandshakeFailed')))
  } finally {
    mock.timers.reset()
  }
})

test('startRemoteCommand: the command starts after a banner without newline, and never without a PID', async () => {
  // Banner glued to the PID line: the go line is sent.
  {
    const { ch, state, print, exit } = fakeChannel()
    let wrapped = ''
    const run = startRemoteCommand(async (cmd) => ((wrapped = cmd), ch), 'true')
    await new Promise((r) => setTimeout(r, 0))
    const marker = /printf '%s%s\\n' '([^']+)'/.exec(wrapped)?.[1] ?? ''
    assert.ok(marker, 'the wrapper prints a marker')
    print(`Last login: today${marker}31337\n`)
    assert.equal(state.input, 'go\n', 'released once the PID is known')
    exit(0)
    assert.equal((await run.outcome).code, 0)
  }
  // Only output, no PID line within the limit: never released, the job ends with a clear error.
  {
    const { ch, state, print } = fakeChannel()
    const run = startRemoteCommand(async () => ch, 'true')
    await new Promise((r) => setTimeout(r, 0))
    print('x'.repeat(70 * 1024))
    assert.equal(state.input, null, 'a command whose PID is unknown is never started')
    assert.equal(state.closed, true)
    const outcome = await run.outcome
    assert.ok(outcome.stderr.includes(t('worker.ssh.commandHandshakeFailed')), outcome.stderr)
  }
})

test('startRemoteCommand: a wrapper that never prints its PID line ends the job instead of hanging', async () => {
  const { mock } = await import('node:test')
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const { ch, state } = fakeChannel()
    const run = startRemoteCommand(async () => ch, 'true')
    await Promise.resolve()
    await Promise.resolve()
    mock.timers.tick(31_000)
    const outcome = await run.outcome
    assert.equal(state.input, null)
    assert.equal(state.closed, true)
    assert.ok(outcome.stderr.includes(t('worker.ssh.commandHandshakeFailed')), outcome.stderr)
  } finally {
    mock.timers.reset()
  }
})

test('local no-replace rename: a vanished source and a foreign file under the new name are no success', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftpc-noreplace-'))
  try {
    const src = join(dir, 'a.txt')
    const dst = join(dir, 'b.txt')
    await writeFile(src, 'mine')
    await assert.rejects(
      () =>
        renameLocalNoOverwrite(src, dst, {
          noHardLinks: true,
          // The helper fails; meanwhile the source vanished and another process created the new name.
          renameNoReplace: async () => {
            await rm(src)
            await writeFile(dst, 'foreign')
            return { code: 1, stderr: 'mv: cannot stat' }
          }
        }),
      (err: unknown) => err instanceof Error
    )
    assert.equal(await readFile(dst, 'utf8'), 'foreign', 'the foreign file is untouched')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('local no-replace rename: an mv without --no-copy is never used (it copies and deletes on EXDEV)', async () => {
  const bin = await mkdtemp(join(tmpdir(), 'sftpc-fake-mv-'))
  const saved = process.env.PATH
  try {
    await mkdir(bin, { recursive: true })
    const fake = join(bin, 'mv')
    await writeFile(
      fake,
      '#!/bin/sh\ncase "$1" in --version) echo "mv (GNU coreutils) 9.0";; --help) echo "  -n, --no-clobber";; esac\n'
    )
    await chmod(fake, 0o755)
    process.env.PATH = `${bin}:${saved}`
    assert.equal(await hasNoReplaceRename(), false, 'coreutils 9.0 without --no-copy')
  } finally {
    process.env.PATH = saved
    await rm(bin, { recursive: true, force: true })
  }
})

test('startRemoteCommand: a server that never acknowledges the exec channel, or its close, cannot keep the job open', async () => {
  const { mock } = await import('node:test')
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    // The exec channel never opens.
    const never = startRemoteCommand(() => new Promise<ExecChannel>(() => undefined), 'true')
    mock.timers.tick(31_000)
    const a = await never.outcome
    assert.equal(a.code, null)
    assert.ok(a.stderr.includes(t('worker.ssh.commandHandshakeFailed')), a.stderr)

    // The channel opens, never prints a PID line, and ignores the close.
    const { ch, state } = fakeChannel()
    const silent: ExecChannel = { ...ch, close: () => (state.closed = true) }
    const run = startRemoteCommand(async () => silent, 'true')
    await Promise.resolve()
    await Promise.resolve()
    mock.timers.tick(31_000)
    const b = await run.outcome
    assert.equal(state.closed, true)
    assert.equal(state.input, null)
    assert.equal(b.code, null)
  } finally {
    mock.timers.reset()
  }
})

test('startRemoteCommand: exit status 0 of a command that never got the go line is no success', async () => {
  const { ch, exit } = fakeChannel()
  const run = startRemoteCommand(async () => ch, 'true')
  await new Promise((r) => setTimeout(r, 0))
  exit(0)
  assert.equal((await run.outcome).code, null)
})

test('local no-replace rename: a folder that gains an entry while it is renamed is still reported as renamed', async () => {
  const { rename: fsRename } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'sftpc-dirmove-'))
  try {
    const src = join(dir, 'a')
    const dst = join(dir, 'b')
    await mkdir(src)
    await renameLocalNoOverwrite(src, dst, {
      noHardLinks: true,
      renameNoReplace: async (from, to) => {
        await fsRename(from, to)
        await writeFile(join(to, 'arrived-meanwhile.txt'), 'x')
        return { code: 0, stderr: '' }
      }
    })
    assert.equal(await readFile(join(dst, 'arrived-meanwhile.txt'), 'utf8'), 'x')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
