import { useEffect, useRef, useState } from 'preact/hooks'
import '../../protocol.ts'
import { formatBytes, formatTimestamp } from '../../shared/file-utils.ts'
import { t } from '../../shared/i18n/index.ts'
import type { SyncChange, SyncEndpoint, SyncJobState, SyncPair, SyncPreview } from '../../shared/sync-types.ts'
import type { PaneEndpoint } from '../../shared/types.ts'
import { Icon } from './Icons.tsx'

/** The excludes a new sync starts with (glob-style names). */
export const DEFAULT_SYNC_EXCLUDES = '.git, node_modules, .DS_Store'
const POLL_MS = 300
const DELETE_POLL_MS = 1000

type Requests = import('orca').PluginRequests

function call<K extends keyof Requests>(name: K, input: import('orca').PluginRequestInput<K>): Promise<import('orca').PluginRequestOutput<K>> {
  return (orca.plugin.request as (n: K, i: unknown) => Promise<import('orca').PluginRequestOutput<K>>)(name, input)
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** The folder a pane lists, as one side of a sync; null while the pane lists nothing. */
export function syncEndpointOf(endpoint: PaneEndpoint | null, path: string): SyncEndpoint | null {
  if (!endpoint || !path) return null
  return endpoint.kind === 'local' ? { side: 'local', path } : { side: 'remote', hostId: endpoint.hostId, path }
}

/** Two pane folders can be synced when both are listed and at least one is on a server. */
export function canSyncFolders(a: SyncEndpoint | null, b: SyncEndpoint | null): boolean {
  return Boolean(a && b && !(a.side === 'local' && b.side === 'local'))
}

// --- Opening the dialog from anywhere --------------------------------------------------------------

let opener: ((pair?: SyncPair) => void) | null = null

/**
 * Opens the sync dialog: with a saved pair, for that pair's folders and direction; without, for the
 * folders the two panes show. Needs a mounted `SyncDialogHost`.
 */
export function openSyncDialog(pair?: SyncPair): void {
  opener?.(pair)
}

interface OpenState {
  /** The two folders; `sourceIsA` picks the direction. */
  a: SyncEndpoint
  b: SyncEndpoint
  sourceIsA: boolean
  fromPair: boolean
}

/**
 * Owns the sync dialog. Renders the dialog while it is open and follows a sync's pending
 * deletions (which run after its transfers) after the dialog has closed.
 */
export function SyncDialogHost({
  left,
  right,
  hostName,
  notify
}: {
  /** The folders the left and right pane show. */
  left: SyncEndpoint | null
  right: SyncEndpoint | null
  hostName: (hostId: string) => string
  notify: (text: string, isError?: boolean) => void
}) {
  const [open, setOpen] = useState<OpenState | null>(null)
  const panesRef = useRef({ left, right })
  panesRef.current = { left, right }
  const notifyRef = useRef(notify)
  notifyRef.current = notify

  useEffect(() => {
    opener = (pair?: SyncPair) => {
      if (pair) {
        setOpen({
          a: { side: 'local', path: pair.localPath },
          b: { side: 'remote', hostId: pair.remoteHostId, path: pair.remotePath },
          sourceIsA: pair.direction === 'upload',
          fromPair: true
        })
        return
      }
      const { left: l, right: r } = panesRef.current
      if (!l || !r || !canSyncFolders(l, r)) {
        notifyRef.current(t('sync.buttonDisabled'), true)
        return
      }
      // A local folder is the source by default (upload); between two servers the left pane is.
      setOpen({ a: l, b: r, sourceIsA: l.side === 'local' || r.side !== 'local', fromPair: false })
    }
    return () => {
      opener = null
    }
  }, [])

  /** Follows the deletions of an applied sync until they have run (or were skipped). */
  const followDeletes = async (jobId: string): Promise<void> => {
    for (;;) {
      await sleep(DELETE_POLL_MS)
      let state: SyncJobState
      try {
        state = await call('sync.status', { jobId })
      } catch {
        continue
      }
      if (state.status === 'running') continue
      if (state.status === 'done') {
        const parts = [t('sync.toast.deleted', { count: state.deleted ?? 0 })]
        if (state.kept) parts.push(t('sync.toast.kept', { count: state.kept }))
        notifyRef.current(parts.join(' · '))
      }
      else if (state.status === 'deleteSkipped') notifyRef.current(state.reason, true)
      else if (state.status === 'failed') notifyRef.current(t('sync.toast.deleteFailed', { error: state.error }), true)
      return
    }
  }

  if (!open) return null
  return (
    <SyncDialog
      initial={open}
      hostName={hostName}
      onClose={() => setOpen(null)}
      onApplied={(result) => {
        setOpen(null)
        const parts = result.files > 0 ? [t('sync.toast.queued', { count: result.files })] : []
        if (result.deleting > 0) parts.push(t('sync.toast.deleteLater', { count: result.deleting }))
        notifyRef.current(parts.join(' · '))
        if (result.deleting > 0) void followDeletes(result.jobId)
      }}
    />
  )
}

/** The primary "Sync folders" button of the top bar. */
export function SyncFolderButton({ enabled, compact }: { enabled: boolean; compact: boolean }) {
  return (
    <button
      type="button"
      class="btn primary sync-open-btn"
      disabled={!enabled}
      title={enabled ? t('sync.buttonTitle') : t('sync.buttonDisabled')}
      aria-label={t('sync.button')}
      onClick={() => openSyncDialog()}
    >
      <Icon name="sync" size={13} />
      {!compact && <span>{t('sync.button')}</span>}
    </button>
  )
}

// --- The dialog ------------------------------------------------------------------------------------

type PreviewView =
  | { kind: 'scanning'; scanned: number }
  | { kind: 'ready'; preview: SyncPreview }
  | { kind: 'error'; message: string }

function SyncDialog({
  initial,
  hostName,
  onClose,
  onApplied
}: {
  initial: OpenState
  hostName: (hostId: string) => string
  onClose: () => void
  onApplied: (result: { jobId: string; files: number; deleting: number }) => void
}) {
  const { a, b } = initial
  const [sourceIsA, setSourceIsA] = useState(initial.sourceIsA)
  const [excludesText, setExcludesText] = useState(DEFAULT_SYNC_EXCLUDES)
  const [excludes, setExcludes] = useState(DEFAULT_SYNC_EXCLUDES)
  const [backup, setBackup] = useState(true)
  const [deleteTargetOnly, setDeleteTargetOnly] = useState(false)
  const canRemember = (a.side === 'local') !== (b.side === 'local')
  const [remember, setRemember] = useState(canRemember)
  const [view, setView] = useState<PreviewView>({ kind: 'scanning', scanned: 0 })
  const [applying, setApplying] = useState(false)
  const [applyError, setApplyError] = useState<string | null>(null)
  const [round, setRound] = useState(0)

  const source = sourceIsA ? a : b
  const target = sourceIsA ? b : a

  const nameOf = (e: SyncEndpoint): string => (e.side === 'local' ? t('sync.localName') : hostName(e.hostId))
  const labelOf = (e: SyncEndpoint): string =>
    e.side === 'local' ? t('sync.endpointLocal', { path: e.path }) : t('sync.endpointRemote', { host: hostName(e.hostId), path: e.path })
  const directionLabel = (src: SyncEndpoint, dst: SyncEndpoint): string => {
    const params = { source: nameOf(src), target: nameOf(dst) }
    if (src.side === 'local') return t('sync.directionUpload', params)
    if (dst.side === 'local') return t('sync.directionDownload', params)
    return t('sync.directionCopy', params)
  }

  // Compare again whenever the direction or the excludes change; the previous comparison is cancelled.
  useEffect(() => {
    let stopped = false
    let jobId: string | null = null
    setView({ kind: 'scanning', scanned: 0 })
    setApplyError(null)
    void (async () => {
      try {
        const started = await call('sync.preview', {
          source,
          target,
          excludes: excludes
            .split(/[,\n]/)
            .map((s) => s.trim())
            .filter(Boolean)
        })
        jobId = started.jobId
        while (!stopped) {
          const state = await call('sync.status', { jobId })
          if (stopped) return
          if (state.status === 'running') {
            setView({ kind: 'scanning', scanned: state.scanned })
            await sleep(POLL_MS)
            continue
          }
          jobId = null
          if (state.status === 'done' && state.preview) setView({ kind: 'ready', preview: state.preview })
          else if (state.status === 'failed') setView({ kind: 'error', message: state.error })
          else if (state.status !== 'cancelled') setView({ kind: 'error', message: state.status })
          return
        }
      } catch (err) {
        if (!stopped) setView({ kind: 'error', message: errorText(err) })
      }
    })()
    return () => {
      stopped = true
      if (jobId) void call('sync.cancel', { jobId }).catch(() => undefined)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceIsA, excludes, round])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !applying) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [applying, onClose])

  const preview = view.kind === 'ready' ? view.preview : null
  const counts = preview?.counts
  const transferCount = counts ? counts.new + counts.changed : 0
  const deleteCount = counts && deleteTargetOnly ? counts.targetOnly : 0
  const canApply = Boolean(preview) && !applying && (transferCount > 0 || deleteCount > 0)

  const submitLabel = (): string => {
    if (applying) return t('sync.starting')
    if (!preview) return t('sync.title')
    if (transferCount > 0) return t('sync.submit', { count: transferCount, size: formatBytes(preview.transferBytes) })
    if (deleteCount > 0) return t('sync.submitDeleteOnly', { count: deleteCount })
    return t('sync.nothingToDo')
  }

  const apply = async (): Promise<void> => {
    if (!preview || !canApply) return
    setApplying(true)
    setApplyError(null)
    try {
      const res = await call('sync.apply', {
        previewId: preview.previewId,
        backupBeforeOverwrite: backup,
        deleteTargetOnly
      })
      if (remember && canRemember) {
        const local = a.side === 'local' ? a : b
        const remote = (a.side === 'remote' ? a : b) as Extract<SyncEndpoint, { side: 'remote' }>
        const direction = source.side === 'local' ? 'upload' : 'download'
        const label =
          direction === 'upload'
            ? `${local.path} → ${hostName(remote.hostId)}:${remote.path}`
            : `${hostName(remote.hostId)}:${remote.path} → ${local.path}`
        await call('sync.pairs.save', {
          pair: { localPath: local.path, remoteHostId: remote.hostId, remotePath: remote.path, direction, label }
        }).catch(() => undefined)
      }
      onApplied({ jobId: res.jobId, files: transferCount, deleting: res.deleting })
    } catch (err) {
      setApplyError(errorText(err))
      setApplying(false)
    }
  }

  const changeRow = (c: SyncChange) => {
    let kindLabel: string
    let kindClass: string
    let detail: string
    if (c.kind === 'changed') {
      kindLabel = t('sync.kind.changed')
      kindClass = 'changed'
      detail =
        c.sourceSize !== c.targetSize
          ? `${formatBytes(c.targetSize ?? 0)} → ${formatBytes(c.sourceSize ?? 0)}`
          : `${formatTimestamp(c.targetMtimeMs ?? 0)} → ${formatTimestamp(c.sourceMtimeMs ?? 0)}`
    } else if (c.kind === 'new') {
      kindLabel = t('sync.kind.new')
      kindClass = 'new'
      detail = c.isDirectory ? t('sync.emptyFolder') : formatBytes(c.sourceSize ?? 0)
    } else if (c.kind === 'skipped') {
      kindLabel = t('sync.kind.skipped')
      kindClass = 'stays'
      detail = t('sync.caseCollision')
    } else {
      kindLabel = deleteTargetOnly ? t('sync.kind.deleted') : t('sync.kind.stays')
      kindClass = deleteTargetOnly ? 'deleted' : 'stays'
      detail = t('sync.onlyOnTarget')
    }
    return (
      <div class={`sync-change sync-change-${kindClass}`} key={`${c.kind}:${c.relPath}`}>
        <span class="sync-change-kind">{kindLabel}</span>
        <span class="sync-change-path" title={c.relPath}>
          {c.relPath}
          {c.isDirectory ? '/' : ''}
        </span>
        <span class="sync-change-detail">{detail}</span>
      </div>
    )
  }

  return (
    <div class="modal-backdrop" onClick={() => !applying && onClose()}>
      <form
        class="modal-card sync-dialog"
        role="dialog"
        aria-labelledby="sync-dialog-title"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault()
          void apply()
        }}
      >
        <div class="sync-head">
          <h3 id="sync-dialog-title">{t('sync.title')}</h3>
          <div class="sync-route">
            <span title={labelOf(source)}>{labelOf(source)}</span>
            <span class="sync-route-arrow">→</span>
            <span title={labelOf(target)}>{labelOf(target)}</span>
          </div>
        </div>

        <div class="sync-options">
          <div class="field">
            <label for="sync-direction">{t('sync.direction')}</label>
            <select
              id="sync-direction"
              value={sourceIsA ? 'a' : 'b'}
              disabled={applying}
              onChange={(e) => setSourceIsA((e.target as HTMLSelectElement).value === 'a')}
            >
              <option value="a">{directionLabel(a, b)}</option>
              <option value="b">{directionLabel(b, a)}</option>
            </select>
          </div>
          <div class="field">
            <label for="sync-excludes">{t('sync.excludes')}</label>
            <input
              id="sync-excludes"
              value={excludesText}
              title={t('sync.excludesHint')}
              disabled={applying}
              onInput={(e) => setExcludesText((e.target as HTMLInputElement).value)}
              onChange={() => setExcludes(excludesText)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  setExcludes(excludesText)
                }
              }}
            />
          </div>
          <label class="checkbox-row">
            <input
              type="checkbox"
              checked={backup}
              disabled={applying}
              onChange={(e) => setBackup((e.target as HTMLInputElement).checked)}
            />
            {t('sync.backup')}
          </label>
          <label class={`checkbox-row sync-danger ${deleteTargetOnly ? 'on' : ''}`}>
            <input
              type="checkbox"
              checked={deleteTargetOnly}
              disabled={applying}
              onChange={(e) => setDeleteTargetOnly((e.target as HTMLInputElement).checked)}
            />
            {t('sync.deleteTargetOnly')}
          </label>
        </div>

        <div class="sync-summary">
          {counts ? (
            <>
              <span class="sync-chip new">{t('sync.chip.new', { count: counts.new })}</span>
              <span class="sync-chip changed">{t('sync.chip.changed', { count: counts.changed })}</span>
              <span class={`sync-chip ${deleteTargetOnly && counts.targetOnly > 0 ? 'deleted' : 'neutral'}`}>
                {deleteTargetOnly
                  ? t('sync.chip.targetOnlyDeleted', { count: counts.targetOnly })
                  : t('sync.chip.targetOnlyStays', { count: counts.targetOnly })}
              </span>
              <span class="sync-chip muted">{t('sync.chip.equal', { count: counts.equal })}</span>
              {counts.skipped > 0 && (
                <span class="sync-chip muted">{t('sync.chip.skipped', { count: counts.skipped })}</span>
              )}
            </>
          ) : view.kind === 'scanning' ? (
            <span class="sync-scanning">
              <span class="archive-job-spinner" aria-hidden="true" />
              {t('sync.scanning', { count: view.scanned })}
            </span>
          ) : null}
          <span class="sync-summary-spacer" />
          <span class="sync-basis">{t('sync.compareBasis')}</span>
        </div>

        <div class="sync-changes" role="list">
          {view.kind === 'error' && (
            <div class="sync-error">
              <span>{view.message}</span>
              <button type="button" class="btn xs" onClick={() => setRound((n) => n + 1)}>
                {t('sync.retry')}
              </button>
            </div>
          )}
          {preview && preview.totalChanges === 0 && <div class="sync-empty">{t('sync.inSync')}</div>}
          {preview?.changes.map(changeRow)}
          {preview && preview.totalChanges > preview.changes.length && (
            <div class="sync-more">{t('sync.more', { count: preview.totalChanges - preview.changes.length })}</div>
          )}
        </div>

        {applyError && <div class="sync-apply-error">{applyError}</div>}

        <div class="sync-foot">
          <label class="checkbox-row" title={canRemember ? undefined : t('sync.rememberUnavailable')}>
            <input
              type="checkbox"
              checked={remember && canRemember}
              disabled={!canRemember || applying}
              onChange={(e) => setRemember((e.target as HTMLInputElement).checked)}
            />
            {t('sync.remember')}
          </label>
          <span class="sync-summary-spacer" />
          <button type="button" class="btn" disabled={applying} onClick={onClose}>
            {t('dialogs.common.cancel')}
          </button>
          <button type="submit" class="btn primary" disabled={!canApply}>
            {submitLabel()}
          </button>
        </div>
      </form>
    </div>
  )
}
