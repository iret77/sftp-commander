import type { ComponentChildren } from 'preact'
import { t } from '../../shared/i18n/index.ts'
import type { PaneId } from '../../shared/types.ts'
import { type FollowWorkspaceFlags, followPaneFor, type WorkspaceFollowTarget } from '../../shared/workspace-follow.ts'

/**
 * The workspace part of a pane header: a chip naming the focused workspace when it lives on the
 * pane's host, the pane's "Follow workspace" checkbox, and the header's end (the bookmarks star).
 */
export function PaneWorkspaceBar(props: {
  /** The focused workspace's name when it lives on this pane's host. */
  workspaceHere: string | null
  follow: boolean
  narrow?: boolean
  onToggleFollow: (on: boolean) => void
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
        // A narrow header drops this notice first: the checkbox must keep its label.
        !props.narrow && (
          <span class="workspace-chip" title={t('panes.follow.noWorkspaceHereTitle')}>
            {t('panes.follow.noWorkspaceHere')}
          </span>
        )
      )}
      <label class="follow-toggle" title={t('panes.follow.checkboxTitle')}>
        <input
          type="checkbox"
          checked={props.follow}
          aria-label={t('panes.follow.checkbox')}
          onChange={(e) => props.onToggleFollow((e.target as HTMLInputElement).checked)}
        />
        <span>{t(props.narrow ? 'panes.follow.checkboxShort' : 'panes.follow.checkbox')}</span>
      </label>
      <div class="pane-workspace-bar-spacer" />
      {props.children}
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
export function FollowStatusLine(props: { target: WorkspaceFollowTarget | null; follow: FollowWorkspaceFlags }) {
  const { target } = props
  if (!target) return null
  const pane = followPaneFor(target)
  let text: string
  if (target.kind === 'unknown') {
    // A host the plugin has no profile for, or a workspace Orca has not listed (yet)
    text = target.orcaHostId
      ? t('app.follow.status.unknownHost', { workspace: target.name })
      : t('app.follow.status.unlisted', { workspace: target.name })
  } else if (pane && !props.follow[pane]) {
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
