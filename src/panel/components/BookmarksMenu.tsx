import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { findBookmark, normalizeBookmarkPath } from '../../shared/bookmarks.ts'
import { t } from '../../shared/i18n/index.ts'
import type { BookmarkEntry } from '../../shared/types.ts'
import { Icon } from './Icons.tsx'

/** A saved sync pair as the worker's `sync.pairs.list` lists it. */
export interface SyncPairSummary {
  id: string
  label: string
  localPath: string
  remoteHostId: string
  remotePath: string
  direction: 'upload' | 'download'
}

export interface BookmarksMenuProps {
  side: 'local' | 'remote'
  /** The pane's host (remote only). */
  hostId: string | null
  /** The pane's host as the heading names it. */
  hostLabel: string
  /** The folder the pane shows; empty while it shows none. */
  currentPath: string
  /** Bookmarks of this pane's host only. */
  bookmarks: BookmarkEntry[]
  /** The focused workspace's folder when it lives on this pane's host. */
  activeWorkspace: { name: string; path: string } | null
  /** Names a host id in a sync pair. */
  hostName: (hostId: string) => string
  narrow?: boolean
  onNavigate: (path: string) => void
  onAdd: (path: string) => void
  onRemove: (id: string) => void
  /** Lists the saved sync pairs; answers an empty list when there are none or the worker has no sync. */
  loadSyncPairs: () => Promise<SyncPairSummary[]>
  onOpenSyncPair: (pair: SyncPairSummary) => void
}

/** The star button of a pane header and its dropdown: bookmarks, saved sync pairs, "Bookmark this folder". */
export function BookmarksMenu(props: BookmarksMenuProps) {
  const [open, setOpen] = useState(false)
  const [pairs, setPairs] = useState<SyncPairSummary[]>([])
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    void props
      .loadSyncPairs()
      .then((list) => {
        if (!cancelled) setPairs(list)
      })
      .catch(() => {
        if (!cancelled) setPairs([])
      })
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      cancelled = true
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  const current = props.currentPath ? findBookmark(props.bookmarks, props.side, props.hostId, props.currentPath) : undefined

  const listed = useMemo(() => {
    const ws = props.activeWorkspace ? normalizeBookmarkPath(props.activeWorkspace.path) : null
    return props.bookmarks.filter((b) => normalizeBookmarkPath(b.path) !== ws)
  }, [props.bookmarks, props.activeWorkspace])

  const shownPairs = useMemo(
    () => (props.side === 'remote' ? pairs.filter((p) => p.remoteHostId === props.hostId) : pairs),
    [pairs, props.side, props.hostId]
  )

  const pick = (fn: () => void) => {
    setOpen(false)
    fn()
  }

  return (
    <div ref={wrapRef} class="bookmarks-wrap">
      <button
        type="button"
        class={`bookmarks-star ${open ? 'open' : ''} ${current ? 'marked' : ''}`}
        title={t('panes.bookmarks.button')}
        aria-label={t('panes.bookmarks.button')}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="star" size={13} color={current ? '#facc15' : undefined} />
      </button>

      {open && (
        <div class={`bookmarks-menu ${props.narrow ? 'narrow' : ''}`} role="menu">
          <div class="bookmarks-menu-section">{t('panes.bookmarks.heading', { host: props.hostLabel })}</div>
          {props.activeWorkspace && (
            <button
              type="button"
              role="menuitem"
              class="bookmarks-menu-item workspace"
              title={props.activeWorkspace.path}
              onClick={() => pick(() => props.onNavigate(props.activeWorkspace!.path))}
            >
              <span class="bookmarks-menu-star">★</span>
              <span class="bookmarks-menu-label">
                {t('panes.bookmarks.activeWorkspace', { name: props.activeWorkspace.name })}
              </span>
            </button>
          )}
          {listed.map((bm) => (
            <div key={bm.id} class="bookmarks-menu-row">
              <button
                type="button"
                role="menuitem"
                class="bookmarks-menu-item"
                title={bm.path}
                onClick={() => pick(() => props.onNavigate(bm.path))}
              >
                <span class="bookmarks-menu-star">★</span>
                <span class="bookmarks-menu-label">{bm.path}</span>
              </button>
              <button
                type="button"
                class="bookmarks-menu-remove"
                title={t('panes.bookmarks.remove', { name: bm.label })}
                aria-label={t('panes.bookmarks.remove', { name: bm.label })}
                onClick={() => props.onRemove(bm.id)}
              >
                <Icon name="close" size={11} />
              </button>
            </div>
          ))}
          {!props.activeWorkspace && listed.length === 0 && (
            <div class="bookmarks-menu-empty">{t('panes.bookmarks.empty')}</div>
          )}

          <div class="ctx-sep" />
          <div class="bookmarks-menu-section">{t('panes.bookmarks.syncPairs')}</div>
          {shownPairs.length === 0 && <div class="bookmarks-menu-empty">{t('panes.bookmarks.syncPairsEmpty')}</div>}
          {shownPairs.map((pair) => {
            const remote = `${props.hostName(pair.remoteHostId)}:${pair.remotePath}`
            const text =
              pair.direction === 'download' ? `${remote} → ${pair.localPath}` : `${pair.localPath} → ${remote}`
            return (
              <button
                key={pair.id}
                type="button"
                role="menuitem"
                class="bookmarks-menu-item"
                title={pair.label || text}
                onClick={() => pick(() => props.onOpenSyncPair(pair))}
              >
                <span class="bookmarks-menu-label">{text}</span>
              </button>
            )
          })}

          <div class="ctx-sep" />
          <button
            type="button"
            role="menuitem"
            class="bookmarks-menu-item action"
            disabled={!props.currentPath}
            onClick={() =>
              pick(() => (current ? props.onRemove(current.id) : props.onAdd(props.currentPath)))
            }
          >
            {current ? t('panes.bookmarks.removeCurrent') : t('panes.bookmarks.addCurrent')}
          </button>
        </div>
      )}
    </div>
  )
}
