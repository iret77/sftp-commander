import { randomBytes } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { join, posix, resolve } from 'node:path'
import type { JsonValue, PanelRequestContext } from 'orca/worker'
import '../protocol.ts'
import { isSafeEntryName, posixJoin } from '../shared/file-utils.ts'
import { t } from '../shared/i18n/index.ts'
import type {
  SyncChange,
  SyncCounts,
  SyncEndpoint,
  SyncJobPhase,
  SyncJobState,
  SyncPair,
  SyncPreview
} from '../shared/sync-types.ts'
import type { FileEntry, HostProfile, Side, TransferDirection } from '../shared/types.ts'
import {
  assertUnredirected,
  canonicalPath,
  caseKey,
  endpointFs,
  type EndpointFs,
  type EntryStamp,
  isSameEntry,
  isStrictlyInside,
  nearestExisting,
  pathsOverlap,
  sameSecond,
  sharesFolder
} from './endpoint-fs.ts'
import { listLocalDir, VanishedEntryError } from './local-fs.ts'
import type { EnqueueTransferItemInput, TransferManager, TransferOutcomeTracker } from './transfer-manager.ts'
import type { RemoteTransport } from './transport-types.ts'

export { isStrictlyInside }

/** Modification times closer than this count as equal (FAT, SFTP whole seconds, clock rounding). */
export const MTIME_TOLERANCE_MS = 2000
/** A comparison stops with an error beyond this many entries (both sides together). */
export const MAX_SYNC_ENTRIES = 200_000
/** At most this many changes travel to the panel; the counts cover all of them. */
export const MAX_PREVIEW_CHANGES = 500
/** The serialized changes sent to the panel stay below this, far under Orca's 1 MiB reply limit. */
export const MAX_PREVIEW_BYTES = 256 * 1024
export const DEFAULT_SYNC_EXCLUDES = ['.git', 'node_modules', '.DS_Store']
/** A preview job nobody polls for this long (the panel closed) is cancelled. */
const UNATTENDED_PREVIEW_MS = 30_000
/** A finished job's state is kept this long for the panel to collect. */
const FINISHED_JOB_TTL_MS = 10 * 60_000
/** A preview can be applied for this long. */
const PREVIEW_TTL_MS = 30 * 60_000
const MAX_STORED_PREVIEWS = 8
const STORAGE_SYNC_PAIRS_KEY = 'sftp.syncPairs.v1'
/** Hosts whose server does not keep the modification time a transfer sets. */
const STORAGE_NO_MTIME_KEY = 'sftp.syncNoMtimeHosts.v1'
/** A folder whose entries vanish while it is listed is listed this often before the comparison fails. */
const MAX_LIST_ATTEMPTS = 3

class SyncCancelledError extends Error {
  constructor() {
    super('cancelled')
    this.name = 'SyncCancelledError'
  }
}

// --- Excludes ------------------------------------------------------------------------------------

/** Splits the exclude field ("a, b c") into patterns. */
export function parseExcludes(text: string): string[] {
  return text
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function globToRegExp(glob: string): RegExp {
  let re = ''
  for (const ch of glob) {
    if (ch === '*') re += '[^/]*'
    else if (ch === '?') re += '[^/]'
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

/**
 * Glob-style excludes (`*`, `?`). A pattern without `/` matches an entry name at any depth; a
 * pattern with `/` matches the path relative to the compared folder (a leading `/` is ignored).
 */
export function createExcludeMatcher(patterns: string[]): (name: string, relPath: string) => boolean {
  const byName: RegExp[] = []
  const byPath: RegExp[] = []
  for (const raw of patterns) {
    const p = raw.trim().replace(/\/+$/, '')
    if (!p) continue
    if (p.includes('/')) byPath.push(globToRegExp(p.replace(/^\/+/, '')))
    else byName.push(globToRegExp(p))
  }
  return (name, relPath) => byName.some((r) => r.test(name)) || byPath.some((r) => r.test(relPath))
}

// --- Listing -------------------------------------------------------------------------------------

export interface TreeNode {
  name: string
  isDirectory: boolean
  isSymlink: boolean
  size: number
  mtimeMs: number
  /** Folders only: the entries that take part in the comparison. */
  children?: Map<string, TreeNode>
  /** Folders only: an excluded entry or a symlink lies somewhere below; never handled as a whole. */
  hasSkipped?: boolean
  /** Folders only: names of its excluded entries. */
  excluded?: string[]
  /** Local only, see EntryStamp. */
  fileId?: string
}

export interface DirLister {
  readonly side: Side
  /** Resolves the path with every symlink resolved. */
  list(path: string): Promise<{ path: string; entries: Array<FileEntry & { fileId?: string }> }>
  join(dir: string, name: string): string
  /** True when the path does not exist (a missing target folder counts as empty). */
  isMissing(path: string): Promise<boolean>
}

export function localLister(): DirLister {
  return {
    side: 'local',
    // Strict: an entry that cannot be read fails the comparison instead of looking absent
    list: async (p) => ({ ...(await listLocalDir(p, { strict: true })), path: await realpath(p) }),
    join: (dir, name) => join(dir, name),
    isMissing: async (p) =>
      stat(p).then(
        () => false,
        (err: NodeJS.ErrnoException) => err.code === 'ENOENT' || err.code === 'ENOTDIR'
      )
  }
}

export function remoteLister(transport: RemoteTransport): DirLister {
  return {
    side: 'remote',
    list: (p) => transport.listDir(p),
    join: (dir, name) => posixJoin(dir, name),
    // SFTP reports a missing path as status 2 (NO_SUCH_FILE)
    isMissing: async (p) =>
      transport.stat(p).then(
        () => false,
        (err: { code?: unknown }) => err?.code === 2 || err?.code === 'ENOENT'
      )
  }
}

export interface WalkContext {
  signal?: AbortSignal
  /** Called with the number of entries listed so far (both sides of a job together). */
  onProgress?: (scanned: number) => void
  scanned: number
  maxEntries: number
  concurrency: number
}

function newWalkContext(signal?: AbortSignal, onProgress?: (n: number) => void): WalkContext {
  return { signal, onProgress, scanned: 0, maxEntries: MAX_SYNC_ENTRIES, concurrency: 4 }
}

/**
 * Lists `rootPath` recursively. Symlinks are recorded but never followed; excluded entries are left
 * out (their folder is marked `hasSkipped`). Resolves `null` when `allowMissing` and the folder does
 * not exist.
 */
export async function walkTree(
  lister: DirLister,
  rootPath: string,
  isExcluded: (name: string, relPath: string) => boolean,
  ctx: WalkContext,
  allowMissing = false
): Promise<{ root: TreeNode; path: string } | null> {
  const list = async (path: string) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await lister.list(path)
      } catch (err) {
        if (!(err instanceof VanishedEntryError) || attempt >= MAX_LIST_ATTEMPTS) throw err
      }
    }
  }
  let first: Awaited<ReturnType<DirLister['list']>>
  try {
    first = await list(rootPath)
  } catch (err) {
    if (allowMissing && (await lister.isMissing(rootPath).catch(() => false))) return null
    throw err
  }
  const root: TreeNode = { name: '', isDirectory: true, isSymlink: false, size: 0, mtimeMs: 0, children: new Map() }

  let active = 0
  const waiting: Array<() => void> = []
  const acquire = async (): Promise<void> => {
    if (active < ctx.concurrency) {
      active++
      return
    }
    await new Promise<void>((r) => waiting.push(r))
  }
  const release = (): void => {
    const next = waiting.shift()
    if (next) next()
    else active--
  }

  const fill = async (node: TreeNode, dirPath: string, relDir: string, entries: typeof first.entries): Promise<void> => {
    if (ctx.signal?.aborted) throw new SyncCancelledError()
    ctx.scanned += entries.length
    if (ctx.scanned > ctx.maxEntries) throw new Error(t('sync.error.tooManyEntries', { count: ctx.maxEntries }))
    ctx.onProgress?.(ctx.scanned)
    const subdirs: Array<{ child: TreeNode; path: string; rel: string }> = []
    for (const e of entries) {
      if (!isSafeEntryName(e.name)) {
        node.hasSkipped = true
        continue
      }
      const rel = relDir ? `${relDir}/${e.name}` : e.name
      if (isExcluded(e.name, rel)) {
        node.hasSkipped = true
        ;(node.excluded ??= []).push(e.name)
        continue
      }
      const child: TreeNode = {
        name: e.name,
        isDirectory: e.isDirectory && !e.isSymlink,
        isSymlink: e.isSymlink,
        size: e.isDirectory ? 0 : e.size,
        mtimeMs: e.mtimeMs,
        fileId: e.fileId
      }
      if (e.isSymlink) node.hasSkipped = true
      node.children!.set(e.name, child)
      if (child.isDirectory) {
        child.children = new Map()
        subdirs.push({ child, path: lister.join(dirPath, e.name), rel })
      }
    }
    await Promise.all(
      subdirs.map(async ({ child, path, rel }) => {
        await acquire()
        let listing: typeof first
        try {
          if (ctx.signal?.aborted) throw new SyncCancelledError()
          listing = await list(path)
        } finally {
          release()
        }
        // Replaced by a symlink since its parent was listed: these are entries of another folder
        if (listing.path.normalize('NFC') !== path.normalize('NFC')) throw new Error(t('sync.error.folderChanged', { path }))
        await fill(child, path, rel, listing.entries)
        if (child.hasSkipped) node.hasSkipped = true
      })
    )
  }

  await fill(root, first.path, '', first.entries)
  return { root, path: first.path }
}

// --- Comparison ----------------------------------------------------------------------------------

/** A target entry to delete: files one by one, folders only when empty afterwards (never recursive). */
export interface SyncDelete {
  path: string
  isDirectory: boolean
  /** Where the source would have this entry; one that exists again by now keeps the target's. */
  sourcePath: string
  /** The entry as the comparison saw it; only that very entry is deleted. */
  seen: EntryStamp
}

export interface SyncPlan {
  counts: SyncCounts
  /** Every change, in the order the panel shows them. */
  changes: SyncChange[]
  /** New folders carry the exact entries the preview showed; nothing else of them is copied. */
  transfers: EnqueueTransferItemInput[]
  transferFiles: number
  transferBytes: number
  /**
   * Target entries to delete when deleting is on, each strictly inside the target folder: every
   * file first, then the folders deepest first (removed only when nothing is left in them).
   */
  deletes: SyncDelete[]
}

/**
 * A file differs when the sizes or the modification times differ. Transfers keep the source's time, so
 * a target that is newer was changed there. Only where the target's server does not keep the time a
 * transfer sets (`targetKeepsMtime` false), a newer target is the normal state after a sync and equal.
 */
export function fileDiffers(
  source: { size: number; mtimeMs: number },
  target: { size: number; mtimeMs: number },
  targetKeepsMtime = true
): boolean {
  if (source.size !== target.size) return true
  const newer = source.mtimeMs - target.mtimeMs
  return newer >= MTIME_TOLERANCE_MS || (targetKeepsMtime && -newer >= MTIME_TOLERANCE_MS)
}

function stampOf(node: TreeNode): EntryStamp {
  return {
    kind: node.isDirectory ? 'folder' : 'file',
    size: node.size,
    mtimeMs: node.mtimeMs,
    ...(node.fileId === undefined ? {} : { fileId: node.fileId })
  }
}

function subtreeFiles(node: TreeNode, relPath: string, out: Array<{ rel: string; node: TreeNode }>): void {
  if (!node.isDirectory) {
    out.push({ rel: relPath, node })
    return
  }
  const kids = [...node.children!.values()].filter((c) => !c.isSymlink)
  // An empty folder is an entry of its own, so it is created (or deleted) too.
  if (kids.length === 0 && !node.hasSkipped) {
    out.push({ rel: relPath, node })
    return
  }
  for (const c of kids.sort(byName)) subtreeFiles(c, `${relPath}/${c.name}`, out)
}

/** The names of a folder's entries, whether they take part in the comparison or not. */
function entryNames(node: TreeNode): string {
  return JSON.stringify([...(node.children?.keys() ?? []), ...(node.excluded ?? [])].sort())
}

/**
 * Paths of the folders below `node` whose entries last changed in the same second as `mtimeMs`; with
 * `names`, only those with these entries.
 */
function foldersChangedAt(node: TreeNode, path: string, join: DirLister['join'], mtimeMs: number, names?: string): string[] {
  const found: string[] = []
  for (const child of node.children?.values() ?? []) {
    if (!child.isDirectory) continue
    const childPath = join(path, child.name)
    if (sameSecond(child.mtimeMs, mtimeMs) && (names === undefined || entryNames(child) === names)) found.push(childPath)
    found.push(...foldersChangedAt(child, childPath, join, mtimeMs, names))
  }
  return found
}

function byName(a: TreeNode, b: TreeNode): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

/**
 * Compares two listed trees. `source`/`target` are the listed roots with their paths; a missing
 * target (`null`) is an empty folder at `targetPath`.
 */
export function buildSyncPlan(
  source: { root: TreeNode; path: string; join: (dir: string, name: string) => string },
  target: { root: TreeNode | null; path: string; join: (dir: string, name: string) => string },
  targetKeepsMtime = true
): SyncPlan {
  const counts: SyncCounts = { new: 0, changed: 0, targetOnly: 0, equal: 0, skipped: 0 }
  const added: SyncChange[] = []
  const changed: SyncChange[] = []
  const targetOnly: SyncChange[] = []
  const collisions: SyncChange[] = []
  const transfers: EnqueueTransferItemInput[] = []
  const fileDeletes: SyncDelete[] = []
  const dirDeletes: SyncDelete[] = []
  let transferFiles = 0
  let transferBytes = 0

  /** Every file of a target-only subtree, then its folders deepest first; symlinks stay. */
  const collectDeletes = (node: TreeNode, path: string, sourcePath: string): void => {
    if (node.isSymlink) return
    const entry: SyncDelete = { path, isDirectory: node.isDirectory, sourcePath, seen: stampOf(node) }
    if (!node.isDirectory) {
      fileDeletes.push(entry)
      return
    }
    for (const c of [...node.children!.values()].sort(byName)) {
      collectDeletes(c, target.join(path, c.name), source.join(sourcePath, c.name))
    }
    dirDeletes.push(entry)
  }
  const pinned = { sourceRoot: source.path, targetRoot: target.path }

  const visit = (src: TreeNode, dst: TreeNode | null, srcDir: string, dstDir: string, relDir: string): void => {
    const names = new Set<string>([...src.children!.keys(), ...(dst?.children?.keys() ?? [])])
    // Names of this folder (either side) that differ only in case: on a case-insensitive target a
    // copy and a deletion of such names would hit the same file. An excluded name counts as well: its
    // other spelling is the entry the user excluded.
    const perKey = new Map<string, number>()
    const excluded = [...(src.excluded ?? []), ...(dst?.excluded ?? [])]
    for (const name of new Set([...names, ...excluded])) perKey.set(caseKey(name), (perKey.get(caseKey(name)) ?? 0) + 1)
    for (const name of [...names].sort()) {
      const s = src.children!.get(name) ?? null
      const d = dst?.children?.get(name) ?? null
      const rel = relDir ? `${relDir}/${name}` : name
      const srcPath = source.join(srcDir, name)
      const dstPath = target.join(dstDir, name)

      if ((s && s.isSymlink) || (d && d.isSymlink) || (s && d && s.isDirectory !== d.isDirectory)) {
        counts.skipped++
        continue
      }
      if (s && d) {
        if (s.isDirectory) {
          visit(s, d, srcPath, dstPath, rel)
        } else if (fileDiffers(s, d, targetKeepsMtime)) {
          counts.changed++
          changed.push({
            kind: 'changed',
            relPath: rel,
            isDirectory: false,
            sourceSize: s.size,
            sourceMtimeMs: s.mtimeMs,
            targetSize: d.size,
            targetMtimeMs: d.mtimeMs
          })
          transfers.push({
            sourcePath: srcPath,
            targetDir: dstDir,
            isDirectory: false,
            name,
            size: s.size,
            pinned: { ...pinned, replaces: stampOf(d), source: stampOf(s) }
          })
          transferFiles++
          transferBytes += s.size
        } else {
          counts.equal++
        }
        continue
      }
      if (s) {
        const files: Array<{ rel: string; node: TreeNode }> = []
        subtreeFiles(s, rel, files)
        for (const f of files) {
          counts.new++
          added.push({
            kind: 'new',
            relPath: f.rel,
            isDirectory: f.node.isDirectory,
            sourceSize: f.node.size,
            sourceMtimeMs: f.node.mtimeMs
          })
          if (!f.node.isDirectory) {
            transferFiles++
            transferBytes += f.node.size
          }
        }
        if (!s.isDirectory) {
          transfers.push({ sourcePath: srcPath, targetDir: dstDir, isDirectory: false, name, size: s.size, pinned: { ...pinned, source: stampOf(s) } })
        } else if (files.length) {
          // One queue entry for the folder, limited to exactly the entries listed above: excluded
          // entries and whatever appears in the folder after the comparison are never copied.
          const inside = (r: string): string => r.slice(rel.length + 1)
          const inner = files.filter((f) => !f.node.isDirectory)
          transfers.push({
            sourcePath: srcPath,
            targetDir: dstDir,
            isDirectory: true,
            name,
            pinned,
            entries: {
              files: inner.map((f) => inside(f.rel)),
              stamps: inner.map((f) => stampOf(f.node)),
              dirs: files.filter((f) => f.node.isDirectory && f.rel !== rel).map((f) => inside(f.rel))
            }
          })
        }
        continue
      }
      if (d) {
        if ((perKey.get(caseKey(name)) ?? 0) > 1) {
          // Never deleted: on a case-insensitive target it may be the very file a copy writes.
          counts.skipped++
          collisions.push({
            kind: 'skipped',
            relPath: rel,
            isDirectory: d.isDirectory,
            targetSize: d.size,
            targetMtimeMs: d.mtimeMs,
            skipReason: 'caseCollision'
          })
          continue
        }
        const files: Array<{ rel: string; node: TreeNode }> = []
        subtreeFiles(d, rel, files)
        for (const f of files) {
          counts.targetOnly++
          targetOnly.push({
            kind: 'targetOnly',
            relPath: f.rel,
            isDirectory: f.node.isDirectory,
            targetSize: f.node.size,
            targetMtimeMs: f.node.mtimeMs
          })
        }
        collectDeletes(d, dstPath, srcPath)
      }
    }
  }

  // Symlinks inside a folder that is new or target-only as a whole count as skipped too
  const countLinks = (node: TreeNode): number => {
    let n = 0
    for (const c of node.children?.values() ?? []) n += c.isSymlink ? 1 : c.isDirectory ? countLinks(c) : 0
    return n
  }
  const countNestedLinks = (src: TreeNode, dst: TreeNode | null): void => {
    for (const [name, s] of src.children!) {
      const d = dst?.children?.get(name) ?? null
      if (s.isSymlink || (d && d.isSymlink)) continue
      if (s.isDirectory && d?.isDirectory) countNestedLinks(s, d)
      else if (s.isDirectory && !d) counts.skipped += countLinks(s)
    }
    for (const [name, d] of dst?.children ?? []) {
      if (!src.children!.has(name) && d.isDirectory && !d.isSymlink) counts.skipped += countLinks(d)
    }
  }

  visit(source.root, target.root, source.path, target.path, '')
  countNestedLinks(source.root, target.root)

  return {
    counts,
    changes: [...changed, ...added, ...collisions, ...targetOnly],
    transfers,
    transferFiles,
    transferBytes,
    deletes: [...fileDeletes, ...dirDeletes]
  }
}

/** The changes sent to the panel: at most MAX_PREVIEW_CHANGES and MAX_PREVIEW_BYTES serialized. */
export function previewRows(changes: SyncChange[]): SyncChange[] {
  const rows: SyncChange[] = []
  let bytes = 0
  for (const c of changes) {
    if (rows.length >= MAX_PREVIEW_CHANGES) break
    bytes += Buffer.byteLength(JSON.stringify(c)) + 1
    if (bytes > MAX_PREVIEW_BYTES) break
    rows.push(c)
  }
  return rows
}

// --- Jobs ----------------------------------------------------------------------------------------

interface Job {
  state: SyncJobState
  abort: AbortController
  /** Preview jobs are cancelled when nobody polls them any more. */
  unattendedCancel: boolean
  lastPolledAt: number
  timer: ReturnType<typeof setTimeout> | null
}

export class SyncJobs {
  private readonly jobs = new Map<string, Job>()

  start(
    run: (job: { signal: AbortSignal; setPhase: (phase: SyncJobPhase, scanned?: number) => void }) => Promise<SyncJobState>,
    options: { unattendedCancel: boolean }
  ): string {
    const id = `sync-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
    const job: Job = {
      state: { status: 'running', phase: 'scanning', scanned: 0 },
      abort: new AbortController(),
      unattendedCancel: options.unattendedCancel,
      lastPolledAt: Date.now(),
      timer: null
    }
    this.jobs.set(id, job)
    if (job.unattendedCancel) this.armWatchdog(id, job)
    const setPhase = (phase: SyncJobPhase, scanned?: number): void => {
      if (job.state.status !== 'running') return
      job.state = { status: 'running', phase, scanned: scanned ?? job.state.scanned }
    }
    // Starts on the next tick: the request that created the job answers first.
    setTimeout(() => {
      run({ signal: job.abort.signal, setPhase }).then(
        (final) => this.finish(id, job, job.abort.signal.aborted ? { status: 'cancelled' } : final),
        (err: unknown) =>
          this.finish(
            id,
            job,
            err instanceof SyncCancelledError || job.abort.signal.aborted
              ? { status: 'cancelled' }
              : { status: 'failed', error: err instanceof Error ? err.message : String(err) }
          )
      )
    }, 0)
    return id
  }

  /** The job's current state; answers at once. */
  status(jobId: string): SyncJobState {
    const job = this.jobs.get(jobId)
    if (!job) return { status: 'unknown' }
    job.lastPolledAt = Date.now()
    return job.state
  }

  cancel(jobId: string): boolean {
    const job = this.jobs.get(jobId)
    if (!job) return false
    job.abort.abort()
    return true
  }

  cancelAll(): void {
    for (const job of this.jobs.values()) {
      job.abort.abort()
      if (job.timer) clearTimeout(job.timer)
    }
    this.jobs.clear()
  }

  private finish(id: string, job: Job, state: SyncJobState): void {
    if (job.timer) clearTimeout(job.timer)
    job.state = state
    job.timer = setTimeout(() => {
      if (this.jobs.get(id) === job) this.jobs.delete(id)
    }, FINISHED_JOB_TTL_MS)
    job.timer.unref?.()
  }

  private armWatchdog(id: string, job: Job): void {
    const check = (): void => {
      if (job.state.status !== 'running') return
      if (Date.now() - job.lastPolledAt >= UNATTENDED_PREVIEW_MS) {
        job.abort.abort()
        return
      }
      job.timer = setTimeout(check, 1000)
      job.timer.unref?.()
    }
    job.timer = setTimeout(check, 1000)
    job.timer.unref?.()
  }
}

// --- Worker wiring -------------------------------------------------------------------------------

type Requests = import('orca').PluginRequests
type HandleFn = <K extends keyof Requests>(
  name: K,
  fn: (
    input: import('orca').PluginRequestInput<K>,
    context?: PanelRequestContext
  ) => import('orca').PluginRequestOutput<K> | Promise<import('orca').PluginRequestOutput<K>>
) => void

export interface FolderSyncDeps {
  handle: HandleFn
  storage: { get(key: string): Promise<unknown>; set(key: string, value: JsonValue): Promise<unknown> }
  transferManager: TransferManager
  /** The open transport of a host (opened on demand for Orca-connected hosts). */
  resolveTransport: (hostId: string) => Promise<RemoteTransport>
  getHostProfile: (hostId: string) => Promise<HostProfile>
}

interface StoredPreview {
  source: SyncEndpoint
  target: SyncEndpoint
  plan: SyncPlan
  /** Folders inside one side that looked like the other side's folder, see sharesFolder. */
  lookalikes: { source: string[]; target: string[] }
  createdAt: number
}

let activeJobs: SyncJobs | null = null

/** Stops every sync job (worker shutdown). */
export function shutdownFolderSync(): void {
  activeJobs?.cancelAll()
  activeJobs = null
}

/**
 * Deletes one planned entry: a file by unlink, a folder by rmdir only. 'kept': the entry is no longer
 * the one the comparison saw, its folder was replaced, or the source has it again. 'left': a folder that
 * still holds something (an excluded entry, a symlink, anything the preview did not show). Any other
 * failure rejects. SFTP cannot tie the check to the deletion: an entry replaced in the one round trip
 * between them is deleted (a folder only when it is empty).
 */
async function deleteEntry(
  source: EndpointFs,
  target: EndpointFs,
  targetRoot: string,
  entry: SyncDelete
): Promise<'deleted' | 'gone' | 'kept' | 'left'> {
  const [redirected, now, inSource] = await Promise.all([
    assertUnredirected(target, targetRoot, target.dirname(entry.path)).then(
      () => null,
      (err: unknown) => err
    ),
    target.lstat(entry.path),
    source.lstat(entry.sourcePath)
  ])
  if (now === null) return 'gone'
  if (redirected) throw redirected
  if (inSource !== null || !isSameEntry(entry.seen, now)) return 'kept'
  try {
    await (entry.isDirectory ? target.rmdir(entry.path) : target.unlink(entry.path))
    return 'deleted'
  } catch (err) {
    // SFTP v3 has no status for "not empty", so look instead of trusting the code
    if ((await target.lstat(entry.path)) === null) return 'gone'
    if (entry.isDirectory && !(await target.isEmptyFolder(entry.path))) return 'left'
    throw err
  }
}

function directionOf(source: SyncEndpoint, target: SyncEndpoint): TransferDirection {
  if (source.side === 'local') return 'upload'
  if (target.side === 'local') return 'download'
  return 'remote-to-remote'
}

function sanitizePair(raw: unknown): SyncPair | null {
  if (!raw || typeof raw !== 'object') return null
  const p = raw as Record<string, unknown>
  if (
    typeof p.id !== 'string' ||
    typeof p.localPath !== 'string' ||
    typeof p.remoteHostId !== 'string' ||
    typeof p.remotePath !== 'string' ||
    (p.direction !== 'upload' && p.direction !== 'download')
  ) {
    return null
  }
  return {
    id: p.id,
    label: typeof p.label === 'string' ? p.label : '',
    localPath: p.localPath,
    remoteHostId: p.remoteHostId,
    remotePath: p.remotePath,
    direction: p.direction
  }
}

export function registerFolderSync(deps: FolderSyncDeps): void {
  const { handle, transferManager } = deps
  const jobs = new SyncJobs()
  activeJobs = jobs
  const previews = new Map<string, StoredPreview>()

  const prunePreviews = (): void => {
    const now = Date.now()
    for (const [id, p] of previews) if (now - p.createdAt > PREVIEW_TTL_MS) previews.delete(id)
    while (previews.size > MAX_STORED_PREVIEWS) previews.delete(previews.keys().next().value as string)
  }

  const transportFor = async (endpoint: SyncEndpoint): Promise<RemoteTransport | null> =>
    endpoint.side === 'local' ? null : deps.resolveTransport(endpoint.hostId)

  /** Whether files a transfer writes there keep the time it sets; what the transfers saw is remembered. */
  const keepsMtime = async (endpoint: SyncEndpoint): Promise<boolean> => {
    if (endpoint.side === 'local') return true
    const raw = await deps.storage.get(STORAGE_NO_MTIME_KEY)
    const stored = Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : []
    const seen = transferManager.keepsMtime(endpoint.hostId)
    const known = !stored.includes(endpoint.hostId)
    if (seen === undefined || seen === known) return known
    const others = stored.filter((id) => id !== endpoint.hostId)
    await deps.storage.set(STORAGE_NO_MTIME_KEY, seen ? others : [...others, endpoint.hostId])
    return seen
  }

  const validateEndpoints = (source: SyncEndpoint, target: SyncEndpoint): void => {
    if (!source?.path?.trim() || !target?.path?.trim()) throw new Error(t('sync.error.missingFolder'))
    if (source.side === 'local' && target.side === 'local') throw new Error(t('sync.error.localToLocal'))
    if (source.side === 'remote' && target.side === 'remote' && source.hostId === target.hostId) {
      const a = posix.normalize(source.path)
      const b = posix.normalize(target.path)
      if (pathsOverlap(a, b)) throw new Error(t('sync.error.nested'))
    }
  }

  handle('sync.preview', async ({ source, target, excludes }) => {
    validateEndpoints(source, target)
    const isExcluded = createExcludeMatcher(Array.isArray(excludes) ? excludes.map(String) : [])
    const jobId = jobs.start(
      async ({ signal, setPhase }) => {
        const ctx = newWalkContext(signal, (n) => setPhase('scanning', n))
        const [srcTransport, dstTransport] = await Promise.all([transportFor(source), transportFor(target)])
        const srcLister = srcTransport ? remoteLister(srcTransport) : localLister()
        const dstLister = dstTransport ? remoteLister(dstTransport) : localLister()
        const [src, dst] = await Promise.all([
          walkTree(srcLister, source.path, isExcluded, ctx),
          walkTree(dstLister, target.path, isExcluded, ctx, true)
        ])
        if (!src) throw new Error(t('sync.error.missingFolder'))
        const targetPath =
          dst?.path ??
          (await canonicalPath(
            endpointFs(dstTransport),
            target.side === 'local' ? resolve(target.path) : posix.normalize(target.path)
          ))
        // The paths as chosen may differ and still lead to one folder through a symlink
        if (source.side === 'remote' && target.side === 'remote' && source.hostId === target.hostId) {
          if (pathsOverlap(src.path, targetPath)) throw new Error(t('sync.error.nested'))
        }
        const plan = buildSyncPlan(
          { root: src.root, path: src.path, join: srcLister.join },
          { root: dst?.root ?? null, path: targetPath, join: dstLister.join },
          await keepsMtime(target)
        )
        const base = (await nearestExisting(endpointFs(dstTransport), targetPath)).stamp
        const srcRoot = dst && (await endpointFs(srcTransport).lstat(src.path))
        const lookalikes = {
          source: base ? foldersChangedAt(src.root, src.path, srcLister.join, base.mtimeMs) : [],
          target:
            dst && srcRoot ? foldersChangedAt(dst.root, dst.path, dstLister.join, srcRoot.mtimeMs, entryNames(src.root)) : []
        }
        const resolvedSource: SyncEndpoint = { ...source, path: src.path }
        const resolvedTarget: SyncEndpoint = { ...target, path: targetPath }
        const previewId = `pv-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
        previews.set(previewId, { source: resolvedSource, target: resolvedTarget, plan, lookalikes, createdAt: Date.now() })
        prunePreviews()
        const preview: SyncPreview = {
          previewId,
          source: resolvedSource,
          target: resolvedTarget,
          counts: plan.counts,
          transferFiles: plan.transferFiles,
          transferBytes: plan.transferBytes,
          changes: previewRows(plan.changes),
          totalChanges: plan.changes.length
        }
        return { status: 'done', preview }
      },
      { unattendedCancel: true }
    )
    return { jobId }
  })

  handle('sync.status', async ({ jobId }) => jobs.status(jobId))

  handle('sync.cancel', async ({ jobId }) => ({ found: jobs.cancel(jobId) }))

  handle('sync.apply', async ({ previewId, backupBeforeOverwrite, deleteTargetOnly }) => {
    prunePreviews()
    const stored = previews.get(previewId)
    if (!stored) throw new Error(t('sync.error.previewExpired'))
    // One preview is applied once; a second apply needs a fresh comparison.
    previews.delete(previewId)
    const { source, target, plan } = stored
    const roots = {
      source: { fs: endpointFs(await transportFor(source)), root: source.path, folders: stored.lookalikes.source },
      target: { fs: endpointFs(await transportFor(target)), root: target.path, folders: stored.lookalikes.target }
    }
    // Two profiles of one server, or a server that is this computer: a copy or deletion could hit the source
    if (await sharesFolder(roots.source, roots.target)) throw new Error(t('sync.error.nested'))
    const direction = directionOf(source, target)

    const deletes = deleteTargetOnly
      ? plan.deletes.filter((d) => isStrictlyInside(target.side, target.path, d.path))
      : []

    let enqueued = 0
    // Deleting waits for this sync's own transfers. Their outcomes are tracked apart from the queue
    // list, so clearing completed items there never makes a pending deletion lose track of them.
    let outcomes: TransferOutcomeTracker | null = null
    if (plan.transfers.length) {
      const srcProfile = source.side === 'remote' ? await deps.getHostProfile(source.hostId) : null
      const dstProfile = target.side === 'remote' ? await deps.getHostProfile(target.hostId) : null
      const primary = (dstProfile || srcProfile)!
      const request = {
        hostId: primary.id,
        hostName: primary.name,
        sourceSide: source.side,
        sourceHostId: srcProfile?.id,
        sourceHostName: srcProfile?.name,
        targetSide: target.side,
        targetHostId: dstProfile?.id,
        targetHostName: dstProfile?.name,
        direction,
        items: plan.transfers.map((item) => ({ ...item, backupBeforeOverwrite: Boolean(backupBeforeOverwrite) }))
      }
      if (deletes.length) {
        const queued = transferManager.enqueueTracked(request)
        outcomes = queued.outcomes
        enqueued = queued.ids.length
      } else {
        transferManager.enqueue(request)
        enqueued = plan.transfers.length
      }
    }

    const jobId = jobs.start(
      async ({ signal, setPhase }) => {
        if (!deletes.length) return { status: 'done', deleted: 0 }
        try {
          // Deleting waits until every transfer of this sync has completed.
          setPhase('waitingForTransfers', 0)
          if (outcomes) {
            const result = await outcomes.waitAllCompleted(signal)
            if (result === 'aborted') throw new SyncCancelledError()
            if (result === 'failed') return { status: 'deleteSkipped', reason: t('sync.error.deleteSkipped') }
          }
        } finally {
          outcomes?.dispose()
        }
        if (signal.aborted) throw new SyncCancelledError()
        setPhase('deleting', 0)
        // A connection may have been replaced while the transfers ran
        const [sourceTransport, targetTransport] = [await transportFor(source), await transportFor(target)]
        const [sourceFs, targetFs] = [endpointFs(sourceTransport), endpointFs(targetTransport)]
        // A source folder that is gone (e.g. an unmounted disk) says nothing about its entries
        await assertUnredirected(sourceFs, source.path, source.path)
        let deleted = 0
        let kept = 0
        const failures: Array<{ path: string; error: string }> = []
        for (const d of deletes) {
          if (signal.aborted) throw new SyncCancelledError()
          // Checked again right before deleting: nothing outside the target folder, ever.
          if (!isStrictlyInside(target.side, target.path, d.path)) continue
          try {
            const result = await deleteEntry(sourceFs, targetFs, target.path, d)
            if (result === 'deleted') deleted++
            else if (result === 'kept') kept++
          } catch (err) {
            failures.push({ path: d.path, error: err instanceof Error ? err.message : String(err) })
            // Nothing more can be deleted without a connection
            if ([sourceTransport, targetTransport].some((c) => c && !c.isAlive)) break
          }
        }
        if (failures.length) {
          return { status: 'failed', error: t('sync.error.deleteIncomplete', { count: failures.length, ...failures[0] }) }
        }
        return { status: 'done', deleted, ...(kept ? { kept } : {}) }
      },
      { unattendedCancel: false }
    )
    // A bounded acknowledgement: the panel follows the queue through its usual snapshots.
    return { jobId, enqueued, deleting: deletes.length }
  })

  const loadPairs = async (): Promise<SyncPair[]> => {
    const raw = await deps.storage.get(STORAGE_SYNC_PAIRS_KEY)
    return Array.isArray(raw) ? raw.map(sanitizePair).filter((p): p is SyncPair => p !== null) : []
  }
  const savePairs = async (pairs: SyncPair[]): Promise<void> => {
    await deps.storage.set(STORAGE_SYNC_PAIRS_KEY, JSON.parse(JSON.stringify(pairs)) as JsonValue)
  }

  handle('sync.pairs.list', async () => ({ pairs: await loadPairs() }))

  handle('sync.pairs.save', async ({ pair }) => {
    if (
      !pair ||
      typeof pair.localPath !== 'string' ||
      !pair.localPath.trim() ||
      typeof pair.remoteHostId !== 'string' ||
      !pair.remoteHostId ||
      typeof pair.remotePath !== 'string' ||
      !pair.remotePath.trim() ||
      (pair.direction !== 'upload' && pair.direction !== 'download')
    ) {
      throw new Error(t('sync.error.invalidPair'))
    }
    const pairs = await loadPairs()
    // The same two folders in the same direction are one pair: saving again updates it.
    const existing = pairs.find(
      (p) =>
        p.id === pair.id ||
        (p.localPath === pair.localPath &&
          p.remoteHostId === pair.remoteHostId &&
          p.remotePath === pair.remotePath &&
          p.direction === pair.direction)
    )
    const saved: SyncPair = {
      id: existing?.id ?? `sp-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      label: pair.label?.trim() || existing?.label || '',
      localPath: pair.localPath,
      remoteHostId: pair.remoteHostId,
      remotePath: pair.remotePath,
      direction: pair.direction
    }
    const next = existing ? pairs.map((p) => (p === existing ? saved : p)) : [...pairs, saved]
    await savePairs(next)
    return { pair: saved, pairs: next }
  })

  handle('sync.pairs.delete', async ({ id }) => {
    const pairs = (await loadPairs()).filter((p) => p.id !== id)
    await savePairs(pairs)
    return { pairs }
  })
}
