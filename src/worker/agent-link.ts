import type { WorkspaceFollowTarget } from '../shared/workspace-follow.ts'
import { PaneNavigationError } from './pane-navigation.ts'

/** Longer files are not requests an agent wrote for this. */
const MAX_LINK_BYTES = 64 * 1024

/**
 * Turns the text of a `.sftpcmd` file into a `panes.navigate` request:
 * `{"version": 1, "right": {"path": "/srv/app", "select": ["a.log"]}}`. A pane without `host` means
 * the host the file is on, which is the focused workspace's: the user just clicked the link there.
 * It can only navigate and mark; `panes.navigate` refuses every other field. Prototype for #43.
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
    throw new PaneNavigationError('invalid_input', 'expected an object { version, left?, right? }')
  }
  const { version, ...request } = raw as Record<string, unknown>
  if (version !== 1) throw new PaneNavigationError('invalid_input', 'unsupported version; expected 1')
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
