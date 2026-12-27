import { constants } from 'node:fs'
import { lstat, mkdir, open as openLocalFile, readdir, rename, stat, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { isSafeEntryName, posixDirname, posixJoin } from '../shared/file-utils.ts'
import { t } from '../shared/i18n/index.ts'
import type {
  Side,
  TransferDirection,
  TransferItem,
  TransferPriority,
  TransferSnapshot
} from '../shared/types.ts'
import {
  assertUnredirected,
  endpointFs,
  ensureUnredirectedFolder,
  type EntryStamp,
  isEntryNameAt,
  isSameEntry,
  localEndpointFs,
  localFileId,
  privateSibling
} from './endpoint-fs.ts'
import { createMoveFolders, finishMove, planMove, type MovePlan } from './verified-move.ts'
import { backupLocalBeforeOverwrite, renameLocalNoOverwrite } from './local-fs.ts'
import { AlreadyExistsError, backupRemoteBeforeOverwrite } from './no-overwrite.ts'
import { type RemoteTransport, SFTP_OPEN_FLAGS } from './transport-types.ts'

export interface EnqueueTransferParams {
  hostId: string
  hostName: string
  sourceSide?: Side
  sourceHostId?: string
  sourceHostName?: string
  targetSide?: Side
  targetHostId?: string
  targetHostName?: string
  direction: TransferDirection
  items: EnqueueTransferItemInput[]
  priority?: TransferPriority
}

export interface EnqueueTransferItemInput {
  move?: boolean
  sourcePath: string
  targetDir: string
  isDirectory: boolean
  name: string
  targetName?: string
  backupBeforeOverwrite?: boolean
  /**
   * The user approved replacing what exists under the target name (for a folder: files in it). Without
   * it, or a backup, a file that is there when the copy is published stays and the transfer fails.
   */
  allowOverwrite?: boolean
  size?: number
  /**
   * Folders only: copy exactly these entries instead of everything the folder holds when the
   * transfer starts (a folder sync copies what its preview showed, never an excluded entry).
   */
  entries?: PlannedFolderEntries
  /** Folder sync: write only what its comparison allows, see PinnedTransfer. */
  pinned?: PinnedTransfer
}

/**
 * What the comparison of a folder sync saw, checked again right before a file is read and published:
 * both folders below their roots are still the real ones (no symlink took their place), and nothing
 * is replaced but the very file that was compared. SFTP cannot tie these checks to the write itself:
 * whoever can write to the folder on the server can still swap an entry in the round trip between them.
 */
export interface PinnedTransfer {
  /** Canonical paths of the compared folders. */
  sourceRoot: string
  targetRoot: string
  /** The existing target file this transfer replaces; without it nothing is ever replaced. */
  replaces?: EntryStamp
  /** The source file as compared; those of a folder are in {@link PlannedFolderEntries.stamps}. */
  source?: EntryStamp
}

/** Entries of a folder transfer, as `/`-separated paths relative to the folder. */
export interface PlannedFolderEntries {
  /** Regular files to copy. */
  files: string[]
  /** Empty folders to create. */
  dirs: string[]
  /** What the comparison saw of each of `files`, in the same order. */
  stamps?: EntryStamp[]
}

interface FileTask {
  sourcePath: string
  targetPath: string
  /** The part file: a private name, created exclusively by this transfer (see openStaging). */
  tempTargetPath: string
  /** This transfer created the part file (and may resume into it or delete it). */
  staged: boolean
  /** Local part file only: its identity, so a file that replaced it is never written to. */
  stagedId?: string
  /** The part file as a stopped run left it: only that very file is resumed into. */
  stagedStamp?: EntryStamp
  /** End of the furthest range any run wrote; a part file reaching beyond it is not ours. */
  writtenEnd: number
  /** The source as it was when the bytes copied so far were read. */
  source?: SourceVersion
  /** Folder sync: the source file the comparison saw. */
  expected?: EntryStamp
  /** The file under the target name was moved to a backup by this transfer, so the name is free. */
  backedUp?: boolean
  size: number
  bytesDone: number
  completed: boolean
}

interface SourceVersion {
  size: number
  mtimeMs: number
  fileId?: string
  /** Changed so shortly before it was looked at that another change could show the same whole second. */
  fresh?: boolean
}

function newFileTask(sourcePath: string, targetPath: string, size: number, expected?: EntryStamp): FileTask {
  return {
    sourcePath,
    targetPath,
    tempTargetPath: stagingPath(targetPath),
    staged: false,
    writtenEnd: 0,
    expected,
    size,
    bytesDone: 0,
    completed: false
  }
}

interface InternalTransfer {
  movePlan?: MovePlan
  item: TransferItem
  /** Folder the user chose as destination; nothing of this transfer may be written outside it. */
  targetRoot: string
  backupBeforeOverwrite: boolean
  allowOverwrite: boolean
  /** The exact entries of a folder transfer; null copies the whole folder. */
  planned: PlannedFolderEntries | null
  pinned: PinnedTransfer | null
  files: FileTask[] | null
  abortReason: 'pause' | 'cancel' | null
  speedWindow: Array<{ at: number; bytes: number }>
  /** True from the moment a run starts until it has fully exited (handles closed, cleanup done). */
  runActive: boolean
  /** Part-file cleanup started outside a run; a new run waits until it has finished. */
  pendingCleanup: Promise<void> | null
}

export interface TransferRunnerHooks {
  getTransport: (hostId: string) => Promise<RemoteTransport>
  onSnapshot: (snapshot: TransferSnapshot) => void
  onQueueSettled?: (summary: { completed: number; failed: number }) => void
}

/** How a transfer ended, for a caller that waits for it (a folder sync before it deletes). */
export type TransferOutcome = 'completed' | 'error' | 'cancelled' | 'removed'

/** Result of {@link TransferOutcomeTracker.waitAllCompleted}. */
export type TransferWaitResult = 'completed' | 'failed' | 'aborted'

/**
 * Records how each transfer of one enqueue ended, independently of the list the panel shows:
 * clearing finished items from the queue never loses an outcome. The first outcome of a transfer
 * counts; a later retry of a failed transfer does not turn it into a success.
 */
export class TransferOutcomeTracker {
  readonly ids: readonly string[]
  private readonly watched: ReadonlySet<string>
  private readonly outcomes = new Map<string, TransferOutcome>()
  private anyFailed = false
  private readonly listeners = new Set<() => void>()
  private disposed = false
  private readonly release: (tracker: TransferOutcomeTracker) => void

  constructor(ids: readonly string[], release: (tracker: TransferOutcomeTracker) => void) {
    this.watched = new Set(ids)
    this.ids = [...this.watched]
    this.release = release
    if (!this.ids.length) this.dispose()
  }

  /** Called by the TransferManager when a transfer reaches an outcome. */
  record(id: string, outcome: TransferOutcome): void {
    if (this.disposed || this.outcomes.has(id) || !this.watched.has(id)) return
    this.outcomes.set(id, outcome)
    if (outcome !== 'completed') this.anyFailed = true
    for (const fn of [...this.listeners]) fn()
    if (this.outcomes.size >= this.ids.length) this.dispose()
  }

  outcomeOf(id: string): TransferOutcome | undefined {
    return this.outcomes.get(id)
  }

  /** True once some transfer ended other than completed. */
  get failed(): boolean {
    return this.anyFailed
  }

  get allCompleted(): boolean {
    return this.outcomes.size >= this.ids.length && !this.failed
  }

  /**
   * Resolves 'completed' once every transfer completed, 'failed' as soon as one ended otherwise
   * (error, cancelled or removed from the queue before it finished), 'aborted' when `signal` fires.
   */
  waitAllCompleted(signal?: AbortSignal): Promise<TransferWaitResult> {
    return new Promise((resolve) => {
      const check = (): boolean => {
        let result: TransferWaitResult | null = null
        if (this.failed) result = 'failed'
        else if (this.allCompleted) result = 'completed'
        else if (signal?.aborted) result = 'aborted'
        if (!result) return false
        this.listeners.delete(onChange)
        signal?.removeEventListener('abort', onChange)
        resolve(result)
        return true
      }
      const onChange = (): void => {
        check()
      }
      if (check()) return
      this.listeners.add(onChange)
      signal?.addEventListener('abort', onChange, { once: true })
    })
  }

  /** Stops recording (the manager forgets this tracker). */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.release(this)
  }
}

const PRIORITY_RANK: Record<TransferPriority, number> = {
  high: 0,
  normal: 1,
  low: 2
}

const SMALL_FILE_CHUNK_SIZE = 64 * 1024
const LARGE_FILE_CHUNK_SIZE = 128 * 1024
const SMALL_FILE_THRESHOLD = 512 * 1024
const SMALL_FILE_CONCURRENCY = 2
const PIPELINE_CONCURRENCY = 24
const PART_SUFFIX = '.orca-sftp.part'
/** How long a server gets to answer the request that sets a file's time once it has closed the file. */
const SET_TIME_TIMEOUT_MS = 5_000
/** SFTP reports whole seconds; the margin covers a server clock that differs a little from ours. */
const FRESH_SOURCE_MS = 60_000

/**
 * A new part-file name next to `targetPath`. The random token keeps it apart from other transfers, from
 * part files left by earlier runs and from anything someone could have put there in advance; a name
 * that would get too long is shortened.
 */
export function stagingPath(targetPath: string): string {
  return privateSibling(targetPath, PART_SUFFIX)
}

type LocalFileHandle = Awaited<ReturnType<typeof openLocalFile>>

/** A part file that is open for writing; `remote` is null for a local one. */
interface OpenStaging {
  remote: RemoteTransport | null
  /** Best effort; null when there is no use in asking. */
  setMtime(mtimeMs: number): Promise<boolean> | null
  close(): Promise<void>
}

function localStaging(fd: LocalFileHandle): OpenStaging {
  return { remote: null, setMtime: (ms) => fd.utimes(ms / 1000, ms / 1000).then(() => true, () => false), close: () => fd.close() }
}

function remoteStaging(remote: RemoteTransport, handle: Buffer): OpenStaging {
  return { remote, setMtime: (ms) => requestRemoteTime(remote, handle, ms), close: () => remote.closeHandle(handle) }
}

/** Connections whose server left a request to set a file's time unanswered; they get no further one. */
const timeUnanswered = new WeakSet<RemoteTransport>()

/**
 * Asks a server to set an open file's time, best effort: false when it refuses, null when it does not
 * answer. Returns at once; send it along with the close and wait for it with `timeSetAnswer`.
 */
export function requestRemoteTime(remote: RemoteTransport, handle: Buffer, mtimeMs: number): Promise<boolean> | null {
  if (timeUnanswered.has(remote)) return null
  return remote.setMtime(handle, mtimeMs).then(
    () => true,
    () => false
  )
}

/** The answer to `requestRemoteTime`; a server that gives none holds nothing up. */
export async function timeSetAnswer(remote: RemoteTransport, request: Promise<boolean>): Promise<boolean | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const unanswered = new Promise<null>((done) => {
    timer = setTimeout(() => done(null), SET_TIME_TIMEOUT_MS)
  })
  try {
    const answer = await Promise.race([request, unanswered])
    if (answer === null) timeUnanswered.add(remote)
    return answer
  } finally {
    clearTimeout(timer)
  }
}

/** Refuses to open a symlink (not available on Windows). */
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0

/**
 * True when `candidate` lies strictly inside `root`. Local paths are compared after resolving
 * them; remote paths lexically after POSIX normalization, since remote roots may be relative.
 */
function isInsideRoot(side: Side, root: string, candidate: string): boolean {
  if (side === 'local') {
    const rel = relative(resolve(root), resolve(candidate))
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  }
  // posixJoin treats an empty directory as `/`, so the root must too.
  const r = root ? posix.normalize(root).replace(/\/+$/, '') : ''
  const c = posix.normalize(candidate)
  if (r === '.') return c !== '.' && c !== '..' && !c.startsWith('../') && !c.startsWith('/')
  return c.length > r.length + 1 && c.startsWith(`${r}/`)
}

/**
 * Joins an untrusted entry name (from an SFTP listing or the panel) below `parentDir` and refuses
 * it unless the name is a single path segment and the result stays inside `root`.
 */
function joinTargetChild(side: Side, root: string, parentDir: string, name: string): string {
  const candidate = side === 'remote' ? posixJoin(parentDir, name) : join(parentDir, name)
  const single = side === 'remote' ? isSafeEntryName(name) : isEntryNameAt(localEndpointFs, parentDir, name)
  if (!single || !isInsideRoot(side, root, candidate)) {
    throw new Error(t('worker.error.unsafeTargetName', { name }))
  }
  return candidate
}

/** Source path of a planned entry (`rel` is `/`-separated, relative to the folder). */
function plannedSourcePath(item: TransferItem, rel: string): string {
  let path = item.sourcePath
  for (const seg of rel ? rel.split('/') : []) {
    if (!isSafeEntryName(seg)) throw new Error(t('worker.error.unsafeTargetName', { name: seg }))
    path = item.sourceSide === 'remote' ? posixJoin(path, seg) : join(path, seg)
  }
  return path
}

/** Target path of a planned entry; every segment must stay inside the transfer's target folder. */
function plannedTargetPath(item: TransferItem, rel: string): string {
  let path = item.targetPath
  for (const seg of rel.split('/')) path = joinTargetChild(item.targetSide, item.targetPath, path, seg)
  return path
}

async function readLocalRange(fd: LocalFileHandle, buf: Buffer, len: number, position: number): Promise<number> {
  let filled = 0
  while (filled < len) {
    const { bytesRead } = await fd.read(buf, filled, len - filled, position + filled)
    if (bytesRead <= 0) break
    filled += bytesRead
  }
  return filled
}

/** Writes all of the range: a single write may be cut short, e.g. on a nearly full disk. */
async function writeLocalRange(fd: LocalFileHandle, buf: Buffer, start: number, len: number, position: number): Promise<void> {
  for (let done = 0; done < len; ) {
    done += (await fd.write(buf, start + done, len - done, position + done)).bytesWritten
  }
}

export class TransferManager {
  private readonly transfers = new Map<string, InternalTransfer>()
  private readonly activeIds = new Set<string>()
  private nextOrder = 1
  private maxConcurrent = 2
  private emitTimer: ReturnType<typeof setTimeout> | null = null
  private lastEmitAt = 0
  private readonly hooks: TransferRunnerHooks
  private batchCompleted = 0
  private batchFailed = 0
  private readonly trackers = new Set<TransferOutcomeTracker>()
  /** Per host: whether a part file really had the modification time a transfer set. */
  private readonly mtimeKept = new Map<string, boolean>()

  constructor(hooks: TransferRunnerHooks, maxConcurrent = 2) {
    this.hooks = hooks
    this.maxConcurrent = Math.max(1, Math.min(6, maxConcurrent))
  }

  setMaxConcurrent(n: number): void {
    this.maxConcurrent = Math.max(1, Math.min(6, Math.round(n)))
    this.pump()
    this.scheduleEmit(true)
  }

  /** Whether files written to this host keep the time a transfer sets; undefined until a sync wrote one. */
  keepsMtime(hostId: string): boolean | undefined {
    return this.mtimeKept.get(hostId)
  }

  getSnapshot(): TransferSnapshot {
    const list = [...this.transfers.values()]
      .map((t) => ({ ...t.item }))
      .sort((a, b) => {
        const groupRank = (s: TransferItem['status']) => {
          if (s === 'running') return 0
          if (s === 'queued') return 1
          if (s === 'paused') return 2
          if (s === 'error') return 3
          if (s === 'completed') return 4
          return 5
        }
        const gDiff = groupRank(a.status) - groupRank(b.status)
        if (gDiff !== 0) return gDiff
        if (a.status === 'queued' && b.status === 'queued') {
          const pDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
          if (pDiff !== 0) return pDiff
        }
        return a.order - b.order
      })

    let activeCount = 0
    let queuedCount = 0
    let pausedCount = 0
    let errorCount = 0
    let completedCount = 0

    for (const item of list) {
      if (item.status === 'running') activeCount++
      else if (item.status === 'queued') queuedCount++
      else if (item.status === 'paused') pausedCount++
      else if (item.status === 'error') errorCount++
      else if (item.status === 'completed') completedCount++
    }

    return {
      items: list,
      activeCount,
      queuedCount,
      pausedCount,
      errorCount,
      completedCount,
      maxConcurrent: this.maxConcurrent
    }
  }

  enqueue(params: EnqueueTransferParams): TransferSnapshot {
    this.addTransfers(params)
    this.pump()
    this.scheduleEmit(true)
    return this.getSnapshot()
  }

  /**
   * Enqueues like {@link enqueue} and returns a tracker that records how each new transfer ends,
   * whatever happens to the queue list meanwhile (the panel may clear completed items at any time).
   */
  enqueueTracked(params: EnqueueTransferParams): {
    ids: string[]
    snapshot: TransferSnapshot
    outcomes: TransferOutcomeTracker
  } {
    const ids = this.addTransfers(params)
    const outcomes = new TransferOutcomeTracker(ids, (tracker) => this.trackers.delete(tracker))
    if (ids.length) this.trackers.add(outcomes)
    this.pump()
    this.scheduleEmit(true)
    return { ids, snapshot: this.getSnapshot(), outcomes }
  }

  private addTransfers(params: EnqueueTransferParams): string[] {
    const ids: string[] = []
    const priority = params.priority || 'normal'
    const now = Date.now()
    const sourceSide: Side =
      params.sourceSide || (params.direction === 'upload' ? 'local' : 'remote')
    const targetSide: Side =
      params.targetSide || (params.direction === 'download' ? 'local' : 'remote')
    const sourceHostId =
      sourceSide === 'remote' ? params.sourceHostId || params.hostId : undefined
    const targetHostId =
      targetSide === 'remote' ? params.targetHostId || params.hostId : undefined
    const sourceHostName =
      sourceSide === 'remote' ? params.sourceHostName || params.hostName : t('worker.side.local')
    const targetHostName =
      targetSide === 'remote' ? params.targetHostName || params.hostName : t('worker.side.local')

    for (const input of params.items) {
      let id = `tx-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`
      while (this.transfers.has(id)) id = `tx-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`
      const finalName = input.targetName?.trim() || input.name
      const targetPath =
        targetSide === 'remote'
          ? posixJoin(input.targetDir, finalName)
          : join(input.targetDir, finalName)

      const item: TransferItem = {
        move: input.move,
        id,
        hostId: targetHostId || sourceHostId || params.hostId,
        hostName:
          params.direction === 'remote-to-remote'
            ? `${sourceHostName} → ${targetHostName}`
            : params.hostName,
        sourceSide,
        sourceHostId,
        sourceHostName,
        targetSide,
        targetHostId,
        targetHostName,
        direction: params.direction,
        sourcePath: input.sourcePath,
        targetPath,
        name: finalName,
        isDirectory: input.isDirectory,
        status: 'queued',
        priority,
        order: this.nextOrder++,
        bytesTransferred: 0,
        totalBytes: input.isDirectory ? 0 : input.size || 0,
        speedBps: 0,
        etaSeconds: null,
        filesCompleted: 0,
        filesTotal: input.isDirectory ? 0 : 1,
        createdAt: now,
        updatedAt: now
      }

      this.transfers.set(id, {
        item,
        targetRoot: input.targetDir,
        backupBeforeOverwrite: Boolean(input.backupBeforeOverwrite),
        allowOverwrite: Boolean(input.allowOverwrite),
        planned:
          input.isDirectory && input.entries
            ? { ...input.entries, files: [...input.entries.files], dirs: [...input.entries.dirs] }
            : null,
        pinned: input.pinned ?? null,
        files: null,
        abortReason: null,
        speedWindow: [],
        runActive: false,
        pendingCleanup: null
      })
      ids.push(id)
    }
    return ids
  }

  /** Tells every tracker that watches `id` how it ended (the first outcome counts). */
  private settle(id: string, outcome: TransferOutcome): void {
    for (const tracker of [...this.trackers]) tracker.record(id, outcome)
  }

  pause(transferId: string): TransferSnapshot {
    const entry = this.transfers.get(transferId)
    if (!entry) return this.getSnapshot()
    if (entry.item.status === 'running') {
      entry.abortReason = 'pause'
      entry.item.status = 'paused'
      entry.item.speedBps = 0
      entry.item.etaSeconds = null
      entry.item.updatedAt = Date.now()
    } else if (entry.item.status === 'queued') {
      entry.item.status = 'paused'
      entry.item.updatedAt = Date.now()
    }
    this.scheduleEmit(true)
    return this.getSnapshot()
  }

  resume(transferId: string): TransferSnapshot {
    const entry = this.transfers.get(transferId)
    if (!entry) return this.getSnapshot()
    if (entry.item.status === 'paused' || entry.item.status === 'error' || entry.item.status === 'cancelled') {
      // Keep abortReason: a paused or cancelled run may still be draining its in-flight packets and
      // must stop. pump() starts the next run only after that one has exited, and clears it then.
      entry.speedWindow = []
      entry.item.status = 'queued'
      entry.item.error = undefined
      entry.item.updatedAt = Date.now()
      this.pump()
      this.scheduleEmit(true)
    }
    return this.getSnapshot()
  }

  cancel(transferId: string): TransferSnapshot {
    const entry = this.transfers.get(transferId)
    if (!entry) return this.getSnapshot()
    if (entry.item.status === 'running') {
      entry.abortReason = 'cancel'
      entry.item.status = 'cancelled'
      entry.item.speedBps = 0
      entry.item.etaSeconds = null
      entry.item.updatedAt = Date.now()
    } else if (entry.item.status === 'queued' || entry.item.status === 'paused') {
      entry.abortReason = 'cancel'
      entry.item.status = 'cancelled'
      entry.item.updatedAt = Date.now()
      // A run that is still draining after a pause removes the part files itself when it exits.
      if (!entry.runActive) this.startCleanup(entry)
    }
    if (entry.item.status === 'cancelled') this.settle(transferId, 'cancelled')
    this.scheduleEmit(true)
    return this.getSnapshot()
  }

  remove(transferId: string): TransferSnapshot {
    const entry = this.transfers.get(transferId)
    if (!entry) return this.getSnapshot()
    if (entry.runActive) {
      entry.abortReason = 'cancel'
    } else {
      this.startCleanup(entry)
    }
    this.transfers.delete(transferId)
    // A transfer that had already ended keeps that outcome; any other one never finishes now.
    this.settle(transferId, 'removed')
    this.scheduleEmit(true)
    return this.getSnapshot()
  }

  pauseAll(): TransferSnapshot {
    for (const [id, entry] of this.transfers) {
      if (entry.item.status === 'running' || entry.item.status === 'queued') {
        this.pause(id)
      }
    }
    return this.getSnapshot()
  }

  resumeAll(): TransferSnapshot {
    for (const [id, entry] of this.transfers) {
      if (entry.item.status === 'paused') {
        this.resume(id)
      }
    }
    return this.getSnapshot()
  }

  /**
   * Removes the completed transfers from the list. Cancelled ones stay: they can be restarted, and
   * the user removes them one by one. Outcome trackers already hold how the removed ones ended.
   */
  clearCompleted(): TransferSnapshot {
    for (const [id, entry] of this.transfers) {
      if (entry.item.status === 'completed') this.transfers.delete(id)
    }
    this.scheduleEmit(true)
    return this.getSnapshot()
  }

  setPriority(transferId: string, priority: TransferPriority): TransferSnapshot {
    const entry = this.transfers.get(transferId)
    if (!entry) return this.getSnapshot()
    entry.item.priority = priority
    entry.item.updatedAt = Date.now()
    this.pump()
    this.scheduleEmit(true)
    return this.getSnapshot()
  }

  reorder(transferId: string, move: 'top' | 'up' | 'down' | 'bottom'): TransferSnapshot {
    const target = this.transfers.get(transferId)
    if (!target) return this.getSnapshot()

    const queueable = [...this.transfers.values()]
      .filter((t) => t.item.status === 'queued' || t.item.status === 'paused')
      .sort((a, b) => {
        const pDiff = PRIORITY_RANK[a.item.priority] - PRIORITY_RANK[b.item.priority]
        return pDiff !== 0 ? pDiff : a.item.order - b.item.order
      })

    const idx = queueable.findIndex((t) => t.item.id === transferId)
    if (idx < 0) return this.getSnapshot()

    let nextIdx = idx
    if (move === 'top') {
      nextIdx = 0
      target.item.priority = 'high'
    } else if (move === 'bottom') {
      nextIdx = queueable.length - 1
      target.item.priority = 'low'
    } else if (move === 'up' && idx > 0) {
      nextIdx = idx - 1
      target.item.priority = queueable[nextIdx].item.priority
    } else if (move === 'down' && idx < queueable.length - 1) {
      nextIdx = idx + 1
      target.item.priority = queueable[nextIdx].item.priority
    }

    if (nextIdx !== idx) {
      queueable.splice(idx, 1)
      queueable.splice(nextIdx, 0, target)
    }

    queueable.forEach((t, i) => {
      t.item.order = i + 1
      t.item.updatedAt = Date.now()
    })
    this.nextOrder = Math.max(this.nextOrder, queueable.length + 1)

    this.scheduleEmit(true)
    return this.getSnapshot()
  }

  shutdown(): void {
    if (this.emitTimer) {
      clearTimeout(this.emitTimer)
      this.emitTimer = null
    }
    for (const entry of this.transfers.values()) {
      if (entry.item.status === 'running') {
        entry.abortReason = 'pause'
      }
    }
  }

  private pump(): void {
    while (this.activeIds.size < this.maxConcurrent) {
      const next = this.pickNextQueued()
      if (!next) break
      this.activeIds.add(next.item.id)
      next.runActive = true
      next.abortReason = null
      next.speedWindow = []
      next.item.status = 'running'
      next.item.error = undefined
      next.item.updatedAt = Date.now()
      this.scheduleEmit(true)
      void this.runTransfer(next)
    }
  }

  private pickNextQueued(): InternalTransfer | undefined {
    // Never start a transfer whose previous run or part-file cleanup has not finished yet: two runs
    // on the same part file corrupt it, and a late cleanup would delete the new run's part file.
    const candidates = [...this.transfers.values()].filter(
      (t) => t.item.status === 'queued' && !t.runActive && !t.pendingCleanup
    )
    if (!candidates.length) return undefined
    candidates.sort((a, b) => {
      const pDiff = PRIORITY_RANK[a.item.priority] - PRIORITY_RANK[b.item.priority]
      return pDiff !== 0 ? pDiff : a.item.order - b.item.order
    })
    return candidates[0]
  }

  private async runTransfer(entry: InternalTransfer): Promise<void> {
    try {
      const sourceTransport =
        entry.item.sourceSide === 'remote'
          ? await this.hooks.getTransport(entry.item.sourceHostId || entry.item.hostId)
          : null
      const targetTransport =
        entry.item.targetSide === 'remote'
          ? await this.hooks.getTransport(entry.item.targetHostId || entry.item.hostId)
          : null

      if (!entry.files) {
        if (entry.item.move) {
          entry.movePlan = await planMove(entry.item, sourceTransport, targetTransport, () => !!entry.abortReason)
          entry.files = entry.movePlan.files.map((file) => newFileTask(file.sourcePath, file.targetPath, file.size))
        } else {
          entry.files = await this.expandFileTasks(entry, sourceTransport)
        }
        entry.item.filesTotal = entry.files.length
        entry.item.totalBytes = entry.files.reduce((acc, f) => acc + f.size, 0)
      }
      this.syncProgressFromFiles(entry)
      this.scheduleEmit(false)

      if (entry.movePlan) await createMoveFolders(entry.movePlan, targetTransport, () => !!entry.abortReason)
      if (!entry.movePlan && entry.files.length === 0 && entry.item.isDirectory) {
        await this.ensureFolder(entry, entry.item.targetPath, targetTransport)
      }

      for (const fileTask of entry.files) {
        if (fileTask.completed) continue
        if (entry.abortReason) break

        let published = true
        if (entry.item.sourceSide === 'local' && targetTransport) {
          published = await this.uploadSingleFile(entry, fileTask, targetTransport)
        } else if (entry.item.targetSide === 'local' && sourceTransport) {
          published = await this.downloadSingleFile(entry, fileTask, sourceTransport)
        } else if (sourceTransport && targetTransport) {
          published = await this.transferRemoteToRemoteFile(entry, fileTask, sourceTransport, targetTransport)
        }

        // Once it has its name a file is done, even when a pause or cancel came in at that moment
        if (!published) break
        fileTask.completed = true
        entry.item.filesCompleted++
        this.scheduleEmit(false)
      }

      if (!entry.abortReason && entry.planned) {
        for (const rel of entry.planned.dirs) {
          await this.ensureFolder(entry, plannedTargetPath(entry.item, rel), targetTransport)
        }
      }

      if (!entry.abortReason && entry.movePlan) {
        await finishMove(entry.movePlan, sourceTransport, targetTransport, () => !!entry.abortReason)
      }

      // pause()/cancel() already show their status; a resume in the meantime set it to 'queued',
      // which must stay so the transfer restarts once this run has exited.
      if (entry.abortReason === 'pause') {
        if (entry.item.status === 'running') entry.item.status = 'paused'
        this.syncProgressFromFiles(entry)
        entry.item.speedBps = 0
        entry.item.etaSeconds = null
      } else if (entry.abortReason === 'cancel') {
        if (entry.item.status === 'running') entry.item.status = 'cancelled'
        entry.item.speedBps = 0
        entry.item.etaSeconds = null
        await this.cleanupPartFiles(entry)
      } else {
        entry.item.status = 'completed'
        entry.item.bytesTransferred = entry.item.totalBytes
        entry.item.filesCompleted = entry.item.filesTotal
        entry.item.speedBps = 0
        entry.item.etaSeconds = 0
        this.batchCompleted++
        this.settle(entry.item.id, 'completed')
      }
      entry.item.updatedAt = Date.now()
    } catch (err) {
      if (entry.abortReason === 'pause') {
        if (entry.item.status === 'running') entry.item.status = 'paused'
        this.syncProgressFromFiles(entry)
      } else if (entry.abortReason === 'cancel') {
        if (entry.item.status === 'running') entry.item.status = 'cancelled'
        await this.cleanupPartFiles(entry)
      } else {
        if (entry.movePlan) await this.cleanupPartFiles(entry)
        entry.item.status = 'error'
        entry.item.error = err instanceof Error ? err.message : String(err)
        this.batchFailed++
        this.settle(entry.item.id, 'error')
      }
      entry.item.speedBps = 0
      entry.item.etaSeconds = null
      entry.item.updatedAt = Date.now()
    } finally {
      entry.runActive = false
      this.activeIds.delete(entry.item.id)
      this.pump()
      this.scheduleEmit(true)

      const hasPending = [...this.transfers.values()].some(
        (t) => t.item.status === 'running' || t.item.status === 'queued'
      )
      if (!hasPending && (this.batchCompleted > 0 || this.batchFailed > 0)) {
        const summary = { completed: this.batchCompleted, failed: this.batchFailed }
        this.batchCompleted = 0
        this.batchFailed = 0
        this.hooks.onQueueSettled?.(summary)
      }
    }
  }

  private async expandFileTasks(
    { item, targetRoot, planned, pinned }: InternalTransfer,
    sourceTransport: RemoteTransport | null
  ): Promise<FileTask[]> {
    // The item name comes from the panel (a listing or the rename dialog): it must be one path
    // segment that lands inside the chosen target folder before anything is created there.
    joinTargetChild(item.targetSide, targetRoot, targetRoot, item.name)

    if (!item.isDirectory) {
      let size = item.totalBytes
      if (item.sourceSide === 'local') {
        const st = await stat(item.sourcePath)
        size = st.size
      } else if (sourceTransport) {
        // The size the panel passed comes from a directory listing that may be stale.
        const st = await sourceTransport.stat(item.sourcePath)
        size = st.size
      }
      return [newFileTask(item.sourcePath, item.targetPath, size, pinned?.source)]
    }

    const tasks: FileTask[] = []
    if (planned) {
      // Exactly the files the plan names, with their current size; a planned file that is gone or no
      // longer a regular file fails the transfer instead of copying something else.
      const byDir = new Map<string, string[]>()
      const stamps = new Map(planned.stamps?.map((stamp, i) => [planned.files[i], stamp]))
      for (const rel of planned.files) {
        const cut = rel.lastIndexOf('/')
        const dir = cut < 0 ? '' : rel.slice(0, cut)
        const names = byDir.get(dir)
        if (names) names.push(rel.slice(cut + 1))
        else byDir.set(dir, [rel.slice(cut + 1)])
      }
      for (const [relDir, names] of byDir) {
        const srcDir = plannedSourcePath(item, relDir)
        const dstDir = relDir ? plannedTargetPath(item, relDir) : item.targetPath
        const remoteEntries =
          item.sourceSide === 'remote' && sourceTransport
            ? new Map((await sourceTransport.listDir(srcDir)).entries.map((e) => [e.name, e]))
            : null
        for (const name of names) {
          const src = item.sourceSide === 'remote' ? posixJoin(srcDir, name) : join(srcDir, name)
          const dst = joinTargetChild(item.targetSide, item.targetPath, dstDir, name)
          let size: number
          if (remoteEntries) {
            const e = remoteEntries.get(name)
            if (!e || e.isDirectory || e.isSymlink) throw new Error(t('worker.error.plannedEntryChanged', { path: src }))
            size = e.size
          } else {
            const st = await lstat(src).catch(() => null)
            if (!st || !st.isFile()) throw new Error(t('worker.error.plannedEntryChanged', { path: src }))
            size = st.size
          }
          tasks.push(newFileTask(src, dst, size, stamps.get(relDir ? `${relDir}/${name}` : name)))
        }
      }
      return tasks
    }
    if (item.sourceSide === 'local') {
      const walkLocal = async (localDir: string, targetDir: string) => {
        const entries = await readdir(localDir, { withFileTypes: true })
        for (const e of entries) {
          const src = join(localDir, e.name)
          const dst = joinTargetChild(item.targetSide, item.targetPath, targetDir, e.name)
          if (e.isDirectory()) {
            await walkLocal(src, dst)
          } else if (e.isFile()) {
            const st = await stat(src)
            tasks.push(newFileTask(src, dst, st.size))
          }
        }
      }
      await walkLocal(item.sourcePath, item.targetPath)
    } else if (sourceTransport) {
      const walkRemote = async (remoteDir: string, targetDir: string) => {
        const { entries } = await sourceTransport.listDir(remoteDir)
        for (const e of entries) {
          // e.name is the server's readdir filename: never trust it to stay inside the target.
          const dst = joinTargetChild(item.targetSide, item.targetPath, targetDir, e.name)
          if (e.isDirectory && !e.isSymlink) {
            await walkRemote(e.path, dst)
          } else if (!e.isDirectory) {
            tasks.push(newFileTask(e.path, dst, e.size))
          }
        }
      }
      await walkRemote(item.sourcePath, item.targetPath)
    }
    return tasks
  }

  /**
   * Executes chunked pipelined transfer from `task.bytesDone` with multiple SFTP packets in flight
   * concurrently while maintaining exact contiguous checkpointing on pause.
   *
   * `task.size` is only the plan for the parallel phase: the copy ends at the source's EOF. One probe
   * past the expected end runs alongside the last chunks; if the source has grown, reading continues
   * until a read comes back short, and `task.size` is updated to the real length.
   */
  private async runPipelinedChunks(
    entry: InternalTransfer,
    task: FileTask,
    transferChunk: (buf: Buffer, offset: number, len: number) => Promise<number>
  ): Promise<void> {
    const startOffset = task.bytesDone
    const plannedEnd = Math.max(startOffset, task.size)
    const large = task.size > SMALL_FILE_THRESHOLD
    const chunkSize = large ? LARGE_FILE_CHUNK_SIZE : SMALL_FILE_CHUNK_SIZE
    const concurrency = large ? PIPELINE_CONCURRENCY : SMALL_FILE_CONCURRENCY
    const plannedChunks = Math.ceil((plannedEnd - startOffset) / chunkSize)
    const workerCount = Math.min(concurrency, plannedChunks)

    // Chunks below `plannedChunks` cover [startOffset, plannedEnd); later ones probe past it.
    const chunkAt = (idx: number): { offset: number; len: number } => {
      if (idx < plannedChunks) {
        const offset = startOffset + idx * chunkSize
        return { offset, len: Math.min(chunkSize, plannedEnd - offset) }
      }
      return { offset: plannedEnd + (idx - plannedChunks) * chunkSize, len: chunkSize }
    }

    let nextChunkIdx = 0
    let contiguousIdx = 0
    let contiguousEnd = startOffset
    const chunkEnds = new Map<number, number>()
    let eofAt = Number.POSITIVE_INFINITY
    let probeInFlight = false
    let firstError: unknown = null
    const workers: Array<Promise<void>> = []
    let probeStarted = false

    const runWorker = async () => {
      const slotBuf = Buffer.allocUnsafe(chunkSize)
      while (!entry.abortReason && !firstError) {
        const idx = nextChunkIdx
        const { offset, len } = chunkAt(idx)
        if (offset >= eofAt) break
        const isProbe = idx >= plannedChunks
        // Past the expected end, probe one chunk at a time: the source has usually not grown.
        if (isProbe && probeInFlight) break
        nextChunkIdx++
        if (isProbe) probeInFlight = true
        // Send the probe together with the last planned chunk, so it costs no extra round trip.
        if (idx === plannedChunks - 1) startProbe()
        // A probe usually finds nothing to write
        if (!isProbe) task.writtenEnd = Math.max(task.writtenEnd, offset + len)
        try {
          const moved = await transferChunk(slotBuf, offset, len)
          if (moved > 0) task.writtenEnd = Math.max(task.writtenEnd, offset + moved)
          if (entry.abortReason) break
          // transferChunk only returns short when it hit the source's EOF.
          if (moved < len) eofAt = Math.min(eofAt, offset + moved)

          chunkEnds.set(idx, offset + moved)
          while (chunkEnds.has(contiguousIdx)) {
            contiguousEnd = chunkEnds.get(contiguousIdx) as number
            chunkEnds.delete(contiguousIdx)
            contiguousIdx++
          }
          task.bytesDone = Math.min(contiguousEnd, eofAt)
          if (moved > 0) this.recordProgress(entry, moved)
        } catch (err) {
          if (!firstError) firstError = err
          break
        } finally {
          if (isProbe) probeInFlight = false
        }
      }
    }

    // The probe runs as one extra worker, so it never waits for a free slot.
    const startProbe = () => {
      if (probeStarted) return
      probeStarted = true
      workers.push(runWorker())
    }

    for (let i = 0; i < workerCount; i++) workers.push(runWorker())
    if (plannedChunks === 0) startProbe()
    for (let waited = 0; waited < workers.length; ) {
      const batch = workers.slice(waited)
      waited = workers.length
      await Promise.all(batch)
    }
    if (entry.abortReason) return
    if (firstError) throw firstError

    if (Number.isFinite(eofAt) && eofAt !== task.size) {
      entry.item.totalBytes = Math.max(0, entry.item.totalBytes + eofAt - task.size)
      task.size = eofAt
    }
    task.bytesDone = task.size
  }

  private async uploadSingleFile(
    entry: InternalTransfer,
    task: FileTask,
    transport: RemoteTransport
  ): Promise<boolean> {
    await this.ensureFolder(entry, posixDirname(task.targetPath), transport)
    await this.assertPinnedSource(entry, task, null)
    const localFd = await openLocalFile(task.sourcePath, entry.pinned ? constants.O_RDONLY | NO_FOLLOW : 'r')
    try {
      const st = await localFd.stat()
      this.noteSource(entry, task, { size: st.size, mtimeMs: st.mtimeMs, fileId: localFileId(st) })
      // A target that cannot be opened must not leave the source file open.
      const remoteHandle = await this.openRemoteStaging(entry, task, transport)
      await this.writeStaging(entry, task, remoteStaging(transport, remoteHandle), async (buf, offset, len) => {
        const bytesRead = await readLocalRange(localFd, buf, len, offset)
        if (bytesRead <= 0) return 0
        await transport.writeChunk(remoteHandle, buf, 0, bytesRead, offset)
        return bytesRead
      })
    } finally {
      await localFd.close().catch(() => undefined)
    }
    return this.finishFile(entry, task, transport)
  }

  private async downloadSingleFile(
    entry: InternalTransfer,
    task: FileTask,
    transport: RemoteTransport
  ): Promise<boolean> {
    await this.ensureFolder(entry, dirname(task.targetPath), null)
    const remoteHandle = await this.openRemoteSource(entry, task, transport)
    try {
      const localFd = await this.openLocalStaging(entry, task)
      await this.writeStaging(entry, task, localStaging(localFd), async (buf, offset, len) => {
        let filled = 0
        while (filled < len) {
          if (entry.abortReason) break
          const bytesRead = await transport.readChunk(remoteHandle, buf, filled, len - filled, offset + filled)
          if (bytesRead <= 0) break
          await writeLocalRange(localFd, buf, filled, bytesRead, offset + filled)
          filled += bytesRead
        }
        return filled
      })
    } finally {
      await transport.closeHandle(remoteHandle).catch(() => undefined)
    }
    return this.finishFile(entry, task, null)
  }

  /** Streams chunks in parallel directly from Remote A SFTP to Remote B SFTP without local temp files. */
  private async transferRemoteToRemoteFile(
    entry: InternalTransfer,
    task: FileTask,
    sourceTransport: RemoteTransport,
    targetTransport: RemoteTransport
  ): Promise<boolean> {
    await this.ensureFolder(entry, posixDirname(task.targetPath), targetTransport)
    const srcHandle = await this.openRemoteSource(entry, task, sourceTransport)
    try {
      const dstHandle = await this.openRemoteStaging(entry, task, targetTransport)
      await this.writeStaging(entry, task, remoteStaging(targetTransport, dstHandle), async (buf, offset, len) => {
        let filled = 0
        while (filled < len) {
          if (entry.abortReason) break
          const bytesRead = await sourceTransport.readChunk(srcHandle, buf, filled, len - filled, offset + filled)
          if (bytesRead <= 0) break
          await targetTransport.writeChunk(dstHandle, buf, filled, bytesRead, offset + filled)
          filled += bytesRead
        }
        return filled
      })
    } finally {
      await sourceTransport.closeHandle(srcHandle).catch(() => undefined)
    }
    return this.finishFile(entry, task, targetTransport)
  }

  /**
   * Publishes a completely copied part file; false when the run was stopped before that. The part file
   * is then remembered as it is, so a resume continues only in that very file.
   */
  private async finishFile(entry: InternalTransfer, task: FileTask, target: RemoteTransport | null): Promise<boolean> {
    if (entry.abortReason) {
      if (entry.abortReason === 'pause') {
        const part = await endpointFs(target).lstat(task.tempTargetPath).catch(() => null)
        task.stagedStamp = part ?? undefined
      }
      return false
    }
    await this.publish(entry, task, target)
    return true
  }

  /** Creates a target folder with its parents; for a folder sync never through a replaced folder. */
  private async ensureFolder(entry: InternalTransfer, dir: string, target: RemoteTransport | null): Promise<void> {
    if (entry.pinned) await ensureUnredirectedFolder(endpointFs(target), entry.pinned.targetRoot, dir)
    else if (target) await target.mkdirRecursive(dir)
    else await mkdir(dir, { recursive: true })
  }

  /** A folder sync reads only a regular file in the folder it compared. */
  private async assertPinnedSource(
    entry: InternalTransfer,
    task: FileTask,
    source: RemoteTransport | null
  ): Promise<void> {
    if (!entry.pinned) return
    const fs = endpointFs(source)
    const [now] = await Promise.all([
      fs.lstat(task.sourcePath),
      assertUnredirected(fs, entry.pinned.sourceRoot, fs.dirname(task.sourcePath))
    ])
    if (now?.kind !== 'file' || (task.expected && !isSameEntry(task.expected, now))) {
      throw new Error(t('worker.error.plannedEntryChanged', { path: task.sourcePath }))
    }
  }

  private async openRemoteSource(entry: InternalTransfer, task: FileTask, source: RemoteTransport): Promise<Buffer> {
    await this.assertPinnedSource(entry, task, source)
    // Asked before any byte is read: a file changed meanwhile then has a newer time than its copy
    const [st, handle] = await Promise.allSettled([
      source.stat(task.sourcePath),
      source.openHandle(task.sourcePath, SFTP_OPEN_FLAGS.READ)
    ])
    if (handle.status === 'rejected') throw handle.reason
    if (st.status === 'rejected') {
      await source.closeHandle(handle.value).catch(() => undefined)
      throw st.reason
    }
    const { size, mtimeMs } = st.value
    try {
      this.noteSource(entry, task, { size, mtimeMs, fresh: mtimeMs > Date.now() - FRESH_SOURCE_MS })
    } catch (err) {
      await source.closeHandle(handle.value).catch(() => undefined)
      throw err
    }
    return handle.value
  }

  /** A paused file whose source changed since starts over: its part file holds bytes of the old version. */
  private noteSource(entry: InternalTransfer, task: FileTask, now: SourceVersion): void {
    const { expected } = task
    // What was opened is what gets copied; it may have changed since assertPinnedSource looked
    if (expected && (expected.size !== now.size || expected.mtimeMs !== now.mtimeMs)) {
      throw new Error(t('worker.error.plannedEntryChanged', { path: task.sourcePath }))
    }
    const before = task.source
    task.source = now
    if (!before || task.bytesDone <= 0) return
    // Changed again within the same second it would look the same, so such a file is not resumed
    if (before.fresh || before.size !== now.size || before.mtimeMs !== now.mtimeMs || before.fileId !== now.fileId) {
      this.restartFile(entry, task)
    }
  }

  private restartFile(entry: InternalTransfer, task: FileTask): void {
    task.bytesDone = 0
    task.writtenEnd = 0
    task.stagedStamp = undefined
    this.syncProgressFromFiles(entry)
  }

  /** Whether `part` is the part file this transfer left; without a stamp (a lost connection) by its size. */
  private isOwnPart(task: FileTask, part: EntryStamp | null): boolean {
    if (part?.kind !== 'file' || part.size < task.bytesDone || part.size > task.writtenEnd) return false
    return !task.stagedStamp || isSameEntry(task.stagedStamp, part)
  }

  /**
   * Opens the part file on a server. A new one is created exclusively under a private name, so an
   * existing file is never truncated and a symlink never written through. A resumed one is reopened
   * without truncation and written from `task.bytesDone`; if it is gone, replaced or of a size this
   * transfer did not write, the file starts over instead of leaving a zero-filled hole. SFTP v3 cannot open
   * without following links: a link put in place of the part file between the check and the reopening
   * would be followed.
   */
  private async openRemoteStaging(entry: InternalTransfer, task: FileTask, target: RemoteTransport): Promise<Buffer> {
    if (task.bytesDone > 0) {
      if (this.isOwnPart(task, await endpointFs(target).lstat(task.tempTargetPath))) {
        return target.openHandle(task.tempTargetPath, SFTP_OPEN_FLAGS.WRITE_EXISTING)
      }
      this.restartFile(entry, task)
    }
    if (task.staged) await target.unlink(task.tempTargetPath).catch(() => undefined)
    task.tempTargetPath = stagingPath(task.targetPath)
    const handle = await target.openHandle(task.tempTargetPath, SFTP_OPEN_FLAGS.WRITE_CREATE_EXCL)
    task.staged = true
    return handle
  }

  /** Like openRemoteStaging; here the opened file itself is checked, so nothing can replace it in between. */
  private async openLocalStaging(entry: InternalTransfer, task: FileTask): Promise<LocalFileHandle> {
    if (task.bytesDone > 0) {
      const fd = await openLocalFile(task.tempTargetPath, constants.O_RDWR | NO_FOLLOW).catch(() => null)
      if (fd) {
        const st = await fd.stat()
        const part: EntryStamp = { kind: st.isFile() ? 'file' : 'other', size: st.size, mtimeMs: st.mtimeMs, fileId: localFileId(st) }
        if (part.fileId === task.stagedId && this.isOwnPart(task, part)) return fd
        await fd.close().catch(() => undefined)
      }
      this.restartFile(entry, task)
    }
    if (task.staged) await unlink(task.tempTargetPath).catch(() => undefined)
    task.tempTargetPath = stagingPath(task.targetPath)
    const fd = await openLocalFile(task.tempTargetPath, 'wx')
    task.staged = true
    task.stagedId = localFileId(await fd.stat())
    return fd
  }

  /**
   * Copies into the open part file, gives it the source's modification time and closes it. A server or
   * file system may report a failed write only on closing: the file then never gets published and starts
   * over on a retry, as nobody knows which bytes are missing.
   */
  private async writeStaging(
    entry: InternalTransfer,
    task: FileTask,
    staging: OpenStaging,
    transferChunk: (buf: Buffer, offset: number, len: number) => Promise<number>
  ): Promise<void> {
    const { remote } = staging
    let failure: { error: unknown } | null = null
    let timeSet: Promise<boolean> | null = null
    try {
      await this.runPipelinedChunks(entry, task, transferChunk)
      if (!entry.abortReason && task.source) {
        const { mtimeMs } = task.source
        // Best effort (a server may refuse it); sent along with the close, it costs no round trip
        timeSet = staging.setMtime(mtimeMs)
        if (!remote) await timeSet
      }
    } catch (error) {
      failure = { error }
    }
    try {
      await staging.close()
    } catch (error) {
      // On a dead connection every close fails and says nothing about the bytes already acknowledged
      const interrupted = failure !== null || entry.abortReason !== null
      if (!interrupted || !remote || remote.isAlive) this.restartFile(entry, task)
      failure ??= { error }
    }
    if (failure) throw failure.error
    if (remote && timeSet) {
      const accepted = await timeSetAnswer(remote, timeSet)
      if (accepted !== null) await this.learnMtimeSupport(entry, task, remote, accepted)
    }
  }

  /** Looks once per host, for a folder sync, whether the server really kept the time that was set. */
  private async learnMtimeSupport(
    entry: InternalTransfer,
    task: FileTask,
    target: RemoteTransport,
    accepted: boolean
  ): Promise<void> {
    if (!entry.pinned || !task.source || this.mtimeKept.get(target.hostId) === accepted) return
    // The copy of a file written just now has nearly its time on every server
    if (accepted && Math.abs(Date.now() - task.source.mtimeMs) < 60_000) return
    const part = accepted ? await target.lstat(task.tempTargetPath) : null
    if (accepted && !part) return
    this.mtimeKept.set(target.hostId, part !== null && Math.abs(part.mtimeMs - task.source.mtimeMs) < 2000)
  }

  /** Moves the finished part file to its final name. */
  private async publish(entry: InternalTransfer, task: FileTask, target: RemoteTransport | null): Promise<void> {
    const { pinned } = entry
    let replaces = entry.allowOverwrite && !entry.item.move && !task.backedUp
    if (pinned) {
      const fs = endpointFs(target)
      const [now] = await Promise.all([
        fs.lstat(task.targetPath),
        assertUnredirected(fs, pinned.targetRoot, fs.dirname(task.targetPath))
      ])
      // The very file the comparison saw, or nothing where it saw nothing (or this sync made its backup)
      const expected = task.backedUp ? undefined : pinned.replaces
      if (expected ? !now || !isSameEntry(expected, now) : now) {
        // A retry of this sync is refused as well, so nothing needs the part file any more
        await fs.unlink(task.tempTargetPath).catch(() => undefined)
        this.restartFile(entry, task)
        // Another spelling of a file this sync wrote, on a case-insensitive target, is taken as well
        if (!expected) throw new AlreadyExistsError(task.targetPath, fs.basename(task.targetPath))
        throw new Error(t('sync.error.entryChanged', { path: task.targetPath }))
      }
      replaces = now !== null
    }
    if (entry.backupBeforeOverwrite && !entry.item.move && !task.backedUp && (replaces || !pinned)) {
      const backup = target
        ? await backupRemoteBeforeOverwrite(target, task.targetPath)
        : await backupLocalBeforeOverwrite(task.targetPath)
      // The name is free now; what takes it meanwhile is not replaced
      replaces = false
      task.backedUp = backup !== null
    }
    if (target) {
      if (replaces) await target.renameOverwrite(task.tempTargetPath, task.targetPath)
      else await target.renameNoOverwrite(task.tempTargetPath, task.targetPath)
    } else if (replaces) await rename(task.tempTargetPath, task.targetPath)
    else await renameLocalNoOverwrite(task.tempTargetPath, task.targetPath)
    task.staged = false
  }

  private syncProgressFromFiles(entry: InternalTransfer): void {
    if (!entry.files) return
    entry.item.bytesTransferred = Math.min(
      entry.item.totalBytes,
      entry.files.reduce((sum, f) => sum + (f.completed ? f.size : f.bytesDone), 0)
    )
  }

  private startCleanup(entry: InternalTransfer): void {
    const cleanup: Promise<void> = this.cleanupPartFiles(entry).finally(() => {
      if (entry.pendingCleanup === cleanup) entry.pendingCleanup = null
      this.pump()
    })
    entry.pendingCleanup = cleanup
  }

  private recordProgress(entry: InternalTransfer, deltaBytes: number): void {
    const now = Date.now()
    entry.item.bytesTransferred += deltaBytes
    entry.item.updatedAt = now
    entry.speedWindow.push({ at: now, bytes: deltaBytes })

    const cutoff = now - 3000
    while (entry.speedWindow.length > 1 && entry.speedWindow[0].at < cutoff) {
      entry.speedWindow.shift()
    }

    const totalWindowBytes = entry.speedWindow.reduce((sum, s) => sum + s.bytes, 0)
    const spanMs = Math.max(250, now - entry.speedWindow[0].at)
    const speedBps = Math.round((totalWindowBytes * 1000) / spanMs)
    entry.item.speedBps = speedBps
    const remaining = Math.max(0, entry.item.totalBytes - entry.item.bytesTransferred)
    entry.item.etaSeconds = speedBps > 0 ? remaining / speedBps : null

    this.scheduleEmit(false)
  }

  private async cleanupPartFiles(entry: InternalTransfer): Promise<void> {
    if (!entry.files) return
    let targetTransport: RemoteTransport | null = null
    for (const f of entry.files) {
      if (f.completed) continue
      // The part file is deleted below, so a restart must not resume into it.
      f.bytesDone = 0
      f.writtenEnd = 0
      f.stagedStamp = undefined
      // Nothing of ours is there: never touch another entry under that name.
      if (!f.staged) continue
      if (entry.item.targetSide === 'local') {
        await unlink(f.tempTargetPath).catch(() => undefined)
      } else {
        try {
          const dstHostId = entry.item.targetHostId || entry.item.hostId
          if (!targetTransport) targetTransport = await this.hooks.getTransport(dstHostId)
          await targetTransport.unlink(f.tempTargetPath).catch(() => undefined)
        } catch {
          // ignore cleanup failure if disconnected
        }
      }
    }
    this.syncProgressFromFiles(entry)
  }

  private scheduleEmit(immediate: boolean): void {
    const now = Date.now()
    if (immediate || now - this.lastEmitAt >= 200) {
      if (this.emitTimer) {
        clearTimeout(this.emitTimer)
        this.emitTimer = null
      }
      this.lastEmitAt = now
      this.hooks.onSnapshot(this.getSnapshot())
      return
    }
    if (!this.emitTimer) {
      this.emitTimer = setTimeout(() => {
        this.emitTimer = null
        this.lastEmitAt = Date.now()
        this.hooks.onSnapshot(this.getSnapshot())
      }, 200)
    }
  }
}
