import { formatBytes, formatSpeed } from '../../shared/file-utils.ts'
import { t } from '../../shared/i18n/index.ts'
import { type StripSummary } from '../transfer-view.ts'
import { Icon } from './Icons.tsx'

export interface TransferStripProps {
  summary: StripSummary
  onDetails: () => void
  onShowErrors: () => void
  onPauseAll: () => void
  onResumeAll: () => void
  onClearDone: () => void
}

/** What the strip says when nothing runs: what waits, is halted or is done. */
function idleText(s: StripSummary): string {
  const parts: string[] = []
  if (s.queued) parts.push(t('panes.transfer.count.queued', { count: s.queued }))
  if (s.paused) parts.push(t('panes.transfer.count.paused', { count: s.paused }))
  if (s.cancelled) parts.push(t('panes.transfer.count.cancelled', { count: s.cancelled }))
  if (s.completed) parts.push(`✓ ${t('panes.transfer.count.completed', { count: s.completed })}`)
  return parts.join(' · ')
}

/**
 * The one-line transfer summary at the bottom of the split layout: overall progress of what runs,
 * errors (also while other transfers go on), Pause/Resume all and the way into the full list.
 */
export function TransferStrip({ summary: s, onDetails, onShowErrors, onPauseAll, onResumeAll, onClearDone }: TransferStripProps) {
  const active = s.running > 0
  const bytes =
    s.bytesTotal !== null
      ? `${s.percent}% · ${formatBytes(s.bytesDone)} / ${formatBytes(s.bytesTotal)}`
      : formatBytes(s.bytesDone)
  const idle = idleText(s)
  return (
    <div class={`tx-strip ${active ? 'is-active' : ''} ${s.errors ? 'has-error' : ''}`} role="status">
      {active && (
        <div
          class={`tx-strip-progress ${s.percent === null ? 'indeterminate' : ''}`}
          style={s.percent === null ? undefined : { width: `${s.percent}%` }}
        />
      )}
      <button class="tx-strip-main" onClick={onDetails} title={t('panes.transfer.detailsTitle')}>
        {active ? (
          <>
            <span class="tx-dir s-running" aria-hidden="true">
              {s.symbol}
            </span>
            <span class="tx-strip-title">{s.title}</span>
            <span class="tx-strip-meta">{bytes}</span>
            <span class="tx-strip-meta tx-strip-speed">{formatSpeed(s.speedBps)}</span>
            {s.queued > 0 && (
              <span class="tx-strip-meta tx-strip-extra">+{t('panes.transfer.count.queued', { count: s.queued })}</span>
            )}
          </>
        ) : (
          <span class="tx-strip-idle">{idle}</span>
        )}
      </button>
      {s.errors > 0 && (
        <button class="tx-strip-error" onClick={onShowErrors} title={t('panes.transfer.showErrorsTitle')}>
          <span class="tx-strip-error-dot" aria-hidden="true" />
          {t('panes.transfer.count.errors', { count: s.errors })}
        </button>
      )}
      <span class="tx-strip-actions">
        {s.canPauseAll ? (
          <button class="btn xs" onClick={onPauseAll} title={t('panes.transfer.pauseAllTitle')}>
            <Icon name="pause" size={11} />
            <span class="tx-strip-btn-label">{t('panes.transfer.pauseAll')}</span>
          </button>
        ) : s.canResumeAll ? (
          <button class="btn xs" onClick={onResumeAll} title={t('panes.transfer.resumeAllTitle')}>
            <Icon name="play" size={11} />
            <span class="tx-strip-btn-label">{t('panes.transfer.resumeAll')}</span>
          </button>
        ) : null}
        {!active && s.queued === 0 && s.completed > 0 && (
          <button class="btn xs ghost" onClick={onClearDone} title={t('panes.transfer.clearCompletedTitle')}>
            {t('panes.transfer.clearDone')}
          </button>
        )}
        <button class="btn xs" onClick={onDetails} title={t('panes.transfer.detailsTitle')} aria-expanded="false">
          {t('panes.transfer.details')}
          <Icon name="chevron-up" size={11} />
        </button>
      </span>
    </div>
  )
}
