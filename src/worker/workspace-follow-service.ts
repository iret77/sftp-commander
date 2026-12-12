import type { OrcaWorkerApi } from 'orca/worker'
import type { HostProfile } from '../shared/types.ts'
import {
  type FocusedWorkspaceContext,
  type OrcaWorkspaceRow,
  resolveFollowTarget,
  type WorkspaceFollowTarget,
  workspaceKey
} from '../shared/workspace-follow.ts'

export interface WorkspaceFollowDeps {
  host: OrcaWorkerApi['host']
  /** The host profiles as known now; `refresh` asks Orca and ssh_config again. */
  getHosts: (refresh: boolean) => Promise<HostProfile[]>
  /** Tells the panel; `jump` is true only when the focused workspace changed. */
  post: (payload: { target: WorkspaceFollowTarget | null; jump: boolean }) => void
}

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
    if (!baseline && key === this.lastKey) return
    this.lastKey = key
    const seq = ++this.seq
    const run = (async () => {
      const target = await this.resolve(context)
      // A newer change arrived while this one was resolved: it decides.
      if (seq !== this.seq) return
      this.current = target
      this.deps.post({ target, jump: !baseline && target !== null })
    })()
    this.inflight = run
    await run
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
    return target
  }
}
