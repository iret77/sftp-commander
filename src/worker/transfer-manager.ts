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
import { createMoveFolders, finishMove, planMove, type MovePlan } from './verified-move.ts'
import { backupLocalBeforeOverwrite, renameLocalNoOverwrite } from './local-fs.ts'
import { backupRemoteBeforeOverwrite } from './no-overwrite.ts'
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
  size?: number
  /**
   * Folders only: copy exactly these entries instead of everything the folder holds when the
   * transfer starts (a folder sync copies what its preview showed, never an excluded entry).
   */
  entries?: PlannedFolderEntries
}

/** Entries of a folder transfer, as `/`-separated paths relative to the folder. */
export interface PlannedFolderEntries {
  /** Regular files to copy. */
  files: string[]
  /** Empty folders to create. */
  dirs: string[]
}

interface FileTask {
  sourcePath: string
  targetPath: string
  tempTargetPath: string
  size: number
  bytesDone: number
  completed: boolean
}

interface InternalTransfer {
  movePlan?: MovePlan
  item: TransferItem
  /** Folder the user chose as destination; nothing of this transfer may be written outside it. */
  targetRoot: string
  backupBeforeOverwrite: boolean
  /** The exact entries of a folder transfer; null copies the whole folder. */
  planned: PlannedFolderEntries | null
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
  private readonly outcomes = new Map<string, TransferOutcome>()
  private readonly listeners = new Set<() => void>()
  private disposed = false
  private readonly release: (tracker: TransferOutcomeTracker) => void

  constructor(ids: readonly string[], release: (tracker: TransferOutcomeTracker) => void) {
    this.ids = [...new Set(ids)]
    this.release = release
    if (!this.ids.length) this.dispose()
  }

  /** Called by the TransferManager when a transfer reaches an outcome. */
  record(id: string, outcome: TransferOutcome): void {
    if (this.disposed || this.outcomes.has(id) || !this.ids.includes(id)) return
    this.outcomes.set(id, outcome)
    for (const fn of [...this.listeners]) fn()
    if (this.outcomes.size >= this.ids.length) this.dispose()
  }

  outcomeOf(id: string): TransferOutcome | undefined {
    return this.outcomes.get(id)
  }

  /** True once some transfer ended other than completed. */
  get failed(): boolean {
    for (const o of this.outcomes.values()) if (o !== 'completed') return true
    return false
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

type LocalFileHandle = Awaited<ReturnType<typeof openLocalFile>>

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
  if (!isSafeEntryName(name) || !isInsideRoot(side, root, candidate)) {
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

  constructor(hooks: TransferRunnerHooks, maxConcurrent = 2) {
    this.hooks = hooks
    this.maxConcurrent = Math.max(1, Math.min(6, maxConcurrent))
  }

  setMaxConcurrent(n: number): void {
    this.maxConcurrent = Math.max(1, Math.min(6, Math.round(n)))
    this.pump()
    this.scheduleEmit(true)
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
        planned:
          input.isDirectory && input.entries
            ? { files: [...input.entries.files], dirs: [...input.entries.dirs] }
            : null,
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
          entry.files = entry.movePlan.files.map(file => ({
            ...file,
            tempTargetPath: file.targetPath + '.' + entry.item.id + PART_SUFFIX,
            bytesDone: 0,
            completed: false
          }))
        } else {
          entry.files = await this.expandFileTasks(entry.item, sourceTransport, entry.targetRoot, entry.planned)
        }
        entry.item.filesTotal = entry.files.length
        entry.item.totalBytes = entry.files.reduce((acc, f) => acc + f.size, 0)
      }
      this.syncProgressFromFiles(entry)
      this.scheduleEmit(false)

      if (entry.movePlan) await createMoveFolders(entry.movePlan, targetTransport, () => !!entry.abortReason)
      if (!entry.movePlan && entry.files.length === 0 && entry.item.isDirectory) {
        if (entry.item.targetSide === 'remote' && targetTransport) {
          await targetTransport.mkdirRecursive(entry.item.targetPath)
        } else {
          await mkdir(entry.item.targetPath, { recursive: true })
        }
      }

      for (const fileTask of entry.files) {
        if (fileTask.completed) continue
        if (entry.abortReason) break

        if (entry.item.sourceSide === 'local' && targetTransport) {
          await this.uploadSingleFile(entry, fileTask, targetTransport)
        } else if (entry.item.targetSide === 'local' && sourceTransport) {
          await this.downloadSingleFile(entry, fileTask, sourceTransport)
        } else if (sourceTransport && targetTransport) {
          await this.transferRemoteToRemoteFile(entry, fileTask, sourceTransport, targetTransport)
        }

        if (entry.abortReason) break
        fileTask.completed = true
        entry.item.filesCompleted = entry.files.filter((f) => f.completed).length
        this.scheduleEmit(false)
      }

      if (!entry.abortReason && entry.planned) {
        for (const rel of entry.planned.dirs) {
          const dir = plannedTargetPath(entry.item, rel)
          if (entry.item.targetSide === 'remote' && targetTransport) await targetTransport.mkdirRecursive(dir)
          else await mkdir(dir, { recursive: true })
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
    item: TransferItem,
    sourceTransport: RemoteTransport | null,
    targetRoot: string,
    planned: PlannedFolderEntries | null = null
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
      return [
        {
          sourcePath: item.sourcePath,
          targetPath: item.targetPath,
          tempTargetPath: `${item.targetPath}${PART_SUFFIX}`,
          size,
          bytesDone: 0,
          completed: false
        }
      ]
    }

    const tasks: FileTask[] = []
    if (planned) {
      // Exactly the files the plan names, with their current size; a planned file that is gone or no
      // longer a regular file fails the transfer instead of copying something else.
      const byDir = new Map<string, string[]>()
      for (const rel of planned.files) {
        const cut = rel.lastIndexOf('/')
        const dir = cut < 0 ? '' : rel.slice(0, cut)
        byDir.set(dir, [...(byDir.get(dir) ?? []), rel.slice(cut + 1)])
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
          tasks.push({ sourcePath: src, targetPath: dst, tempTargetPath: `${dst}${PART_SUFFIX}`, size, bytesDone: 0, completed: false })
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
            tasks.push({
              sourcePath: src,
              targetPath: dst,
              tempTargetPath: `${dst}${PART_SUFFIX}`,
              size: st.size,
              bytesDone: 0,
              completed: false
            })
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
            tasks.push({
              sourcePath: e.path,
              targetPath: dst,
              tempTargetPath: `${dst}${PART_SUFFIX}`,
              size: e.size,
              bytesDone: 0,
              completed: false
            })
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
        try {
          const moved = await transferChunk(slotBuf, offset, len)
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
  ): Promise<void> {
    await transport.mkdirRecursive(posixDirname(task.targetPath))
    await this.ensureResumePoint(entry, task, transport)
    const localFd = await openLocalFile(task.sourcePath, 'r')
    const remoteFlags =
      task.bytesDone > 0 ? SFTP_OPEN_FLAGS.WRITE_CREATE_RESUME : SFTP_OPEN_FLAGS.WRITE_CREATE_TRUNC
    // A target that cannot be opened must not leave the source file open.
    const remoteHandle = await transport.openHandle(task.tempTargetPath, remoteFlags).catch(async (err: unknown) => {
      await localFd.close().catch(() => undefined)
      throw err
    })

    try {
      await this.runPipelinedChunks(entry, task, async (buf, offset, len) => {
        const bytesRead = await readLocalRange(localFd, buf, len, offset)
        if (bytesRead <= 0) return 0
        await transport.writeChunk(remoteHandle, buf, 0, bytesRead, offset)
        return bytesRead
      })
    } finally {
      await localFd.close().catch(() => undefined)
      await transport.closeHandle(remoteHandle).catch(() => undefined)
    }

    if (!entry.abortReason) {
      if (entry.backupBeforeOverwrite && !entry.item.move) {
        await this.backupExistingRemote(task.targetPath, transport)
      }
      if (entry.item.move) await transport.renameNoOverwrite(task.tempTargetPath, task.targetPath)
      else await transport.renameOverwrite(task.tempTargetPath, task.targetPath)
    }
  }

  private async backupExistingRemote(targetPath: string, transport: RemoteTransport): Promise<void> {
    await backupRemoteBeforeOverwrite(transport, targetPath)
  }

  private async backupExistingLocal(targetPath: string): Promise<void> {
    await backupLocalBeforeOverwrite(targetPath)
  }

  private async downloadSingleFile(
    entry: InternalTransfer,
    task: FileTask,
    transport: RemoteTransport
  ): Promise<void> {
    await mkdir(dirname(task.targetPath), { recursive: true })
    await this.ensureResumePoint(entry, task, null)
    const remoteHandle = await transport.openHandle(task.sourcePath, SFTP_OPEN_FLAGS.READ)
    const localFlags = task.bytesDone > 0 ? 'r+' : 'w'
    const localFd = await openLocalFile(task.tempTargetPath, localFlags).catch(async (err: unknown) => {
      await transport.closeHandle(remoteHandle).catch(() => undefined)
      throw err
    })

    try {
      await this.runPipelinedChunks(entry, task, async (buf, offset, len) => {
        let filled = 0
        while (filled < len) {
          if (entry.abortReason) break
          const bytesRead = await transport.readChunk(
            remoteHandle,
            buf,
            filled,
            len - filled,
            offset + filled
          )
          if (bytesRead <= 0) break
          await localFd.write(buf, filled, bytesRead, offset + filled)
          filled += bytesRead
        }
        return filled
      })
    } finally {
      await localFd.close().catch(() => undefined)
      await transport.closeHandle(remoteHandle).catch(() => undefined)
    }

    if (!entry.abortReason) {
      if (entry.backupBeforeOverwrite && !entry.item.move) {
        await this.backupExistingLocal(task.targetPath)
      }
      if (entry.item.move) await renameLocalNoOverwrite(task.tempTargetPath, task.targetPath)
      else await rename(task.tempTargetPath, task.targetPath)
    }
  }

  /** Streams chunks in parallel directly from Remote A SFTP to Remote B SFTP without local temp files. */
  private async transferRemoteToRemoteFile(
    entry: InternalTransfer,
    task: FileTask,
    sourceTransport: RemoteTransport,
    targetTransport: RemoteTransport
  ): Promise<void> {
    await targetTransport.mkdirRecursive(posixDirname(task.targetPath))
    await this.ensureResumePoint(entry, task, targetTransport)
    const srcHandle = await sourceTransport.openHandle(task.sourcePath, SFTP_OPEN_FLAGS.READ)
    const dstFlags =
      task.bytesDone > 0 ? SFTP_OPEN_FLAGS.WRITE_CREATE_RESUME : SFTP_OPEN_FLAGS.WRITE_CREATE_TRUNC
    const dstHandle = await targetTransport.openHandle(task.tempTargetPath, dstFlags).catch(async (err: unknown) => {
      await sourceTransport.closeHandle(srcHandle).catch(() => undefined)
      throw err
    })

    try {
      await this.runPipelinedChunks(entry, task, async (buf, offset, len) => {
        let filled = 0
        while (filled < len) {
          if (entry.abortReason) break
          const bytesRead = await sourceTransport.readChunk(
            srcHandle,
            buf,
            filled,
            len - filled,
            offset + filled
          )
          if (bytesRead <= 0) break
          await targetTransport.writeChunk(dstHandle, buf, filled, bytesRead, offset + filled)
          filled += bytesRead
        }
        return filled
      })
    } finally {
      await sourceTransport.closeHandle(srcHandle).catch(() => undefined)
      await targetTransport.closeHandle(dstHandle).catch(() => undefined)
    }

    if (!entry.abortReason) {
      if (entry.backupBeforeOverwrite && !entry.item.move) {
        await this.backupExistingRemote(task.targetPath, targetTransport)
      }
      if (entry.item.move) await targetTransport.renameNoOverwrite(task.tempTargetPath, task.targetPath)
      else await targetTransport.renameOverwrite(task.tempTargetPath, task.targetPath)
    }
  }

  /**
   * A resumed file is reopened without truncation and written from `task.bytesDone`. If the part file
   * is gone or shorter than that (removed outside the plugin), start the file over instead of leaving
   * a zero-filled hole in front of the resumed bytes.
   */
  private async ensureResumePoint(
    entry: InternalTransfer,
    task: FileTask,
    targetTransport: RemoteTransport | null
  ): Promise<void> {
    if (task.bytesDone <= 0) return
    let partSize = -1
    try {
      partSize = targetTransport
        ? (await targetTransport.stat(task.tempTargetPath)).size
        : (await stat(task.tempTargetPath)).size
    } catch (err) {
      // A dead session says nothing about the part file; keep the resume point for the next try.
      if (targetTransport && !targetTransport.isAlive) throw err
    }
    if (partSize < task.bytesDone) {
      task.bytesDone = 0
      this.syncProgressFromFiles(entry)
    }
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
