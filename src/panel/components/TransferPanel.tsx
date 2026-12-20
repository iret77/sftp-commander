import { Fragment } from 'preact'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { formatBytes, formatSpeed } from '../../shared/file-utils.ts'
import { t } from '../../shared/i18n/index.ts'
import type { TransferPriority, TransferStatus } from '../../shared/types.ts'
import {
  destinationLine,
  directionSymbol,
  fileCountBadge,
  filterPills,
  nextMenuIndex,
  queuePosition,
  rowPercent,
  rowStats,
  stripSummary,
  type TransferFilter,
  type TransferRow,
  visibleRows
} from '../transfer-view.ts'
import { Icon } from './Icons.tsx'

export type TransferRowAction = 'pause' | 'resume' | 'cancel' | 'retry' | 'remove'
export type TransferBulkAction = 'pauseAll' | 'resumeAll' | 'clearCompleted'
export type TransferMove = 'top' | 'up' | 'down' | 'bottom'

export interface TransferPanelProps {
  rows: TransferRow[]
  onRowAction: (action: TransferRowAction, row: TransferRow) => void
  onBulkAction: (action: TransferBulkAction) => void
  onSetPriority: (transferId: string, priority: TransferPriority) => void
  onReorder: (transferId: string, move: TransferMove) => void
  /** Drawer mode: a button to fold the list back into the strip. */
  onCollapse?: () => void
  /** The status filter; kept by the caller, so the strip can open the list on the errors. */
  filter: TransferFilter
  onFilterChange: (filter: TransferFilter) => void
}

function filterLabel(filter: TransferFilter): string {
  switch (filter) {
    case 'all':
      return t('panes.transfer.filter.all')
    case 'active':
      return t('panes.transfer.filter.active')
    case 'queued':
      return t('panes.transfer.filter.queued')
    case 'paused':
      return t('panes.transfer.filter.paused')
    case 'errors':
      return t('panes.transfer.filter.errors')
    case 'done':
      return t('panes.transfer.filter.done')
  }
}

function statusLabel(status: TransferStatus): string {
  switch (status) {
    case 'running':
      return t('panes.transfer.status.running')
    case 'queued':
      return t('panes.transfer.status.queued')
    case 'paused':
      return t('panes.transfer.status.paused')
    case 'completed':
      return t('panes.transfer.status.completed')
    case 'error':
      return t('panes.transfer.status.error')
    case 'cancelled':
      return t('panes.transfer.status.cancelled')
  }
}

function directionTitle(row: TransferRow): string {
  return row.direction === 'remote-to-remote'
    ? t('panes.transfer.direction.remoteToRemote')
    : row.direction === 'upload'
      ? t('panes.transfer.direction.upload')
      : t('panes.transfer.direction.download')
}

function RowButton(props: { title: string; icon: Parameters<typeof Icon>[0]['name']; onClick: () => void; primary?: boolean }) {
  return (
    <button
      class={`icon-btn sm ${props.primary ? 'icon-btn-accent' : ''}`}
      title={props.title}
      aria-label={props.title}
      onClick={props.onClick}
    >
      <Icon name={props.icon} size={12} />
    </button>
  )
}

interface MenuState {
  row: TransferRow
  anchor: HTMLElement
}

/**
 * Priority and order of a waiting transfer. Rendered outside the scrolling list at a fixed position,
 * so it is never clipped; arrows and Tab move through it, Escape and a click outside close it.
 */
function RowMenu(props: {
  state: MenuState
  rows: TransferRow[]
  onClose: (restoreFocus: boolean) => void
  onSetPriority: TransferPanelProps['onSetPriority']
  onReorder: TransferPanelProps['onReorder']
}) {
  const { row, anchor } = props.state
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const position = queuePosition(props.rows, row.id)

  const items: Array<{ key: string; label: string; checked?: boolean; run: () => void }> = []
  if (position && position.index > 0) {
    items.push({ key: 'top', label: t('panes.transfer.menu.moveTop'), run: () => props.onReorder(row.id, 'top') })
    items.push({ key: 'up', label: t('panes.transfer.menu.moveUp'), run: () => props.onReorder(row.id, 'up') })
  }
  if (position && position.index < position.count - 1) {
    items.push({ key: 'down', label: t('panes.transfer.menu.moveDown'), run: () => props.onReorder(row.id, 'down') })
  }
  for (const p of ['high', 'normal', 'low'] as const) {
    items.push({
      key: `prio-${p}`,
      label: t('panes.transfer.menu.priority', { priority: t(`panes.transfer.priority.${p}`) }),
      checked: row.priority === p,
      run: () => props.onSetPriority(row.id, p)
    })
  }

  useLayoutEffect(() => {
    const menu = ref.current
    if (!menu) return
    const a = anchor.getBoundingClientRect()
    const w = menu.offsetWidth
    const h = menu.offsetHeight
    let top = a.bottom + 4
    if (top + h > window.innerHeight - 4) top = Math.max(4, a.top - h - 4)
    const left = Math.min(Math.max(4, a.right - w), window.innerWidth - w - 4)
    setPos({ top, left })
    menu.querySelector<HTMLButtonElement>('button')?.focus()
  }, [anchor])

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (ref.current?.contains(target) || anchor.contains(target)) return
      props.onClose(false)
    }
    const onResize = () => props.onClose(false)
    document.addEventListener('mousedown', onDown, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('resize', onResize)
    }
  }, [anchor, props.onClose])

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      props.onClose(true)
      return
    }
    const found = ref.current?.querySelectorAll<HTMLButtonElement>('button')
    const buttons = found ? Array.from(found) : []
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const next = nextMenuIndex(current < 0 ? -1 : current, buttons.length, e.key, e.shiftKey)
    if (next === null) return
    e.preventDefault()
    buttons[next]?.focus()
  }

  return (
    <div
      ref={ref}
      class="tx-menu"
      role="menu"
      aria-label={t('panes.transfer.moreTitle')}
      style={{ top: `${pos?.top ?? -9999}px`, left: `${pos?.left ?? -9999}px` }}
      onKeyDown={onKeyDown}
    >
      {items.map((item, i) => (
        <Fragment key={item.key}>
          {i > 0 && item.key === 'prio-high' && <div class="ctx-sep" role="separator" />}
          <button
            class="tx-menu-item"
            role={item.checked === undefined ? 'menuitem' : 'menuitemradio'}
            aria-checked={item.checked === undefined ? undefined : item.checked}
            onClick={() => {
              item.run()
              props.onClose(true)
            }}
          >
            <span>{item.label}</span>
            {item.checked && <Icon name="check" size={12} />}
          </button>
        </Fragment>
      ))}
    </div>
  )
}

function TransferRowView(props: {
  row: TransferRow
  menuOpen: boolean
  onRowAction: TransferPanelProps['onRowAction']
  onOpenMenu: (row: TransferRow, anchor: HTMLElement) => void
}) {
  const { row, onRowAction } = props
  const pct = rowPercent(row)
  const stats = rowStats(row)
  const dest = destinationLine(row)
  const badge = fileCountBadge(row)
  const fromQueue = row.origin === 'queue'
  const showBar = row.status === 'running' || row.status === 'paused'
  const act = (action: Parameters<TransferPanelProps['onRowAction']>[0]) => () => onRowAction(action, row)

  const buttons = []
  if (fromQueue && (row.status === 'running' || row.status === 'queued')) {
    buttons.push(<RowButton key="pause" title={t('panes.transfer.pauseTitle')} icon="pause" onClick={act('pause')} />)
  }
  if (fromQueue && row.status === 'paused') {
    buttons.push(<RowButton key="resume" title={t('panes.transfer.resumeTitle')} icon="play" onClick={act('resume')} />)
  }
  if (fromQueue && (row.status === 'queued' || row.status === 'paused')) {
    buttons.push(
      <button
        key="more"
        class={`icon-btn sm ${props.menuOpen ? 'active' : ''}`}
        title={t('panes.transfer.moreTitle')}
        aria-label={t('panes.transfer.moreTitle')}
        aria-haspopup="menu"
        aria-expanded={props.menuOpen}
        onClick={(e) => props.onOpenMenu(row, e.currentTarget as HTMLElement)}
      >
        <Icon name="more" size={12} />
      </button>
    )
  }
  if (row.status === 'running' || row.status === 'queued' || row.status === 'paused') {
    buttons.push(<RowButton key="cancel" title={t('panes.transfer.stopTitle')} icon="stop" onClick={act('cancel')} />)
  }
  if (row.status === 'error' || row.status === 'cancelled') {
    buttons.push(
      <RowButton
        key="retry"
        primary={row.status === 'error'}
        title={row.status === 'error' ? t('panes.transfer.retryTitle') : t('panes.transfer.restartTitle')}
        icon={row.status === 'error' ? 'refresh' : 'play'}
        onClick={act('retry')}
      />
    )
  }
  if (row.status === 'error' || row.status === 'cancelled' || row.status === 'completed') {
    buttons.push(<RowButton key="remove" title={t('panes.transfer.removeTitle')} icon="close" onClick={act('remove')} />)
  }

  return (
    <div class={`tx-row s-${row.status}`}>
      <div class="tx-row-line1">
        <span class={`tx-dir s-${row.status}`} title={directionTitle(row)}>
          {directionSymbol(row.direction)}
        </span>
        <span class="tx-row-name" title={row.name}>
          {row.move && t('panes.command.move') + ' · '}{row.name}
        </span>
        {badge && <span class="tx-row-subtag">{badge}</span>}
        {(row.status === 'queued' || row.status === 'paused' || row.status === 'cancelled') && (
          <span class={`tx-row-subtag s-${row.status}`}>{statusLabel(row.status)}</span>
        )}
        <span class="tx-row-spacer" />
        {row.status === 'error' ? (
          <span class="tx-row-err" title={row.error}>
            {row.error || statusLabel('error')}
          </span>
        ) : (
          <>
            {showBar && (
              <span class={`tx-inline-bar ${pct === null ? 'indeterminate' : ''}`} aria-hidden="true">
                <span class={`tx-inline-fill s-${row.status}`} style={pct === null ? undefined : { width: `${pct}%` }} />
              </span>
            )}
            {stats.full && (
              <span class="tx-row-stats">
                <span class="tx-stats-full">{stats.full}</span>
                <span class="tx-stats-short">{stats.short}</span>
              </span>
            )}
          </>
        )}
        <span class="tx-row-actions">{buttons}</span>
      </div>
      <div class="tx-row-line2" title={dest.title}>
        {dest.text}
      </div>
      {showBar && (
        <span class="tx-row-track" aria-hidden="true">
          <span class={`tx-inline-fill s-${row.status}`} style={{ width: `${pct ?? 0}%` }} />
        </span>
      )}
    </div>
  )
}

export function TransferPanel(props: TransferPanelProps) {
  const { rows } = props
  const { filter, onFilterChange: setFilter } = props
  const [doneOpen, setDoneOpen] = useState(false)
  const [menu, setMenu] = useState<MenuState | null>(null)

  const pills = filterPills(rows)
  // A filter whose transfers are all gone falls back to everything.
  const effective: TransferFilter = pills.some((p) => p.filter === filter) ? filter : 'all'
  const view = visibleRows(rows, effective)
  const summary = stripSummary(rows)
  const menuRow = menu && rows.find((r) => r.id === menu.row.id && (r.status === 'queued' || r.status === 'paused'))

  const closeMenu = (restoreFocus: boolean) => {
    if (restoreFocus && menu?.anchor.isConnected) menu.anchor.focus()
    setMenu(null)
  }

  const rowView = (row: TransferRow) => (
    <TransferRowView
      key={row.id}
      row={row}
      menuOpen={menu?.row.id === row.id}
      onRowAction={props.onRowAction}
      onOpenMenu={(r, anchor) => setMenu((m) => (m?.row.id === r.id ? null : { row: r, anchor }))}
    />
  )

  return (
    <div class="transfer-panel">
      <div class="transfer-toolbar">
        <div class="tx-filters" role="tablist" aria-label={t('panes.transfer.filterLabel')}>
          {pills.map((p) => (
            <button
              key={p.filter}
              role="tab"
              aria-selected={effective === p.filter}
              class={`tx-fpill f-${p.filter} ${effective === p.filter ? 'active' : ''}`}
              onClick={() => setFilter(p.filter)}
            >
              {filterLabel(p.filter)}
              <span class="tx-fpill-count">{p.count}</span>
            </button>
          ))}
        </div>
        <div class="tx-toolbar-actions">
          {summary.running > 0 && <span class="tx-toolbar-speed">{formatSpeed(summary.speedBps)}</span>}
          {summary.canPauseAll ? (
            <button class="btn xs" onClick={() => props.onBulkAction('pauseAll')} title={t('panes.transfer.pauseAllTitle')}>
              <Icon name="pause" size={11} />
              <span class="tx-btn-label">{t('panes.transfer.pauseAll')}</span>
            </button>
          ) : summary.canResumeAll ? (
            <button class="btn xs" onClick={() => props.onBulkAction('resumeAll')} title={t('panes.transfer.resumeAllTitle')}>
              <Icon name="play" size={11} />
              <span class="tx-btn-label">{t('panes.transfer.resumeAll')}</span>
            </button>
          ) : null}
          {summary.completed > 0 && (
            <button
              class="btn xs ghost"
              onClick={() => props.onBulkAction('clearCompleted')}
              title={t('panes.transfer.clearCompletedTitle')}
            >
              {t('panes.transfer.clearDone')}
            </button>
          )}
          {props.onCollapse && (
            <button
              class="icon-btn sm"
              onClick={props.onCollapse}
              title={t('panes.transfer.collapseTitle')}
              aria-label={t('panes.transfer.collapseTitle')}
            >
              <Icon name="chevron-down" size={13} />
            </button>
          )}
        </div>
      </div>

      {rows.length === 0 ? (
        <div class="empty-state">
          <Icon name="sync" size={24} />
          <h3>{t('panes.transfer.emptyTitle')}</h3>
          <p>{t('panes.transfer.emptyHint')}</p>
        </div>
      ) : (
        <div class="transfer-list" onScroll={() => menu && setMenu(null)}>
          {view.rows.map(rowView)}
          {view.completed && (
            <>
              <div class={`tx-done-group ${doneOpen ? 'open' : ''}`}>
                <button
                  class="tx-done-toggle"
                  aria-expanded={doneOpen}
                  title={t('panes.transfer.completedGroupTitle')}
                  onClick={() => setDoneOpen((v) => !v)}
                >
                  <Icon name={doneOpen ? 'chevron-down' : 'chevron-right'} size={11} />
                  <span class="tx-done-label">
                    ✓ {t('panes.transfer.completedGroup', { count: view.completed.count, size: formatBytes(view.completed.bytes) })}
                  </span>
                </button>
                <button class="btn xs ghost" onClick={() => props.onBulkAction('clearCompleted')} title={t('panes.transfer.clearCompletedTitle')}>
                  {t('panes.common.clear')}
                </button>
              </div>
              {doneOpen && rows.filter((r) => r.status === 'completed').map(rowView)}
            </>
          )}
        </div>
      )}

      {menu && menuRow && (
        <RowMenu
          state={{ row: menuRow, anchor: menu.anchor }}
          rows={rows}
          onClose={closeMenu}
          onSetPriority={props.onSetPriority}
          onReorder={props.onReorder}
        />
      )}
    </div>
  )
}
