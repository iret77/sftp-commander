import { createHash } from 'node:crypto'
import { t } from '../shared/i18n/index.ts'
import type { WorkspaceFollowTarget } from '../shared/workspace-follow.ts'
import { PaneNavigationError } from './pane-navigation.ts'

/** Longer files are not requests an agent wrote for this. */
const MAX_LINK_BYTES = 64 * 1024

/**
 * Turns the text of a `.sftpcmd` file into a `panes.navigate` request:
 * `{"version": 1, "id": "1", "right": {"path": "/srv/app", "select": ["a.log"]}}`. A pane without `host` means
 * the host the file is on, which is the focused workspace's: the user just clicked the link there.
 * `id` only makes the text of each link new (see `rememberLink`).
 * It can only navigate and mark; `panes.navigate` refuses every other field.
 */
export function parseAgentLink(text: string, focused: WorkspaceFollowTarget | null): Record<string, unknown> {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_LINK_BYTES) {
    throw new PaneNavigationError('invalid_input', 'the file is too long for an SFTP Commander link')
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new PaneNavigationError('invalid_input', 'the file is not valid JSON')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PaneNavigationError('invalid_input', 'expected an object { version, id?, left?, right? }')
  }
  const { version, id, ...request } = raw as Record<string, unknown>
  if (version !== 1) throw new PaneNavigationError('invalid_input', 'unsupported version; expected 1')
  if (id !== undefined && typeof id !== 'string') throw new PaneNavigationError('invalid_input', 'id must be a string')
  for (const pane of ['left', 'right'] as const) {
    const target = request[pane]
    if (!target || typeof target !== 'object' || Array.isArray(target)) continue
    if ((target as { host?: unknown }).host !== undefined) continue
    if (focused?.kind !== 'local' && focused?.kind !== 'remote') {
      throw new PaneNavigationError('unknown_host', 'cannot tell which host the file is on', { pane })
    }
    request[pane] = { ...target, host: focused.kind === 'local' ? 'local' : focused.hostId }
  }
  return request
}

/** Identifies a link's content without storing it. */
export function linkHash(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

const REMEMBERED_LINKS = 200

/**
 * The links already shown, with `hash` as the newest. Orca loads the view of a link's tab anew on each
 * tab or workspace switch and on start, and nothing tells that apart from a click. So each text opens
 * by itself once; after that only the view's button opens it again.
 */
export function rememberLink(raw: unknown, hash: string): string[] {
  const known = Array.isArray(raw) ? raw.filter((h): h is string => typeof h === 'string' && h !== hash) : []
  return [...known, hash].slice(-REMEMBERED_LINKS)
}

/**
 * Whether a view loaded because Orca started or the user returned to its workspace, rather than by a
 * click: Orca then loads the views of the open tabs again, and an agent may have rewritten the file
 * meanwhile. Such a text waits for the view's button.
 */
export function loadedWithoutClick(now: number, workerStartedAt: number, focusChangedAt: number): boolean {
  return now - workerStartedAt < 10_000 || now - focusChangedAt < 5_000
}

/** Why a link was refused, in the user's language. Mistakes in the file itself keep the detail for its author. */
export function linkErrorText(err: unknown): string {
  if (!(err instanceof PaneNavigationError)) return err instanceof Error ? err.message : String(err)
  const { host = t('link.localHost'), path = '', names, cause = '' } = err.details
  switch (err.reason) {
    case 'unknown_host':
      return err.details.host ? t('link.error.unknownHost', { host }) : t('link.error.whichHost')
    case 'needs_ssh_binding':
      return t('link.error.needsBinding', { host })
    case 'connect_failed':
      return t('link.error.connect', { host, detail: cause })
    case 'not_found':
      return names ? t('link.error.missingEntries', { path, names: names.join(', ') }) : t('link.error.noFolder', { host, path })
    case 'not_a_directory':
      return t('link.error.notAFolder', { host, path })
    case 'superseded':
      return t('link.error.superseded')
    case 'access_denied':
      return t('link.error.denied', { host, path })
    default:
      return t('link.error.invalid', { detail: err.message })
  }
}
