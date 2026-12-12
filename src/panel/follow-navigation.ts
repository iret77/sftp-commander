import { t } from '../shared/i18n/index.ts'
import type { HostProfile, PaneEndpoint, PaneId } from '../shared/types.ts'
import type { FollowWorkspaceFlags, WorkspaceFollowTarget } from '../shared/workspace-follow.ts'
import { type PaneState, sameEndpoint, switchPaneEndpoint } from './pane-state.ts'

/**
 * Per pane, the navigation that owns it: every navigation (a workspace jump, a manual folder or
 * endpoint change, a connect into the pane) takes a new token, and an earlier one that is still
 * waiting (for a connection, say) must not start its listing any more.
 */
export type PaneNavTokens = Record<PaneId, number>

export function createPaneNavTokens(): PaneNavTokens {
  return { left: 0, right: 0 }
}

/** Starts a navigation in `paneId`; every navigation started there earlier is superseded. */
export function beginPaneNavigation(tokens: PaneNavTokens, paneId: PaneId): number {
  return ++tokens[paneId]
}

/** True while no newer navigation started in `paneId` since `token` was taken. */
export function isCurrentNavigation(tokens: PaneNavTokens, paneId: PaneId, token: number): boolean {
  return tokens[paneId] === token
}

/**
 * The folder a pane lists once `hostEp` is connected. The pane the connect was made for
 * (`attachToPane`) lists `overrideRemotePath`, else the folder the connect answer lists (null). Any
 * other pane showing the host keeps its own folder: a connect never moves a pane it was not made for.
 */
export function connectListingPath(
  paneId: PaneId,
  pane: Pick<PaneState, 'endpoint' | 'path'>,
  hostEp: PaneEndpoint,
  opts: { attachToPane?: PaneId; overrideRemotePath?: string }
): string | null {
  if (paneId === opts.attachToPane) return opts.overrideRemotePath || null
  return sameEndpoint(pane.endpoint, hostEp) && pane.path ? pane.path : null
}

export interface FollowJumpDeps {
  /** The Follow checkboxes as they are now. */
  follow: () => FollowWorkspaceFlags
  navTokens: PaneNavTokens
  /** True while `seq` is the latest workspace jump. */
  isLatestJump: (seq: number) => boolean
  getPane: (paneId: PaneId) => PaneState
  patchPane: (paneId: PaneId, updater: (prev: PaneState) => PaneState) => PaneState
  loadPaneDirectory: (
    paneId: PaneId,
    endpoint: PaneEndpoint,
    targetPath?: string,
    opts?: { quiet?: boolean }
  ) => Promise<'ok' | 'failed' | 'stale'>
  /**
   * Connects to the host without navigating any pane (a pane already showing the host keeps its
   * folder). Resolves true once the host is connected.
   */
  connectHost: (hostId: string) => Promise<boolean>
  isConnected: (hostId: string) => boolean
  remoteHome: (hostId: string) => string
  hosts: () => HostProfile[]
  localHome: () => string
  saveEndpoint: (paneId: PaneId, endpoint: PaneEndpoint) => void
  notify: (text: string) => void
}

/**
 * Follows a change of the focused workspace (jump number `seq`): moves exactly the pane that shows
 * this kind of workspace (left: local, right: remote), and only while its Follow checkbox is on.
 * The connection to a remote host is made first; the pane moves only afterwards, and only when
 * neither a newer workspace jump nor a navigation in that pane came in meanwhile. An unknown or
 * unreachable host leaves the pane where it is and shows a short notice.
 */
export async function runFollowJump(next: WorkspaceFollowTarget, seq: number, d: FollowJumpDeps): Promise<void> {
  if (next.kind === 'unknown') {
    // Nothing to show when Orca names no host and no folder (an older Orca without workspace.list).
    if (next.orcaHostId) d.notify(t('app.follow.unknownHost', { workspace: next.name }))
    return
  }
  const paneId: PaneId = next.kind === 'local' ? 'left' : 'right'
  if (!d.follow()[paneId]) return

  let ep: PaneEndpoint
  if (next.kind === 'local') {
    if (!next.path) return
    ep = { kind: 'local' }
  } else {
    if (!next.hostId) return
    const hostId = next.hostId
    const profile = d.hosts().find((h) => h.id === hostId)
    if (!profile) {
      d.notify(t('app.follow.unknownHost', { workspace: next.name }))
      return
    }
    if (profile.needsSshBinding) {
      d.notify(t('app.follow.needsBinding', { workspace: next.name, host: profile.name }))
      return
    }
    ep = { kind: 'remote', hostId }
    const token = beginPaneNavigation(d.navTokens, paneId)
    if (!d.isConnected(hostId)) {
      const connected = await d.connectHost(hostId)
      if (!d.isLatestJump(seq) || !isCurrentNavigation(d.navTokens, paneId, token)) return
      if (!connected || !d.isConnected(hostId)) {
        d.notify(t('app.follow.unreachable', { workspace: next.name, host: profile.name }))
        return
      }
      if (!d.follow()[paneId]) return
    }
    await showFollowFolder(paneId, ep, next, seq, token, d.remoteHome(hostId), d)
    return
  }
  const token = beginPaneNavigation(d.navTokens, paneId)
  await showFollowFolder(paneId, ep, next, seq, token, d.localHome(), d)
}

async function showFollowFolder(
  paneId: PaneId,
  ep: PaneEndpoint,
  next: WorkspaceFollowTarget,
  seq: number,
  token: number,
  home: string,
  d: FollowJumpDeps
): Promise<void> {
  // The last check before the listing starts: a newer jump or navigation owns the pane by now.
  if (!d.isLatestJump(seq) || !isCurrentNavigation(d.navTokens, paneId, token)) return
  if (!sameEndpoint(d.getPane(paneId).endpoint, ep)) {
    d.patchPane(paneId, (prev) => switchPaneEndpoint(prev, ep, home || '.'))
    d.saveEndpoint(paneId, ep)
  }
  const result = await d.loadPaneDirectory(paneId, ep, next.path, { quiet: true })
  if (result === 'failed' && d.isLatestJump(seq)) {
    d.notify(t('app.follow.folderMissing', { workspace: next.name }))
  }
}
