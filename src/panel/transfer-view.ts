/**
 * What the transfer strip, the transfer list and the pane selection bar show, computed from the
 * worker's queue snapshot and the panel's own uploads. Kept free of Preact so it can be tested.
 */
import { formatBytes, formatEta, formatSpeed, posixDirname } from '../shared/file-utils.ts'
import { t } from '../shared/i18n/index.ts'
import type { FileEntry, TransferDirection, TransferItem, TransferPriority, TransferSnapshot, TransferStatus } from '../shared/types.ts'
import type { PanelUpload } from './panel-uploads.ts'

/** A row of the transfer list: a queue transfer, or a file the panel uploads itself. */
export interface TransferRow extends TransferItem {
  origin: 'queue' | 'panel'
}

export type TransferFilter = 'all' | 'active' | 'queued' | 'paused' | 'errors' | 'done'

export const FILTER_ORDER: readonly TransferFilter[] = ['all', 'active', 'queued', 'paused', 'errors', 'done']

const PRIORITY_RANK: Record<TransferPriority, number> = { high: 0, normal: 1, low: 2 }

/** Errors first (they need the user), then what runs, waits, is halted; completed last. */
const STATUS_RANK: Record<TransferStatus, number> = {
  error: 0,
  running: 1,
  queued: 2,
  paused: 3,
  cancelled: 4,
  completed: 5
}

export function directionSymbol(direction: TransferDirection): string {
  return direction === 'remote-to-remote' ? '⇄' : direction === 'upload' ? '↑' : '↓'
}

export function panelUploadRow(upload: PanelUpload, order: number): TransferRow {
  return {
    id: upload.id,
    origin: 'panel',
    hostId: upload.hostId ?? '',
    hostName: upload.hostName,
    sourceSide: 'local',
    sourceHostName: t('app.endpoint.local'),
    targetSide: 'remote',
    targetHostId: upload.hostId,
    targetHostName: upload.hostName,
    direction: 'upload',
    sourcePath: upload.name,
    targetPath: upload.targetPath,
    name: upload.name,
    isDirectory: false,
    status: upload.status,
    priority: 'normal',
    order,
    bytesTransferred: upload.bytesTransferred,
    totalBytes: upload.totalBytes,
    speedBps: upload.speedBps,
    etaSeconds: upload.etaSeconds,
    filesCompleted: upload.status === 'completed' ? 1 : 0,
    filesTotal: 1,
    error: upload.error,
    createdAt: upload.createdAt,
    updatedAt: upload.updatedAt
  }
}

/** Queue transfers and panel uploads in one list: by status group, then as the worker listed them. */
export function mergeTransferRows(snapshot: TransferSnapshot, uploads: readonly PanelUpload[]): TransferRow[] {
  const listed: TransferRow[] = [
    ...snapshot.items.map((item) => ({ ...item, origin: 'queue' as const })),
    ...uploads.map((u, i) => panelUploadRow(u, i))
  ]
  const position = new Map(listed.map((row, i) => [row, i]))
  return listed.sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || position.get(a)! - position.get(b)!)
}

/** The filter a row belongs to besides 'all' (cancelled transfers only show under 'all'). */
export function filterOf(status: TransferStatus): TransferFilter | null {
  switch (status) {
    case 'running':
      return 'active'
    case 'queued':
      return 'queued'
    case 'paused':
      return 'paused'
    case 'error':
      return 'errors'
    case 'completed':
      return 'done'
    default:
      return null
  }
}

/** Filter pills for the states that exist right now, each with its count; 'all' while there is anything. */
export function filterPills(rows: readonly TransferRow[]): Array<{ filter: TransferFilter; count: number }> {
  if (!rows.length) return []
  const counts = new Map<TransferFilter, number>()
  for (const row of rows) {
    const f = filterOf(row.status)
    if (f) counts.set(f, (counts.get(f) ?? 0) + 1)
  }
  return FILTER_ORDER.filter((f) => f === 'all' || counts.has(f)).map((filter) => ({
    filter,
    count: filter === 'all' ? rows.length : counts.get(filter)!
  }))
}

export interface CompletedGroup {
  count: number
  bytes: number
}

/**
 * The rows to list under `filter`. Under 'all', completed transfers are folded into one group
 * (shown at the bottom); under 'done' they are the rows themselves.
 */
export function visibleRows(
  rows: readonly TransferRow[],
  filter: TransferFilter
): { rows: TransferRow[]; completed: CompletedGroup | null } {
  if (filter === 'done') return { rows: rows.filter((r) => r.status === 'completed'), completed: null }
  if (filter !== 'all') return { rows: rows.filter((r) => filterOf(r.status) === filter), completed: null }
  const done = rows.filter((r) => r.status === 'completed')
  return {
    rows: rows.filter((r) => r.status !== 'completed'),
    completed: done.length ? { count: done.length, bytes: done.reduce((s, r) => s + r.totalBytes, 0) } : null
  }
}

/** Percent done, or null while the size is not known yet (a folder still being listed). */
export function rowPercent(row: TransferItem): number | null {
  if (row.status === 'completed') return 100
  if (row.totalBytes <= 0) return null
  return Math.min(100, Math.floor((row.bytesTransferred / row.totalBytes) * 100))
}

/** The folder a transfer writes into. */
export function targetFolderOf(row: TransferItem): string {
  if (row.targetSide === 'remote') return posixDirname(row.targetPath)
  const cut = Math.max(row.targetPath.lastIndexOf('/'), row.targetPath.lastIndexOf('\\'))
  if (cut < 0) return row.targetPath
  return cut === 0 ? row.targetPath.slice(0, 1) : row.targetPath.slice(0, cut)
}

function endpointLabel(side: 'local' | 'remote', hostName: string | undefined, fallback: string): string {
  return side === 'remote' ? hostName || fallback : hostName || t('app.endpoint.local')
}

/**
 * Second line of a row: where the transfer goes. A remote target names its host; a copy between
 * two servers names both. The title carries the full source and target paths.
 */
export function destinationLine(row: TransferItem): { text: string; title: string } {
  const folder = targetFolderOf(row)
  const source = endpointLabel(row.sourceSide, row.sourceHostName, t('panes.transfer.remoteA'))
  const target = endpointLabel(row.targetSide, row.targetHostName, t('panes.transfer.remoteB'))
  const at = (side: 'local' | 'remote', host: string, path: string) => (side === 'remote' ? `${host}:${path}` : path)
  let text: string
  if (row.direction === 'remote-to-remote') text = `${source} → ${target}:${folder}`
  else if (row.direction === 'upload') text = `→ ${at(row.targetSide, target, folder)}`
  else text = `${source} → ${folder}`
  const title = `${at(row.sourceSide, source, row.sourcePath)} → ${at(row.targetSide, target, row.targetPath)}`
  return { text, title }
}

/** `4/12` for a folder whose files are known. */
export function fileCountBadge(row: TransferItem): string | null {
  return row.isDirectory && row.filesTotal > 0 ? `${row.filesCompleted}/${row.filesTotal}` : null
}

/** Stats next to the progress bar: full for a wide list, short for a narrow one. */
export function rowStats(row: TransferItem): { full: string; short: string } {
  const pct = rowPercent(row)
  const sizes = row.totalBytes > 0 ? `${formatBytes(row.bytesTransferred)}/${formatBytes(row.totalBytes)}` : formatBytes(row.bytesTransferred)
  switch (row.status) {
    case 'running': {
      const speed = formatSpeed(row.speedBps)
      if (pct === null) return { full: `${sizes} · ${speed}`, short: speed }
      const eta = row.etaSeconds !== null ? ` · ${formatEta(row.etaSeconds)}` : ''
      return { full: `${pct}% · ${sizes} · ${speed}${eta}`, short: `${pct}% · ${speed}` }
    }
    case 'paused':
      return pct === null ? { full: sizes, short: sizes } : { full: `${pct}% · ${sizes}`, short: `${pct}%` }
    // A cancelled transfer's part files are gone: a restart begins at zero, so only its size counts.
    case 'cancelled':
    case 'queued':
      return row.totalBytes > 0 ? { full: formatBytes(row.totalBytes), short: formatBytes(row.totalBytes) } : { full: '', short: '' }
    case 'completed':
      return { full: formatBytes(row.totalBytes), short: formatBytes(row.totalBytes) }
    case 'error':
      return { full: '', short: '' }
  }
}

/** Position of a waiting transfer in the queue order the worker uses (priority, then order). */
export function queuePosition(rows: readonly TransferRow[], id: string): { index: number; count: number } | null {
  const waiting = rows
    .filter((r) => r.origin === 'queue' && (r.status === 'queued' || r.status === 'paused'))
    .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.order - b.order)
  const index = waiting.findIndex((r) => r.id === id)
  return index < 0 ? null : { index, count: waiting.length }
}

/** Next focused item of a menu for a navigation key; null for any other key. Wraps around. */
export function nextMenuIndex(current: number, count: number, key: string, shiftKey = false): number | null {
  if (count <= 0) return null
  switch (key) {
    case 'ArrowDown':
      return (current + 1) % count
    case 'ArrowUp':
      return (current - 1 + count) % count
    case 'Tab':
      return shiftKey ? (current - 1 + count) % count : (current + 1) % count
    case 'Home':
      return 0
    case 'End':
      return count - 1
    default:
      return null
  }
}

export interface StripSummary {
  running: number
  queued: number
  paused: number
  errors: number
  cancelled: number
  completed: number
  /** Arrow of what runs: one direction, or ⇅ for a mix. Null when nothing runs. */
  symbol: string | null
  /** `name`, or `2/5 · name` within a batch of several files. Null when nothing runs. */
  title: string | null
  /** Bytes done and total of the running transfers; total is null while a size is still unknown. */
  bytesDone: number
  bytesTotal: number | null
  percent: number | null
  speedBps: number
  /** Queue transfers that "Pause all" would pause. */
  canPauseAll: boolean
  /** Paused queue transfers that "Resume all" would resume. */
  canResumeAll: boolean
}

/**
 * The one-line summary of everything in flight. No overall ETA: a folder's size is only known once
 * it has been listed, so any total time would be a guess.
 */
export function stripSummary(rows: readonly TransferRow[]): StripSummary {
  const count = (s: TransferStatus) => rows.filter((r) => r.status === s).length
  const running = rows.filter((r) => r.status === 'running')
  const pending = rows.filter((r) => r.status === 'running' || r.status === 'queued')
  const directions = new Set(running.map((r) => r.direction))
  const symbol = running.length ? (directions.size === 1 ? directionSymbol(running[0].direction) : '⇅') : null

  let title: string | null = null
  if (running.length) {
    // The batch: what is pending, plus what finished since the oldest pending transfer was added
    // (files of the same drop that are already done). Older finished transfers are not part of it.
    const since = Math.min(...pending.map((r) => r.createdAt))
    const isFinished = (r: TransferRow) => r.status === 'completed' || r.status === 'error'
    const batch = rows.filter((r) =>
      isFinished(r) ? r.updatedAt >= since : r.status !== 'cancelled' && (r.status !== 'paused' || r.createdAt >= since)
    )
    const finished = batch.filter(isFinished).length
    title =
      batch.length > 1 ? `${Math.min(batch.length, finished + 1)}/${batch.length} · ${running[0].name}` : running[0].name
  }

  const bytesDone = running.reduce((s, r) => s + r.bytesTransferred, 0)
  const sizeKnown = running.length > 0 && running.every((r) => r.totalBytes > 0)
  const bytesTotal = sizeKnown ? running.reduce((s, r) => s + r.totalBytes, 0) : null
  const percent = bytesTotal ? Math.min(100, Math.floor((bytesDone / bytesTotal) * 100)) : null
  const queueRows = rows.filter((r) => r.origin === 'queue')
  return {
    running: running.length,
    queued: count('queued'),
    paused: count('paused'),
    errors: count('error'),
    cancelled: count('cancelled'),
    completed: count('completed'),
    symbol,
    title,
    bytesDone,
    bytesTotal,
    percent,
    speedBps: running.reduce((s, r) => s + r.speedBps, 0),
    canPauseAll: queueRows.some((r) => r.status === 'running' || r.status === 'queued'),
    canResumeAll: queueRows.some((r) => r.status === 'paused')
  }
}

/** Ids of rows in error, to notice a transfer that has just failed. */
export function errorIds(rows: readonly TransferRow[]): string[] {
  return rows.filter((r) => r.status === 'error').map((r) => r.id)
}

/** The filter to show a transfer that has just failed under: the current one if it lists errors, else the errors. */
export function filterForNewError(filter: TransferFilter): TransferFilter {
  return filter === 'all' ? filter : 'errors'
}

/** What the pane footer shows for a selection: the count, and the total size when it is known. */
export function selectionSummary(entries: readonly Pick<FileEntry, 'isDirectory' | 'size'>[]): {
  count: number
  bytes: number | null
} {
  return {
    count: entries.length,
    // A folder's size is not in the listing, so a selection with one has no known total.
    bytes: entries.some((e) => e.isDirectory) ? null : entries.reduce((s, e) => s + e.size, 0)
  }
}
