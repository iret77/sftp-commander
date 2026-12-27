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
  /** The Follow settings as they are now. */
  follow: () => FollowWorkspaceFlags
  navTokens: PaneNavTokens
  /** Tells the worker that the pane starts to move, so an older link that is still connecting does not. */
  claimPane: (paneId: PaneId) => void
  /** True while `seq` is the latest workspace jump. */
  isLatestJump: (seq: number) => boolean
  getPane: (paneId: PaneId) => PaneState
  patchPane: (paneId: PaneId, updater: (prev: PaneState) => PaneState) => PaneState
  loadPaneDirectory: (
    paneId: PaneId,
    endpoint: PaneEndpoint,
    targetPath?: string,
    opts?: { quiet?: boolean; commitIf?: () => boolean }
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
  saveEndpoint: (paneId: PaneId, endpoint: PaneEndpoint | null, path?: string) => void
  notify: (text: string) => void
}

/**
 * Follows a change of the focused workspace (jump number `seq`): moves exactly the pane that shows
 * this kind of workspace (left: local, right: remote), and only while its Follow setting is on.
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
  await movePaneToWorkspace(next, paneId, d, {
    current: () => d.isLatestJump(seq),
    wanted: () => d.follow()[paneId]
  })
}

/** What moving a pane to a workspace needs: the follow deps without the jump order and settings. */
export type WorkspaceMoveDeps = Omit<FollowJumpDeps, 'follow' | 'isLatestJump'>

/**
 * The user's "Go to workspace" button: moves `paneId` (whichever pane it is, Follow on or off) to
 * the focused workspace's host and folder, connecting first when needed. A navigation in the pane
 * that starts meanwhile wins. No workspace in focus, or one on a host the plugin does not know:
 * a short notice, the pane stays.
 */
export async function goToWorkspace(
  next: WorkspaceFollowTarget | null,
  paneId: PaneId,
  d: WorkspaceMoveDeps
): Promise<void> {
  if (!next) {
    d.notify(t('panes.pane.workspaceNone'))
    return
  }
  if (next.kind === 'unknown' && next.orcaHostId) {
    d.notify(t('app.follow.status.unknownHost', { workspace: next.name }))
    return
  }
  if (next.kind === 'unknown' || !next.path) {
    // Orca has not listed the workspace (yet): its host and folder are not known
    d.notify(t('app.follow.status.unlisted', { workspace: next.name }))
    return
  }
  await movePaneToWorkspace(next, paneId, d, { current: () => true, wanted: () => true })
}

/**
 * Moves `paneId` to the workspace's endpoint and folder. `current`: no newer request of the same
 * kind replaced this one; `wanted`: the move is still asked for (Follow still on).
 */
async function movePaneToWorkspace(
  next: WorkspaceFollowTarget,
  paneId: PaneId,
  d: WorkspaceMoveDeps,
  still: { current: () => boolean; wanted: () => boolean }
): Promise<void> {
  if (next.kind === 'local') {
    if (!next.path) return
    const token = beginPaneNavigation(d.navTokens, paneId)
    d.claimPane(paneId)
    await showWorkspaceFolder(paneId, { kind: 'local' }, next, token, d.localHome(), still, d)
    return
  }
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
  const ep: PaneEndpoint = { kind: 'remote', hostId }
  const token = beginPaneNavigation(d.navTokens, paneId)
  d.claimPane(paneId)
  if (!d.isConnected(hostId)) {
    const connected = await d.connectHost(hostId)
    if (!still.current() || !isCurrentNavigation(d.navTokens, paneId, token)) return
    if (!connected || !d.isConnected(hostId)) {
      d.notify(t('app.follow.unreachable', { workspace: next.name, host: profile.name }))
      return
    }
    if (!still.wanted()) return
  }
  await showWorkspaceFolder(paneId, ep, next, token, d.remoteHome(hostId), still, d)
}

/** Per pane, the latest workspace move whose folder could not be listed: the pane stays where that one left it. */
const failedMoves = new WeakMap<PaneNavTokens, Partial<PaneNavTokens>>()

async function showWorkspaceFolder(
  paneId: PaneId,
  ep: PaneEndpoint,
  next: WorkspaceFollowTarget,
  token: number,
  home: string,
  still: { current: () => boolean; wanted: () => boolean },
  d: WorkspaceMoveDeps
): Promise<void> {
  // The last check before the listing starts: a newer jump or navigation owns the pane by now.
  if (!still.current() || !isCurrentNavigation(d.navTokens, paneId, token)) return
  const before = d.getPane(paneId)
  const switched = !sameEndpoint(before.endpoint, ep)
  if (switched) {
    d.patchPane(paneId, (prev) => switchPaneEndpoint(prev, ep, home || '.'))
    d.saveEndpoint(paneId, ep)
  }
  // The same check when the listing is here, as long as the pane has something else to show.
  const commitIf = before.listedEndpoint ? () => still.current() && still.wanted() : undefined
  const result = await d.loadPaneDirectory(paneId, ep, next.path, { quiet: true, commitIf })
  if (result === 'failed') failedMoves.set(d.navTokens, { ...failedMoves.get(d.navTokens), [paneId]: token })
  if (result === 'failed' && still.current()) {
    d.notify(t('app.follow.folderMissing', { workspace: next.name }))
  }
  const pane = d.getPane(paneId)
  const abandoned = sameEndpoint(pane.endpoint, ep) && !pane.listedEndpoint && !pane.loading && !pane.error
  const newerFailed = (failedMoves.get(d.navTokens)?.[paneId] ?? 0) > token
  if (result === 'stale' && switched && before.listedEndpoint && abandoned && !newerFailed) {
    // Dropped after the switch, and nothing else lists the pane or failed to: it goes back to where it was.
    d.patchPane(paneId, () => ({ ...before, listingToken: 0, loading: false }))
    d.saveEndpoint(paneId, before.endpoint, before.path || undefined)
  }
}
