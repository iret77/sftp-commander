import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { shellQuotePosix } from '../shared/file-utils.ts'
import { t } from '../shared/i18n/index.ts'
import type { ClaimPath, CommandOptions, CommandOutcome, RunningCommand } from './running-command.ts'

/** One remote command on its own exec channel. */
export interface ExecChannel {
  onStdout(cb: (chunk: Buffer) => void): void
  onStderr(cb: (chunk: Buffer) => void): void
  /** Called once, when the channel is closed (exit status, or null when unknown). */
  onClose(cb: (code: number | null) => void): void
  /** Writes `text` to the remote command's stdin, then ends its stdin (EOF). */
  endInput(text: string): void
  /**
   * Closes the channel. This does NOT stop the remote command: without a tty, sshd sends it no
   * SIGHUP, and a command that writes only to files (tar, zip) never notices the closed channel.
   */
  close(): void
  /** Set when the channel is still connecting: how long its connection and login may take. */
  connectLimitMs?: number
}

/**
 * Starts `command` with the remote user's shell (`$SHELL -c command`), its stdin connected to the
 * channel. Closing the channel, or losing the connection, ends that stdin (EOF).
 */
export type ExecOpener = (command: string) => Promise<ExecChannel>

/** Upper bound for the short helper command that stops a cancelled command (a protocol limit). */
const KILL_COMMAND_LIMIT_MS = 30_000
/** How long to wait for the cancelled command's channel to close after the kill helper ran. */
const CLOSE_WAIT_MS = 5000

/**
 * Shell code run on a second exec channel to stop a running command whose shell has PID `pid`.
 *
 * sshd (OpenSSH session.c) calls setsid() before it runs `$SHELL -c command`, so that shell leads
 * its own process group, and everything it starts (tar, gzip, zip, pipelines) is in that group:
 * SIGTERM goes to the whole group (`kill -TERM -<pgid>`, the form dash, bash and busybox all
 * accept), SIGKILL to what is left after a grace period. If the shell is not a group leader (a
 * server that does not call setsid), the shell and its descendants are signalled one by one
 * (`pgrep -P`). Afterwards the command's temp files are removed, also when SIGKILL left no chance
 * for the command's own cleanup trap.
 */
export function buildRemoteKillScript(pid: number, tempPaths: string[] = [], claims: ClaimPath[] = []): string {
  if (!Number.isInteger(pid) || pid <= 1) throw new Error(`invalid pid ${pid}`)
  const lines = [
    `sftpb_p=${pid}`,
    `sftpb_tree() { for sftpb_c in $(pgrep -P "$2" 2>/dev/null); do sftpb_tree "$1" "$sftpb_c"; done; kill "-$1" "$2" 2>/dev/null; }`,
    `if kill -0 "-$sftpb_p" 2>/dev/null; then`,
    `  sftpb_sig() { kill "-$1" "-$sftpb_p" 2>/dev/null; }`,
    `  sftpb_alive() { kill -0 "-$sftpb_p" 2>/dev/null; }`,
    `else`,
    `  sftpb_sig() { sftpb_tree "$1" "$sftpb_p"; }`,
    `  sftpb_alive() { kill -0 "$sftpb_p" 2>/dev/null; }`,
    `fi`,
    `sftpb_sig TERM`,
    `sftpb_i=0`,
    `while sftpb_alive && [ "$sftpb_i" -lt 10 ]; do sleep 0.5 2>/dev/null || sleep 1; sftpb_i=$((sftpb_i + 1)); done`,
    `if sftpb_alive; then sftpb_sig KILL; fi`
  ]
  if (tempPaths.length) {
    lines.push(`rm -f -- ${tempPaths.map((p) => shellQuotePosix(p)).join(' ')}`)
  }
  // A claimed name is removed only while it still is the command's own symlink, never what replaced it:
  // it is moved to a private name first and looked at there. Someone else's entry goes back, unless the
  // name is taken again (it then stays beside it). `-T`, where mv has it, never moves into a folder.
  // readlink gets no `--` (small BusyBox builds do not take it): every path starts with "/" or "./".
  if (claims.length) {
    lines.push(
      `sftpb_T=; if LC_ALL=C mv --help 2>&1 | grep -e '[[:space:]]-T' -e 'T]' >/dev/null 2>&1; then sftpb_T=-T; fi`,
      `sftpb_own() { [ -L "$1" ] && [ "$(readlink "$1" 2>/dev/null)" = "$2" ]; }`,
      `sftpb_drop() {`,
      `  sftpb_own "$1" "$3" || return 0`,
      `  mv -f $sftpb_T -- "$1" "$2" 2>/dev/null || return 0`,
      `  if sftpb_own "$2" "$3"; then rm -f -- "$2"`,
      `  elif [ ! -e "$1" ] && [ ! -L "$1" ]; then mv -n $sftpb_T -- "$2" "$1" 2>/dev/null; fi`,
      `}`
    )
  }
  for (const claim of claims) {
    const path = claim.path.startsWith('/') ? claim.path : `./${claim.path}`
    const aside = `${path.slice(0, path.lastIndexOf('/') + 1)}.sftpc-${randomBytes(6).toString('hex')}`
    lines.push(`sftpb_drop ${[path, aside, claim.target].map((w) => shellQuotePosix(w)).join(' ')}`)
  }
  lines.push('exit 0')
  return lines.join('\n')
}

/**
 * Separates the PID line a remote command prints first (`<marker><pid>`) from the command's real
 * output. Text is held back until the PID line is complete, so the marker never reaches the output,
 * also when it arrives split across chunks. Output a login script prints before it (a noisy
 * ~/.bashrc), even without a trailing newline, is passed on as normal output: the marker is found
 * anywhere, not only at the start of a line (it is random, so it cannot occur by chance). A shell that
 * traces its commands (`set -x`, `set -v`) may print the marker before the PID line; only a marker with
 * a PID and a line end after it counts. Without a PID line within the first `limit` characters the
 * held-back text is passed on and the PID stays unknown; a PID line that has begun is still awaited.
 */
export class PidLineStripper {
  /** The command shell's PID, once the PID line was seen. */
  pid: number | null = null
  /** The PID line was found (or given up on): everything from here on is plain output. */
  done = false
  private head = ''

  constructor(
    private readonly marker: string,
    private readonly limit = 64 * 1024
  ) {}

  /** Takes the next piece of (decoded) stdout and returns the part that is real output. */
  push(text: string): string {
    if (this.done) return text
    this.head += text
    let begun = false
    for (let at = this.head.indexOf(this.marker); at !== -1; at = this.head.indexOf(this.marker, at + 1)) {
      const start = at + this.marker.length
      // (a PID has at most 10 digits; the line end may be CR LF)
      const rest = this.head.slice(start, start + 12)
      const m = /^(\d{1,10})\r?\n/.exec(rest)
      if (m && Number(m[1]) > 1) {
        this.done = true
        this.pid = Number(m[1])
        const out = this.head.slice(0, at) + this.head.slice(start + m[0].length)
        this.head = ''
        return out
      }
      begun = start + rest.length === this.head.length && /^\d{0,10}\r?$/.test(rest)
    }
    if (this.head.length <= this.limit || begun || this.endsInMarker()) return ''
    return this.flush()
  }

  /** The held-back text ends with the beginning of the marker. */
  private endsInMarker(): boolean {
    for (let n = this.marker.length - 1; n > 0; n--) if (this.head.endsWith(this.marker.slice(0, n))) return true
    return false
  }

  /** The output ended (or the limit was reached): returns what is still held back. */
  flush(): string {
    this.done = true
    const out = this.head
    this.head = ''
    return out
  }
}

export interface RemoteCommandOptions extends CommandOptions {
  /**
   * Streams the output as it arrives instead of collecting it (for a command that runs until it
   * is stopped, such as `tail -F`): the outcome's stdout stays empty, `maxBuffer` does not apply,
   * and its stderr holds only an error from opening the channel. The PID line is never passed on.
   */
  onOutput?: (text: string, stream: 'stdout' | 'stderr') => void
}

/** The line the client sends to let a wrapped command start (see `startRemoteCommand`). */
const GO_LINE = 'go'

/** How long a server may take to acknowledge the channel, and then the shell to print the PID line. */
const HANDSHAKE_LIMIT_MS = 30_000
/** How long ssh may take to connect and log in: sshd's default LoginGraceTime. */
const OPENSSH_CONNECT_LIMIT_MS = 120_000

/**
 * Wraps `command` so that it is cancellable: the wrapper prints its shell's PID (`$$`) behind
 * `marker`, then waits for the go line on stdin and only then runs `command`, with stdin from
 * /dev/null as before. Without the go line (the client closed the channel, the connection is gone:
 * stdin ends) the wrapper exits before `command` has started. POSIX sh, also BusyBox ash.
 */
function wrapRemoteCommand(command: string, marker: string): string {
  return [
    `printf '%s%s\\n' '${marker}' "$$"`,
    `IFS= read -r sftpb_go || exit 1`,
    `[ "$sftpb_go" = ${GO_LINE} ] || exit 1`,
    `exec </dev/null`,
    command
  ].join('\n')
}

/**
 * Runs `command` remotely without a time limit and makes it cancellable. The command is wrapped
 * (`wrapRemoteCommand`) so that it prints its shell's PID first and starts only when the client
 * sends the go line. The client sends it once it has adopted the channel and read the PID, and
 * never after `cancel()`: until then, cancelling only has to close the channel, and the wrapper
 * exits without starting the command (also when the channel opens only after the cancel, or the
 * connection drops). Once the command runs, `cancel()` stops its process group with
 * `buildRemoteKillScript` over a second exec channel, removes its temp files and closes the
 * channel. Closing the channel alone would leave a running command running (an archiver, a
 * `tail -F`).
 */
export function startRemoteCommand(open: ExecOpener, command: string, options: RemoteCommandOptions = {}): RunningCommand {
  const maxBuffer = options.maxBuffer ?? 1024 * 1024
  const onOutput = options.onOutput
  const marker = `${randomBytes(8).toString('hex')} PID `
  const wrapped = wrapRemoteCommand(command, marker)

  let channel: ExecChannel | null = null
  let stdout = ''
  let stderr = ''
  const pidLine = new PidLineStripper(marker)
  let overflow = false
  let cancelled = false
  let ended = false
  // The go line was sent: the command may be running. `withheld`: it will never be sent.
  let released = false
  let withheld = false
  let resolveClosed: (code: number | null) => void = () => undefined
  const closed = new Promise<number | null>((resolve) => {
    resolveClosed = resolve
  })
  let cancelPromise: Promise<void> | null = null
  // Decoders keep a UTF-8 character that is split across two chunks intact.
  const stdoutDecoder = new StringDecoder('utf8')
  const stderrDecoder = new StringDecoder('utf8')

  const appendStdout = (text: string): void => {
    if (overflow || !text) return
    if (onOutput) {
      onOutput(text, 'stdout')
      return
    }
    stdout += text
    if (stdout.length > maxBuffer) {
      overflow = true
      void cancelOnce()
    }
  }

  const onStdout = (chunk: Buffer): void => {
    const wasDone = pidLine.done
    const text = pidLine.push(stdoutDecoder.write(chunk))
    if (!wasDone && pidLine.done) {
      if (pidLine.pid !== null) {
        // The PID is known, so the command can be stopped: unless the job was cancelled
        // meanwhile, let it start.
        if (!withheld && !ended && channel) {
          clearTimeout(handshakeTimer)
          released = true
          channel.endInput(`${GO_LINE}\n`)
        }
      } else {
        // No PID line within `limit` characters: a command that could not be stopped is never
        // started. Closing the channel ends the wrapper before it runs the command.
        failHandshake()
      }
    }
    appendStdout(text)
  }

  const onStderr = (chunk: Buffer): void => {
    const text = stderrDecoder.write(chunk)
    if (onOutput) {
      if (text) onOutput(text, 'stderr')
    } else if (stderr.length < maxBuffer) {
      stderr += text
    }
  }

  // A wrapper that never prints its PID line (a broken login shell, a server that swallows it)
  // would leave the job waiting for ever: after its time limit it is ended without starting.
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined
  const failHandshake = (): void => {
    clearTimeout(handshakeTimer)
    if (released || withheld || ended) return
    withheld = true
    stderr += t('worker.ssh.commandHandshakeFailed')
    channel?.close()
    // Never wait for the server here: one that does not acknowledge the close would keep the job open.
    finish(null)
  }

  const finish = (exitCode: number | null): void => {
    if (ended) return
    ended = true
    clearTimeout(handshakeTimer)
    // A command that never got the go line did not run: its exit status says nothing about success.
    const code = released ? exitCode : null
    appendStdout(pidLine.flush())
    resolveClosed(code)
  }

  // The deadline runs from here, so a server that never acknowledges the exec channel cannot keep the
  // job open either.
  handshakeTimer = setTimeout(failHandshake, HANDSHAKE_LIMIT_MS)
  void open(wrapped).then(
    (ch) => {
      if (withheld || ended) {
        // Opened only after the job was cancelled or had ended: the wrapper still waits for the go
        // line, so closing the channel ends it before its command started. Nothing is attached:
        // nothing it prints reaches the job.
        ch.close()
        return
      }
      channel = ch
      clearTimeout(handshakeTimer)
      handshakeTimer = setTimeout(failHandshake, HANDSHAKE_LIMIT_MS + (ch.connectLimitMs ?? 0))
      ch.onStdout(onStdout)
      ch.onStderr(onStderr)
      ch.onClose(finish)
    },
    (err: unknown) => {
      stderr += err instanceof Error ? err.message : String(err)
      finish(null)
    }
  )

  const stop = async (): Promise<void> => {
    if (!released) {
      // The command has not started and never will: no go line after this point.
      withheld = true
      if (!channel) {
        finish(null)
        return
      }
    } else if (pidLine.pid && !ended) {
      await runKillHelper(open, buildRemoteKillScript(pidLine.pid, options.tempPaths, options.claims))
    }
    channel?.close()
    await Promise.race([closed, delay(CLOSE_WAIT_MS)])
    finish(null)
  }

  const cancelOnce = (): Promise<void> => {
    if (ended) return Promise.resolve()
    if (!overflow) cancelled = true
    cancelPromise ??= stop()
    return cancelPromise
  }

  const outcome = closed.then((code) => ({ code, stdout, stderr, cancelled, overflow }) satisfies CommandOutcome)

  return {
    outcome,
    async cancel() {
      await cancelOnce()
      await outcome
    }
  }
}

/**
 * Runs the kill helper and waits until it has finished (bounded, as the connection may be gone; a
 * helper that first has to log in gets that time on top).
 * A helper channel that opens only after that bound is closed at once and never adopted.
 */
async function runKillHelper(open: ExecOpener, script: string): Promise<void> {
  let ch: ExecChannel | null = null
  let settled = false
  let limit: ReturnType<typeof setTimeout> | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      limit = setTimeout(resolve, KILL_COMMAND_LIMIT_MS)
      open(script).then((c) => {
        if (settled) {
          c.close()
          return
        }
        ch = c
        if (c.connectLimitMs) {
          clearTimeout(limit)
          limit = setTimeout(resolve, KILL_COMMAND_LIMIT_MS + c.connectLimitMs)
        }
        c.onStdout(() => undefined)
        c.onStderr(() => undefined)
        c.onClose(() => resolve())
        c.endInput('')
      }, reject)
    })
  } catch {
    // connection gone: nothing more can be done remotely
  } finally {
    clearTimeout(limit)
    settled = true
    ;(ch as ExecChannel | null)?.close()
  }
}

/**
 * Collects the output lines of a command (a search) for at most `budgetMs`, or until `signal`
 * aborts; then the command is stopped for real. Returns the complete lines found so far, and
 * whether the time budget cut the command off.
 */
export async function collectLinesWithBudget(
  command: RunningCommand,
  budgetMs: number,
  signal?: AbortSignal
): Promise<{ lines: string[]; cutOff: boolean }> {
  let cutOff = false
  const budget = setTimeout(() => {
    cutOff = true
    void command.cancel()
  }, budgetMs)
  const onAbort = (): void => void command.cancel()
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort)
  const outcome = await command.outcome.finally(() => {
    clearTimeout(budget)
    signal?.removeEventListener('abort', onAbort)
  })
  let stdout = outcome.code === 0 || outcome.cancelled ? outcome.stdout : ''
  // A stopped command may have been cut off in the middle of a line.
  if (outcome.cancelled && !stdout.endsWith('\n')) stdout = stdout.slice(0, stdout.lastIndexOf('\n') + 1)
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  return { lines, cutOff: cutOff && outcome.cancelled }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Exec channels over the system OpenSSH client: one `ssh <args> -- <command>` process per command,
 * whose stdin ssh forwards to the remote command. Closing a channel ends that local ssh process
 * (the remote command's stdin ends, but a running command keeps running; see `ExecChannel.close`).
 */
export function openSshExecOpener(sshArgs: string[], binary = 'ssh'): ExecOpener {
  return async (command) => {
    const proc = spawn(binary, [...sshArgs, '--', command], { stdio: ['pipe', 'pipe', 'pipe'] })
    // Writing to an ssh that has already exited fails with EPIPE; 'close' reports the end.
    proc.stdin.on('error', () => undefined)
    let closeCb: ((code: number | null) => void) | null = null
    let closedWith: { code: number | null } | null = null
    let spawnError = ''
    const stderrCbs: Array<(chunk: Buffer) => void> = []
    proc.on('error', (err) => {
      spawnError = err.message
      for (const cb of stderrCbs) cb(Buffer.from(spawnError))
      if (proc.pid === undefined && !closedWith) {
        // ssh could not be started at all: no 'close' follows
        closedWith = { code: null }
        closeCb?.(null)
      }
    })
    proc.on('close', (code) => {
      if (closedWith) return
      closedWith = { code }
      closeCb?.(code)
    })
    return {
      connectLimitMs: OPENSSH_CONNECT_LIMIT_MS,
      onStdout: (cb) => {
        proc.stdout.on('data', cb)
      },
      onStderr: (cb) => {
        stderrCbs.push(cb)
        proc.stderr.on('data', cb)
        if (spawnError) cb(Buffer.from(spawnError))
      },
      onClose: (cb) => {
        closeCb = cb
        if (closedWith) cb((closedWith as { code: number | null }).code)
      },
      endInput: (text) => {
        if (!proc.stdin.writableEnded) proc.stdin.end(text)
      },
      close: () => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM')
      }
    }
  }
}
