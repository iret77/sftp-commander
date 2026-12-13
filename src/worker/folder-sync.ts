import { randomBytes } from 'node:crypto'
import { rmdir, stat, unlink } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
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
import { listLocalDir } from './local-fs.ts'
import type { EnqueueTransferItemInput, TransferManager, TransferOutcomeTracker } from './transfer-manager.ts'
import type { RemoteTransport } from './transport-types.ts'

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
}

export interface DirLister {
  readonly side: Side
  list(path: string): Promise<{ path: string; entries: FileEntry[] }>
  join(dir: string, name: string): string
  /** True when the path does not exist (a missing target folder counts as empty). */
  isMissing(path: string): Promise<boolean>
}

export function localLister(): DirLister {
  return {
    side: 'local',
    // Strict: an entry that cannot be read fails the comparison instead of looking absent
    list: (p) => listLocalDir(p, { strict: true }),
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
  let first: { path: string; entries: FileEntry[] }
  try {
    first = await lister.list(rootPath)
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

  const fill = async (node: TreeNode, dirPath: string, relDir: string, entries: FileEntry[]): Promise<void> => {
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
        continue
      }
      const child: TreeNode = {
        name: e.name,
        isDirectory: e.isDirectory && !e.isSymlink,
        isSymlink: e.isSymlink,
        size: e.isDirectory ? 0 : e.size,
        mtimeMs: e.mtimeMs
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
        let listing: { path: string; entries: FileEntry[] }
        try {
          if (ctx.signal?.aborted) throw new SyncCancelledError()
          listing = await lister.list(path)
        } finally {
          release()
        }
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

/** A file differs when the sizes differ or the source is newer by at least the tolerance. */
export function fileDiffers(source: { size: number; mtimeMs: number }, target: { size: number; mtimeMs: number }): boolean {
  if (source.size !== target.size) return true
  // Copies made by the queue get the copy time as their mtime, so a target that is newer than its
  // source is the normal state after a sync and does not count as a change.
  return source.mtimeMs - target.mtimeMs >= MTIME_TOLERANCE_MS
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

function byName(a: TreeNode, b: TreeNode): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

/** The key under which two names would be the same entry on a case-insensitive file system. */
function caseKey(name: string): string {
  return name.normalize('NFC').toLowerCase()
}

/**
 * Compares two listed trees. `source`/`target` are the listed roots with their paths; a missing
 * target (`null`) is an empty folder at `targetPath`.
 */
export function buildSyncPlan(
  source: { root: TreeNode; path: string; join: (dir: string, name: string) => string },
  target: { root: TreeNode | null; path: string; join: (dir: string, name: string) => string }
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
  const collectDeletes = (node: TreeNode, path: string): void => {
    if (node.isSymlink) return
    if (!node.isDirectory) {
      fileDeletes.push({ path, isDirectory: false })
      return
    }
    for (const c of [...node.children!.values()].sort(byName)) collectDeletes(c, target.join(path, c.name))
    dirDeletes.push({ path, isDirectory: true })
  }

  const visit = (src: TreeNode, dst: TreeNode | null, srcDir: string, dstDir: string, relDir: string): void => {
    const names = new Set<string>([...src.children!.keys(), ...(dst?.children?.keys() ?? [])])
    // Names of this folder (either side) that differ only in case: on a case-insensitive target a
    // copy and a deletion of such names would hit the same file.
    const perKey = new Map<string, number>()
    for (const name of names) perKey.set(caseKey(name), (perKey.get(caseKey(name)) ?? 0) + 1)
    for (const name of [...names].sort()) {
      const s = src.children!.get(name) ?? null
      const d = dst?.children?.get(name) ?? null
      const rel = relDir ? `${relDir}/${name}` : name
      const srcPath = s ? source.join(srcDir, name) : ''
      const dstPath = target.join(dstDir, name)

      if ((s && s.isSymlink) || (d && d.isSymlink) || (s && d && s.isDirectory !== d.isDirectory)) {
        counts.skipped++
        continue
      }
      if (s && d) {
        if (s.isDirectory) {
          visit(s, d, srcPath, dstPath, rel)
        } else if (fileDiffers(s, d)) {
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
          transfers.push({ sourcePath: srcPath, targetDir: dstDir, isDirectory: false, name, size: s.size })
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
          transfers.push({ sourcePath: srcPath, targetDir: dstDir, isDirectory: false, name, size: s.size })
        } else if (files.length) {
          // One queue entry for the folder, limited to exactly the entries listed above: excluded
          // entries and whatever appears in the folder after the comparison are never copied.
          const inside = (r: string): string => r.slice(rel.length + 1)
          transfers.push({
            sourcePath: srcPath,
            targetDir: dstDir,
            isDirectory: true,
            name,
            entries: {
              files: files.filter((f) => !f.node.isDirectory).map((f) => inside(f.rel)),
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
        collectDeletes(d, dstPath)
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

/** True when `candidate` lies strictly inside `root` (local: resolved; remote: POSIX-normalized). */
export function isStrictlyInside(side: Side, root: string, candidate: string): boolean {
  if (side === 'local') {
    const rel = relative(resolve(root), resolve(candidate))
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  }
  const r = posix.normalize(root).replace(/\/+$/, '')
  const c = posix.normalize(candidate)
  if (!r || r === '.') return false
  return c.length > r.length + 1 && c.startsWith(`${r}/`) && !c.split('/').includes('..')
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
  createdAt: number
}

let activeJobs: SyncJobs | null = null

/** Stops every sync job (worker shutdown). */
export function shutdownFolderSync(): void {
  activeJobs?.cancelAll()
  activeJobs = null
}

/**
 * Deletes one planned entry: a file by unlink, a folder by rmdir only. A folder that still holds
 * something (an excluded entry, a symlink, anything the preview did not show) stays; so does an
 * entry that is already gone. Resolves true when the entry was deleted.
 */
async function deleteEntry(transport: RemoteTransport | null, entry: SyncDelete): Promise<boolean> {
  if (entry.isDirectory) {
    try {
      if (transport) await transport.rmdir(entry.path)
      else await rmdir(entry.path)
      return true
    } catch {
      return false
    }
  }
  try {
    if (transport) await transport.unlink(entry.path)
    else await unlink(entry.path)
    return true
  } catch (err) {
    const code = (err as { code?: unknown })?.code
    if (code === 'ENOENT' || code === 2) return false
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

  const listerFor = async (endpoint: SyncEndpoint): Promise<DirLister> =>
    endpoint.side === 'local' ? localLister() : remoteLister(await deps.resolveTransport(endpoint.hostId))

  const validateEndpoints = (source: SyncEndpoint, target: SyncEndpoint): void => {
    if (!source?.path?.trim() || !target?.path?.trim()) throw new Error(t('sync.error.missingFolder'))
    if (source.side === 'local' && target.side === 'local') throw new Error(t('sync.error.localToLocal'))
    if (source.side === 'remote' && target.side === 'remote' && source.hostId === target.hostId) {
      const a = posix.normalize(source.path)
      const b = posix.normalize(target.path)
      if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) throw new Error(t('sync.error.nested'))
    }
  }

  handle('sync.preview', async ({ source, target, excludes }) => {
    validateEndpoints(source, target)
    const isExcluded = createExcludeMatcher(Array.isArray(excludes) ? excludes.map(String) : [])
    const jobId = jobs.start(
      async ({ signal, setPhase }) => {
        const ctx = newWalkContext(signal, (n) => setPhase('scanning', n))
        const [srcLister, dstLister] = await Promise.all([listerFor(source), listerFor(target)])
        const [src, dst] = await Promise.all([
          walkTree(srcLister, source.path, isExcluded, ctx),
          walkTree(dstLister, target.path, isExcluded, ctx, true)
        ])
        if (!src) throw new Error(t('sync.error.missingFolder'))
        const targetPath = dst?.path ?? (target.side === 'local' ? resolve(target.path) : posix.normalize(target.path))
        const plan = buildSyncPlan(
          { root: src.root, path: src.path, join: srcLister.join },
          { root: dst?.root ?? null, path: targetPath, join: dstLister.join }
        )
        const resolvedSource: SyncEndpoint = { ...source, path: src.path }
        const resolvedTarget: SyncEndpoint = { ...target, path: targetPath }
        const previewId = `pv-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
        previews.set(previewId, { source: resolvedSource, target: resolvedTarget, plan, createdAt: Date.now() })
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
        const transport = target.side === 'remote' ? await deps.resolveTransport(target.hostId) : null
        let deleted = 0
        for (const d of deletes) {
          if (signal.aborted) throw new SyncCancelledError()
          // Checked again right before deleting: nothing outside the target folder, ever.
          if (!isStrictlyInside(target.side, target.path, d.path)) continue
          if (await deleteEntry(transport, d)) deleted++
        }
        return { status: 'done', deleted }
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
