import { PANE_IDS } from '../shared/pane-session.ts'
import type { FileEntry, PaneEndpoint, PaneId } from '../shared/types.ts'
import { beginPaneNavigation, connectListingPath, isCurrentNavigation, type PaneNavTokens } from './follow-navigation.ts'
import { applyPaneListing, beginPaneListing, failPaneListing, type PaneState, sameEndpoint } from './pane-state.ts'

export interface PaneListingDeps {
  navTokens: PaneNavTokens
  getPane: (paneId: PaneId) => PaneState
  patchPane: (paneId: PaneId, updater: (prev: PaneState) => PaneState) => PaneState
  nextListingToken: () => number
  list: (endpoint: PaneEndpoint, path?: string) => Promise<{ path: string; entries: FileEntry[] }>
  /** A navigation's listing is shown now: remember and persist where the pane is. Never called for a refresh. */
  shown: (paneId: PaneId, endpoint: PaneEndpoint, path: string) => void
}

/**
 * Shows a listing of `endpoint` in the pane, unless the pane moved on to another endpoint or request
 * meanwhile. `persist`: the listing ends a navigation, so where the pane is now gets saved.
 */
export function commitPaneListing(
  d: PaneListingDeps,
  paneId: PaneId,
  endpoint: PaneEndpoint,
  token: number,
  listing: { path: string; entries: FileEntry[] },
  persist = true
): boolean {
  const prev = d.getPane(paneId)
  if (d.patchPane(paneId, (p) => applyPaneListing(p, endpoint, token, listing)) === prev) return false
  // Persisted only now that the pane shows it: a listing that was dropped never moves the pane.
  if (persist) d.shown(paneId, endpoint, listing.path)
  return true
}

/**
 * Lists `targetPath` on `endpoint` into the pane. 'stale': the pane switched endpoints or started a
 * newer listing meanwhile, and the answer was dropped. `quiet` reports a failure only by the result.
 * Every listing is a navigation of the pane (it supersedes a workspace jump still waiting there),
 * except a `refresh` of the folder the pane already shows: that one is dropped when a navigation
 * starts in the pane before it answers, and it never persists the pane. `commitIf`: asked again when
 * the answer is here; the listing is dropped the same way when it says no. A failure that comes after
 * a newer navigation started says nothing about the pane any more, so it shows no error.
 */
export async function loadPaneDirectory(
  d: PaneListingDeps,
  paneId: PaneId,
  endpoint: PaneEndpoint,
  targetPath?: string,
  opts?: { quiet?: boolean; refresh?: boolean; commitIf?: () => boolean; onError?: (message: string) => void }
): Promise<'ok' | 'failed' | 'stale'> {
  const refresh = Boolean(opts?.refresh)
  const nav = refresh ? d.navTokens[paneId] : beginPaneNavigation(d.navTokens, paneId)
  const token = d.nextListingToken()
  const before = d.getPane(paneId)
  if (d.patchPane(paneId, (p) => beginPaneListing(p, endpoint, token)) === before) return 'stale'
  const superseded = () => !isCurrentNavigation(d.navTokens, paneId, nav)
  const unwanted = () => Boolean(opts?.commitIf && (superseded() || !opts.commitIf()))
  try {
    const res = await d.list(endpoint, targetPath)
    if ((refresh && superseded()) || unwanted()) {
      // The navigation that started meanwhile owns the pane: end this listing without showing it
      d.patchPane(paneId, (p) => failPaneListing(p, endpoint, token, null))
      return 'stale'
    }
    return commitPaneListing(d, paneId, endpoint, token, res, !refresh) ? 'ok' : 'stale'
  } catch (err) {
    if (superseded() || unwanted()) {
      d.patchPane(paneId, (p) => failPaneListing(p, endpoint, token, null))
      return 'stale'
    }
    const reason = err instanceof Error ? err.message : String(err)
    const message = opts?.quiet ? null : reason
    const prev = d.getPane(paneId)
    if (d.patchPane(paneId, (p) => failPaneListing(p, endpoint, token, message)) === prev) return 'stale'
    opts?.onError?.(reason)
    return 'failed'
  }
}

/**
 * Opens a folder the pane showed before (the saved folder at start, a bookmark, the workspace's
 * folder on connect). When it cannot be listed any more (deleted, renamed, no access), the pane
 * opens `fallbackPath` (the home folder) instead and `onFallback` gets why and where; a navigation
 * that starts meanwhile keeps the pane. When the fallback fails too, the pane shows that error.
 */
export async function restorePaneDirectory(
  d: PaneListingDeps,
  paneId: PaneId,
  endpoint: PaneEndpoint,
  savedPath: string,
  fallbackPath: string | undefined,
  onFallback: (reason: string, openedPath: string) => void
): Promise<'ok' | 'failed' | 'stale'> {
  if (fallbackPath !== undefined && savedPath === fallbackPath) {
    return loadPaneDirectory(d, paneId, endpoint, savedPath)
  }
  let reason = ''
  const first = await loadPaneDirectory(d, paneId, endpoint, savedPath, {
    quiet: true,
    onError: (m) => {
      reason = m
    }
  })
  if (first !== 'failed') return first
  const second = await loadPaneDirectory(d, paneId, endpoint, fallbackPath)
  if (second === 'ok') onFallback(reason, d.getPane(paneId).path)
  return second
}

/** A connect to a host as the panel's panes see it. */
export interface PaneConnect {
  endpoint: PaneEndpoint
  /** The navigation each pane was at when the connect started. */
  navAtStart: PaneNavTokens
  /** The pane the connect was made for, and the folder it asked for there. */
  attachToPane?: PaneId
  overrideRemotePath?: string
}

/**
 * Whether the connect decides what the pane shows: no navigation started there since, and no listing
 * is in flight there (a folder the user opened before the connect), unless the connect was made for it.
 */
function connectOwnsPane(d: PaneListingDeps, paneId: PaneId, connect: PaneConnect): boolean {
  if (!isCurrentNavigation(d.navTokens, paneId, connect.navAtStart[paneId])) return false
  return paneId === connect.attachToPane || d.getPane(paneId).listingToken === 0
}

/** Ends the loading state a connect set; a listing in flight ends its own. */
function endConnectLoading(d: PaneListingDeps, paneId: PaneId): void {
  d.patchPane(paneId, (prev) => (prev.listingToken === 0 && prev.loading ? { ...prev, loading: false } : prev))
}

/**
 * The host is connected: lists each of `paneIds` (the panes showing it) at the folder
 * `connectListingPath` names. `answer`: the folder the connect itself listed.
 */
export async function listConnectedPanes(
  d: PaneListingDeps,
  paneIds: Iterable<PaneId>,
  connect: PaneConnect,
  homePath: string,
  answer: { path: string; entries: FileEntry[] },
  onFallback: (reason: string, openedPath: string) => void
): Promise<void> {
  const { endpoint } = connect
  for (const paneId of paneIds) {
    if (!connectOwnsPane(d, paneId, connect)) {
      endConnectLoading(d, paneId)
      continue
    }
    const attached = paneId === connect.attachToPane
    d.patchPane(paneId, (prev) => (sameEndpoint(prev.endpoint, endpoint) ? { ...prev, homePath, error: null } : prev))
    const path = connectListingPath(paneId, d.getPane(paneId), endpoint, attached ? connect : {})
    if (path && attached) {
      // A saved folder, bookmark or workspace folder that may be gone by now
      await restorePaneDirectory(d, paneId, endpoint, path, homePath, onFallback)
    } else if (path) {
      await loadPaneDirectory(d, paneId, endpoint, path, { refresh: true })
    } else {
      const token = d.nextListingToken()
      d.patchPane(paneId, (prev) => beginPaneListing(prev, endpoint, token))
      commitPaneListing(d, paneId, endpoint, token, answer)
    }
  }
}

/** The connect failed: the panes showing the host say why, unless they are on their way elsewhere. */
export function failConnectedPanes(d: PaneListingDeps, connect: PaneConnect, message: string): void {
  for (const paneId of PANE_IDS) {
    if (!sameEndpoint(d.getPane(paneId).endpoint, connect.endpoint)) continue
    if (connectOwnsPane(d, paneId, connect)) d.patchPane(paneId, (prev) => ({ ...prev, loading: false, error: message }))
    else endConnectLoading(d, paneId)
  }
}

/**
 * What a refresh of the pane lists: the folder of the listing it shows, on the endpoint it came
 * from. Null while a listing (a navigation) is in flight, which shows that folder fresh anyway, and
 * while the pane shows no listing of its endpoint.
 */
export function paneRefreshTarget(pane: PaneState): { endpoint: PaneEndpoint; path: string } | null {
  if (!pane.endpoint || pane.loading || pane.listingToken !== 0) return null
  if (!pane.path || !sameEndpoint(pane.listedEndpoint, pane.endpoint)) return null
  return { endpoint: pane.endpoint, path: pane.path }
}

/**
 * Lists the pane's folder again (after a transfer, a file operation or the Refresh button). It never
 * displaces a navigation in flight. `recover` (the user's Refresh): a pane that shows no listing of
 * its endpoint and waits for none lists its folder, or the home folder, as a navigation.
 */
export async function refreshPane(
  d: PaneListingDeps,
  paneId: PaneId,
  isConnected: (endpoint: PaneEndpoint) => boolean,
  opts?: { recover?: boolean }
): Promise<'ok' | 'failed' | 'stale' | 'skipped'> {
  const pane = d.getPane(paneId)
  const target = paneRefreshTarget(pane)
  if (target) {
    if (!isConnected(target.endpoint)) return 'skipped'
    return loadPaneDirectory(d, paneId, target.endpoint, target.path, { refresh: true })
  }
  if (!opts?.recover || !pane.endpoint || pane.loading || pane.listingToken !== 0) return 'skipped'
  if (!isConnected(pane.endpoint)) return 'skipped'
  return loadPaneDirectory(d, paneId, pane.endpoint, pane.path || pane.homePath)
}
