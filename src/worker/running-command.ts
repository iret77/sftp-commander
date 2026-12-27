import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { lstat, readlink, rename, rm, unlink } from 'node:fs/promises'
import { t } from '../shared/i18n/index.ts'

/** Thrown (as the result) by a task that was stopped by `cancel()`. */
export class CancelledError extends Error {
  readonly code = 'cancelled'
  constructor() {
    super(t('worker.archive.cancelled'))
    this.name = 'CancelledError'
  }
}

export function isCancelled(err: unknown): boolean {
  return err instanceof CancelledError
}

/** Work that runs until it ends by itself or `cancel()` stops it; there is no time limit. */
export interface RunningTask<T> {
  readonly result: Promise<T>
  /** Stops the work and resolves once it has stopped (and its temp files are removed). */
  cancel(): Promise<void>
}

/** How a shell command ended. */
export interface CommandOutcome {
  /** Exit status; null when the process was killed by a signal or could not be started. */
  code: number | null
  stdout: string
  stderr: string
  /** `cancel()` was called before the command ended by itself. */
  cancelled: boolean
  /** stdout grew beyond `maxBuffer`; the command was stopped. */
  overflow: boolean
}

export interface RunningCommand {
  readonly outcome: Promise<CommandOutcome>
  cancel(): Promise<void>
}

export interface CommandOptions {
  /** stdout beyond this many bytes stops the command and fails it (default 1 MiB). */
  maxBuffer?: number
  /** Temp files the command creates; removed when the command is cancelled. */
  tempPaths?: string[]
  /** Names the command claims with a symlink; removed on cancel only while they are still that symlink. */
  claims?: ClaimPath[]
}

/** A name a command claimed with a symlink to `target` (unique to the command) before publishing to it. */
export interface ClaimPath {
  path: string
  target: string
}

/** Time a cancelled command gets to exit after SIGTERM before it is killed with SIGKILL. */
export const KILL_GRACE_MS = 5000

/**
 * Maps an outcome to the command's stdout. A command that exited with status 0 counts as done,
 * also when `cancel()` came too late to stop it; any other end after `cancel()` is a cancellation.
 * Failures carry the command's stderr (not Node's "Command failed: <whole script>" text).
 */
export function expectSuccess(
  outcome: CommandOutcome,
  failure: (code: number | null) => string = () => t('worker.archive.commandFailed')
): string {
  if (outcome.code === 0 && !outcome.overflow) return outcome.stdout
  if (outcome.cancelled) throw new CancelledError()
  throw new Error(outcome.stderr.trim() || failure(outcome.code))
}

/** `failure`: the error message when the command failed without writing to stderr. */
export function commandTask<T>(
  command: RunningCommand,
  map: (stdout: string) => T,
  failure?: (code: number | null) => string
): RunningTask<T> {
  return {
    result: command.outcome.then((outcome) => map(expectSuccess(outcome, failure))),
    cancel: () => command.cancel()
  }
}

/**
 * Runs a shell script locally, without a time limit. The shell is started in its own process
 * group (`detached`, i.e. setsid), so `cancel()` reaches everything it started (tar, gzip, zip,
 * unzip, pipelines): SIGTERM to the whole group, SIGKILL after `KILL_GRACE_MS`. Killing only the
 * shell would leave the archiver running as an orphan.
 */
export function startLocalCommand(command: string, options: CommandOptions = {}): RunningCommand & { pid?: number } {
  const maxBuffer = options.maxBuffer ?? 1024 * 1024
  const child = spawn('/bin/sh', ['-c', command], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const pid = child.pid
  let stdout = ''
  let stderr = ''
  let overflow = false
  let cancelled = false
  let ended = false

  const signalGroup = (signal: NodeJS.Signals): void => {
    if (!pid || ended) return
    try {
      process.kill(-pid, signal)
    } catch {
      // the group is already gone
    }
  }

  let killTimer: ReturnType<typeof setTimeout> | null = null
  /** SIGTERM to the whole group now, SIGKILL to what is left after the grace period. */
  const stopGroup = (): void => {
    if (killTimer) return
    signalGroup('SIGTERM')
    killTimer = setTimeout(() => signalGroup('SIGKILL'), KILL_GRACE_MS)
  }

  // setEncoding decodes UTF-8 characters split across chunks correctly.
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (d: string) => {
    if (overflow) return
    stdout += d
    if (stdout.length > maxBuffer) {
      overflow = true
      stopGroup()
    }
  })
  child.stderr.on('data', (d: string) => {
    if (stderr.length < maxBuffer) stderr += d
  })

  const exited = new Promise<number | null>((resolve) => {
    const end = (code: number | null): void => {
      // From here on the group may be gone and its id reused: never signal it again.
      ended = true
      if (killTimer) clearTimeout(killTimer)
      resolve(code)
    }
    child.on('error', (err) => {
      stderr += err.message
      end(null)
    })
    // 'close' waits until every process holding the output pipes is gone, not just the shell.
    child.on('close', (code) => end(code))
  })

  const outcome = exited.then(async (code) => {
    if (cancelled && code !== 0) await removeLocalTemps(options.tempPaths, options.claims)
    return { code, stdout, stderr, cancelled, overflow }
  })

  return {
    pid,
    outcome,
    async cancel() {
      if (ended) return
      cancelled = true
      stopGroup()
      await outcome
    }
  }
}

async function removeLocalTemps(paths: string[] | undefined, claims: ClaimPath[] | undefined): Promise<void> {
  for (const p of paths ?? []) {
    await rm(p, { force: true }).catch(() => undefined)
  }
  // A claim is removed only while it still is the command's own symlink, never what replaced it: it is
  // moved to a private name first and looked at there, where nobody can replace it any more.
  for (const claim of claims ?? []) {
    if ((await readlink(claim.path).catch(() => null)) !== claim.target) continue
    const aside = `${claim.path.slice(0, claim.path.lastIndexOf('/') + 1)}.sftpc-${randomBytes(6).toString('hex')}`
    if (!(await rename(claim.path, aside).then(() => true, () => false))) continue
    if ((await readlink(aside).catch(() => null)) === claim.target) await unlink(aside).catch(() => undefined)
    // Someone else's entry goes back, unless the name is taken again (it then stays beside it)
    else if ((await lstat(claim.path).catch(() => null)) === null) await rename(aside, claim.path).catch(() => undefined)
  }
}
