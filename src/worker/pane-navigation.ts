import { constants } from 'node:fs'
import { access, lstat, realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { endpointHost, paneEndpoint, PANE_IDS } from '../shared/pane-session.ts'
import type {
  HostProfile,
  PaneEndpoint,
  PaneId,
  PersistedSessionState,
  ResolvedPaneTarget
} from '../shared/types.ts'
import type { RemoteTransport } from './transport-types.ts'

/**
 * Why `panes.navigate` refused. The messages are for agents and stay in English; `reason` is the
 * stable part to branch on.
 */
export type PaneNavigationErrorReason =
  | 'invalid_input'
  | 'invalid_path'
  | 'no_endpoint'
  | 'unknown_host'
  | 'needs_ssh_binding'
  | 'connect_failed'
  | 'not_found'
  | 'not_a_directory'
  | 'access_denied'
  | 'superseded'

export class PaneNavigationError extends Error {
  /** Orca's host error code, so a panel's `plugin.request` gets it as `invalid_params`. */
  readonly code = 'invalid_params'
  constructor(
    readonly reason: PaneNavigationErrorReason,
    message: string,
    readonly details: {
      pane?: PaneId
      knownHostIds?: string[]
      /** What the message is about, for a translated message (see linkErrorText). */
      host?: string
      path?: string
      names?: string[]
      cause?: string
    } = {}
  ) {
    super(details.pane ? `${details.pane} pane: ${message}` : message)
    this.name = 'PaneNavigationError'
  }
}

export interface PaneNavigationDeps {
  session: () => Promise<PersistedSessionState>
  /** Every host profile the plugin knows now (`refresh`: ask Orca and ssh_config again). */
  hosts: (refresh: boolean) => Promise<HostProfile[]>
  /** An open SFTP session to the host, connecting on demand. */
  connect: (hostId: string) => Promise<RemoteTransport>
}

export interface ValidatedNavigation {
  targets: Partial<Record<PaneId, ResolvedPaneTarget>>
  /** The profiles of the remote hosts the targets are on. */
  profiles: Map<string, HostProfile>
  openPanel: boolean
}

// C0 controls and DEL: never part of a folder an agent means, and they break the panel's display.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

const ALLOWED_KEYS = new Set(['left', 'right', 'openPanel'])
const TARGET_KEYS = new Set(['host', 'path', 'select'])
const MAX_SELECT = 200

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' || typeof code === 'number' ? String(code) : undefined
}

type ParsedTarget = { host?: string; path: string; select?: string[] }

function parseSelect(paneId: PaneId, raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined
  const valid =
    Array.isArray(raw) &&
    raw.length <= MAX_SELECT &&
    raw.every(
      (n) => typeof n === 'string' && n !== '' && n !== '.' && n !== '..' && !n.includes('/') && !CONTROL_CHARS.test(n)
    )
  if (!valid) {
    throw new PaneNavigationError('invalid_input', `select must list at most ${MAX_SELECT} entry names of the folder`, {
      pane: paneId
    })
  }
  return [...new Set(raw as string[])]
}

/** Every name must be in the folder: a mark that is silently missing would mislead the user. */
async function requireEntries(
  paneId: PaneId,
  folder: string,
  names: string[] | undefined,
  exists: (path: string) => Promise<unknown>
): Promise<void> {
  if (!names?.length) return
  const base = folder.endsWith('/') ? folder : `${folder}/`
  const found = await Promise.all(names.map((name) => exists(base + name).then(() => true, () => false)))
  const missing = names.filter((_, i) => !found[i])
  if (missing.length) {
    throw new PaneNavigationError('not_found', `not in ${folder}: ${missing.join(', ')}`, {
      pane: paneId,
      path: folder,
      names: missing
    })
  }
}

function parseTarget(paneId: PaneId, raw: unknown): ParsedTarget {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PaneNavigationError('invalid_input', 'expected an object { host?, path }', { pane: paneId })
  }
  const value = raw as Record<string, unknown>
  for (const key of Object.keys(value)) {
    if (!TARGET_KEYS.has(key)) {
      throw new PaneNavigationError('invalid_input', `unknown field "${key}"`, { pane: paneId })
    }
  }
  if (value.host !== undefined && (typeof value.host !== 'string' || !value.host)) {
    throw new PaneNavigationError('invalid_input', 'host must be "local" or a host id', { pane: paneId })
  }
  if (typeof value.path !== 'string' || !value.path.trim()) {
    throw new PaneNavigationError('invalid_path', 'path must be a non-empty string', { pane: paneId })
  }
  if (CONTROL_CHARS.test(value.path)) {
    throw new PaneNavigationError('invalid_path', 'path contains control characters', { pane: paneId })
  }
  return { host: value.host as string | undefined, path: value.path, select: parseSelect(paneId, value.select) }
}

/** Checks the request's shape; nothing is looked up yet. */
export function parseNavigateInput(raw: unknown): {
  left?: ParsedTarget
  right?: ParsedTarget
  openPanel: boolean
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PaneNavigationError('invalid_input', 'expected an object { left?, right?, openPanel? }')
  }
  const value = raw as Record<string, unknown>
  for (const key of Object.keys(value)) {
    if (!ALLOWED_KEYS.has(key)) throw new PaneNavigationError('invalid_input', `unknown field "${key}"`)
  }
  if (value.openPanel !== undefined && typeof value.openPanel !== 'boolean') {
    throw new PaneNavigationError('invalid_input', 'openPanel must be a boolean')
  }
  if (value.left === undefined && value.right === undefined) {
    throw new PaneNavigationError('invalid_input', 'give at least one of left and right')
  }
  return {
    left: value.left === undefined ? undefined : parseTarget('left', value.left),
    right: value.right === undefined ? undefined : parseTarget('right', value.right),
    openPanel: value.openPanel === true
  }
}

async function resolveLocalFolder(paneId: PaneId, path: string): Promise<string> {
  if (!isAbsolute(path)) {
    throw new PaneNavigationError('invalid_path', `a local path must be absolute: ${path}`, { pane: paneId, path })
  }
  let canonical: string
  try {
    canonical = await realpath(path)
  } catch (err) {
    const code = errorCode(err)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new PaneNavigationError('not_found', `no such folder: ${path}`, { pane: paneId, path })
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new PaneNavigationError('access_denied', `cannot open ${path}: ${errorText(err)}`, { pane: paneId, path })
    }
    throw new PaneNavigationError('invalid_path', `cannot resolve ${path}: ${errorText(err)}`, { pane: paneId, path })
  }
  const st = await stat(canonical).catch((err: unknown) => {
    throw new PaneNavigationError('not_found', `cannot read ${canonical}: ${errorText(err)}`, { pane: paneId, path: canonical })
  })
  if (!st.isDirectory()) {
    throw new PaneNavigationError('not_a_directory', `not a folder: ${canonical}`, { pane: paneId, path: canonical })
  }
  try {
    await access(canonical, constants.R_OK | constants.X_OK)
  } catch (err) {
    throw new PaneNavigationError('access_denied', `cannot list ${canonical}: ${errorText(err)}`, { pane: paneId, path: canonical })
  }
  return canonical
}

async function resolveRemoteFolder(paneId: PaneId, transport: RemoteTransport, path: string): Promise<string> {
  let canonical: string
  try {
    canonical = await transport.realpath(path)
  } catch (err) {
    throw new PaneNavigationError('not_found', `no such folder on ${transport.hostName}: ${path} (${errorText(err)})`, {
      pane: paneId,
      host: transport.hostName,
      path
    })
  }
  let st: Awaited<ReturnType<RemoteTransport['stat']>>
  try {
    st = await transport.stat(canonical)
  } catch (err) {
    throw new PaneNavigationError('not_found', `no such folder on ${transport.hostName}: ${canonical} (${errorText(err)})`, {
      pane: paneId,
      host: transport.hostName,
      path: canonical
    })
  }
  if (!st.isDirectory) {
    throw new PaneNavigationError('not_a_directory', `not a folder on ${transport.hostName}: ${canonical}`, {
      pane: paneId,
      host: transport.hostName,
      path: canonical
    })
  }
  try {
    await transport.checkListable(canonical)
  } catch (err) {
    throw new PaneNavigationError('access_denied', `cannot list ${canonical} on ${transport.hostName}: ${errorText(err)}`, {
      pane: paneId,
      host: transport.hostName,
      path: canonical
    })
  }
  return canonical
}

/**
 * Validates a `panes.navigate` request completely (both panes, when both are given) and changes
 * nothing: the hosts are matched by their exact id, remote hosts connected on demand, and every
 * folder must exist and be a folder; it resolves to its canonical path. Throws a
 * `PaneNavigationError` on the first problem. There is no fallback to a home folder.
 */
export async function validateNavigation(raw: unknown, deps: PaneNavigationDeps): Promise<ValidatedNavigation> {
  const input = parseNavigateInput(raw)
  const session = await deps.session()
  const known: { hosts: HostProfile[] | null } = { hosts: null }
  const findHost = async (hostId: string): Promise<HostProfile | undefined> => {
    known.hosts ??= await deps.hosts(false)
    let found = known.hosts.find((h) => h.id === hostId)
    if (!found) {
      // The list may be older than a host just added in Orca: ask once more before refusing.
      known.hosts = await deps.hosts(true)
      found = known.hosts.find((h) => h.id === hostId)
    }
    return found
  }

  const targets: Partial<Record<PaneId, ResolvedPaneTarget>> = {}
  const profiles = new Map<string, HostProfile>()
  for (const paneId of PANE_IDS) {
    const target = input[paneId]
    if (!target) continue
    let endpoint: PaneEndpoint
    if (target.host === undefined) {
      const current = paneEndpoint(session, paneId)
      if (!current) {
        throw new PaneNavigationError('no_endpoint', 'the pane shows no host yet; give host ("local" or a host id)', {
          pane: paneId
        })
      }
      endpoint = current
    } else if (target.host === 'local') {
      endpoint = { kind: 'local' }
    } else {
      endpoint = { kind: 'remote', hostId: target.host }
    }

    let path: string
    if (endpoint.kind === 'local') {
      path = await resolveLocalFolder(paneId, target.path)
      await requireEntries(paneId, path, target.select, (p) => lstat(p))
    } else {
      const profile = await findHost(endpoint.hostId)
      if (!profile) {
        const knownHostIds = (known.hosts ?? []).map((h) => h.id)
        throw new PaneNavigationError(
          'unknown_host',
          `unknown host id "${endpoint.hostId}"; known host ids: ${knownHostIds.length ? knownHostIds.join(', ') : '(none)'}`,
          { pane: paneId, knownHostIds, host: endpoint.hostId }
        )
      }
      if (profile.needsSshBinding) {
        throw new PaneNavigationError(
          'needs_ssh_binding',
          `host "${profile.name}" (${profile.id}) needs SSH details first; set them up in SFTP Commander`,
          { pane: paneId, host: profile.name }
        )
      }
      let transport: RemoteTransport
      try {
        transport = await deps.connect(profile.id)
      } catch (err) {
        throw new PaneNavigationError('connect_failed', `cannot connect to "${profile.name}": ${errorText(err)}`, {
          pane: paneId,
          host: profile.name,
          cause: errorText(err)
        })
      }
      path = await resolveRemoteFolder(paneId, transport, target.path)
      await requireEntries(paneId, path, target.select, (p) => transport.stat(p))
      profiles.set(profile.id, profile)
    }
    targets[paneId] = { host: endpointHost(endpoint), endpoint, path, ...(target.select ? { select: target.select } : {}) }
  }
  return { targets, profiles, openPanel: input.openPanel }
}
