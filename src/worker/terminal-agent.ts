import { randomBytes } from 'node:crypto'
import { mkdtemp, open, readdir, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, posix, relative, sep } from 'node:path'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import { looksBinary, posixBasename, posixDirname, posixJoin, shellQuotePosix } from '../shared/file-utils.ts'
import { t } from '../shared/i18n/index.ts'
import type { HostProfile, Side } from '../shared/types.ts'
import type {
  HandoffAgentOption,
  HandoffContentMode,
  HandoffInfo,
  HandoffJobState,
  HandoffStartInput,
  HandoffWorkspaceOption
} from '../terminal-agent-protocol.ts'
import { findFocusedWorkspace, mapOrcaHostId, matchesByFolderOnly, type OrcaWorkspaceRow } from '../shared/workspace-follow.ts'
import { findPairedWorkspace, OrcaCommandUnansweredError, runOrcaCliAction } from './host-discovery.ts'
import { shellWord } from './ssh-config.ts'
import type { OpenSshTarget } from './ssh-sftp-client.ts'
import { type RemoteTransport, SFTP_OPEN_FLAGS } from './transport-types.ts'

/** Orca's limit for a terminal command and an agent prompt (PLUGIN_HOST_TEXT_MAX_LENGTH). */
export const HOST_TEXT_LIMIT = 4096
/** At most this much is read from the end of a file for "last lines in the prompt". */
export const TAIL_READ_CAP = 200 * 1024
/** Local copies handed to an agent are removed after this long, or when the plugin stops. */
export const HANDOFF_COPY_MAX_AGE_MS = 24 * 60 * 60 * 1000
export const HANDOFF_DIR_PREFIX = 'sftp-commander-handoff-'
/** Private folders with an excerpt on an agent's server, in the home folder of the SFTP user there. */
const EXCERPT_BASE = '.cache/sftp-commander'
const EXCERPT_DIR_RE = /^handoff-[0-9a-f]{32}$/
const EXCERPT_FILE = 'excerpt.txt'
const LAST_AGENT_KEY = 'sftp.lastAgent.v1'
const COPY_CHUNK = 256 * 1024
/** A running job nobody polls for this long is cancelled (its panel closed). */
const JOB_LEASE_MS = 30_000
/** Longest a single `agent.handoffInfo` request stays open, well below Orca's 30 s panel limit. */
const INFO_SLICE_MS = 20_000
/** Finished jobs are kept this long for a late status poll. */
const JOB_KEEP_MS = 5 * 60_000

/** Agent ids Orca knows (its agent catalog), with their product names. */
const COMMON_AGENTS: HandoffAgentOption[] = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'gemini', label: 'Gemini CLI' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'copilot', label: 'GitHub Copilot CLI' },
  { id: 'cursor', label: 'Cursor CLI' },
  { id: 'droid', label: 'Droid' },
  { id: 'qwen-code', label: 'Qwen Code' }
]

type HandleFn = <K extends keyof import('orca').PluginRequests>(
  name: K,
  fn: (
    input: import('orca').PluginRequestInput<K>,
    context?: PanelRequestContext
  ) => import('orca').PluginRequestOutput<K> | Promise<import('orca').PluginRequestOutput<K>>
) => void

export interface TerminalAgentDeps {
  orca: OrcaWorkerApi
  handle: HandleFn
  getHostProfile(hostId: string): Promise<HostProfile>
  /** The host's open connection, if it has one (never connects). */
  liveTransport(hostId: string): (RemoteTransport & { openSshRoute?: OpenSshTarget | null }) | null
  /** How OpenSSH reaches the host when no connection tells (ssh-sftp-client's resolveTerminalSshRoute). */
  terminalSshRoute(profile: HostProfile): Promise<OpenSshTarget>
  /** The host's connection, opened when needed. */
  resolveTransport(hostId: string): Promise<RemoteTransport>
  /** The host profiles as known now; `refresh` asks Orca and ssh_config again (as following does). */
  getHosts(refresh: boolean): Promise<HostProfile[]>
}

interface Job {
  state: HandoffJobState
  abort: AbortController
  lastPoll: number
  endedAt: number | null
}

const jobs = new Map<string, Job>()
/** Handoff data being prepared, until it is delivered, cancelled or no longer asked for. */
const infoJobs = new Map<string, { info: Promise<HandoffInfo>; waiting: number; lastPoll: number }>()
const copyDirs = new Map<string, ReturnType<typeof setTimeout>>()
/** An excerpt whose server cannot be reached when it is due is tried again this often. */
const EXCERPT_RETRY_MS = 10 * 60 * 1000
/** The excerpts not removed yet, so a later run of the plugin removes them too. */
const EXCERPTS_KEY = 'sftp.handoffExcerpts.v1'
interface ExcerptDir {
  hostId: string
  dir: string
  dueAt: number
  /** The connection it was written over, used as long as that is open. */
  remote?: RemoteTransport
  timer?: ReturnType<typeof setTimeout>
}
/** Excerpts on agents' servers, by host and folder. */
const excerptDirs = new Map<string, ExcerptDir>()
let excerptsRestored: Promise<void> = Promise.resolve()
let activeDeps: TerminalAgentDeps | null = null
let leaseTimer: ReturnType<typeof setInterval> | null = null

function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// ------------------------------------------------------------------ terminal commands

/**
 * A PowerShell string literal, as Orca quotes one (quotePowerShellLiteral in its
 * shared/shell/launch/powershell-native-argument.js): PowerShell also ends a single-quoted string at
 * the typographic single quotes U+2018 to U+201B, so each of them is doubled like `'`; a value with
 * a line break becomes a double-quoted string with backtick escapes, which stays on one line.
 */
export function powerShellQuote(value: string): string {
  if (/[\r\n]/.test(value)) {
    const escaped = value.replace(/[`$"\u201C\u201D\u201E\r\n]/g, (char) =>
      char === '\r' ? '`r' : char === '\n' ? '`n' : `\`${char}`
    )
    return `"${escaped}"`
  }
  return `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`
}

function assertSafePath(path: string): void {
  // A control character (a newline above all) would end the command line typed into the terminal.
  if (/[\u0000-\u001f\u007f]/.test(path)) throw coded(t('handoff.error.unsafePath'), 'invalid_params')
}

/** The command that changes the new terminal's shell (the user's own) to `dir` on this computer. */
export function localTerminalCommand(dir: string, platform: NodeJS.Platform = process.platform): string {
  assertSafePath(dir)
  return platform === 'win32' ? `Set-Location -LiteralPath ${powerShellQuote(dir)}` : `cd ${shellQuotePosix(dir)}`
}

/** The remote command: change to `dir` and replace the remote shell by a login shell there. */
export function remoteShellCommand(dir: string): string {
  assertSafePath(dir)
  // A relative path never starts with "-" here, so cd cannot read it as an option.
  const absolute = dir.startsWith('/') ? dir : `./${dir}`
  return `cd ${shellQuotePosix(absolute)} && exec "$SHELL" -l`
}

/**
 * The argv of an interactive `ssh` that runs `remoteCommand` on a terminal: the route's options
 * without the transport's `-T` and `BatchMode=yes` (so ssh can ask for a password or a new host
 * key), with `-t` for a terminal.
 */
export function interactiveSshArgv(route: OpenSshTarget, remoteCommand: string): string[] {
  const args: string[] = []
  for (let i = 0; i < route.extraArgs.length; i++) {
    const arg = route.extraArgs[i]
    if (arg === '-T') continue
    if (arg === '-o' && /^BatchMode=/i.test(route.extraArgs[i + 1] ?? '')) {
      i++
      continue
    }
    args.push(arg)
  }
  // `--`: an alias that starts with `-` is no option.
  return ['ssh', ...args, '-t', '--', route.target, remoteCommand]
}

/** The local command line that opens an interactive ssh session in `dir` on the host. */
export function remoteTerminalCommand(argv: string[], platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return argv.map((w, i) => (i === 0 ? w : powerShellQuote(w))).join(' ')
  return argv.map(shellWord).join(' ')
}

// ------------------------------------------------------------------ workspaces

interface FocusedWorkspace {
  id: string
  name: string
  branch: string
}

async function focusedWorkspace(orca: OrcaWorkerApi): Promise<FocusedWorkspace> {
  const ctx = await orca.host.call('workspace.readContext', {}).catch(() => null)
  if (!ctx?.workspaceId) throw coded(t('handoff.error.noFocusedWorkspace'), 'unavailable')
  return { id: ctx.workspaceId, name: ctx.displayName || ctx.branch || ctx.workspaceId, branch: ctx.branch }
}

async function readWorkspaceList(orca: OrcaWorkerApi): Promise<{ workspaces: OrcaWorkspaceRow[]; truncated: boolean } | null> {
  if (!orca.host.has('workspace.list')) return null
  return orca.host.call('workspace.list', {}).catch(() => null)
}

async function listWorkspaces(orca: OrcaWorkerApi): Promise<OrcaWorkspaceRow[] | null> {
  return (await readWorkspaceList(orca))?.workspaces ?? null
}

/**
 * The `workspace.list` row of a workspace id from the context or from the handoff dialog, which may
 * name a workspace on a paired Orca server differently than `workspace.list` does.
 */
function workspaceRow(
  rows: readonly OrcaWorkspaceRow[] | null,
  workspace: { id: string; name?: string; branch?: string }
): OrcaWorkspaceRow | null {
  if (!rows) return null
  return findFocusedWorkspace({ workspaceId: workspace.id, displayName: workspace.name ?? '', branch: workspace.branch ?? '' }, rows)
}

/**
 * Where a workspace runs. `environmentId` is set for one only a paired Orca server lists: Orca's
 * plugin API refuses such a workspace, so terminals and agents start there through the `orca`
 * command.
 */
async function locateWorkspace(
  deps: TerminalAgentDeps,
  rows: readonly OrcaWorkspaceRow[] | null,
  workspace: { id: string; name?: string; branch?: string }
): Promise<{ row: OrcaWorkspaceRow | null; environmentId: string | null }> {
  const row = workspaceRow(rows, workspace)
  const context = { workspaceId: workspace.id, displayName: workspace.name ?? '', branch: workspace.branch ?? '' }
  if (row && !matchesByFolderOnly(context, rows)) return { row, environmentId: null }
  const hosts = await deps.getHosts(false).catch(() => [] as HostProfile[])
  const paired = await findPairedWorkspace(workspace.id, hosts).catch(() => null)
  if (!paired) return { row, environmentId: null }
  return { row: paired, environmentId: paired.hostId?.replace(/^runtime:/, '') ?? null }
}

const isLocalHostId = (hostId: string | null): boolean => !hostId || hostId === 'local'

/**
 * Whether two host profiles are the same machine: a Remote Orca Server that Orca runs over one of its
 * SSH hosts has a profile of its own, linked to that host by Orca's id for the SSH target.
 */
function isSameHost(hosts: readonly HostProfile[], a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false
  if (a === b) return true
  const targetOf = (id: string) => hosts.find((h) => h.id === id)?.orcaSshTargetId
  const target = targetOf(a)
  return target !== undefined && target === targetOf(b)
}

function requireHostMethod(orca: OrcaWorkerApi, method: string): void {
  if (!orca.host.has(method)) throw coded(t('handoff.error.unsupported', { method }), 'unavailable')
}

// ------------------------------------------------------------------ file access

interface FileReader {
  size: number
  read(buffer: Buffer, length: number, position: number): Promise<number>
  close(): Promise<void>
}

async function openReader(deps: TerminalAgentDeps, side: Side, path: string, hostId?: string): Promise<FileReader> {
  if (side === 'local') {
    const fh = await open(path, 'r')
    try {
      const st = await fh.stat()
      if (st.isDirectory()) throw coded(t('handoff.error.notAFile'), 'invalid_params')
      return {
        size: st.size,
        read: async (buffer, length, position) => (await fh.read(buffer, 0, length, position)).bytesRead,
        close: () => fh.close()
      }
    } catch (err) {
      await fh.close().catch(() => undefined)
      throw err
    }
  }
  if (!hostId) throw coded(t('worker.error.noRemoteHost'), 'invalid_params')
  const transport = await deps.resolveTransport(hostId)
  const st = await transport.stat(path)
  if (st.isDirectory) throw coded(t('handoff.error.notAFile'), 'invalid_params')
  const handle = await transport.openHandle(path, SFTP_OPEN_FLAGS.READ)
  return {
    size: st.size,
    read: (buffer, length, position) => transport.readChunk(handle, buffer, 0, length, position),
    close: () => transport.closeHandle(handle)
  }
}

/** Reads `length` bytes at `position`, or fewer at the end of the file. */
async function readFully(reader: FileReader, buffer: Buffer, length: number, position: number): Promise<number> {
  let done = 0
  while (done < length) {
    const chunk = buffer.subarray(done)
    const n = await reader.read(chunk, length - done, position + done)
    if (n <= 0) break
    done += n
  }
  return done
}

/** The last lines of the file, read from at most its last TAIL_READ_CAP bytes. */
export async function readTailLines(reader: FileReader): Promise<string[]> {
  const start = Math.max(0, reader.size - TAIL_READ_CAP)
  const length = reader.size - start
  const buffer = Buffer.alloc(length)
  const got = await readFully(reader, buffer, length, start)
  const bytes = buffer.subarray(0, got)
  if (looksBinary(bytes)) throw coded(t('handoff.error.binary'), 'invalid_params')
  let text = bytes.toString('utf8')
  // The first line is cut when reading started inside the file.
  if (start > 0) {
    const nl = text.indexOf('\n')
    text = nl >= 0 ? text.slice(nl + 1) : ''
  }
  const lines = text.split(/\r?\n/)
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  return lines
}

// ------------------------------------------------------------------ prompts

/**
 * Characters that would break a quoted one-line mention or hide text from the reader: control
 * characters, line and paragraph separators, bidirectional and zero-width marks, the BOM.
 */
const PROMPT_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g

/**
 * Untrusted text (a file name, a path, a host name) as one quoted line: double quotes and
 * backslashes are escaped and every character of PROMPT_UNSAFE is written visibly as `\uXXXX`, so a
 * name can neither end the line nor the quotes and say something of its own.
 */
export function promptQuote(value: string): string {
  return `"${value.replace(/["\\]/g, '\\$&').replace(PROMPT_UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}"`
}

/** A Markdown code fence longer than any backtick run in `text`, so nothing in it can close the fence. */
export function fenceFor(text: string): string {
  let longest = 0
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length)
  return '`'.repeat(Math.max(3, longest + 1))
}

/** What the agent is told about the file: host and path, quoted and labelled as untrusted data. */
function fileDataLines(path: string, host: string): string {
  return [
    t('handoff.prompt.untrusted'),
    t('handoff.prompt.host', { host: promptQuote(host) }),
    t('handoff.prompt.path', { path: promptQuote(path) })
  ].join('\n')
}

/** The task followed by host and path only. */
export function composePathPrompt(task: string, path: string, host: string, limit = HOST_TEXT_LIMIT): string {
  return finishPrompt(`${task}\n\n${fileDataLines(path, host)}`, limit)
}

/** The task followed by host, path and where the local copy lies. */
export function composeCopyPrompt(task: string, path: string, host: string, copyPath: string, limit = HOST_TEXT_LIMIT): string {
  return finishPrompt(
    `${task}\n\n${fileDataLines(path, host)}\n${t('handoff.prompt.copy', { copyPath: promptQuote(copyPath) })}`,
    limit
  )
}

/** The task followed by as many of the file's last lines as Orca's prompt limit allows. */
export function composeTailPrompt(task: string, lines: string[], path: string, host: string, limit = HOST_TEXT_LIMIT): string {
  return fitTail(task, lines, path, host, limit).prompt
}

/** The tail prompt, and the excerpt it holds. */
function fitTail(
  task: string,
  lines: string[],
  path: string,
  host: string,
  limit = HOST_TEXT_LIMIT
): { prompt: string; excerpt: string; count: number } {
  const head = `${task}\n\n${fileDataLines(path, host)}\n`
  const build = (excerpt: string, count: number) => {
    const fence = fenceFor(excerpt)
    return { prompt: `${head}${t('handoff.prompt.tailHeader', { count })}\n${fence}\n${excerpt}\n${fence}`, excerpt, count }
  }
  const fits = (excerpt: string, count: number) => build(excerpt, count).prompt.length <= limit
  if (!fits('', 0)) throw coded(t('handoff.error.promptTooLong', { limit }), 'invalid_params')
  const lastLines = (count: number) => lines.slice(lines.length - count).join('\n')
  let count = 0
  while (count < lines.length && fits(lastLines(count + 1), count + 1)) count++
  if (count === 0 && lines.length > 0) {
    // Not even the last line fits whole: give the longest end that does. A longer end never needs a
    // shorter fence, so the prompt only grows with it.
    const last = lines[lines.length - 1]
    // (never half of a character made of two UTF-16 units)
    const end = (length: number) => `…${last.slice(last.length - length).replace(/^[\udc00-\udfff]/, '')}`
    let low = 0
    let high = Math.min(last.length, limit)
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (fits(end(mid), 1)) low = mid
      else high = mid - 1
    }
    if (low > 0) return build(end(low), 1)
  }
  return build(lastLines(count), count)
}

/** The task followed by host, path and where the excerpt lies on the agent's server. */
function composeExcerptPrompt(task: string, path: string, host: string, excerptPath: string, count: number): string {
  return finishPrompt(
    `${task}\n\n${fileDataLines(path, host)}\n${t('handoff.prompt.tailFile', { count, excerptPath: promptQuote(excerptPath) })}`
  )
}

function finishPrompt(text: string, limit = HOST_TEXT_LIMIT): string {
  if (text.length > limit) throw coded(t('handoff.error.promptTooLong', { limit }), 'invalid_params')
  return text
}

// ------------------------------------------------------------------ local copies

function trackCopyDir(dir: string): void {
  const timer = setTimeout(() => void removeCopyDir(dir), HANDOFF_COPY_MAX_AGE_MS)
  timer.unref?.()
  copyDirs.set(dir, timer)
}

async function removeCopyDir(dir: string): Promise<void> {
  const timer = copyDirs.get(dir)
  if (timer) clearTimeout(timer)
  copyDirs.delete(dir)
  await rm(dir, { recursive: true, force: true }).catch(() => undefined)
}

/** Removes this user's handoff folders older than 24 h, also those an earlier run left behind. */
export async function sweepOldCopies(now = Date.now()): Promise<void> {
  const base = tmpdir()
  const names = await readdir(base).catch(() => [] as string[])
  const uid = process.getuid?.()
  for (const name of names) {
    if (!name.startsWith(HANDOFF_DIR_PREFIX)) continue
    const dir = join(base, name)
    const st = await stat(dir).catch(() => null)
    if (!st?.isDirectory()) continue
    if (uid !== undefined && st.uid !== uid) continue
    if (now - st.mtimeMs > HANDOFF_COPY_MAX_AGE_MS) await removeCopyDir(dir)
  }
}

/** Whether `child` is `parent` or lies in it, with symbolic links resolved. */
async function isInside(child: string, parent: string): Promise<boolean> {
  const [from, to] = await Promise.all([parent, child].map((p) => realpath(p).catch(() => p)))
  const rel = relative(from, to)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** A file name for the copy: the source's name, without anything a path could make of it. */
function copyFileName(sourcePath: string, side: Side): string {
  const name = (side === 'local' ? basename(sourcePath) : posixBasename(sourcePath)).replace(/[\u0000-\u001f\u007f/\\]/g, '_')
  return name && name !== '.' && name !== '..' ? name : 'file'
}

async function copyToPrivateFolder(
  reader: FileReader,
  sourcePath: string,
  side: Side,
  job: Job,
  workspacePaths: string[]
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), HANDOFF_DIR_PREFIX))
  trackCopyDir(dir)
  try {
    for (const workspace of workspacePaths) {
      if (await isInside(dir, workspace)) throw coded(t('handoff.error.copyInsideWorkspace', { path: dir }), 'action_failed')
    }
    const target = join(dir, copyFileName(sourcePath, side))
    const out = await open(target, 'wx', 0o600)
    try {
      const buffer = Buffer.alloc(COPY_CHUNK)
      let position = 0
      for (;;) {
        if (job.abort.signal.aborted) throw coded('cancelled', 'cancelled')
        const n = await reader.read(buffer, COPY_CHUNK, position)
        if (n <= 0) break
        await out.write(buffer, 0, n, position)
        position += n
        job.state.bytesDone = position
      }
    } finally {
      await out.close()
    }
    return target
  } catch (err) {
    await removeCopyDir(dir)
    throw err
  }
}

// ------------------------------------------------------------------ excerpts on an agent's server

const isInsidePosix = (child: string, parent: string): boolean => {
  const rel = posix.relative(parent, child)
  return rel !== '..' && !rel.startsWith('../')
}

async function removeExcerptDir(remote: RemoteTransport, dir: string): Promise<void> {
  await remote.unlink(posixJoin(dir, EXCERPT_FILE)).catch(() => undefined)
  await remote.rmdir(dir).catch(() => undefined)
}

async function storeExcerptDirs(deps: TerminalAgentDeps): Promise<void> {
  const list = [...excerptDirs.values()].map(({ hostId, dir, dueAt }) => ({ hostId, dir, dueAt }))
  await deps.orca.storage.set(EXCERPTS_KEY, list).catch(() => undefined)
}

/** Remembers an excerpt until it is removed: when it is due, else as soon as its server is connected again. */
function trackExcerptDir(deps: TerminalAgentDeps, excerpt: ExcerptDir): void {
  excerptDirs.set(`${excerpt.hostId}\n${excerpt.dir}`, excerpt)
  scheduleExcerptRemoval(deps, excerpt, Math.max(0, excerpt.dueAt - Date.now()))
}

function scheduleExcerptRemoval(deps: TerminalAgentDeps, excerpt: ExcerptDir, delay: number): void {
  clearTimeout(excerpt.timer)
  excerpt.timer = setTimeout(() => void removeExcerpt(deps, excerpt), delay)
  excerpt.timer.unref?.()
}

async function removeExcerpt(deps: TerminalAgentDeps, excerpt: ExcerptDir): Promise<void> {
  clearTimeout(excerpt.timer)
  const live = excerpt.remote?.isAlive ? excerpt.remote : deps.liveTransport(excerpt.hostId)
  if (live) {
    await removeExcerptDir(live, excerpt.dir)
    if ((await live.lstat(excerpt.dir).catch(() => undefined)) === null) {
      excerptDirs.delete(`${excerpt.hostId}\n${excerpt.dir}`)
      await storeExcerptDirs(deps)
      return
    }
  }
  scheduleExcerptRemoval(deps, excerpt, EXCERPT_RETRY_MS)
}

/** Takes over the excerpts an earlier run of the plugin could not remove. */
async function restoreExcerptDirs(deps: TerminalAgentDeps): Promise<void> {
  const stored: unknown = await deps.orca.storage.get(EXCERPTS_KEY).catch(() => null)
  for (const entry of Array.isArray(stored) ? (stored as Array<Partial<ExcerptDir> | null>) : []) {
    if (typeof entry?.hostId !== 'string' || typeof entry.dir !== 'string' || typeof entry.dueAt !== 'number') continue
    if (!entry.dir.startsWith('/') || !EXCERPT_DIR_RE.test(posixBasename(entry.dir))) continue
    trackExcerptDir(deps, { hostId: entry.hostId, dir: entry.dir, dueAt: entry.dueAt })
  }
}

/** Removes excerpts older than 24 h, also those an earlier run could not remove (no connection, a crash). */
async function sweepOldExcerpts(remote: RemoteTransport, base: string): Promise<void> {
  const { entries } = await remote.listDir(base).catch(() => ({ entries: [] }))
  for (const entry of entries) {
    if (!entry.isDirectory || entry.isSymlink || !EXCERPT_DIR_RE.test(entry.name)) continue
    if (Date.now() - entry.mtimeMs > HANDOFF_COPY_MAX_AGE_MS) await removeExcerptDir(remote, posixJoin(base, entry.name))
  }
}

/**
 * Writes the excerpt to a new private file on the agent's server and returns its path: `orca` takes a
 * prompt only as an argument, which other users of this computer can read, so no file content goes
 * there. The folder has an unpredictable name and is closed to other users before the file exists.
 * It is removed after 24 h or when the plugin stops; without a connection then, once there is one again.
 */
async function writeExcerpt(deps: TerminalAgentDeps, hostId: string, workspace: OrcaWorkspaceRow, excerpt: string): Promise<{
  path: string
  remove: () => Promise<void>
}> {
  const hosts = await deps.getHosts(false).catch(() => [] as HostProfile[])
  const name = hosts.find((h) => h.id === hostId)?.name ?? hostId
  const refuse = (cause: unknown) =>
    coded(t('handoff.error.excerptNotWritten', { host: name, detail: errorMessage(cause) }), 'action_failed')
  let remote: RemoteTransport
  let base: string
  try {
    remote = await deps.resolveTransport(hostId)
    // The connection must show the agent's file system: another machine or a restricted SFTP root would not have its workspace.
    const folder = await remote.realpath(workspace.path)
    if (!(await remote.stat(folder)).isDirectory) throw new Error(workspace.path)
    const home = await remote.realpath('.')
    await remote.mkdirRecursive(posixJoin(home, EXCERPT_BASE))
    base = await remote.realpath(posixJoin(home, EXCERPT_BASE))
    if (isInsidePosix(base, folder)) throw new Error(t('handoff.error.copyInsideWorkspace', { path: base }))
  } catch (err) {
    throw refuse(err)
  }
  await sweepOldExcerpts(remote, base)
  let dir: string
  try {
    // Fails when the name exists.
    dir = await remote.mkdir(base, `handoff-${randomBytes(16).toString('hex')}`)
  } catch (err) {
    throw refuse(err)
  }
  const tracked: ExcerptDir = { hostId, dir, dueAt: Date.now() + HANDOFF_COPY_MAX_AGE_MS, remote }
  const remove = (): Promise<void> => removeExcerpt(deps, tracked)
  await excerptsRestored
  trackExcerptDir(deps, tracked)
  await storeExcerptDirs(deps)
  try {
    const path = posixJoin(dir, EXCERPT_FILE)
    await remote.chmod(dir, '700')
    if (((await remote.stat(dir)).mode & 0o777) !== 0o700) throw new Error(`chmod 700 ${dir}`)
    const handle = await remote.openHandle(path, SFTP_OPEN_FLAGS.WRITE_CREATE_EXCL)
    try {
      await remote.chmod(path, '600')
      const bytes = Buffer.from(excerpt, 'utf8')
      await remote.writeChunk(handle, bytes, 0, bytes.length, 0)
    } catch (err) {
      await remote.closeHandle(handle).catch(() => undefined)
      throw err
    }
    await remote.closeHandle(handle)
    return { path, remove }
  } catch (err) {
    await remove()
    throw refuse(err)
  }
}

// ------------------------------------------------------------------ registration

export function registerTerminalAgent(deps: TerminalAgentDeps): void {
  const { orca, handle } = deps
  void sweepOldCopies()
  activeDeps = deps
  excerptsRestored = restoreExcerptDirs(deps)

  if (!leaseTimer) {
    leaseTimer = setInterval(() => {
      const now = Date.now()
      for (const [id, job] of jobs) {
        if (job.state.status === 'running' && now - job.lastPoll > JOB_LEASE_MS) job.abort.abort()
        if (job.endedAt !== null && now - job.endedAt > JOB_KEEP_MS) jobs.delete(id)
      }
      for (const [id, job] of infoJobs) if (!job.waiting && now - job.lastPoll > JOB_LEASE_MS) infoJobs.delete(id)
    }, 5_000)
    leaseTimer.unref?.()
  }

  async function hostLabel(side: Side, hostId?: string): Promise<string> {
    if (side === 'local') return t('handoff.localHost')
    if (!hostId) throw coded(t('worker.error.noRemoteHost'), 'invalid_params')
    return (await deps.getHostProfile(hostId)).name
  }

  /**
   * The plugin host profile the workspace runs on: null on this computer, a profile id for a host
   * mapped as following maps it (`ssh:<target>`, `runtime:<id>`), '' for a host with no profile.
   */
  async function workspaceHostProfileId(orcaHostId: string | null): Promise<string | null> {
    if (isLocalHostId(orcaHostId)) return null
    const hosts = await deps.getHosts(false).catch(() => [] as HostProfile[])
    let mapped = mapOrcaHostId(orcaHostId, hosts)
    if (!mapped) {
      // A host added in Orca since the last discovery: look again once.
      mapped = mapOrcaHostId(orcaHostId, await deps.getHosts(true).catch(() => hosts))
    }
    if (!mapped) return ''
    return mapped.kind === 'remote' ? mapped.host.id : null
  }

  handle('terminal.openHere', async (input) => {
    requireHostMethod(orca, 'terminal.create')
    const workspace = await focusedWorkspace(orca)
    const rows = await listWorkspaces(orca)
    const { row, environmentId } = await locateWorkspace(deps, rows, workspace)
    // The command runs on the workspace's host: on this computer, or on the host Orca reaches it on.
    const workspaceHost = row ? await workspaceHostProfileId(row.hostId) : null
    let command: string
    let title: string
    if (workspaceHost === null) {
      if (input.side === 'local') {
        const dir = input.isDirectory ? input.path : dirname(input.path)
        command = localTerminalCommand(dir)
        title = dir
      } else {
        if (!input.hostId) throw coded(t('worker.error.noRemoteHost'), 'invalid_params')
        const dir = input.isDirectory ? input.path : posixDirname(input.path)
        const remoteCommand = remoteShellCommand(dir)
        const profile = await deps.getHostProfile(input.hostId)
        const route = deps.liveTransport(input.hostId)?.openSshRoute ?? (await deps.terminalSshRoute(profile))
        command = remoteTerminalCommand(interactiveSshArgv(route, remoteCommand))
        title = `${profile.name}: ${dir}`
      }
    } else if (
      input.side === 'remote' &&
      input.hostId &&
      isSameHost(await deps.getHosts(false).catch(() => []), workspaceHost, input.hostId)
    ) {
      // The workspace runs on the shown host: its terminal is already there, no ssh.
      const dir = input.isDirectory ? input.path : posixDirname(input.path)
      command = remoteShellCommand(dir)
      title = `${(await deps.getHostProfile(input.hostId)).name}: ${dir}`
    } else {
      // Another host: neither this computer's folders and SSH settings nor the shown host's folders are there.
      throw coded(t('handoff.error.workspaceNotLocal', { name: workspace.name }), 'unavailable')
    }
    if (command.length > HOST_TEXT_LIMIT) {
      throw coded(t('handoff.error.commandTooLong', { limit: HOST_TEXT_LIMIT }), 'invalid_params')
    }
    const tabTitle = title.length > 200 ? `…${title.slice(-199)}` : title
    if (environmentId) {
      const { terminal } = await runOrcaCliAction<{ terminal: { handle: string } }>([
        'terminal', 'create', '--environment', environmentId, '--worktree', `id:${workspace.id}`,
        // `--name=value`: Orca reads a separate value that starts with `--` as another option.
        `--title=${tabTitle}`, `--command=${command}`, '--focus'
      ])
      return { terminalId: terminal.handle, workspaceName: workspace.name }
    }
    const { terminalId } = await orca.host.call('terminal.create', {
      workspaceId: workspace.id,
      title: tabTitle,
      command
    })
    return { terminalId, workspaceName: workspace.name }
  })

  async function handoffInfo(input: { side: Side; path: string; hostId?: string }): Promise<HandoffInfo> {
    const label = await hostLabel(input.side, input.hostId)
    let size: number
    if (input.side === 'local') {
      const st = await stat(input.path)
      if (st.isDirectory()) throw coded(t('handoff.error.notAFile'), 'invalid_params')
      size = st.size
    } else {
      const st = await (await deps.resolveTransport(input.hostId ?? '')).stat(input.path)
      if (st.isDirectory) throw coded(t('handoff.error.notAFile'), 'invalid_params')
      size = st.size
    }

    const ctx = await orca.host.call('workspace.readContext', {}).catch(() => null)
    const focusedId = ctx?.workspaceId ?? null
    const workspaces: HandoffWorkspaceOption[] = []
    const rows = await listWorkspaces(orca)
    const hosts = await deps.getHosts(false).catch(() => [] as HostProfile[])
    const hostOf = (row: OrcaWorkspaceRow | null): HandoffWorkspaceOption['host'] => {
      const mapped = row && mapOrcaHostId(row.hostId, hosts)
      if (!mapped) return null
      return mapped.kind === 'remote' ? { id: mapped.host.id, name: mapped.host.name } : { id: null, name: null }
    }
    const focusedRow = focusedId
      ? (await locateWorkspace(deps, rows, { id: focusedId, name: ctx?.displayName, branch: ctx?.branch })).row
      : null
    if (focusedId) {
      const row = focusedRow
      workspaces.push({
        id: focusedId,
        name: ctx?.displayName || row?.name || focusedId,
        focused: true,
        local: row ? isLocalHostId(row.hostId) : true,
        host: hostOf(row)
      })
    }
    for (const row of rows ?? []) {
      if (row.id === focusedId || row === focusedRow) continue
      workspaces.push({ id: row.id, name: row.name, focused: false, local: isLocalHostId(row.hostId), host: hostOf(row) })
    }

    let running: string | null = null
    if (focusedId && orca.host.has('agents.list')) {
      const res = await orca.host.call('agents.list').catch(() => null)
      running = res?.agents.find((a) => typeof a.agent === 'string' && a.agent)?.agent ?? null
    }
    const stored = await orca.storage.get(LAST_AGENT_KEY).catch(() => null)
    const last = typeof stored === 'string' && stored ? stored : null
    const defaultAgent = running ?? last ?? 'claude'
    const agents = [...COMMON_AGENTS]
    for (const id of [running, last]) {
      if (id && !agents.some((a) => a.id === id)) agents.push({ id, label: id })
    }
    return {
      agents,
      defaultAgent,
      defaultReason: running ? 'running' : last ? 'last' : 'none',
      workspaces,
      focusedWorkspaceId: focusedId,
      hostLabel: label,
      path: input.path,
      size,
      promptLimit: HOST_TEXT_LIMIT,
      defaultPrompt: t('handoff.dialog.defaultPrompt')
    }
  }

  // Opening the host's connection may take longer than Orca lets a panel request wait.
  handle('agent.handoffInfo', async (input) => {
    const jobId = input.jobId ?? randomBytes(8).toString('hex')
    let job = infoJobs.get(jobId)
    if (!job) {
      if (input.jobId) throw coded(t('handoff.error.jobNotFound'), 'invalid_params')
      job = { info: handoffInfo(input), waiting: 0, lastPoll: Date.now() }
      job.info.catch(() => undefined)
      infoJobs.set(jobId, job)
    }
    job.waiting++
    let slice: ReturnType<typeof setTimeout> | undefined
    try {
      const info = await Promise.race([
        job.info,
        new Promise<null>((resolve) => {
          slice = setTimeout(() => resolve(null), INFO_SLICE_MS)
        })
      ])
      if (info) infoJobs.delete(jobId)
      return { jobId, info }
    } catch (err) {
      infoJobs.delete(jobId)
      throw err
    } finally {
      clearTimeout(slice)
      job.waiting--
      job.lastPoll = Date.now()
    }
  })

  handle('agent.handoffStart', async (input) => {
    requireHostMethod(orca, 'agent.launch')
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.agent)) {
      throw coded(t('handoff.error.unknownAgent', { agent: input.agent }), 'invalid_params')
    }
    if (!input.workspaceId) throw coded(t('handoff.error.noFocusedWorkspace'), 'unavailable')
    const task = input.prompt.trim()
    if (!task) throw coded(t('handoff.error.emptyPrompt'), 'invalid_params')
    finishPrompt(task)
    const mode: HandoffContentMode = input.content
    if (mode !== 'tail' && mode !== 'copy' && mode !== 'path') throw coded('content', 'invalid_params')
    const host = await hostLabel(input.side, input.hostId)

    const jobId = randomBytes(8).toString('hex')
    const job: Job = {
      state: { status: 'running', bytesDone: 0, bytesTotal: 0 },
      abort: new AbortController(),
      lastPoll: Date.now(),
      endedAt: null
    }
    jobs.set(jobId, job)
    void runHandoff(deps, job, input, task, mode, host)
    return { jobId }
  })

  handle('agent.handoffStatus', (input) => {
    const job = jobs.get(input.jobId)
    if (!job) throw coded(t('handoff.error.jobNotFound'), 'invalid_params')
    job.lastPoll = Date.now()
    return { ...job.state }
  })

  handle('agent.handoffCancel', (input) => {
    if (infoJobs.delete(input.jobId)) return { found: true }
    const job = jobs.get(input.jobId)
    if (!job) return { found: false }
    job.abort.abort()
    return { found: true }
  })
}

async function runHandoff(
  deps: TerminalAgentDeps,
  job: Job,
  input: HandoffStartInput,
  task: string,
  mode: HandoffContentMode,
  host: string
): Promise<void> {
  const { orca } = deps
  const end = (state: Partial<HandoffJobState> & { status: HandoffJobState['status'] }) => {
    job.state = { ...job.state, ...state }
    job.endedAt = Date.now()
  }
  let copyPath: string | undefined
  let excerpt: { path: string; remove: () => Promise<void> } | undefined
  try {
    let prompt: string
    const list = await readWorkspaceList(orca)
    const rows = list?.workspaces ?? null
    const { row: target, environmentId } = await locateWorkspace(deps, rows, { id: input.workspaceId })
    // Orca itself may list the workspace of a paired server as well
    const serverId = environmentId ?? (target?.hostId?.startsWith('runtime:') ? target.hostId.slice(8) : null)
    const agentHost = serverId ? `orca-env:${serverId}` : undefined
    const fileIsThere =
      input.side === 'remote' && isSameHost(await deps.getHosts(false).catch(() => []), agentHost, input.hostId)
    if (mode === 'path') {
      prompt = composePathPrompt(task, input.path, host)
    } else if (mode === 'tail' && fileIsThere) {
      // The agent runs where the file is and reads it itself: `orca` takes a prompt only as an
      // argument, which other users of this computer can read, so no file content goes there.
      prompt = composePathPrompt(`${task}\n\n${t('handoff.prompt.readTail')}`, input.path, host)
    } else {
      if (mode === 'copy') {
        // The agent of a workspace on another host cannot read a file on this computer.
        if (target && !isLocalHostId(target.hostId)) {
          throw coded(t('handoff.error.copyNeedsLocalWorkspace', { name: target.name }), 'invalid_params')
        }
        // Only the complete list tells that the copy lies outside every workspace.
        if (!list || list.truncated) throw coded(t('handoff.error.copyUnverified'), 'unavailable')
      }
      const reader = await openReader(deps, input.side, input.path, input.hostId)
      try {
        job.state.bytesTotal = mode === 'tail' ? Math.min(reader.size, TAIL_READ_CAP) : reader.size
        if (mode === 'tail') {
          const lines = await readTailLines(reader)
          job.state.bytesDone = job.state.bytesTotal
          const tail = fitTail(task, lines, input.path, host)
          prompt = tail.prompt
          if (agentHost && target) {
            excerpt = await writeExcerpt(deps, agentHost, target, `${tail.excerpt}\n`)
            prompt = composeExcerptPrompt(task, input.path, host, excerpt.path, tail.count)
          }
        } else {
          const workspacePaths = (rows ?? []).filter((w) => isLocalHostId(w.hostId)).map((w) => w.path)
          copyPath = await copyToPrivateFolder(reader, input.path, input.side, job, workspacePaths)
          prompt = composeCopyPrompt(task, input.path, host, copyPath)
        }
      } finally {
        await reader.close().catch(() => undefined)
      }
    }
    if (job.abort.signal.aborted) throw coded('cancelled', 'cancelled')
    let terminalId: string
    if (environmentId) {
      const { outcome } = await runOrcaCliAction<{ outcome: { handle?: string } }>([
        'agent', 'launch', '--environment', environmentId, '--worktree', `id:${input.workspaceId}`,
        '--agent', input.agent, `--prompt=${prompt}`, '--focus'
      ])
      terminalId = outcome.handle ?? ''
    } else {
      const launched = await orca.host.call('agent.launch', {
        workspaceId: input.workspaceId,
        agent: input.agent,
        prompt
      })
      terminalId = launched.terminalId
    }
    await orca.storage.set(LAST_AGENT_KEY, input.agent).catch(() => undefined)
    end({ status: 'done', terminalId, copyPath })
  } catch (err) {
    if (copyPath) await removeCopyDir(dirname(copyPath))
    // Without an answer the agent may be starting with this path in its task: the excerpt then stays its 24 h.
    if (!(err instanceof OrcaCommandUnansweredError)) await excerpt?.remove()
    if (job.abort.signal.aborted) end({ status: 'cancelled', copyPath: undefined })
    else end({ status: 'error', message: errorMessage(err), copyPath: undefined })
  }
}

/** Stops running handoffs and removes every copy and excerpt this run made. */
export async function deactivateTerminalAgent(): Promise<void> {
  if (leaseTimer) {
    clearInterval(leaseTimer)
    leaseTimer = null
  }
  for (const job of jobs.values()) job.abort.abort()
  jobs.clear()
  infoJobs.clear()
  // A server that no longer answers must not hold up the shutdown.
  const deps = activeDeps
  const pending = [...excerptDirs.values()]
  const removed = deps && Promise.all(pending.map((e) => removeExcerpt(deps, e).catch(() => undefined)))
  await Promise.all([
    ...[...copyDirs.keys()].map((dir) => removeCopyDir(dir)),
    Promise.race([removed, new Promise((resolve) => setTimeout(resolve, 3000).unref?.())])
  ])
  for (const excerpt of pending) clearTimeout(excerpt.timer)
  excerptDirs.clear()
}
