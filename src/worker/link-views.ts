import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { linkHash } from './agent-link.ts'

const STORAGE_KEY = 'sftp.linkWorkspaces.v1'
const REMEMBERED_WORKSPACES = 1000
/** A view reports this often that it is still there (src/editor/main.ts sends it). */
const ALIVE_MS = 5_000
/** A view that comes back this soon after another one went may follow a reload of Orca's window. */
const RELOAD_MS = 10_000

interface LinkView {
  id: string
  workspace: string
  seenAt: number
  /** The user went to another workspace while the view was in front; Orca keeps such a view. */
  left: boolean
}

/**
 * Tells the views of `.sftpcmd` tabs that Orca loads because the user opened a link from those it
 * loads by itself. Orca restores the tab in front of a workspace once per window, when the workspace
 * is first shown after a start (or a reload of the window); from then on it keeps the view until the
 * user changes tabs. So in a workspace that had a link before this window, no view opens its link by
 * itself until the user opened one there: with the button, or by a click while the view is open.
 */
export class LinkViews {
  private readonly views = new Map<string, LinkView>()
  /** Workspace -> the window in which the user opened a link there last; '' while that is open. */
  private known: Promise<Map<string, string>> | null = null

  constructor(
    private readonly storage: Pick<OrcaWorkerApi['storage'], 'get' | 'set'>,
    private readonly now: () => number = Date.now
  ) {}

  private load(): Promise<Map<string, string>> {
    this.known ??= this.storage
      .get(STORAGE_KEY)
      .then((raw) => {
        const pairs = Array.isArray(raw) ? raw : []
        return new Map(
          pairs.filter(
            (p): p is [string, string] => Array.isArray(p) && typeof p[0] === 'string' && typeof p[1] === 'string'
          )
        )
      })
    // Not remembered when it fails: guessing "no link so far" would let a restored view navigate.
    this.known.catch(() => (this.known = null))
    return this.known
  }

  private async remember(workspace: string, window: string): Promise<void> {
    const known = await this.load()
    if (known.get(workspace) === window) return
    known.delete(workspace)
    known.set(workspace, window)
    while (known.size > REMEMBERED_WORKSPACES) known.delete(known.keys().next().value!)
    await this.storage.set(STORAGE_KEY, [...known] as unknown as JsonValue)
  }

  /** A view loaded in `workspaceKey` of `window` (null: unknown). True when the user opened it. */
  async loaded(id: string, workspaceKey: string | null, window: string | null): Promise<boolean> {
    if (!workspaceKey || !window) return false
    const workspace = linkHash(workspaceKey)
    const before = [...this.views.values()].filter((v) => v.workspace === workspace && v.id !== id)
    const reloaded = before.some((v) => v.left || this.now() - v.seenAt < RELOAD_MS)
    for (const view of before) this.views.delete(view.id)
    this.views.set(id, { id, workspace, seenAt: this.now(), left: false })
    const last = (await this.load()).get(workspace)
    const opened = last === undefined || (last === window && !reloaded)
    await this.remember(workspace, opened ? window : '')
    return opened
  }

  /** The user opened a link in the view: with its button, or by a click while it was open. */
  async opened(id: string, workspaceKey: string | null, window: string | null): Promise<void> {
    const workspace = this.views.get(id)?.workspace ?? (workspaceKey ? linkHash(workspaceKey) : null)
    if (workspace && window) await this.remember(workspace, window)
  }

  alive(id: string, workspaceKey: string | null): void {
    const view = this.views.get(id)
    if (!view) return
    view.seenAt = this.now()
    if (workspaceKey && linkHash(workspaceKey) === view.workspace) view.left = false
  }

  /** The focused workspace changed to `workspaceKey`. */
  focusChanged(workspaceKey: string | null): void {
    const focused = workspaceKey ? linkHash(workspaceKey) : null
    for (const view of this.views.values()) {
      if (view.workspace !== focused && this.now() - view.seenAt < ALIVE_MS) view.left = true
    }
  }
}
