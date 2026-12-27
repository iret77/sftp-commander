/**
 * Uploads of files dropped from outside Orca when the panel frame gets no local path for them
 * (`File.path` missing): the panel reads each file and sends it to the worker in chunks. They show
 * up in the transfer list next to the worker's queue, with live progress and a Cancel action.
 */

export type PanelUploadStatus = 'queued' | 'running' | 'completed' | 'error' | 'cancelled'

export interface PanelUpload {
  /** Prefixed `pu-`, so it never collides with a queue transfer id. */
  id: string
  name: string
  hostId?: string
  hostName: string
  targetDir: string
  targetPath: string
  status: PanelUploadStatus
  bytesTransferred: number
  totalBytes: number
  speedBps: number
  etaSeconds: number | null
  error?: string
  createdAt: number
  updatedAt: number
}

/** A folder files were uploaded to. */
export type UploadFolder = Pick<PanelUpload, 'hostId' | 'targetDir'>

/** A dropped file: only its size and byte ranges are read. */
export interface UploadSource {
  size: number
  /** Modification time in milliseconds, as the browser reports it. */
  lastModified?: number
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> }
}

/** The worker requests a chunked upload uses (`fs.uploadChunkInit/Write/Finish`). */
export interface ChunkUploadApi {
  init(input: {
    hostId?: string
    targetDir: string
    name: string
    mtimeMs?: number
    backupBeforeOverwrite?: boolean
    allowOverwrite?: boolean
  }): Promise<{ uploadId: string; targetPath: string }>
  write(input: { uploadId: string; offset: number; dataBase64: string }): Promise<unknown>
  finish(input: { uploadId: string; cancel?: boolean }): Promise<unknown>
}

export interface PanelUploadTarget {
  hostId?: string
  hostName: string
  targetDir: string
  backupBeforeOverwrite: boolean
}

/** What a fresh conflict check decided for one upload: its target name and whether it may replace a file. */
export interface UploadDecision {
  name: string
  /** The user approved replacing the existing file of that name. */
  allowOverwrite: boolean
  backupBeforeOverwrite: boolean
}

/**
 * Runs the conflict check for an upload that is about to be retried, against the target as it is now.
 * Calls `restart` with the user's decision; never calling it (the user skipped or cancelled) leaves the
 * upload as it is.
 */
export type RetryConflictCheck = (upload: PanelUpload, restart: (decision: UploadDecision) => void) => void | Promise<void>

/** Stays safely under Orca's 64 KiB JSON request limit once base64-encoded. */
export const UPLOAD_CHUNK_BYTES = 40 * 1024
const UPLOAD_CONCURRENCY = 4
const EMIT_INTERVAL_MS = 150
const SPEED_WINDOW_MS = 3000

interface Entry {
  upload: PanelUpload
  source: UploadSource | null
  target: PanelUploadTarget
  /** Only set for a file the conflict check found and the user chose to overwrite. */
  allowOverwrite: boolean
  cancelRequested: boolean
  speedWindow: Array<{ at: number; bytes: number }>
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function joinRemote(dir: string, name: string): string {
  if (!dir || dir === '/') return `/${name}`
  return `${dir.replace(/\/+$/, '')}/${name}`
}

class CancelledError extends Error {
  constructor() {
    super('cancelled')
  }
}

/**
 * Runs panel uploads one file at a time, in the order they were added. `onChange` gets the current
 * list (throttled while bytes flow, at once on every status change); `onSettled` is called once per
 * upload when it completes, fails or is cancelled; with the last one, `written` names every folder
 * that got a file since the queue was last empty.
 */
export class PanelUploadQueue {
  private readonly entries = new Map<string, Entry>()
  private readonly api: ChunkUploadApi
  private readonly onChange: (uploads: PanelUpload[]) => void
  private readonly onSettled: (upload: PanelUpload, remaining: number, written: UploadFolder[]) => void
  private readonly checkRetry: RetryConflictCheck
  private readonly now: () => number
  private readonly written = new Map<string, UploadFolder>()
  private running: Entry | null = null
  private emitTimer: ReturnType<typeof setTimeout> | null = null
  private lastEmitAt = 0
  private seq = 0

  constructor(options: {
    api: ChunkUploadApi
    onChange: (uploads: PanelUpload[]) => void
    onSettled?: (upload: PanelUpload, remaining: number, written: UploadFolder[]) => void
    /** Retry goes through it: a file may have appeared at the target since the upload was first checked. */
    checkRetry: RetryConflictCheck
    now?: () => number
  }) {
    this.api = options.api
    this.onChange = options.onChange
    this.onSettled = options.onSettled ?? (() => undefined)
    this.checkRetry = options.checkRetry
    this.now = options.now ?? Date.now
  }

  list(): PanelUpload[] {
    return [...this.entries.values()].map((e) => ({ ...e.upload }))
  }

  /** Queues `files` for `target`; returns their ids. `allowOverwrite`: the user chose to overwrite that file. */
  add(files: Array<{ source: UploadSource; name: string; allowOverwrite?: boolean }>, target: PanelUploadTarget): string[] {
    const ids: string[] = []
    const at = this.now()
    for (const { source, name, allowOverwrite } of files) {
      const id = `pu-${at.toString(36)}-${(this.seq++).toString(36)}`
      this.entries.set(id, {
        upload: {
          id,
          name,
          hostId: target.hostId,
          hostName: target.hostName,
          targetDir: target.targetDir,
          targetPath: joinRemote(target.targetDir, name),
          status: 'queued',
          bytesTransferred: 0,
          totalBytes: source.size,
          speedBps: 0,
          etaSeconds: null,
          createdAt: at,
          updatedAt: at
        },
        source,
        target,
        allowOverwrite: Boolean(allowOverwrite),
        cancelRequested: false,
        speedWindow: []
      })
      ids.push(id)
    }
    this.emit(true)
    this.pump()
    return ids
  }

  /** Cancels a queued or running upload; a running one stops after its chunks in flight. */
  cancel(id: string): void {
    const entry = this.entries.get(id)
    if (!entry) return
    if (entry.upload.status === 'queued') {
      this.finishEntry(entry, 'cancelled')
    } else if (entry.upload.status === 'running') {
      entry.cancelRequested = true
    }
  }

  /**
   * Starts a failed or cancelled upload again from the beginning, once the conflict check has run again:
   * the earlier decision (name, overwrite, backup) does not carry over.
   */
  retry(id: string): void {
    const entry = this.entries.get(id)
    if (!entry || !this.canRetry(entry)) return
    void Promise.resolve(this.checkRetry({ ...entry.upload }, (decision) => this.restart(id, entry, decision))).catch(
      () => undefined
    )
  }

  private canRetry(entry: Entry): boolean {
    return Boolean(entry.source) && (entry.upload.status === 'error' || entry.upload.status === 'cancelled')
  }

  private restart(id: string, entry: Entry, decision: UploadDecision): void {
    // The upload may have been removed or restarted while the check ran
    if (this.entries.get(id) !== entry || !this.canRetry(entry)) return
    entry.target = { ...entry.target, backupBeforeOverwrite: decision.backupBeforeOverwrite }
    entry.allowOverwrite = decision.allowOverwrite
    entry.upload.name = decision.name
    entry.upload.targetPath = joinRemote(entry.upload.targetDir, decision.name)
    entry.cancelRequested = false
    entry.speedWindow = []
    Object.assign(entry.upload, {
      status: 'queued',
      bytesTransferred: 0,
      speedBps: 0,
      etaSeconds: null,
      error: undefined,
      updatedAt: this.now()
    })
    this.emit(true)
    this.pump()
  }

  /** Drops an upload that has ended from the list. */
  remove(id: string): void {
    const entry = this.entries.get(id)
    if (!entry || entry.upload.status === 'queued' || entry.upload.status === 'running') return
    this.entries.delete(id)
    this.emit(true)
  }

  clearCompleted(): void {
    for (const [id, entry] of this.entries) if (entry.upload.status === 'completed') this.entries.delete(id)
    this.emit(true)
  }

  /** Stops everything (the panel goes away): the running upload is cancelled on the worker. */
  dispose(): void {
    for (const entry of this.entries.values()) {
      if (entry.upload.status === 'queued') entry.upload.status = 'cancelled'
      if (entry.upload.status === 'running') entry.cancelRequested = true
    }
    if (this.emitTimer) clearTimeout(this.emitTimer)
    this.emitTimer = null
  }

  private pump(): void {
    if (this.running) return
    const next = [...this.entries.values()].find((e) => e.upload.status === 'queued')
    if (!next) return
    this.running = next
    void this.run(next).finally(() => {
      this.running = null
      this.pump()
    })
  }

  private async run(entry: Entry): Promise<void> {
    const { upload, target } = entry
    const source = entry.source!
    upload.status = 'running'
    upload.updatedAt = this.now()
    this.emit(true)
    let uploadId: string | null = null
    try {
      const init = await this.api.init({
        hostId: target.hostId,
        targetDir: target.targetDir,
        name: upload.name,
        mtimeMs: source.lastModified,
        backupBeforeOverwrite: target.backupBeforeOverwrite,
        allowOverwrite: entry.allowOverwrite
      })
      uploadId = init.uploadId
      upload.targetPath = init.targetPath
      if (entry.cancelRequested) throw new CancelledError()

      let nextOffset = 0
      let firstError: unknown = null
      const worker = async () => {
        while (!entry.cancelRequested && !firstError) {
          const offset = nextOffset
          if (offset >= source.size) break
          nextOffset += UPLOAD_CHUNK_BYTES
          const end = Math.min(source.size, offset + UPLOAD_CHUNK_BYTES)
          try {
            const bytes = new Uint8Array(await source.slice(offset, end).arrayBuffer())
            if (entry.cancelRequested) break
            await this.api.write({ uploadId: init.uploadId, offset, dataBase64: toBase64(bytes) })
            this.recordProgress(entry, bytes.length)
          } catch (err) {
            if (!firstError) firstError = err
          }
        }
      }
      await Promise.all(Array.from({ length: UPLOAD_CONCURRENCY }, worker))
      if (entry.cancelRequested) throw new CancelledError()
      if (firstError) throw firstError
      await this.api.finish({ uploadId: init.uploadId })
      uploadId = null
      this.finishEntry(entry, 'completed')
    } catch (err) {
      // Every chunk in flight has settled: the worker drops the part file of this upload.
      if (uploadId) await this.api.finish({ uploadId, cancel: true }).catch(() => undefined)
      if (err instanceof CancelledError || entry.cancelRequested) this.finishEntry(entry, 'cancelled')
      else this.finishEntry(entry, 'error', err instanceof Error ? err.message : String(err))
    }
  }

  private finishEntry(entry: Entry, status: 'completed' | 'error' | 'cancelled', error?: string): void {
    const { upload } = entry
    upload.status = status
    upload.error = error
    upload.speedBps = 0
    upload.etaSeconds = status === 'completed' ? 0 : null
    if (status === 'completed') {
      upload.bytesTransferred = upload.totalBytes
      const { hostId, targetDir } = upload
      this.written.set(JSON.stringify([hostId, targetDir]), { hostId, targetDir })
      entry.source = null
    }
    upload.updatedAt = this.now()
    this.emit(true)
    const remaining = [...this.entries.values()].filter(
      (e) => e.upload.status === 'queued' || e.upload.status === 'running'
    ).length
    const written = remaining === 0 ? [...this.written.values()] : []
    if (remaining === 0) this.written.clear()
    this.onSettled({ ...upload }, remaining, written)
  }

  private recordProgress(entry: Entry, bytes: number): void {
    const at = this.now()
    const { upload } = entry
    upload.bytesTransferred = Math.min(upload.totalBytes, upload.bytesTransferred + bytes)
    upload.updatedAt = at
    entry.speedWindow.push({ at, bytes })
    while (entry.speedWindow.length > 1 && entry.speedWindow[0].at < at - SPEED_WINDOW_MS) entry.speedWindow.shift()
    const windowBytes = entry.speedWindow.reduce((sum, s) => sum + s.bytes, 0)
    const spanMs = Math.max(250, at - entry.speedWindow[0].at)
    upload.speedBps = Math.round((windowBytes * 1000) / spanMs)
    upload.etaSeconds = upload.speedBps > 0 ? (upload.totalBytes - upload.bytesTransferred) / upload.speedBps : null
    this.emit(false)
  }

  private emit(immediate: boolean): void {
    const at = this.now()
    if (immediate || at - this.lastEmitAt >= EMIT_INTERVAL_MS) {
      if (this.emitTimer) clearTimeout(this.emitTimer)
      this.emitTimer = null
      this.lastEmitAt = at
      this.onChange(this.list())
      return
    }
    if (!this.emitTimer) {
      this.emitTimer = setTimeout(() => {
        this.emitTimer = null
        this.lastEmitAt = this.now()
        this.onChange(this.list())
      }, EMIT_INTERVAL_MS)
    }
  }
}
