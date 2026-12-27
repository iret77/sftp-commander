import type { MutableRef } from 'preact/hooks'
import { useCallback, useEffect, useRef, useState } from 'preact/hooks'
import '../protocol.ts'
import type { HostProfile, HostSftpState, PaneId } from '../shared/types.ts'
import {
  followPaneFor,
  type FollowWorkspaceFlags,
  sanitizeFollowFlags,
  type WorkspaceFollowTarget
} from '../shared/workspace-follow.ts'
import {
  type FollowJumpDeps,
  goToWorkspace,
  type PaneNavTokens,
  runFollowJump,
  type WorkspaceMoveDeps
} from './follow-navigation.ts'
import type { PaneState } from './pane-state.ts'

export interface WorkspaceFollowDeps {
  getPane: (paneId: PaneId) => PaneState
  patchPane: (paneId: PaneId, updater: (prev: PaneState) => PaneState) => PaneState
  loadPaneDirectory: FollowJumpDeps['loadPaneDirectory']
  /** Connects to the host without navigating any pane; true once it is connected. */
  connectHost: (hostId: string) => Promise<boolean>
  /** Per-pane navigation tokens shared with every other navigation in the panel. */
  navTokens: PaneNavTokens
  /** `asked`: the jump's place in the worker's order of moves (`session.paneMoved`). */
  claimPane: (paneId: PaneId, asked?: number) => void
  notify: (text: string, isError?: boolean) => void
  hostsRef: MutableRef<HostProfile[]>
  hostStatesRef: MutableRef<Record<string, HostSftpState>>
  localHomeRef: MutableRef<string>
  /** Persists the pane's new endpoint (`session.savePane`, with the panel's navigation revision). */
  saveEndpoint: FollowJumpDeps['saveEndpoint']
}

/**
 * Follow workspace: when Orca's focused workspace changes, the left pane shows a local workspace's
 * folder and the right pane a remote workspace's host and folder, each only while its "Follow
 * workspace" setting is on. Only a change of the focused workspace moves a pane (the worker decides);
 * the jump itself is `runFollowJump`.
 */
export function useWorkspaceFollow(deps: WorkspaceFollowDeps) {
  const [target, setTarget] = useState<WorkspaceFollowTarget | null>(null)
  /** Null until the saved settings are here: nothing may act on, show or save the defaults before. */
  const [follow, setFollowState] = useState<FollowWorkspaceFlags | null>(null)
  const followRef = useRef(follow)
  const depsRef = useRef(deps)
  depsRef.current = deps
  const jumpSeq = useRef(0)
  const loading = useRef<Promise<boolean> | null>(null)
  /** Resolves once the saved settings are here; false when they could not be loaded (the next call tries again). */
  const loadFlags = useCallback((): Promise<boolean> => {
    loading.current ??= orca.plugin.request('workspace.follow.flags').then(
      (raw) => {
        followRef.current = sanitizeFollowFlags(raw)
        setFollowState(followRef.current)
        return true
      },
      () => {
        loading.current = null
        return false
      }
    )
    return loading.current
  }, [])

  const targetRef = useRef<WorkspaceFollowTarget | null>(null)
  targetRef.current = target

  const moveDeps = useCallback((): WorkspaceMoveDeps => {
    const d = depsRef.current
    return {
      navTokens: d.navTokens,
      claimPane: (paneId) => d.claimPane(paneId),
      getPane: d.getPane,
      patchPane: d.patchPane,
      loadPaneDirectory: d.loadPaneDirectory,
      connectHost: d.connectHost,
      isConnected: (hostId) => d.hostStatesRef.current[hostId]?.state === 'connected',
      remoteHome: (hostId) => d.hostStatesRef.current[hostId]?.remoteHome || '.',
      hosts: () => d.hostsRef.current,
      localHome: () => d.localHomeRef.current,
      saveEndpoint: d.saveEndpoint,
      notify: (text) => d.notify(text)
    }
  }, [])

  const jumpTo = useCallback(
    async (next: WorkspaceFollowTarget, asked?: number) => {
      const seq = ++jumpSeq.current
      const deps = moveDeps()
      const paneId = followPaneFor(next)
      const token = paneId && deps.navTokens[paneId]
      if (!(await loadFlags())) return
      // The pane was moved while the settings loaded: that is newer than this jump.
      if (paneId && deps.navTokens[paneId] !== token) return
      await runFollowJump(next, seq, {
        ...deps,
        claimPane: (id) => depsRef.current.claimPane(id, asked),
        follow: () => followRef.current ?? { left: false, right: false },
        isLatestJump: (s) => s === jumpSeq.current
      })
    },
    [loadFlags, moveDeps]
  )

  /** The "Go to workspace" button of `paneId`: that pane moves to the focused workspace now. */
  const goTo = useCallback(
    (paneId: PaneId) => goToWorkspace(targetRef.current, paneId, moveDeps()),
    [moveDeps]
  )

  useEffect(() => {
    void loadFlags()
    const sub = orca.plugin.on('workspace.follow', (event) => {
      setTarget(event.target)
      if (event.jump && event.target) void jumpTo(event.target, event.asked)
    })
    void orca.plugin
      .request('workspace.follow.current')
      .then((res) => {
        setTarget((prev) => prev ?? res.target)
      })
      .catch(() => undefined)
    return () => sub.dispose()
  }, [jumpTo, loadFlags])

  const setFollow = useCallback((paneId: PaneId, on: boolean) => {
    if (!followRef.current) return
    const next = { ...followRef.current, [paneId]: on }
    followRef.current = next
    setFollowState(next)
    void orca.plugin.request('session.save', { followWorkspace: next }).catch(() => undefined)
  }, [])

  return { target, follow, setFollow, goTo }
}
