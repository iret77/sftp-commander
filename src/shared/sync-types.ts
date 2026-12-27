/** Types of the folder sync (compare two folders, preview, apply through the transfer queue). */

/** One side of a folder sync: a local folder or a folder on a remote host. */
export type SyncEndpoint = { side: 'local'; path: string } | { side: 'remote'; hostId: string; path: string }

/** A remembered sync between a local folder and a remote folder. */
export interface SyncPair {
  id: string
  label: string
  localPath: string
  remoteHostId: string
  remotePath: string
  /** upload: the local folder is the source; download: the remote folder is the source. */
  direction: 'upload' | 'download'
}

/**
 * new: only in the source; changed: in both, differs by size or modification time;
 * targetOnly: only in the target (stays unless deleting is on); skipped: only in the target, but
 * never deleted (see `skipReason`).
 */
export type SyncChangeKind = 'new' | 'changed' | 'targetOnly' | 'skipped'

/** caseCollision: the name differs only in case from another (or an excluded) entry of the folder on either side. */
export type SyncSkipReason = 'caseCollision'

export interface SyncChange {
  kind: SyncChangeKind
  /** Path relative to the compared folders, `/`-separated. */
  relPath: string
  isDirectory: boolean
  sourceSize?: number
  sourceMtimeMs?: number
  targetSize?: number
  targetMtimeMs?: number
  skipReason?: SyncSkipReason
}

export interface SyncCounts {
  /** Files (and empty folders) only in the source. */
  new: number
  changed: number
  /** Files (and empty folders) only in the target. */
  targetOnly: number
  equal: number
  /**
   * Symlinks (never followed), names that are a file on one side and a folder on the other, and
   * target-only names that differ only in case from another name (never deleted).
   */
  skipped: number
}

export interface SyncPreview {
  /** Pass to `sync.apply`; the worker keeps the full plan, the panel never sends paths back. */
  previewId: string
  source: SyncEndpoint
  target: SyncEndpoint
  counts: SyncCounts
  /** Files the apply step transfers (new + changed) and their total size. */
  transferFiles: number
  transferBytes: number
  /** The first changes (new and changed first, then target-only); `totalChanges` counts all. */
  changes: SyncChange[]
  totalChanges: number
}

export type SyncJobPhase = 'scanning' | 'waitingForTransfers' | 'deleting'

export type SyncJobState =
  | { status: 'running'; phase: SyncJobPhase; scanned: number }
  /** kept: entries that were not deleted because they, or the source, changed since the preview. */
  | { status: 'done'; preview?: SyncPreview; deleted?: number; kept?: number }
  /** Deleting was skipped because a transfer of this sync did not complete. */
  | { status: 'deleteSkipped'; reason: string }
  | { status: 'failed'; error: string }
  | { status: 'cancelled' }
  | { status: 'unknown' }
