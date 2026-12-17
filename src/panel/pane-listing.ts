import type { FileEntry, PaneEndpoint, PaneId } from '../shared/types.ts'
import { beginPaneNavigation, isCurrentNavigation, type PaneNavTokens } from './follow-navigation.ts'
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
 * starts in the pane before it answers, and it never persists the pane.
 */
export async function loadPaneDirectory(
  d: PaneListingDeps,
  paneId: PaneId,
  endpoint: PaneEndpoint,
  targetPath?: string,
  opts?: { quiet?: boolean; refresh?: boolean; onError?: (message: string) => void }
): Promise<'ok' | 'failed' | 'stale'> {
  const refresh = Boolean(opts?.refresh)
  const nav = refresh ? d.navTokens[paneId] : beginPaneNavigation(d.navTokens, paneId)
  const token = d.nextListingToken()
  const before = d.getPane(paneId)
  if (d.patchPane(paneId, (p) => beginPaneListing(p, endpoint, token)) === before) return 'stale'
  try {
    const res = await d.list(endpoint, targetPath)
    if (refresh && !isCurrentNavigation(d.navTokens, paneId, nav)) {
      // The navigation that started meanwhile owns the pane: end this refresh without showing it
      d.patchPane(paneId, (p) => failPaneListing(p, endpoint, token, null))
      return 'stale'
    }
    return commitPaneListing(d, paneId, endpoint, token, res, !refresh) ? 'ok' : 'stale'
  } catch (err) {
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
