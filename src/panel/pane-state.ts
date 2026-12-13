import { sameEndpoint } from '../shared/pane-session.ts'
import type { FileEntry, PaneEndpoint } from '../shared/types.ts'

export interface PaneState {
  endpoint: PaneEndpoint | null
  /** The endpoint `path`, `entries` and `selected` were listed from; null while nothing is listed. */
  listedEndpoint: PaneEndpoint | null
  /** The listing request the pane waits for; answers to any other request are dropped. 0: none. */
  listingToken: number
  path: string
  homePath: string
  entries: FileEntry[]
  loading: boolean
  error: string | null
  selected: Set<string>
  showHidden: boolean
}

export const EMPTY_PANE: PaneState = {
  endpoint: null,
  listedEndpoint: null,
  listingToken: 0,
  path: '',
  homePath: '.',
  entries: [],
  loading: false,
  error: null,
  selected: new Set(),
  showHidden: true
}

export { sameEndpoint }

/**
 * Points the pane at `endpoint`. Another endpoint drops the old listing (entries, path, selection)
 * and any listing still in flight, so nothing listed from the previous host stays visible or usable.
 */
export function switchPaneEndpoint(prev: PaneState, endpoint: PaneEndpoint | null, homePath: string): PaneState {
  if (sameEndpoint(prev.endpoint, endpoint)) return { ...prev, endpoint, homePath }
  return {
    ...prev,
    endpoint,
    homePath,
    listedEndpoint: null,
    listingToken: 0,
    path: '',
    entries: [],
    selected: new Set(),
    loading: false,
    error: null
  }
}

/** A listing request `token` for `endpoint` starts; ignored when the pane shows another endpoint by now. */
export function beginPaneListing(prev: PaneState, endpoint: PaneEndpoint, token: number): PaneState {
  if (!sameEndpoint(prev.endpoint, endpoint)) return prev
  return { ...prev, listingToken: token, loading: true, error: null }
}

function isAwaitedListing(prev: PaneState, endpoint: PaneEndpoint, token: number): boolean {
  return token !== 0 && prev.listingToken === token && sameEndpoint(prev.endpoint, endpoint)
}

/** The answer to listing request `token`; dropped unless it is the request the pane still waits for. */
export function applyPaneListing(
  prev: PaneState,
  endpoint: PaneEndpoint,
  token: number,
  listing: { path: string; entries: FileEntry[] }
): PaneState {
  if (!isAwaitedListing(prev, endpoint, token)) return prev
  return {
    ...prev,
    listedEndpoint: endpoint,
    listingToken: 0,
    path: listing.path,
    entries: listing.entries,
    selected: new Set(),
    loading: false,
    error: null
  }
}

/**
 * Listing request `token` failed. `message` null ends the request without an error banner. The
 * previous listing stays only when it belongs to the pane's endpoint.
 */
export function failPaneListing(
  prev: PaneState,
  endpoint: PaneEndpoint,
  token: number,
  message: string | null
): PaneState {
  if (!isAwaitedListing(prev, endpoint, token)) return prev
  const keepsListing = sameEndpoint(prev.listedEndpoint, endpoint)
  return {
    ...prev,
    listingToken: 0,
    loading: false,
    ...(message !== null ? { error: message } : {}),
    ...(keepsListing ? {} : { listedEndpoint: null, path: '', entries: [], selected: new Set<string>() })
  }
}

/** Forgets the listing (host disconnected) and drops a listing still in flight; keeps endpoint and path. */
export function clearPaneListing(prev: PaneState): PaneState {
  return { ...prev, listingToken: 0, entries: [], selected: new Set(), loading: false, error: null }
}

/**
 * The endpoint every action on the pane's listing (its entries, path or selection) must go to: the
 * endpoint the listing came from, and only while it is still the pane's endpoint and, when given,
 * the endpoint the caller's entries were taken from. Null means refuse the action.
 */
export function paneActionTarget(pane: PaneState, entriesFrom?: PaneEndpoint | null): PaneEndpoint | null {
  if (!pane.endpoint || !sameEndpoint(pane.endpoint, pane.listedEndpoint)) return null
  if (entriesFrom !== undefined && !sameEndpoint(entriesFrom, pane.endpoint)) return null
  return pane.endpoint
}
