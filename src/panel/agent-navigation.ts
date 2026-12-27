import { t } from '../shared/i18n/index.ts'
import { PANE_IDS } from '../shared/pane-session.ts'
import type { PaneEndpoint, PaneId, ResolvedPaneTarget } from '../shared/types.ts'
import { beginPaneNavigation, isCurrentNavigation, type PaneNavTokens } from './follow-navigation.ts'
import { type PaneState, sameEndpoint, switchPaneEndpoint } from './pane-state.ts'

/** A `panes.navigate` event: an agent moved panes under `revision`. */
export interface AgentNavigationEvent {
  revision: number
  left?: ResolvedPaneTarget
  right?: ResolvedPaneTarget
  /** The pane to bring up when the layout shows only one. */
  show?: PaneId
  /** Panes that moved again while the worker stored this navigation: they stay where they are. */
  keep?: PaneId[]
}

/**
 * The latest `panes.navigate` revision this panel applied (from `app.bootstrap` or an event). The
 * panel saves panes with it (`session.savePane`), so the worker can drop saves a panel makes
 * before it has seen a newer navigation.
 */
export interface NavRevisionState {
  applied: number
}

/** Takes `revision` when it is newer than every one applied so far; false for an older or repeated one. */
export function acceptNavRevision(state: NavRevisionState, revision: number): boolean {
  if (!Number.isSafeInteger(revision) || revision <= state.applied) return false
  state.applied = revision
  return true
}

/**
 * Agent navigations that arrive before the panel has started wait here. All of them count, oldest
 * first: each may move another pane. A later one for the same pane supersedes the earlier one.
 */
export function createNavigationInbox(apply: (event: AgentNavigationEvent) => void) {
  let started = false
  const waiting: AgentNavigationEvent[] = []
  return {
    receive: (event: AgentNavigationEvent): void => {
      if (started) apply(event)
      else waiting.push(event)
    },
    /** The panel has started: applies what waits, and from now on every event at once. */
    start: (): void => {
      started = true
      for (const event of waiting.splice(0)) apply(event)
    }
  }
}

export interface AgentNavigationDeps {
  revision: NavRevisionState
  navTokens: PaneNavTokens
  getPane: (paneId: PaneId) => PaneState
  patchPane: (paneId: PaneId, updater: (prev: PaneState) => PaneState) => PaneState
  loadPaneDirectory: (
    paneId: PaneId,
    endpoint: PaneEndpoint,
    targetPath?: string,
    opts?: { quiet?: boolean }
  ) => Promise<'ok' | 'failed' | 'stale'>
  /** Connects to the host without navigating any pane; true once it is connected. */
  connectHost: (hostId: string) => Promise<boolean>
  isConnected: (hostId: string) => boolean
  remoteHome: (hostId: string) => string
  localHome: () => string
  hostName: (hostId: string) => string
  notify: (text: string, isError?: boolean) => void
  showPane: (paneId: PaneId) => void
  savePane: (paneId: PaneId, endpoint: PaneEndpoint | null, path?: string) => void
}

/**
 * Applies an agent's navigation: each pane it names moves to the endpoint and lists exactly the
 * folder the worker validated, with no fallback to a home folder. An event older than one already
 * applied is ignored. Each pane takes a new navigation token first, so a workspace jump, a connect
 * or a listing still in flight there cannot overwrite it; a newer navigation in the pane wins.
 */
export async function runAgentNavigation(event: AgentNavigationEvent, d: AgentNavigationDeps): Promise<void> {
  if (!acceptNavRevision(d.revision, event.revision)) return
  if (event.show) d.showPane(event.show)
  // The worker dropped what the panel saved for these under the older revision
  for (const paneId of event.keep ?? []) {
    const pane = d.getPane(paneId)
    d.savePane(paneId, pane.endpoint, pane.listedEndpoint ? pane.path : undefined)
  }
  await Promise.all(
    PANE_IDS.map((paneId) => {
      const target = event[paneId]
      return target ? navigatePane(paneId, target, d) : undefined
    })
  )
}

/** Marks the entries an agent named, while the pane still shows that folder. */
export function markEntries(pane: PaneState, target: ResolvedPaneTarget): PaneState {
  if (!target.select?.length || pane.path !== target.path || !sameEndpoint(pane.listedEndpoint, target.endpoint)) return pane
  const names = new Set(target.select)
  const marked = pane.entries.filter((e) => names.has(e.name))
  return { ...pane, selected: new Set(marked.map((e) => e.path)), showHidden: pane.showHidden || marked.some((e) => e.isHidden) }
}

async function navigatePane(paneId: PaneId, target: ResolvedPaneTarget, d: AgentNavigationDeps): Promise<void> {
  const token = beginPaneNavigation(d.navTokens, paneId)
  const ep = target.endpoint
  if (ep.kind === 'remote' && !d.isConnected(ep.hostId)) {
    // Connect first; the pane switches only afterwards, so the connect lists nothing into it.
    const connected = await d.connectHost(ep.hostId)
    if (!isCurrentNavigation(d.navTokens, paneId, token)) return
    if (!connected || !d.isConnected(ep.hostId)) {
      d.notify(t('app.agentNav.unreachable', { host: d.hostName(ep.hostId), path: target.path }), true)
      return
    }
  }
  if (!isCurrentNavigation(d.navTokens, paneId, token)) return
  if (!sameEndpoint(d.getPane(paneId).endpoint, ep)) {
    const home = ep.kind === 'local' ? d.localHome() : d.remoteHome(ep.hostId)
    d.patchPane(paneId, (prev) => switchPaneEndpoint(prev, ep, home || '.'))
  }
  const result = await d.loadPaneDirectory(paneId, ep, target.path)
  if (result === 'failed') d.notify(t('app.agentNav.folderFailed', { path: target.path }), true)
  if (result === 'ok') d.patchPane(paneId, (prev) => markEntries(prev, target))
}
