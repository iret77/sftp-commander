import type { HostProfile, PaneId } from './types.ts'

/** The focused workspace as `workspace.changed` / `workspace.readContext` report it. */
export type FocusedWorkspaceContext = {
  workspaceId?: string
  branch: string
  displayName: string
} | null

/** The fields of a `workspace.list` row that following needs. */
export interface OrcaWorkspaceRow {
  id: string
  name: string
  path: string
  branch: string | null
  hostId: string | null
}

/** Which panes follow the focused workspace (left: local workspaces, right: remote ones). */
export interface FollowWorkspaceFlags {
  left: boolean
  right: boolean
}

export const DEFAULT_FOLLOW_FLAGS: FollowWorkspaceFlags = { left: true, right: true }

/** Where the focused Orca workspace lives, mapped to this plugin's hosts. */
export interface WorkspaceFollowTarget {
  /** Identifies the workspace across events: its `workspace.list` id, or its name and branch. */
  key: string
  name: string
  /**
   * 'local': a folder on this computer; 'remote': a folder on `hostId`; 'unknown': Orca names a
   * host the plugin has no profile for, or Orca could not tell where the workspace lives.
   */
  kind: 'local' | 'remote' | 'unknown'
  /** The workspace folder; empty when Orca did not list the workspace. */
  path: string
  /** The plugin's host profile id (remote only). */
  hostId: string | null
  hostName: string | null
  /** Orca's own host id from `workspace.list` (`local`, `ssh:…`, `runtime:…`). */
  orcaHostId: string | null
}

/** Identifies the focused workspace from its context alone, so terminal-only changes compare equal. */
export function workspaceKey(context: FocusedWorkspaceContext): string | null {
  if (!context) return null
  if (context.workspaceId) return `id:${context.workspaceId}`
  return `name:${context.displayName}\u0000${context.branch}`
}

/**
 * The `workspace.list` row of the focused workspace: by id, or, when Orca leaves the id out of the
 * context, the only row with the same name (and branch, when the context has one).
 */
export function findFocusedWorkspace(
  context: FocusedWorkspaceContext,
  rows: readonly OrcaWorkspaceRow[]
): OrcaWorkspaceRow | null {
  if (!context) return null
  if (context.workspaceId) {
    return rows.find((row) => row.id === context.workspaceId) ?? null
  }
  const byName = rows.filter(
    (row) => row.name === context.displayName && (!context.branch || !row.branch || row.branch === context.branch)
  )
  return byName.length === 1 ? byName[0] : null
}

/**
 * Maps Orca's host id of a workspace to a plugin host profile: `local` (or none) is this computer,
 * `ssh:<target>` the Orca SSH host `orca-ssh:<target>` (or the Remote Orca Server tunnelled over that
 * target), `runtime:<id>` the Remote Orca Server `orca-env:<id>`. Null for a host with no profile.
 */
export function mapOrcaHostId(
  orcaHostId: string | null,
  hosts: readonly HostProfile[]
): { kind: 'local' } | { kind: 'remote'; host: HostProfile } | null {
  if (!orcaHostId || orcaHostId === 'local') return { kind: 'local' }
  let host: HostProfile | undefined
  if (orcaHostId.startsWith('ssh:')) {
    const target = orcaHostId.slice('ssh:'.length)
    host =
      hosts.find((h) => h.id === `orca-ssh:${target}`) ??
      hosts.find((h) => h.kind === 'orca-env' && h.orcaSshTargetId === target)
  } else if (orcaHostId.startsWith('runtime:')) {
    const environmentId = orcaHostId.slice('runtime:'.length)
    host = hosts.find((h) => h.id === `orca-env:${environmentId}` || h.orcaEnvironmentId === environmentId)
  }
  return host ? { kind: 'remote', host } : null
}

/** Resolves the focused workspace to the folder and host a pane should show. */
export function resolveFollowTarget(
  context: FocusedWorkspaceContext,
  rows: readonly OrcaWorkspaceRow[] | null,
  hosts: readonly HostProfile[]
): WorkspaceFollowTarget | null {
  const key = workspaceKey(context)
  if (!context || !key) return null
  const row = rows ? findFocusedWorkspace(context, rows) : null
  const base = { key, name: row?.name || context.displayName }
  if (!row) {
    return { ...base, kind: 'unknown', path: '', hostId: null, hostName: null, orcaHostId: null }
  }
  const mapped = mapOrcaHostId(row.hostId, hosts)
  if (!mapped) {
    return { ...base, kind: 'unknown', path: row.path, hostId: null, hostName: null, orcaHostId: row.hostId }
  }
  if (mapped.kind === 'local') {
    return { ...base, kind: 'local', path: row.path, hostId: null, hostName: null, orcaHostId: row.hostId }
  }
  return {
    ...base,
    kind: 'remote',
    path: row.path,
    hostId: mapped.host.id,
    hostName: mapped.host.name,
    orcaHostId: row.hostId
  }
}

/** The pane a workspace goes to: local workspaces to the left pane, remote ones to the right. */
export function followPaneFor(target: WorkspaceFollowTarget | null): PaneId | null {
  if (!target) return null
  if (target.kind === 'local') return 'left'
  if (target.kind === 'remote') return 'right'
  return null
}

export function sanitizeFollowFlags(raw: unknown): FollowWorkspaceFlags {
  const value = raw && typeof raw === 'object' ? (raw as Partial<FollowWorkspaceFlags>) : {}
  return {
    left: typeof value.left === 'boolean' ? value.left : DEFAULT_FOLLOW_FLAGS.left,
    right: typeof value.right === 'boolean' ? value.right : DEFAULT_FOLLOW_FLAGS.right
  }
}
