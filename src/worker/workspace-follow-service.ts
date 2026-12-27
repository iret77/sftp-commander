import type { OrcaWorkerApi } from 'orca/worker'
import type { HostProfile, PaneId } from '../shared/types.ts'
import {
  type FocusedWorkspaceContext,
  followPaneFor,
  matchesByFolderOnly,
  type OrcaWorkspaceRow,
  resolveFollowTarget,
  type WorkspaceFollowTarget,
  workspaceKey
} from '../shared/workspace-follow.ts'

export interface WorkspaceFollowDeps {
  host: OrcaWorkerApi['host']
  /** The host profiles as known now; `refresh` asks Orca and ssh_config again. */
  getHosts: (refresh: boolean) => Promise<HostProfile[]>
  /**
   * Looks a workspace up on the paired Orca servers by its plain worktree id. `workspace.list` only
   * covers the desktop's own runtime, so a workspace on a paired server can be missing from it.
   */
  findOnPairedServers?: (workspaceId: string, hosts: readonly HostProfile[]) => Promise<OrcaWorkspaceRow | null>
  /** Takes a change's place in the order of everything that moves a pane. */
  askMove?: () => number
  /** Whether the pane was moved by something asked for after `asked`. */
  movedSince?: (paneId: PaneId, asked: number) => boolean
  /** Tells the panel; `jump` is true only when the focused workspace changed, `asked` is that change's place. */
  post: (payload: { target: WorkspaceFollowTarget | null; jump: boolean; asked?: number }) => void
}

/** Delays between the lookups of a focused workspace Orca has not listed yet. */
const RETRY_DELAYS_MS = [1000, 3000, 8000]

/**
 * Tracks Orca's focused workspace and decides when the panel jumps to it: only when the focused
 * workspace changes. `workspace.changed` also fires when the workspace's terminals change, and Orca
 * replays the current context to a new subscriber; neither moves a pane.
 */
export class WorkspaceFollower {
  private lastKey: string | null | undefined = undefined
  private current: WorkspaceFollowTarget | null = null
  private seq = 0
  /** The change being resolved; `readCurrent` waits for it. */
  private inflight: Promise<void> = Promise.resolve()

  constructor(private readonly deps: WorkspaceFollowDeps) {}

  get target(): WorkspaceFollowTarget | null {
    return this.current
  }

  /** Handles a `workspace.changed` event. */
  async onChanged(context: FocusedWorkspaceContext): Promise<void> {
    const key = workspaceKey(context)
    const baseline = this.lastKey === undefined
    // The same workspace again (its terminals changed, or Orca replays the context) only matters
    // while its place is still unknown: Orca may not have listed it yet.
    if (!baseline && key === this.lastKey && this.current?.kind !== 'unknown') return
    const sameWorkspace = !baseline && key === this.lastKey
    this.lastKey = key
    const seq = ++this.seq
    const asked = this.deps.askMove?.()
    const run = (async () => {
      const target = await this.resolve(context)
      // A newer change arrived while this one was resolved: it decides.
      if (seq !== this.seq) return
      this.current = target
      // Resolving can take long (a host discovery): a pane moved meanwhile stays where it was put.
      const paneId = followPaneFor(target)
      const moved = paneId !== null && asked !== undefined && Boolean(this.deps.movedSince?.(paneId, asked))
      const jump = !baseline && !sameWorkspace && target !== null && !moved
      this.deps.post({ target, jump, ...(jump ? { asked } : {}) })
      this.retryWhileUnknown(context, seq)
    })()
    this.inflight = run
    await run
  }

  /**
   * Right after Orca starts, `workspace.list` may not list the focused workspace yet, so its place
   * stays unknown. Ask again a few times (it only updates the status; no pane moves), until the
   * focus changes or the workspace is found.
   */
  private retryWhileUnknown(context: FocusedWorkspaceContext, seq: number, attempt = 0): void {
    if (this.current?.kind !== 'unknown' || this.current.orcaHostId || attempt >= RETRY_DELAYS_MS.length) return
    setTimeout(() => {
      if (seq !== this.seq) return
      void this.resolve(context).then((target) => {
        if (seq !== this.seq) return
        if (target?.kind !== 'unknown') {
          this.current = target
          this.deps.post({ target, jump: false })
          return
        }
        this.retryWhileUnknown(context, seq, attempt + 1)
      })
    }, RETRY_DELAYS_MS[attempt]).unref?.()
  }

  private async settled(): Promise<WorkspaceFollowTarget | null> {
    let pending: Promise<void>
    do {
      pending = this.inflight
      await pending
    } while (pending !== this.inflight)
    return this.current
  }

  /** The focused workspace as Orca reports it now (the panel asks when it opens). */
  async readCurrent(): Promise<WorkspaceFollowTarget | null> {
    if (this.lastKey !== undefined) return this.settled()
    if (!this.deps.host.has('workspace.readContext')) return null
    const context = await this.deps.host.call('workspace.readContext', {}).catch(() => null)
    // A `workspace.changed` that arrived meanwhile is newer.
    if (this.lastKey !== undefined) return this.settled()
    const target = await this.resolve(context)
    if (this.lastKey !== undefined) return this.settled()
    this.lastKey = workspaceKey(context)
    this.current = target
    this.retryWhileUnknown(context, this.seq)
    return target
  }

  private async resolve(context: FocusedWorkspaceContext): Promise<WorkspaceFollowTarget | null> {
    if (!context) return null
    let rows: OrcaWorkspaceRow[] | null = null
    // `workspace.list` arrived in host API 1.3; an older Orca leaves the workspace's place unknown.
    if (this.deps.host.has('workspace.list')) {
      const list = await this.deps.host.call('workspace.list', {}).catch(() => null)
      rows = list?.workspaces ?? null
    }
    const hosts = await this.deps.getHosts(false).catch(() => [] as HostProfile[])
    let target = resolveFollowTarget(context, rows, hosts)
    if (target?.kind === 'unknown' && target.orcaHostId) {
      // A host added in Orca since the last discovery: look again once.
      const fresh = await this.deps.getHosts(true).catch(() => hosts)
      target = resolveFollowTarget(context, rows, fresh)
    }
    const unlisted = target?.kind === 'unknown' && !target.orcaHostId
    if (context.workspaceId && (unlisted || matchesByFolderOnly(context, rows))) {
      const row = await this.deps.findOnPairedServers?.(context.workspaceId, hosts).catch(() => null)
      if (row) target = resolveFollowTarget(context, [row], hosts)
    }
    return target
  }
}
