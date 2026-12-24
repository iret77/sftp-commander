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
  /** The workspace's project (repository) id; Orca names it since host API 1.7. */
  projectId?: string | null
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
 * The project id and folder in a plain worktree id (`<projectId>::<path>`). Null for any other form,
 * such as the `identity:…` ids `workspace.list` gives worktrees or a folder workspace's id.
 */
export function parseWorktreeId(id: string): { projectId: string; path: string } | null {
  if (id.startsWith('identity:')) return null
  const sep = id.indexOf('::')
  if (sep <= 0) return null
  const path = id.slice(sep + 2)
  return path ? { projectId: id.slice(0, sep), path } : null
}

const shortBranch = (branch: string | null | undefined): string => (branch ?? '').replace(/^refs\/heads\//, '')

/**
 * The `workspace.list` row of the focused workspace:
 * 1. the row with the context's id;
 * 2. for a plain worktree id (`<projectId>::<path>`), the only row with that folder and project. Orca
 *    names a workspace on a paired Orca server this way in the context, while `workspace.list` gives
 *    the same workspace an `identity:…` id. The same folder in another project is another workspace,
 *    often on another host. Older Orca builds name no project: then the folder must be unique;
 * 3. without an id, the only row with the same name (and branch, when both name one).
 */
export function findFocusedWorkspace(
  context: FocusedWorkspaceContext,
  rows: readonly OrcaWorkspaceRow[]
): OrcaWorkspaceRow | null {
  if (!context) return null
  if (context.workspaceId) {
    const byId = rows.find((row) => row.id === context.workspaceId)
    if (byId) return byId
    const parsed = parseWorktreeId(context.workspaceId)
    if (!parsed) return null
    const byPath = rows.filter((row) => row.path === parsed.path)
    const byProject = byPath.filter((row) => row.projectId === parsed.projectId)
    if (byProject.length) return byProject.length === 1 ? byProject[0] : null
    return byPath.length === 1 && !byPath[0].projectId ? byPath[0] : null
  }
  const branch = shortBranch(context.branch)
  const byName = rows.filter(
    (row) => row.name === context.displayName && (!branch || !row.branch || shortBranch(row.branch) === branch)
  )
  return byName.length === 1 ? byName[0] : null
}

/**
 * Whether the row `findFocusedWorkspace` picks rests on the folder alone, because Orca names no project
 * for it: the workspace may as well be the one in the same folder on a paired server.
 */
export function matchesByFolderOnly(context: FocusedWorkspaceContext, rows: readonly OrcaWorkspaceRow[] | null): boolean {
  const row = context?.workspaceId && rows ? findFocusedWorkspace(context, rows) : null
  return row !== null && row.id !== context?.workspaceId && !row.projectId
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
