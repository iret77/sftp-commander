import type {
  PaneEndpoint,
  PaneId,
  PaneSaveInput,
  PaneStateReport,
  PersistedPaneLocation,
  PersistedSessionState,
  ResolvedPaneTarget
} from './types.ts'

/**
 * The per-pane part of the persisted session: where each pane is, and the revisions that order an
 * agent's `panes.navigate` against everything else that moves a pane.
 *
 * - `navRevision` grows by one with every `panes.navigate`; `paneRevisions[pane]` is the revision
 *   that last moved that pane.
 * - The panel saves a pane (`applyPaneSave`) with the latest revision it has applied. A save based
 *   on an older revision than the one that last moved the pane comes from a panel that has not
 *   seen that navigation yet (or from a listing it started before), so it is dropped.
 */

export const PANE_IDS: readonly PaneId[] = ['left', 'right']

const LOCATION_KEY = { left: 'leftLocation', right: 'rightLocation' } as const
const ENDPOINT_KEY = { left: 'leftEndpoint', right: 'rightEndpoint' } as const

export function sameEndpoint(a: PaneEndpoint | null | undefined, b: PaneEndpoint | null | undefined): boolean {
  if (!a || !b) return !a && !b
  if (a.kind === 'local' || b.kind === 'local') return a.kind === b.kind
  return a.hostId === b.hostId
}

/** 'local' or the host id of an endpoint. */
export function endpointHost(endpoint: PaneEndpoint): string {
  return endpoint.kind === 'local' ? 'local' : endpoint.hostId
}

export function sanitizeEndpoint(raw: unknown): PaneEndpoint | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as { kind?: unknown; hostId?: unknown }
  if (value.kind === 'local') return { kind: 'local' }
  if (value.kind === 'remote' && typeof value.hostId === 'string' && value.hostId) {
    return { kind: 'remote', hostId: value.hostId }
  }
  return null
}

function sanitizeLocation(raw: unknown): PersistedPaneLocation | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as { endpoint?: unknown; path?: unknown }
  const endpoint = sanitizeEndpoint(value.endpoint)
  if (!endpoint) return undefined
  return { endpoint, path: typeof value.path === 'string' && value.path ? value.path : null }
}

function sanitizeRevision(raw: unknown): number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : 0
}

/** The folder the host-wide defaults of older sessions remember for `endpoint`. */
export function legacyPathFor(
  session: Pick<PersistedSessionState, 'lastLocalPath' | 'remotePathsByHost'>,
  endpoint: PaneEndpoint
): string | null {
  if (endpoint.kind === 'local') return session.lastLocalPath || null
  return session.remotePathsByHost[endpoint.hostId] || null
}

/**
 * The per-pane fields of a stored session, cleaned. A session saved before panes had their own
 * folders gets each pane's from the host-wide defaults (`lastLocalPath`, `remotePathsByHost`).
 */
export function sanitizePaneFields(
  raw: Partial<Record<keyof PersistedSessionState, unknown>> | null | undefined,
  base: Pick<PersistedSessionState, 'lastLocalPath' | 'remotePathsByHost'>
): Pick<
  PersistedSessionState,
  'leftEndpoint' | 'rightEndpoint' | 'leftLocation' | 'rightLocation' | 'navRevision' | 'paneRevisions'
> {
  const leftEndpoint = sanitizeEndpoint(raw?.leftEndpoint) ?? { kind: 'local' as const }
  const rightEndpoint = sanitizeEndpoint(raw?.rightEndpoint) ?? undefined
  const locationFor = (rawLocation: unknown, endpoint: PaneEndpoint | undefined) => {
    if (!endpoint) return undefined
    const stored = sanitizeLocation(rawLocation)
    if (stored && sameEndpoint(stored.endpoint, endpoint)) return stored
    // An older session (or a location left from another endpoint): the host-wide default.
    return { endpoint, path: legacyPathFor(base, endpoint) }
  }
  const rawRevisions = raw?.paneRevisions && typeof raw.paneRevisions === 'object' ? raw.paneRevisions : {}
  const paneRevisions = {
    left: sanitizeRevision((rawRevisions as Record<string, unknown>).left),
    right: sanitizeRevision((rawRevisions as Record<string, unknown>).right)
  }
  // The global revision is never behind a pane's.
  const navRevision = Math.max(sanitizeRevision(raw?.navRevision), paneRevisions.left, paneRevisions.right)
  return {
    leftEndpoint,
    rightEndpoint,
    leftLocation: locationFor(raw?.leftLocation, leftEndpoint),
    rightLocation: locationFor(raw?.rightLocation, rightEndpoint),
    navRevision,
    paneRevisions
  }
}

export function paneEndpoint(session: PersistedSessionState, paneId: PaneId): PaneEndpoint | null {
  const stored = session[ENDPOINT_KEY[paneId]]
  if (paneId === 'left') return stored ?? { kind: 'local' }
  return stored ?? null
}

export function paneRevision(session: PersistedSessionState, paneId: PaneId): number {
  return session.paneRevisions?.[paneId] ?? 0
}

/** The pane's own folder on `endpoint`: its stored location when that is on `endpoint`, else none. */
export function paneOwnPath(session: PersistedSessionState, paneId: PaneId, endpoint: PaneEndpoint): string | null {
  const location = session[LOCATION_KEY[paneId]]
  return location && sameEndpoint(location.endpoint, endpoint) ? location.path : null
}

/** The folder a pane opens on `endpoint`: its own one, else the host-wide default. */
export function panePathFor(session: PersistedSessionState, paneId: PaneId, endpoint: PaneEndpoint): string | null {
  return paneOwnPath(session, paneId, endpoint) ?? legacyPathFor(session, endpoint)
}

export function reportPane(session: PersistedSessionState, paneId: PaneId): PaneStateReport {
  const endpoint = paneEndpoint(session, paneId)
  return {
    host: endpoint ? endpointHost(endpoint) : null,
    endpoint,
    path: endpoint ? paneOwnPath(session, paneId, endpoint) : null,
    revision: paneRevision(session, paneId)
  }
}

/**
 * A pane saved by the panel. Dropped (`accepted: false`, session unchanged) when `baseRevision` is
 * older than the `panes.navigate` that last moved the pane.
 */
export function applyPaneSave(
  session: PersistedSessionState,
  save: PaneSaveInput
): { session: PersistedSessionState; accepted: boolean } {
  const { paneId } = save
  if (save.baseRevision < paneRevision(session, paneId)) return { session, accepted: false }
  const endpoint = save.endpoint ?? (paneId === 'left' ? { kind: 'local' as const } : null)
  const next: PersistedSessionState = { ...session }
  if (paneId === 'left') next.leftEndpoint = endpoint ?? { kind: 'local' }
  else next.rightEndpoint = endpoint
  if (!endpoint) {
    next[LOCATION_KEY[paneId]] = undefined
    return { session: next, accepted: true }
  }
  const previous = session[LOCATION_KEY[paneId]]
  const keptPath = previous && sameEndpoint(previous.endpoint, endpoint) ? previous.path : null
  const path = save.path === undefined ? keptPath : save.path || null
  next[LOCATION_KEY[paneId]] = { endpoint, path }
  if (endpoint.kind === 'remote') next.lastHostId = endpoint.hostId
  if (path) {
    if (endpoint.kind === 'local') next.lastLocalPath = path
    else next.remotePathsByHost = { ...session.remotePathsByHost, [endpoint.hostId]: path }
  }
  return { session: next, accepted: true }
}

/**
 * An agent's navigation, already validated: every target pane moves to its endpoint and folder
 * under one new revision.
 */
export function applyNavigation(
  session: PersistedSessionState,
  targets: Partial<Record<PaneId, ResolvedPaneTarget>>
): { session: PersistedSessionState; revision: number } {
  const revision = (session.navRevision ?? 0) + 1
  const next: PersistedSessionState = {
    ...session,
    navRevision: revision,
    paneRevisions: { left: paneRevision(session, 'left'), right: paneRevision(session, 'right') },
    remotePathsByHost: { ...session.remotePathsByHost }
  }
  let remoteHost: string | null = null
  for (const paneId of PANE_IDS) {
    const target = targets[paneId]
    if (!target) continue
    if (paneId === 'left') next.leftEndpoint = target.endpoint
    else next.rightEndpoint = target.endpoint
    next[LOCATION_KEY[paneId]] = { endpoint: target.endpoint, path: target.path }
    next.paneRevisions![paneId] = revision
    if (target.endpoint.kind === 'local') {
      next.lastLocalPath = target.path
    } else {
      next.remotePathsByHost[target.endpoint.hostId] = target.path
      // The right pane's host wins: it is the one the panel offers as "the" remote host.
      if (paneId === 'right' || !remoteHost) remoteHost = target.endpoint.hostId
    }
  }
  if (remoteHost) {
    next.lastHostId = remoteHost
    next.wasConnected = true
  }
  return { session: next, revision }
}
