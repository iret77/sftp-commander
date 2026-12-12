import type { MutableRef } from 'preact/hooks'
import { useCallback, useEffect, useRef, useState } from 'preact/hooks'
import '../protocol.ts'
import { t } from '../shared/i18n/index.ts'
import type { HostProfile, HostSftpState, PaneEndpoint, PaneId } from '../shared/types.ts'
import {
  DEFAULT_FOLLOW_FLAGS,
  type FollowWorkspaceFlags,
  sanitizeFollowFlags,
  type WorkspaceFollowTarget
} from '../shared/workspace-follow.ts'
import { type PaneState, sameEndpoint, switchPaneEndpoint } from './pane-state.ts'

export interface WorkspaceFollowDeps {
  getPane: (paneId: PaneId) => PaneState
  patchPane: (paneId: PaneId, updater: (prev: PaneState) => PaneState) => PaneState
  loadPaneDirectory: (
    paneId: PaneId,
    endpoint: PaneEndpoint,
    targetPath?: string,
    opts?: { quiet?: boolean }
  ) => Promise<'ok' | 'failed' | 'stale'>
  connectHostById: (
    hostId: string,
    opts?: { attachToPane?: PaneId; overrideRemotePath?: string; silent?: boolean }
  ) => Promise<void>
  notify: (text: string, isError?: boolean) => void
  hostsRef: MutableRef<HostProfile[]>
  hostStatesRef: MutableRef<Record<string, HostSftpState>>
  localHomeRef: MutableRef<string>
}

function saveEndpoint(paneId: PaneId, endpoint: PaneEndpoint | null): void {
  const patch =
    paneId === 'left'
      ? { leftEndpoint: endpoint ?? { kind: 'local' as const } }
      : { rightEndpoint: endpoint, ...(endpoint?.kind === 'remote' ? { lastHostId: endpoint.hostId } : {}) }
  void orca.plugin.request('session.save', patch).catch(() => undefined)
}

/**
 * Follow workspace: when Orca's focused workspace changes, the left pane shows a local workspace's
 * folder and the right pane a remote workspace's host and folder, each only while its "Follow
 * workspace" checkbox is on. Only a change of the focused workspace moves a pane (the worker decides);
 * an unknown or unreachable host leaves the pane where it is and shows a short notice.
 */
export function useWorkspaceFollow(deps: WorkspaceFollowDeps) {
  const [target, setTarget] = useState<WorkspaceFollowTarget | null>(null)
  const [follow, setFollowState] = useState<FollowWorkspaceFlags>(DEFAULT_FOLLOW_FLAGS)
  const followRef = useRef(follow)
  const depsRef = useRef(deps)
  depsRef.current = deps
  const jumpSeq = useRef(0)

  const jumpTo = useCallback(async (next: WorkspaceFollowTarget) => {
    const d = depsRef.current
    const seq = ++jumpSeq.current
    if (next.kind === 'unknown') {
      // Nothing to show when Orca names no host and no folder (an older Orca without workspace.list).
      if (next.orcaHostId) d.notify(t('app.follow.unknownHost', { workspace: next.name }))
      return
    }
    if (next.kind === 'local') {
      if (!followRef.current.left || !next.path) return
      const ep: PaneEndpoint = { kind: 'local' }
      if (!sameEndpoint(d.getPane('left').endpoint, ep)) {
        d.patchPane('left', (prev) => switchPaneEndpoint(prev, ep, d.localHomeRef.current))
        saveEndpoint('left', ep)
      }
      const result = await d.loadPaneDirectory('left', ep, next.path, { quiet: true })
      if (result === 'failed' && seq === jumpSeq.current) {
        d.notify(t('app.follow.folderMissing', { workspace: next.name }))
      }
      return
    }

    if (!followRef.current.right || !next.hostId) return
    const hostId = next.hostId
    const profile = d.hostsRef.current.find((h) => h.id === hostId)
    if (!profile) {
      d.notify(t('app.follow.unknownHost', { workspace: next.name }))
      return
    }
    if (profile.needsSshBinding) {
      d.notify(t('app.follow.needsBinding', { workspace: next.name, host: profile.name }))
      return
    }
    const ep: PaneEndpoint = { kind: 'remote', hostId }
    const isConnected = () => d.hostStatesRef.current[hostId]?.state === 'connected'
    if (isConnected()) {
      if (!sameEndpoint(d.getPane('right').endpoint, ep)) {
        const home = d.hostStatesRef.current[hostId]?.remoteHome || '.'
        d.patchPane('right', (prev) => switchPaneEndpoint(prev, ep, home))
        saveEndpoint('right', ep)
      }
      const result = await d.loadPaneDirectory('right', ep, next.path, { quiet: true })
      if (result === 'failed' && seq === jumpSeq.current) {
        d.notify(t('app.follow.folderMissing', { workspace: next.name }))
      }
      return
    }

    // Not connected yet: connect quietly; when that fails, the pane goes back to what it showed.
    const before = d.getPane('right')
    await d.connectHostById(hostId, { attachToPane: 'right', overrideRemotePath: next.path, silent: true })
    if (seq !== jumpSeq.current) return
    if (isConnected()) return
    // Put back what the pane showed, unless it showed that host already or moved on meanwhile.
    if (!sameEndpoint(before.endpoint, ep) && sameEndpoint(d.getPane('right').endpoint, ep)) {
      d.patchPane('right', () => ({ ...before, loading: false }))
      saveEndpoint('right', before.endpoint)
    }
    d.notify(t('app.follow.unreachable', { workspace: next.name, host: profile.name }))
  }, [])

  useEffect(() => {
    const sub = orca.plugin.on('workspace.follow', (event) => {
      setTarget(event.target)
      if (event.jump && event.target) void jumpTo(event.target)
    })
    void orca.plugin
      .request('workspace.follow.current')
      .then((res) => {
        setTarget((prev) => prev ?? res.target)
        const flags = sanitizeFollowFlags(res.follow)
        followRef.current = flags
        setFollowState(flags)
      })
      .catch(() => undefined)
    return () => sub.dispose()
  }, [jumpTo])

  const setFollow = useCallback((paneId: PaneId, on: boolean) => {
    const next = { ...followRef.current, [paneId]: on }
    followRef.current = next
    setFollowState(next)
    void orca.plugin.request('session.save', { followWorkspace: next }).catch(() => undefined)
  }, [])

  return { target, follow, setFollow }
}
