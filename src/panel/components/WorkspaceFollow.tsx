import type { ComponentChildren } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { t } from '../../shared/i18n/index.ts'
import type { PaneId } from '../../shared/types.ts'
import { type FollowWorkspaceFlags, followPaneFor, type WorkspaceFollowTarget } from '../../shared/workspace-follow.ts'
import { Icon } from './Icons.tsx'

/**
 * The workspace part of a pane header: a chip naming the focused workspace when it lives on the
 * pane's host, and the header's end (the bookmarks star).
 */
export function PaneWorkspaceBar(props: {
  /** The focused workspace's name when it lives on this pane's host. */
  workspaceHere: string | null
  narrow?: boolean
  children?: ComponentChildren
}) {
  return (
    <div class="pane-workspace-bar">
      {props.workspaceHere ? (
        <span class="workspace-chip here" title={t('panes.follow.chipTitle', { name: props.workspaceHere })}>
          <span aria-hidden="true">⎇</span>
          <span class="workspace-chip-name">{props.workspaceHere}</span>
        </span>
      ) : (
        !props.narrow && (
          <span class="workspace-chip" title={t('panes.follow.noWorkspaceHereTitle')}>
            {t('panes.follow.noWorkspaceHere')}
          </span>
        )
      )}
      <div class="pane-workspace-bar-spacer" />
      {props.children}
    </div>
  )
}

const MENU_WIDTH = 260

/**
 * The workspace button next to Home. The button opens the focused workspace's folder in this pane;
 * its arrow opens a menu with the one switch that makes the pane do so whenever Orca's focused
 * workspace changes. While the switch is on the whole button is highlighted.
 */
export function WorkspaceButton(props: {
  paneId: PaneId
  /** The focused workspace's name; null without one. */
  workspaceName: string | null
  /** Null while the saved setting is not loaded. */
  auto: boolean | null
  onGo: () => void
  onToggleAuto: (on: boolean) => void
}) {
  const [menuAt, setMenuAt] = useState<{ left: number; top: number } | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const arrowRef = useRef<HTMLButtonElement>(null)
  const itemRef = useRef<HTMLButtonElement>(null)
  const open = menuAt !== null

  useEffect(() => {
    if (!open) return
    itemRef.current?.focus()
    const close = () => setMenuAt(null)
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) close()
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
    }
  }, [open])

  const toggleMenu = () => {
    const rect = wrapRef.current?.getBoundingClientRect()
    if (open || !rect) return setMenuAt(null)
    // Fixed and clamped: the right pane of a narrow split has less room than the menu needs.
    setMenuAt({ left: Math.max(8, Math.min(rect.left, window.innerWidth - MENU_WIDTH - 8)), top: rect.bottom + 4 })
  }
  const goTitle = props.workspaceName
    ? t('panes.pane.workspaceTitle', { name: props.workspaceName })
    : t('panes.pane.workspaceNone')

  return (
    <div
      ref={wrapRef}
      class={`workspace-split ${props.auto ? 'on' : ''}`}
      onKeyDown={(e) => {
        if (!open) return
        // The panel's own shortcuts must not see keys meant for the menu.
        e.stopPropagation()
        if (e.key === 'Escape') {
          e.preventDefault()
          setMenuAt(null)
          arrowRef.current?.focus()
        } else if (e.key === 'Tab') setMenuAt(null)
      }}
    >
      <button
        type="button"
        class="icon-btn workspace-split-go"
        title={goTitle}
        aria-label={goTitle}
        disabled={!props.workspaceName}
        onClick={props.onGo}
      >
        <Icon name="git-branch" size={13} />
      </button>
      <button
        ref={arrowRef}
        type="button"
        class="icon-btn workspace-split-arrow"
        title={t('panes.follow.menu')}
        aria-label={t('panes.follow.menu')}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={toggleMenu}
      >
        <Icon name="chevron-down" size={11} />
      </button>
      {menuAt && (
        <div class="workspace-menu" role="menu" style={{ left: menuAt.left, top: menuAt.top, width: MENU_WIDTH }}>
          <button
            ref={itemRef}
            type="button"
            role="menuitemcheckbox"
            aria-checked={props.auto ?? false}
            disabled={props.auto === null}
            class="workspace-menu-item"
            onClick={() => props.onToggleAuto(!props.auto)}
          >
            <span class="workspace-menu-check" aria-hidden="true">
              {props.auto && <Icon name="check" size={13} />}
            </span>
            <span>
              <span class="workspace-menu-label">{t('panes.follow.auto')}</span>
              <span class="workspace-menu-hint">
                {t(props.paneId === 'left' ? 'panes.follow.autoHintLocal' : 'panes.follow.autoHintRemote')}
              </span>
            </span>
          </button>
        </div>
      )}
    </div>
  )
}

/** The workspace a pane shows a chip for: local workspaces in the left pane, remote ones where the pane shows their host. */
export function workspaceForPane(
  target: WorkspaceFollowTarget | null,
  paneId: PaneId,
  paneHostId: string | null,
  paneIsLocal: boolean
): WorkspaceFollowTarget | null {
  if (!target) return null
  if (target.kind === 'local') return paneIsLocal && paneId === 'left' ? target : null
  if (target.kind === 'remote') return !paneIsLocal && paneHostId === target.hostId ? target : null
  return null
}

/** The status line naming the workspace the panel follows. */
export function FollowStatusLine(props: { target: WorkspaceFollowTarget | null; follow: FollowWorkspaceFlags | null }) {
  const { target } = props
  if (!target) return null
  const pane = followPaneFor(target)
  let text: string
  if (target.kind === 'unknown') {
    // A host the plugin has no profile for, or a workspace Orca has not listed (yet)
    text = target.orcaHostId
      ? t('app.follow.status.unknownHost', { workspace: target.name })
      : t('app.follow.status.unlisted', { workspace: target.name })
  } else if (pane && props.follow && !props.follow[pane]) {
    text = t('app.follow.status.off', { workspace: target.name })
  } else if (target.kind === 'local') {
    text = t('app.follow.status.local', { workspace: target.name })
  } else {
    text = t('app.follow.status.remote', { workspace: target.name, host: target.hostName || '' })
  }
  return (
    <div class="follow-status-line" role="status" title={target.path || undefined}>
      <span>{text}</span>
    </div>
  )
}
