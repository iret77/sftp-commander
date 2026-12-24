import { render } from 'preact'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import '../protocol.ts'
import { formatBytes, formatTimestamp, formatModeOctal, posixBasename, posixDirname, posixJoin } from '../shared/file-utils.ts'
import { deduplicateHostsForDisplay } from '../shared/host-display.ts'
import { getLocale, setLocale, t } from '../shared/i18n/index.ts'
import type {
  ArchiveFormat,
  ArchiveJobState,
  BookmarkEntry,
  ConflictDiffResult,
  ConnectionStatus,
  EditorFilePayload,
  ExtractMode,
  FileEntry,
  HostConnectionState,
  HostProfile,
  HostSftpState,
  ImagePreviewPayload,
  LayoutMode,
  PaneEndpoint,
  PaneId,
  PluginUserSettings,
  SaveHostInput,
  SearchResultEntry,
  TransferConflict,
  TransferDirection,
  TransferPriority,
  TransferSnapshot
} from '../shared/types.ts'
import { BookmarksMenu, type SyncPairSummary } from './components/BookmarksMenu.tsx'
import { ConnectionsManager } from './components/ConnectionsManager.tsx'
import { ContextMenu, type ContextMenuState } from './components/ContextMenu.tsx'
import { AgentHandoffDialog, type AgentHandoffTarget } from './components/AgentHandoffDialog.tsx'
import { FilePane } from './components/FilePane.tsx'
import { Icon } from './components/Icons.tsx'
import { ImagePreview } from './components/ImagePreview.tsx'
import { type ActiveTailSession, LogTailViewer } from './components/LogTailViewer.tsx'
import {
  CompressConflictModal,
  CompressModal,
  ConfirmDeleteModal,
  ConflictModal,
  ExtractConflictModal,
  HostModal,
  type ModalState,
  PromptModal
} from './components/Modals.tsx'
import { QuickEditor } from './components/QuickEditor.tsx'
import { QuickHubPopover } from './components/QuickHubPopover.tsx'
import {
  type TransferBulkAction,
  TransferPanel,
  type TransferRowAction
} from './components/TransferPanel.tsx'
import { TransferStrip } from './components/TransferStrip.tsx'
import { type PanelUpload, PanelUploadQueue, type RetryConflictCheck } from './panel-uploads.ts'
import { errorIds, mergeTransferRows, stripSummary, type TransferFilter, type TransferRow } from './transfer-view.ts'
import { canSyncFolders, openSyncDialog, SyncDialogHost, SyncFolderButton, syncEndpointOf } from './components/SyncDialog.tsx'
import { AgentLinkHint, AgentLinkSetupDialog, type GuideAction } from './components/AgentLinkSetup.tsx'
import { FollowStatusLine, PaneWorkspaceBar, WorkspaceButton, workspaceForPane } from './components/WorkspaceFollow.tsx'
import {
  beginPaneNavigation,
  connectListingPath,
  createPaneNavTokens,
  isCurrentNavigation
} from './follow-navigation.ts'
import { useWorkspaceFollow } from './use-workspace-follow.ts'
import { type AgentNavigationEvent, markEntries, type NavRevisionState, runAgentNavigation } from './agent-navigation.ts'
import { panePathFor } from '../shared/pane-session.ts'
import { bookmarksOfHost } from '../shared/bookmarks.ts'
import { openTerminalHere } from './terminal-agent-actions.ts'
import { copyText } from './clipboard.ts'
import {
  commitPaneListing as commitListing,
  loadPaneDirectory as loadListing,
  type PaneListingDeps,
  refreshPane as refreshListing,
  restorePaneDirectory as restoreListing
} from './pane-listing.ts'
import {
  beginPaneListing,
  clearPaneListing,
  EMPTY_PANE,
  paneActionTarget,
  type PaneState,
  sameEndpoint,
  switchPaneEndpoint
} from './pane-state.ts'

type ActiveTab = 'local' | 'remote' | 'transfers'

type PaneModalKind = 'mkdir' | 'newFile' | 'rename' | 'chmod' | 'compress' | 'delete' | 'compressConflict' | 'extractConflict'
/** A pane modal acts on the endpoint and folder the pane listed when it opened, never on later ones. */
type PaneModal = Extract<NonNullable<ModalState>, { kind: PaneModalKind }> & { endpoint: PaneEndpoint; path: string }
/** The conflict dialog carries its resolution, bound to the source and target the check ran against. */
interface ConflictModalState {
  kind: 'conflict'
  direction: TransferDirection
  sourceLabel: string
  targetLabel: string
  totalCount: number
  conflicts: TransferConflict[]
  diff: (conflict: TransferConflict) => Promise<ConflictDiffResult>
  overwrite: (backupBeforeOverwrite: boolean) => Promise<void>
  rename: (customNames: Record<string, string>) => Promise<void>
  skip: () => Promise<void>
}
type AppModal =
  | { kind: 'details'; host: string; entry: FileEntry }
  | { kind: 'transfer'; paneId: PaneId; plan: TransferPlan; entries: FileEntry[]; move: boolean }
  | Exclude<ModalState, { kind: PaneModalKind | 'conflict' }> | PaneModal | ConflictModalState

/** The endpoint the context menu's entries were listed from (null: the pane had no listing). */
type AppContextMenu = ContextMenuState & { from: PaneEndpoint | null }

/** What an upload, download or remote-to-remote copy reads from and writes to, fixed when it starts. */
interface TransferPlan {
  direction: TransferDirection
  source: PaneEndpoint
  target: PaneEndpoint
  targetDir: string
}
type TransferItem = Pick<FileEntry, 'path' | 'name' | 'isDirectory' | 'size' | 'mtimeMs'>

const EMPTY_TRANSFERS: TransferSnapshot = {
  items: [],
  activeCount: 0,
  queuedCount: 0,
  pausedCount: 0,
  errorCount: 0,
  completedCount: 0,
  maxConcurrent: 2
}

const DEFAULT_SETTINGS: PluginUserSettings = {
  defaultLayout: 'split',
  maxConcurrentTransfers: 2,
  showHiddenFiles: true,
  defaultArchiveFormat: 'zip',
  notifyOnQueueComplete: true,
  maxEditableFileKB: 1024
}

function cleanJson<T>(value: T): T {
  return value === undefined ? (undefined as T) : (JSON.parse(JSON.stringify(value)) as T)
}

function requestWorker<K extends keyof import('orca').PluginRequests>(
  name: K,
  ...args: import('orca').PluginRequestArgs<K>
): Promise<import('orca').PluginRequestOutput<K>> {
  const [input, options] = args
  if (input === undefined) {
    return (orca.plugin.request as (n: K) => Promise<import('orca').PluginRequestOutput<K>>)(name)
  }
  return (
    orca.plugin.request as (
      n: K,
      i: unknown,
      o?: unknown
    ) => Promise<import('orca').PluginRequestOutput<K>>
  )(name, cleanJson(input), options)
}

function applyTypographyVars(typo: { cssFontFamily?: string; fontSize?: number; lineHeight?: number }): void {
  const root = document.documentElement.style
  if (typo.cssFontFamily) root.setProperty('--font-mono', typo.cssFontFamily)
  if (typo.fontSize) root.setProperty('--editor-font-size', `${Math.max(11, Math.min(16, typo.fontSize))}px`)
  if (typo.lineHeight) root.setProperty('--editor-line-height', String(typo.lineHeight))
}

function dotClassForState(state: HostConnectionState): string {
  if (state === 'connected') return 'connected'
  if (state === 'connecting') return 'connecting'
  return 'disconnected'
}

function otherPaneId(pane: PaneId): PaneId {
  return pane === 'left' ? 'right' : 'left'
}

/** Source and target of a transfer request, as the worker's transfer handlers take them. */
function transferEndpoints(plan: TransferPlan) {
  const sourceHostId = plan.source.kind === 'remote' ? plan.source.hostId : undefined
  const targetHostId = plan.target.kind === 'remote' ? plan.target.hostId : undefined
  return {
    hostId: targetHostId || sourceHostId,
    direction: plan.direction,
    sourceSide: plan.source.kind,
    sourceHostId,
    targetSide: plan.target.kind,
    targetHostId
  }
}

const runAgentGuide: GuideAction = (action, hostId) => requestWorker(`agentGuide.${action}`, { hostId })

function App() {
  const [layout, setLayout] = useState<LayoutMode>('split')
  const [activeTab, setActiveTab] = useState<ActiveTab>('local')
  const [settings, setSettings] = useState<PluginUserSettings>(DEFAULT_SETTINGS)
  const [hosts, setHosts] = useState<HostProfile[]>([])
  const [hostStates, setHostStates] = useState<Record<string, HostSftpState>>({})
  const [, setConnection] = useState<ConnectionStatus>({
    hostId: null,
    hostName: null,
    connected: false,
    connecting: false
  })
  const [transfers, setTransfers] = useState<TransferSnapshot>(EMPTY_TRANSFERS)
  const [bookmarks, setBookmarks] = useState<BookmarkEntry[]>([])
  const [localHome, setLocalHome] = useState('')
  /** The guide for agents was set up in this session. */
  const [guideInstalled, setGuideInstalled] = useState(false)

  // Dual symmetric panes — defaults to Local (left) × Remote (right)
  const [leftPane, setLeftPane] = useState<PaneState>({
    ...EMPTY_PANE,
    endpoint: { kind: 'local' }
  })
  const [rightPane, setRightPane] = useState<PaneState>({
    ...EMPTY_PANE,
    endpoint: null
  })

  // UI overlays & split sizing
  const [activePane, setActivePane] = useState<PaneId>('left')
  const [commandSlot, setCommandSlot] = useState<HTMLDivElement | null>(null)
  const [contextMenu, setContextMenu] = useState<AppContextMenu | null>(null)
  const [editorState, setEditorState] = useState<{ paneId: PaneId; preview?: boolean; file: EditorFilePayload } | null>(null)
  const [previewState, setPreviewState] = useState<{
    paneId: PaneId
    from: PaneEndpoint
    image: ImagePreviewPayload
  } | null>(null)
  const [tailSession, setTailSession] = useState<ActiveTailSession | null>(null)
  const [syncBrowsing, setSyncBrowsing] = useState(false)
  const [hubOpen, setHubOpen] = useState(false)
  const [connectionsOpen, setConnectionsOpen] = useState(false)
  const [modal, setModal] = useState<AppModal>(null)
  const [toast, setToast] = useState<{ text: string; isError?: boolean } | null>(null)
  const [handoffTarget, setHandoffTarget] = useState<AgentHandoffTarget | null>(null)
  // Archive jobs (compress, extract, extract check) that are still running, shown with a Cancel action
  const [archiveJobs, setArchiveJobs] = useState<Array<{ jobId: string; label: string; cancelling: boolean }>>([])
  const [splitRatio, setSplitRatio] = useState(50)
  const [draggingSplit, setDraggingSplit] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  // Files dropped from outside Orca without a local path, uploaded by the panel itself
  const [panelUploads, setPanelUploads] = useState<PanelUpload[]>([])
  const [transferFilter, setTransferFilter] = useState<TransferFilter>('all')
  const [compactTabMenuOpen, setCompactTabMenuOpen] = useState(false)
  const [viewportWidth, setViewportWidth] = useState(window.innerWidth)

  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const splitContainerRef = useRef<HTMLDivElement>(null)
  const compactMenuRef = useRef<HTMLDivElement>(null)
  const prevCompletedRef = useRef(0)
  // True while the split layout shows the transfer strip or drawer: then no "queued" toast is needed
  const transferStripVisibleRef = useRef(false)
  const seenErrorIdsRef = useRef<Set<string>>(new Set())

  // Live refs so async callbacks never read stale pane/host state
  const leftPaneRef = useRef(leftPane)
  leftPaneRef.current = leftPane
  const rightPaneRef = useRef(rightPane)
  rightPaneRef.current = rightPane
  const hostsRef = useRef(hosts)
  hostsRef.current = hosts
  const hostStatesRef = useRef(hostStates)
  hostStatesRef.current = hostStates
  const localHomeRef = useRef(localHome)
  localHomeRef.current = localHome
  const remotePathsByHostRef = useRef<Record<string, string>>({})
  const lastLocalPathRef = useRef<string>('')
  const listingTokenRef = useRef(0)
  // Per pane, the navigation that owns it (see follow-navigation.ts)
  const navTokensRef = useRef(createPaneNavTokens())
  // The latest agent navigation (`panes.navigate`) revision applied here (see agent-navigation.ts)
  const navRevisionRef = useRef<NavRevisionState>({ applied: 0 })
  // Live log tail: the running tail and the latest start request
  const tailIdRef = useRef<string | null>(null)
  const tailStartSeqRef = useRef(0)

  const getPane = useCallback(
    (paneId: PaneId): PaneState => (paneId === 'left' ? leftPaneRef.current : rightPaneRef.current),
    []
  )

  // Updates the live ref synchronously, so a check right after a patch sees it before the next render.
  const patchPane = useCallback(
    (paneId: PaneId, updater: Partial<PaneState> | ((prev: PaneState) => PaneState)): PaneState => {
      const ref = paneId === 'left' ? leftPaneRef : rightPaneRef
      const prev = ref.current
      const next = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater }
      ref.current = next
      ;(paneId === 'left' ? setLeftPane : setRightPane)(next)
      return next
    },
    []
  )

  const notify = useCallback((text: string, isError = false) => {
    setToast({ text, isError })
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(null), isError ? 4500 : 2800)
  }, [])

  /**
   * Follows an archive job until it ends: one `archive.wait` request at a time (the worker answers
   * within 20 s), shown in the job bar with a Cancel action meanwhile. There is no time limit.
   */
  const followArchiveJob = useCallback(async (jobId: string, label: string): Promise<ArchiveJobState> => {
    setArchiveJobs((prev) => [...prev, { jobId, label, cancelling: false }])
    try {
      let failures = 0
      for (;;) {
        try {
          const state = await requestWorker('archive.wait', { jobId })
          if (state.status !== 'running') return state
          failures = 0
        } catch (err) {
          // A transient bridge error: ask again (a restarted worker answers "unknown").
          if (++failures >= 3) return { status: 'failed', error: err instanceof Error ? err.message : String(err) }
          await new Promise((r) => setTimeout(r, 1000))
        }
      }
    } finally {
      setArchiveJobs((prev) => prev.filter((j) => j.jobId !== jobId))
    }
  }, [])

  const cancelArchiveJob = useCallback(
    (jobId: string) => {
      setArchiveJobs((prev) => prev.map((j) => (j.jobId === jobId ? { ...j, cancelling: true } : j)))
      void requestWorker('archive.cancel', { jobId }).catch((err) => {
        // The job runs on: offer Cancel again.
        setArchiveJobs((prev) => prev.map((j) => (j.jobId === jobId ? { ...j, cancelling: false } : j)))
        notify(err instanceof Error ? err.message : String(err), true)
      })
    },
    [notify]
  )

  /** Reports a job that neither finished nor was cancelled. */
  const notifyJobProblem = useCallback(
    (state: ArchiveJobState) => {
      if (state.status === 'failed') notify(state.error, true)
      else if (state.status === 'unknown') notify(t('app.archiveJob.lost'), true)
    },
    [notify]
  )

  const getEndpointTitle = useCallback(
    (endpoint: PaneEndpoint | null): string => {
      if (!endpoint) return t('app.endpoint.remote')
      if (endpoint.kind === 'local') return t('app.endpoint.local')
      const h = hostsRef.current.find((x) => x.id === endpoint.hostId)
      return h?.name || hostStatesRef.current[endpoint.hostId]?.hostName || t('app.endpoint.remote')
    },
    []
  )

  const isEndpointConnected = useCallback(
    (endpoint: PaneEndpoint | null, states: Record<string, HostSftpState> = hostStatesRef.current): boolean => {
      if (!endpoint) return false
      if (endpoint.kind === 'local') return true
      return states[endpoint.hostId]?.state === 'connected'
    },
    []
  )

  const computeDirection = useCallback(
    (from: PaneEndpoint | null, to: PaneEndpoint | null): TransferDirection | null => {
      if (!from || !to) return null
      if (from.kind === 'local' && to.kind === 'remote') return 'upload'
      if (from.kind === 'remote' && to.kind === 'local') return 'download'
      if (from.kind === 'remote' && to.kind === 'remote') return 'remote-to-remote'
      return null
    },
    []
  )

  const nextListingToken = useCallback(() => ++listingTokenRef.current, [])

  /**
   * Persists where a pane is: its endpoint and, once it shows a listing, the folder. Sent with the
   * latest agent navigation revision this panel applied, so the worker drops it when an agent has
   * moved the pane since (see pane-session.ts).
   */
  const savePane = useCallback((paneId: PaneId, endpoint: PaneEndpoint | null, path?: string) => {
    void requestWorker('session.savePane', {
      paneId,
      endpoint,
      ...(path !== undefined ? { path } : {}),
      baseRevision: navRevisionRef.current.applied
    }).catch(() => undefined)
  }, [])

  /** How the pane's listings are made (see pane-listing.ts). */
  const paneListingDeps = useMemo<PaneListingDeps>(
    () => ({
      navTokens: navTokensRef.current,
      getPane,
      patchPane,
      nextListingToken,
      list: (endpoint, path) =>
        requestWorker('fs.list', {
          side: endpoint.kind,
          path,
          hostId: endpoint.kind === 'remote' ? endpoint.hostId : undefined
        }),
      shown: (paneId, endpoint, path) => {
        if (endpoint.kind === 'local') lastLocalPathRef.current = path
        else remotePathsByHostRef.current[endpoint.hostId] = path
        savePane(paneId, endpoint, path)
      }
    }),
    [getPane, nextListingToken, patchPane, savePane]
  )

  /** Shows a listing of `endpoint` in the pane, unless the pane moved on to another endpoint or request meanwhile. */
  const commitPaneListing = useCallback(
    (paneId: PaneId, endpoint: PaneEndpoint, token: number, listing: { path: string; entries: FileEntry[] }) =>
      commitListing(paneListingDeps, paneId, endpoint, token, listing),
    [paneListingDeps]
  )

  /** The pane starts to move: a link or an agent's request asked for earlier no longer moves it. */
  const claimPane = useCallback((paneId: PaneId) => {
    void requestWorker('session.paneMoved', { paneId }).catch(() => undefined)
  }, [])

  /** Lists `targetPath` on `endpoint` into the pane (see `loadPaneDirectory` in pane-listing.ts). */
  const listPaneDirectory = useCallback(
    (paneId: PaneId, endpoint: PaneEndpoint, targetPath?: string, opts?: { quiet?: boolean; refresh?: boolean }) =>
      loadListing(paneListingDeps, paneId, endpoint, targetPath, opts),
    [paneListingDeps]
  )

  /** The user goes to a folder. */
  const loadPaneDirectory = useCallback(
    (paneId: PaneId, endpoint: PaneEndpoint, targetPath?: string, opts?: { quiet?: boolean }) => {
      claimPane(paneId)
      return listPaneDirectory(paneId, endpoint, targetPath, opts)
    },
    [claimPane, listPaneDirectory]
  )

  /**
   * Opens a folder the pane showed before; when it is gone, the home folder instead, with a notice
   * naming why (see `restorePaneDirectory` in pane-listing.ts).
   */
  const restorePaneDirectory = useCallback(
    (paneId: PaneId, endpoint: PaneEndpoint, savedPath: string, homePath: string | undefined) =>
      restoreListing(paneListingDeps, paneId, endpoint, savedPath, homePath, (reason, opened) =>
        notify(t('app.pane.restoreFallback', { reason: reason.replace(/[.\s]+$/, ''), path: opened }), true)
      ),
    [notify, paneListingDeps]
  )

  /** Why an action on the pane's listing is refused (see `paneActionTarget`). */
  const describeTargetRefusal = useCallback(
    (paneId: PaneId, entriesFrom?: PaneEndpoint | null): string => {
      const pane = getPane(paneId)
      const endpoint = getEndpointTitle(pane.endpoint)
      const changed =
        (entriesFrom != null && !sameEndpoint(entriesFrom, pane.endpoint)) ||
        (pane.listedEndpoint != null && !sameEndpoint(pane.listedEndpoint, pane.endpoint))
      return changed ? t('app.pane.listingChanged', { endpoint }) : t('app.pane.listingNotReady', { endpoint })
    },
    [getEndpointTitle, getPane]
  )

  /**
   * The endpoint an action on the pane's listing goes to. `entriesFrom`: the endpoint the action's
   * entries were listed from. Throws when the pane no longer shows that listing.
   */
  const requireTarget = useCallback(
    (paneId: PaneId, entriesFrom?: PaneEndpoint | null): PaneEndpoint => {
      const target = paneActionTarget(getPane(paneId), entriesFrom)
      if (!target) throw new Error(describeTargetRefusal(paneId, entriesFrom))
      return target
    },
    [describeTargetRefusal, getPane]
  )

  /** Like `requireTarget`, but reports a refusal as a toast and returns null. */
  const takeTarget = useCallback(
    (paneId: PaneId, entriesFrom?: PaneEndpoint | null): PaneEndpoint | null => {
      const target = paneActionTarget(getPane(paneId), entriesFrom)
      if (!target) notify(describeTargetRefusal(paneId, entriesFrom), true)
      return target
    },
    [describeTargetRefusal, getPane, notify]
  )

  const connectHostById = useCallback(
    async (
      hostId: string,
      opts?: {
        forceReconnect?: boolean
        attachToPane?: PaneId
        overrideRemotePath?: string
        silent?: boolean
        /** false: never put the host into a pane that does not show it yet (connect only). */
        autoAttach?: boolean
      }
    ) => {
      const profile = hostsRef.current.find((h) => h.id === hostId)
      if (profile?.needsSshBinding) {
        setModal({ kind: 'host', initial: profile, attachToPane: opts?.attachToPane || 'right' })
        return
      }

      // Connecting into a pane is a navigation of that pane; a newer one there wins.
      if (opts?.attachToPane) {
        beginPaneNavigation(navTokensRef.current, opts.attachToPane)
        // Silent: the panel restores its panes at start.
        if (!opts.silent) claimPane(opts.attachToPane)
        const ep: PaneEndpoint = { kind: 'remote', hostId }
        patchPane(opts.attachToPane, (prev) => ({
          ...switchPaneEndpoint(prev, ep, sameEndpoint(prev.endpoint, ep) ? prev.homePath : '.'),
          loading: true,
          error: null
        }))
        savePane(opts.attachToPane, ep)
      }
      // The navigation each pane is at now: a pane where a newer one starts before the connect
      // answers belongs to that one, and the connect lists nothing into it.
      const navAtStart = { ...navTokensRef.current }

      // Optimistically show yellow connecting dot immediately
      setHostStates((prev) => ({
        ...prev,
        [hostId]: {
          hostId,
          hostName: profile?.name || prev[hostId]?.hostName || hostId,
          state: 'connecting'
        }
      }))

      try {
        const res = await requestWorker('connection.connect', {
          hostId,
          forceReconnect: opts?.forceReconnect
        })
        setConnection(res.connection)
        setHostStates(res.hostStates)
        hostStatesRef.current = res.hostStates
        remotePathsByHostRef.current[hostId] = res.remotePath

        const homePath = res.hostState.remoteHome || res.connection.remoteHome || res.remotePath
        const hostEp: PaneEndpoint = { kind: 'remote', hostId }
        // Panes showing this host; a pane attached above that moved on to another endpoint meanwhile stays as it is
        const targetPanes = new Set<PaneId>()
        const leftEp = leftPaneRef.current.endpoint
        const rightEp = rightPaneRef.current.endpoint
        if (sameEndpoint(leftEp, hostEp)) targetPanes.add('left')
        if (sameEndpoint(rightEp, hostEp)) targetPanes.add('right')

        // If user connected from Connections Manager / QuickHub without specifying a pane,
        // and right pane isn't currently connected to another host, attach to right pane automatically
        if (
          !opts?.attachToPane &&
          opts?.autoAttach !== false &&
          targetPanes.size === 0 &&
          (!rightEp || (rightEp.kind === 'remote' && !isEndpointConnected(rightEp, res.hostStates)))
        ) {
          targetPanes.add('right')
          navAtStart.right = beginPaneNavigation(navTokensRef.current, 'right')
          claimPane('right')
          patchPane('right', (prev) => switchPaneEndpoint(prev, hostEp, homePath))
          savePane('right', hostEp)
        }

        for (const paneId of targetPanes) {
          if (!isCurrentNavigation(navTokensRef.current, paneId, navAtStart[paneId])) {
            // That navigation lists the pane itself; only end the loading state set above.
            patchPane(paneId, (prev) => (prev.listingToken === 0 && prev.loading ? { ...prev, loading: false } : prev))
            continue
          }
          // The pane the connect was made for (no newer navigation took it over: checked above).
          const attached = paneId === opts?.attachToPane
          patchPane(paneId, (prev) => (sameEndpoint(prev.endpoint, hostEp) ? { ...prev, homePath, error: null } : prev))
          const path = connectListingPath(paneId, getPane(paneId), hostEp, attached && opts ? opts : {})
          if (path && attached) {
            // A saved folder, bookmark or workspace folder that may be gone by now
            await restorePaneDirectory(paneId, hostEp, path, homePath)
          } else if (path) {
            await listPaneDirectory(paneId, hostEp, path, { refresh: true })
          } else {
            const token = nextListingToken()
            patchPane(paneId, (prev) => beginPaneListing(prev, hostEp, token))
            commitPaneListing(paneId, hostEp, token, { path: res.remotePath, entries: res.entries })
          }
        }

        if (!opts?.silent) {
          notify(t('app.connection.connected', { host: res.hostState.hostName }))
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        setHostStates((prev) => ({
          ...prev,
          [hostId]: {
            hostId,
            hostName: profile?.name || prev[hostId]?.hostName || hostId,
            state: 'error',
            error: msg
          }
        }))
        for (const paneId of ['left', 'right'] as PaneId[]) {
          const ep = getPane(paneId).endpoint
          if (ep?.kind === 'remote' && ep.hostId === hostId) {
            patchPane(paneId, { loading: false, error: msg })
          }
        }
        if (!opts?.silent) {
          notify(msg, true)
          // Raw ssh2/OpenSSH auth errors are English; the worker's own "no password" error is
          // localized, and the worker runs in the panel's locale (sent with app.bootstrap).
          const needsCredentials =
            /permission denied|authentication|publickey|passphrase/i.test(msg) ||
            (profile !== undefined && msg.includes(t('worker.ssh.passwordMissing', { name: profile.name })))
          if (profile && needsCredentials) {
            setModal({ kind: 'host', initial: profile, attachToPane: opts?.attachToPane })
          }
        }
      }
    },
    [
      claimPane,
      commitPaneListing,
      getPane,
      isEndpointConnected,
      listPaneDirectory,
      nextListingToken,
      notify,
      patchPane,
      restorePaneDirectory,
      savePane
    ]
  )

  const disconnectHostById = useCallback(
    async (hostId: string) => {
      try {
        const res = await requestWorker('connection.disconnect', { hostId })
        setConnection(res.connection)
        setHostStates(res.hostStates)
        hostStatesRef.current = res.hostStates
        for (const paneId of ['left', 'right'] as PaneId[]) {
          const ep = getPane(paneId).endpoint
          if (ep?.kind === 'remote' && ep.hostId === hostId) {
            patchPane(paneId, clearPaneListing)
          }
        }
        const hostName = hostsRef.current.find((h) => h.id === hostId)?.name || hostId
        notify(t('app.connection.disconnected', { host: hostName }))
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), true)
      }
    },
    [getPane, notify, patchPane]
  )

  const selectPaneEndpoint = useCallback(
    async (paneId: PaneId, endpoint: PaneEndpoint) => {
      claimPane(paneId)
      savePane(paneId, endpoint)

      if (endpoint.kind === 'local') {
        const target = lastLocalPathRef.current || localHomeRef.current || undefined
        patchPane(paneId, (prev) => switchPaneEndpoint(prev, endpoint, localHomeRef.current))
        await loadPaneDirectory(paneId, endpoint, target)
        return
      }

      const live = hostStatesRef.current[endpoint.hostId]
      if (live?.state === 'connected') {
        const savedPath = remotePathsByHostRef.current[endpoint.hostId] || live.remoteHome || '.'
        patchPane(paneId, (prev) => switchPaneEndpoint(prev, endpoint, live.remoteHome || '.'))
        await loadPaneDirectory(paneId, endpoint, savedPath)
      } else {
        await connectHostById(endpoint.hostId, { attachToPane: paneId })
      }
    },
    [claimPane, connectHostById, loadPaneDirectory, patchPane, savePane]
  )

  /** Lists the pane's folder again; never displaces a navigation in flight (see pane-listing.ts). */
  const refreshPane = useCallback(
    async (paneId: PaneId, opts?: { recover?: boolean }) => {
      await refreshListing(paneListingDeps, paneId, (endpoint) => isEndpointConnected(endpoint), opts)
    },
    [isEndpointConnected, paneListingDeps]
  )

  /** An agent moved panes (`panes.navigate`, see agent-navigation.ts). */
  const applyAgentNavigation = useCallback(
    (event: AgentNavigationEvent) =>
      runAgentNavigation(event, {
        revision: navRevisionRef.current,
        navTokens: navTokensRef.current,
        getPane,
        patchPane,
        loadPaneDirectory: listPaneDirectory,
        connectHost: async (hostId) => {
          await connectHostById(hostId, { silent: true, autoAttach: false })
          return hostStatesRef.current[hostId]?.state === 'connected'
        },
        isConnected: (hostId) => hostStatesRef.current[hostId]?.state === 'connected',
        remoteHome: (hostId) => hostStatesRef.current[hostId]?.remoteHome || '.',
        localHome: () => localHomeRef.current,
        hostName: (hostId) => hostsRef.current.find((h) => h.id === hostId)?.name || hostId,
        notify,
        showPane: (paneId) => {
          setActivePane(paneId)
          setActiveTab(paneId === 'left' ? 'local' : 'remote')
        }
      }),
    [connectHostById, getPane, listPaneDirectory, notify, patchPane]
  )

  // Initial bootstrap + Orca events + resize listener
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize)

    if (orca.host.has('editor.readTypography')) {
      void orca.host
        .call('editor.readTypography', {})
        .then(applyTypographyVars)
        .catch(() => undefined)
    }
    const typoSub = orca.on('editor.typography.changed', (t) => applyTypographyVars(t))
    const txSub = orca.plugin.on('transfers.updated', (snap) => {
      setTransfers(snap)
      if (snap.completedCount > prevCompletedRef.current) {
        prevCompletedRef.current = snap.completedCount
      }
    })
    const connSub = orca.plugin.on('connection.updated', (status) => {
      setConnection(status)
    })
    const hostStatesSub = orca.plugin.on('hostStates.updated', (states) => {
      setHostStates(states)
      hostStatesRef.current = states
    })
    const hostsSub = orca.plugin.on('hosts.updated', ({ hosts: next }) => {
      setHosts(next)
      hostsRef.current = next
    })
    const hubSub = orca.plugin.on('quickHub.toggle', (ev) => {
      setHubOpen((prev) => (typeof ev?.open === 'boolean' ? ev.open : !prev))
    })
    // Agent navigation that arrives before the bootstrap answered waits for it (newest only).
    let booted = false
    let pendingNav: AgentNavigationEvent | null = null
    const navSub = orca.plugin.on('panes.navigate', (event) => {
      if (!booted) {
        if (!pendingNav || event.revision > pendingNav.revision) pendingNav = event
        return
      }
      void applyAgentNavigation(event)
    })

    void (async () => {
      try {
        const boot = await requestWorker('app.bootstrap', { locale: getLocale() })
        setLocalHome(boot.localHome)
        localHomeRef.current = boot.localHome
        setSettings(boot.settings)
        setHosts(boot.hosts)
        hostsRef.current = boot.hosts
        setHostStates(boot.hostStates)
        hostStatesRef.current = boot.hostStates
        setConnection(boot.connection)
        setTransfers(boot.transfers)
        prevCompletedRef.current = boot.transfers.completedCount
        setBookmarks(boot.bookmarks)

        const savedSession = boot.session
        remotePathsByHostRef.current = { ...(savedSession.remotePathsByHost || {}) }
        // Agent navigation up to this revision is in the session already (see agent-navigation.ts).
        navRevisionRef.current.applied = savedSession.navRevision ?? 0

        const storedLayout =
          savedSession.layout || (await orca.storage.get('sftp.layout').catch(() => null))
        setLayout(
          storedLayout === 'split' || storedLayout === 'tabs' ? storedLayout : boot.settings.defaultLayout
        )
        if (typeof savedSession.splitRatio === 'number') {
          setSplitRatio(Math.max(25, Math.min(75, savedSession.splitRatio)))
        }
        if (savedSession.activeTab) {
          setActiveTab(savedSession.activeTab)
        }
        if (typeof savedSession.syncBrowsing === 'boolean') {
          setSyncBrowsing(savedSession.syncBrowsing)
        }

        const hasHost = (id: string | null | undefined): id is string =>
          Boolean(id && boot.hosts.some((h) => h.id === id))

        const resolveEndpoint = (
          candidate: PaneEndpoint | null | undefined,
          fallback: PaneEndpoint | null
        ): PaneEndpoint | null => {
          if (!candidate) return fallback
          if (candidate.kind === 'local') return candidate
          return hasHost(candidate.hostId) ? candidate : fallback
        }

        // Default is always Local (left) × Remote (right)
        const initialLeftEp = resolveEndpoint(savedSession.leftEndpoint, { kind: 'local' })!
        let fallbackRightEp: PaneEndpoint | null = null
        if (boot.connection.connected && hasHost(boot.connection.hostId)) {
          fallbackRightEp = { kind: 'remote', hostId: boot.connection.hostId }
        } else if (hasHost(savedSession.lastHostId)) {
          fallbackRightEp = { kind: 'remote', hostId: savedSession.lastHostId }
        } else if (hasHost(boot.workspaceHint.hostId)) {
          fallbackRightEp = { kind: 'remote', hostId: boot.workspaceHint.hostId }
        } else if (boot.hosts.length > 0) {
          fallbackRightEp = { kind: 'remote', hostId: boot.hosts[0].id }
        }
        const initialRightEp = resolveEndpoint(savedSession.rightEndpoint, fallbackRightEp)

        lastLocalPathRef.current =
          savedSession.lastLocalPath || boot.workspaceHint.localPath || boot.localHome

        // Each pane opens its own folder (two panes on one host keep theirs), else the host's default.
        const initPane = async (paneId: PaneId, ep: PaneEndpoint | null) => {
          patchPane(paneId, (prev) => ({
            ...switchPaneEndpoint(prev, ep, ep?.kind === 'local' ? boot.localHome : '.'),
            showHidden: boot.settings.showHiddenFiles
          }))
          if (!ep) return
          const savedPath = panePathFor(savedSession, paneId, ep)

          if (ep.kind === 'local') {
            const startPath = boot.workspaceHint.localPath || boot.localHome
            if (savedPath) await restorePaneDirectory(paneId, ep, savedPath, startPath)
            else await listPaneDirectory(paneId, ep, startPath)
            return
          }

          const live = boot.hostStates[ep.hostId]
          if (live?.state === 'connected') {
            const home = live.remoteHome || '.'
            patchPane(paneId, { homePath: home })
            if (savedPath) await restorePaneDirectory(paneId, ep, savedPath, home)
            else await listPaneDirectory(paneId, ep, home)
          } else if (savedSession.wasConnected) {
            const prof = boot.hosts.find((h) => h.id === ep.hostId)
            if (prof && !prof.needsSshBinding) {
              await connectHostById(ep.hostId, {
                attachToPane: paneId,
                silent: true,
                overrideRemotePath: savedPath || undefined
              })
            }
          }
        }

        // Sync resolved left/right endpoints to worker so bottom status bar always matches visible panes
        savePane('left', initialLeftEp)
        savePane('right', initialRightEp)

        // Both panes take their navigation tokens synchronously here; an agent navigation that came
        // in meanwhile runs after, so it takes newer ones and wins.
        const inits = Promise.all([initPane('left', initialLeftEp), initPane('right', initialRightEp)])
        booted = true
        const pending = pendingNav
        pendingNav = null
        if (pending) void applyAgentNavigation(pending)
        await inits
        for (const paneId of ['left', 'right'] as const) {
          const marks = boot.pendingMarks?.[paneId]
          if (marks) patchPane(paneId, (prev) => markEntries(prev, marks))
        }
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), true)
      } finally {
        booted = true
        const pending = pendingNav
        pendingNav = null
        if (pending) void applyAgentNavigation(pending)
      }
    })()

    return () => {
      window.removeEventListener('resize', onResize)
      typoSub.dispose()
      txSub.dispose()
      connSub.dispose()
      hostStatesSub.dispose()
      hostsSub.dispose()
      hubSub.dispose()
      navSub.dispose()
    }
  }, [applyAgentNavigation, connectHostById, listPaneDirectory, notify, patchPane, restorePaneDirectory, savePane])

  // Refresh connected panes automatically when transfers finish
  useEffect(() => {
    if ((transfers.completedCount > 0 || transfers.errorCount > 0) && transfers.activeCount === 0 && transfers.queuedCount === 0) {
      void refreshPane('left')
      void refreshPane('right')
    }
  }, [transfers.completedCount, transfers.errorCount, transfers.activeCount, transfers.queuedCount, refreshPane])

  // Close compact tab dropdown on outside click
  useEffect(() => {
    if (!compactTabMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if (compactMenuRef.current && !compactMenuRef.current.contains(e.target as Node)) {
        setCompactTabMenuOpen(false)
      }
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [compactTabMenuOpen])

  // Resizable split divider drag handling
  useEffect(() => {
    if (!draggingSplit) return
    let latestRatio = splitRatio
    const onMove = (e: MouseEvent) => {
      const el = splitContainerRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const pct = ((e.clientX - rect.left) / rect.width) * 100
      latestRatio = Math.max(25, Math.min(75, pct))
      setSplitRatio(latestRatio)
    }
    const onUp = () => {
      setDraggingSplit(false)
      void requestWorker('session.save', { splitRatio: Math.round(latestRatio) }).catch(() => undefined)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [draggingSplit])

  const toggleLayout = () => {
    const next: LayoutMode = layout === 'tabs' ? 'split' : 'tabs'
    setLayout(next)
    void requestWorker('session.save', { layout: next }).catch(() => undefined)
  }

  const selectTab = (tab: ActiveTab) => {
    setActiveTab(tab)
    void requestWorker('session.save', { activeTab: tab }).catch(() => undefined)
  }

  const toggleSyncBrowsing = () => {
    const next = !syncBrowsing
    setSyncBrowsing(next)
    void requestWorker('session.save', { syncBrowsing: next }).catch(() => undefined)
    notify(next ? t('app.sync.enabled') : t('app.sync.disabled'))
  }

  const navigatePane = useCallback(
    async (
      paneId: PaneId,
      targetPath: string,
      relativeAction?: { kind: 'enter'; name: string } | { kind: 'up' }
    ) => {
      const pane = getPane(paneId)
      if (!pane.endpoint) return
      await loadPaneDirectory(paneId, pane.endpoint, targetPath)

      if (syncBrowsing && relativeAction) {
        const otherId = otherPaneId(paneId)
        const other = getPane(otherId)
        const otherEp = paneActionTarget(other)
        if (otherEp && isEndpointConnected(otherEp) && other.path) {
          const mirror =
            relativeAction.kind === 'enter'
              ? posixJoin(other.path, relativeAction.name)
              : posixDirname(other.path)
          if ((await loadPaneDirectory(otherId, otherEp, mirror, { quiet: true })) === 'failed') {
            const otherName = getEndpointTitle(otherEp)
            notify(
              relativeAction.kind === 'enter'
                ? t('app.sync.folderMissing', { name: relativeAction.name, endpoint: otherName })
                : t('app.sync.cannotGoUp', { endpoint: otherName })
            )
          }
        }
      }
    },
    [getEndpointTitle, getPane, isEndpointConnected, loadPaneDirectory, notify, syncBrowsing]
  )

  const openImagePreview = useCallback(
    async (paneId: PaneId, entry: { path: string; name: string }, entriesFrom: PaneEndpoint | null) => {
      const endpoint = takeTarget(paneId, entriesFrom)
      if (!endpoint) return
      try {
        const img = await requestWorker('preview.readImage', {
          side: endpoint.kind,
          path: entry.path,
          hostId: endpoint.kind === 'remote' ? endpoint.hostId : undefined
        })
        setPreviewState({ paneId, from: endpoint, image: img })
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), true)
      }
    },
    [notify, takeTarget]
  )

  /** Stops the running tail, and one whose start is still in flight once it answers. */
  const stopActiveTail = useCallback(() => {
    tailStartSeqRef.current++
    const id = tailIdRef.current
    tailIdRef.current = null
    if (id) void requestWorker('tail.stop', { tailId: id }).catch(() => undefined)
  }, [])

  const openLogTail = useCallback(
    async (paneId: PaneId, entry: { path: string; name: string }, entriesFrom: PaneEndpoint | null) => {
      const endpoint = takeTarget(paneId, entriesFrom)
      if (!endpoint) return
      stopActiveTail()
      const seq = tailStartSeqRef.current
      try {
        const res = await requestWorker('tail.start', {
          side: endpoint.kind,
          path: entry.path,
          hostId: endpoint.kind === 'remote' ? endpoint.hostId : undefined,
          lines: 200
        })
        // Closed, replaced by a newer tail, or the panel went away while it started
        if (seq !== tailStartSeqRef.current) {
          void requestWorker('tail.stop', { tailId: res.tailId }).catch(() => undefined)
          return
        }
        tailIdRef.current = res.tailId
        setTailSession({ tailId: res.tailId, side: endpoint.kind, path: entry.path, name: entry.name })
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), true)
      }
    },
    [notify, stopActiveTail, takeTarget]
  )

  /**
   * Holds the lease on the shown tail: one `tail.watch` request open at a time (the worker answers
   * within 20 s). When the panel closes, Orca aborts the open request and the worker stops the
   * tail; without this, the tail process would run on after the panel is gone.
   */
  const watchedTailId = tailSession?.tailId
  useEffect(() => {
    if (!watchedTailId) return
    let active = true
    void (async () => {
      let failures = 0
      while (active) {
        try {
          const { open } = await requestWorker('tail.watch', { tailId: watchedTailId })
          if (!open) return
          failures = 0
        } catch {
          // A transient bridge error: ask again.
          if (++failures >= 3) return
          await new Promise((r) => setTimeout(r, 1000))
        }
      }
    })()
    return () => {
      active = false
    }
  }, [watchedTailId])

  const closeLogTail = useCallback(() => {
    stopActiveTail()
    setTailSession(null)
  }, [stopActiveTail])

  // A live tail (`tail -F` on the host) must not outlive the panel. Orca tells a panel nothing about
  // being closed or hidden, so stop it when the page goes away and when the app unmounts.
  useEffect(() => {
    const onPageHide = () => {
      stopActiveTail()
      setTailSession(null)
    }
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      stopActiveTail()
    }
  }, [stopActiveTail])

  const openEditorForEntry = useCallback(
    async (paneId: PaneId, entry: FileEntry, forceText: boolean, entriesFrom: PaneEndpoint | null, preview = false) => {
      const endpoint = takeTarget(paneId, entriesFrom)
      if (!endpoint) return
      try {
        const payload = await requestWorker('editor.read', {
          side: endpoint.kind,
          path: entry.path,
          hostId: endpoint.kind === 'remote' ? endpoint.hostId : undefined,
          forceText
        })
        setEditorState({ paneId, file: payload, preview })
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), true)
      }
    },
    [notify, takeTarget]
  )

  /** Copies `items` from the source pane's listing into the other pane's folder (see `TransferPlan`). */
  const planTransfer = useCallback(
    (fromPane: PaneId, entriesFrom: PaneEndpoint | null): TransferPlan | null => {
      const toPane = otherPaneId(fromPane)
      const srcEp = getPane(fromPane).endpoint
      const dstEp = getPane(toPane).endpoint
      const direction = computeDirection(srcEp, dstEp)
      if (!srcEp || !dstEp || !direction) {
        notify(t('app.transfer.needRemote'), true)
        return null
      }
      if (!isEndpointConnected(srcEp) || !isEndpointConnected(dstEp)) {
        notify(t('app.transfer.needConnected'), true)
        return null
      }
      const source = takeTarget(fromPane, entriesFrom)
      const target = source && takeTarget(toPane)
      if (!source || !target) return null
      const dstPane = getPane(toPane)
      return { direction, source, target, targetDir: dstPane.path || dstPane.homePath || '.' }
    },
    [computeDirection, getPane, isEndpointConnected, notify, takeTarget]
  )

  const enqueuePlan = useCallback(
    async (
      plan: TransferPlan,
      items: TransferItem[],
      opts: {
        priority?: TransferPriority
        renameMap?: Record<string, string>
        backupBeforeOverwrite?: boolean
        move?: boolean
        fromFinder?: boolean
      } = {}
    ) => {
      if (!items.length) return
      try {
        const res = await requestWorker('transfers.enqueue', {
          ...transferEndpoints(plan),
          priority: opts.priority || 'normal',
          items: items.map((e) => ({
            sourcePath: e.path,
            targetDir: plan.targetDir,
            isDirectory: e.isDirectory,
            name: e.name,
            move: opts.move,
            targetName: opts.renameMap?.[e.path],
            backupBeforeOverwrite: Boolean(opts.backupBeforeOverwrite),
            size: e.size
          }))
        })
        setTransfers(res.snapshot)
        // The split layout's transfer strip shows the new transfers already.
        if (transferStripVisibleRef.current) return
        if (opts.fromFinder) {
          notify(t('app.finder.queued', { count: items.length }))
          return
        }
        const dirLabel =
          plan.direction === 'remote-to-remote'
            ? `${getEndpointTitle(plan.source)} → ${getEndpointTitle(plan.target)} ⇄`
            : plan.direction === 'upload'
              ? `${t('app.transfer.upload')} ↑`
              : `${t('app.transfer.download')} ↓`
        notify(t('app.transfer.queued', { count: items.length, direction: dirLabel }))
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), true)
      }
    },
    [getEndpointTitle, notify]
  )

  const diffForPlan = useCallback(
    (plan: TransferPlan, conflict: TransferConflict) =>
      requestWorker('transfers.diffConflict', {
        ...transferEndpoints(plan),
        sourcePath: conflict.sourcePath,
        targetPath: conflict.targetPath
      }),
    []
  )

  /**
   * Checks the plan's target for name clashes; without any, runs `run(items)`. With some, the
   * conflict dialog decides: overwrite (optionally keeping a .bak), rename, or skip the clashing items.
   * On overwrite, `approvedOverwrites` holds the source paths of the clashing items the user chose to replace.
   */
  const runWithConflictCheck = useCallback(
    async (
      plan: TransferPlan,
      items: TransferItem[],
      run: (
        items: TransferItem[],
        renameMap?: Record<string, string>,
        backupBeforeOverwrite?: boolean,
        approvedOverwrites?: ReadonlySet<string>
      ) => Promise<void>,
      diff: (conflict: TransferConflict) => Promise<ConflictDiffResult>
    ) => {
      if (!items.length) return
      try {
        const check = await requestWorker('transfers.checkConflicts', {
          ...transferEndpoints(plan),
          items: items.map((e) => ({
            sourcePath: e.path,
            targetDir: plan.targetDir,
            isDirectory: e.isDirectory,
            name: e.name,
            size: e.size,
            mtimeMs: e.mtimeMs
          }))
        })
        if (check.conflicts.length > 0) {
          const conflicting = new Set(check.conflicts.map((c) => c.sourcePath))
          setModal({
            kind: 'conflict',
            direction: plan.direction,
            sourceLabel: getEndpointTitle(plan.source),
            targetLabel: getEndpointTitle(plan.target),
            totalCount: items.length,
            conflicts: check.conflicts,
            diff,
            overwrite: (backupBeforeOverwrite) => run(items, undefined, backupBeforeOverwrite, conflicting),
            rename: (customNames) => run(items, customNames, false),
            skip: () => run(items.filter((e) => !conflicting.has(e.path)))
          })
          return
        }
        await run(items)
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), true)
      }
    },
    [getEndpointTitle, notify]
  )

  /** `entriesFrom`: the endpoint `entries` were listed from; the transfer is refused if the pane moved on. */
  const enqueueTransfer = useCallback(
    async (
      fromPane: PaneId,
      entries: FileEntry[],
      priority: TransferPriority,
      entriesFrom: PaneEndpoint | null
    ) => {
      const plan = planTransfer(fromPane, entriesFrom)
      if (!plan || !entries.length) return
      await runWithConflictCheck(
        plan,
        entries,
        (items, renameMap, backupBeforeOverwrite) =>
          enqueuePlan(plan, items, { priority, renameMap, backupBeforeOverwrite }),
        (conflict) => diffForPlan(plan, conflict)
      )
    },
    [diffForPlan, enqueuePlan, planTransfer, runWithConflictCheck]
  )

  /** Refreshes every pane that lists `dir` on `hostId` (after the panel uploaded files there). */
  const refreshPanesShowing = useCallback(
    (hostId: string | undefined, dir: string) => {
      for (const paneId of ['left', 'right'] as const) {
        const pane = getPane(paneId)
        if (pane.endpoint?.kind === 'remote' && pane.endpoint.hostId === hostId && pane.path === dir) {
          void refreshPane(paneId)
        }
      }
    },
    [getPane, refreshPane]
  )
  const refreshPanesShowingRef = useRef(refreshPanesShowing)
  refreshPanesShowingRef.current = refreshPanesShowing

  /** A panel upload is retried only through the conflict check, against the target as it is now. */
  const checkPanelUploadRetry = useCallback<RetryConflictCheck>(
    async (upload, restart) => {
      const target: PaneEndpoint | null = upload.hostId ? { kind: 'remote', hostId: upload.hostId } : null
      if (!target) return
      const plan: TransferPlan = { direction: 'upload', source: { kind: 'local' }, target, targetDir: upload.targetDir }
      // mtimeMs 0: the dialog leaves out the dropped file's time, which the queue does not keep
      const item: TransferItem = { path: upload.name, name: upload.name, isDirectory: false, size: upload.totalBytes, mtimeMs: 0 }
      await runWithConflictCheck(
        plan,
        [item],
        async (chosen, renameMap, backupBeforeOverwrite, approvedOverwrites) => {
          if (!chosen.length) return
          restart({
            name: renameMap?.[item.path] || item.name,
            allowOverwrite: Boolean(approvedOverwrites?.has(item.path)),
            backupBeforeOverwrite: Boolean(backupBeforeOverwrite)
          })
        },
        () => Promise.reject(new Error(t('app.finder.diffUnavailable')))
      )
    },
    [runWithConflictCheck]
  )
  const checkPanelUploadRetryRef = useRef(checkPanelUploadRetry)
  checkPanelUploadRetryRef.current = checkPanelUploadRetry

  const panelUploadQueueRef = useRef<PanelUploadQueue | null>(null)
  if (!panelUploadQueueRef.current) {
    panelUploadQueueRef.current = new PanelUploadQueue({
      api: {
        init: (input) => requestWorker('fs.uploadChunkInit', input),
        write: (input) => requestWorker('fs.uploadChunkWrite', input),
        finish: (input) => requestWorker('fs.uploadChunkFinish', input)
      },
      onChange: setPanelUploads,
      checkRetry: (upload, restart) => checkPanelUploadRetryRef.current(upload, restart),
      onSettled: (upload, remaining) => {
        if (remaining === 0 && upload.status === 'completed') {
          refreshPanesShowingRef.current(upload.hostId, upload.targetDir)
        }
      }
    })
  }
  useEffect(() => () => panelUploadQueueRef.current?.dispose(), [])

  /**
   * Uploads dropped files through the panel (no local path available), each under its target name.
   * They run one at a time and show in the transfer list with their progress and a Cancel action.
   */
  const uploadFileBlobs = useCallback(
    (
      plan: TransferPlan,
      uploads: { file: File; name: string; allowOverwrite: boolean }[],
      backupBeforeOverwrite: boolean
    ) => {
      if (!uploads.length || plan.target.kind !== 'remote') return
      const hostId = plan.target.hostId
      panelUploadQueueRef.current!.add(
        uploads.map(({ file, name, allowOverwrite }) => ({ source: file, name, allowOverwrite })),
        {
          hostId,
          hostName: hostsRef.current.find((h) => h.id === hostId)?.name || hostId,
          targetDir: plan.targetDir,
          backupBeforeOverwrite
        }
      )
      if (!transferStripVisibleRef.current) notify(t('app.finder.queued', { count: uploads.length }))
    },
    [notify]
  )

  /**
   * Files dropped from the Finder go through the same conflict check as every other upload.
   * `droppedOn`: the endpoint the target pane listed when the files were dropped.
   */
  const uploadExternalFinderFiles = useCallback(
    async (targetPaneId: PaneId, fileList: FileList, droppedOn: PaneEndpoint | null) => {
      const targetPane = getPane(targetPaneId)
      if (!targetPane.endpoint || targetPane.endpoint.kind !== 'remote' || !isEndpointConnected(targetPane.endpoint)) {
        notify(t('app.finder.needRemote'), true)
        return
      }
      const target = takeTarget(targetPaneId, droppedOn)
      if (!target) return
      const files = Array.from(fileList)
      if (!files.length) return
      const plan: TransferPlan = {
        direction: 'upload',
        source: { kind: 'local' },
        target,
        targetDir: targetPane.path || targetPane.homePath || '.'
      }

      // Path A: Electron exposes native File.path -> full TransferManager queue
      const withNativePaths = files as Array<File & { path?: string }>
      if (withNativePaths.every((f) => typeof f.path === 'string' && f.path.length > 0)) {
        await runWithConflictCheck(
          plan,
          withNativePaths.map((f) => ({
            path: f.path!,
            name: f.name,
            isDirectory: false,
            size: f.size,
            mtimeMs: f.lastModified
          })),
          (items, renameMap, backupBeforeOverwrite) =>
            enqueuePlan(plan, items, { renameMap, backupBeforeOverwrite, fromFinder: true }),
          (conflict) => diffForPlan(plan, conflict)
        )
        return
      }

      // Path B: isolated frame without File.path -> the panel uploads the file contents in chunks.
      // The conflict dialog shows the file by name; a dropped file has no local path to diff against.
      const fileByItem = new Map<TransferItem, File>()
      const items = files.map((f) => {
        const item: TransferItem = { path: f.name, name: f.name, isDirectory: false, size: f.size, mtimeMs: f.lastModified }
        fileByItem.set(item, f)
        return item
      })
      await runWithConflictCheck(
        plan,
        items,
        async (chosen, renameMap, backupBeforeOverwrite, approvedOverwrites) => {
          uploadFileBlobs(
            plan,
            chosen.map((item) => ({
              file: fileByItem.get(item)!,
              name: renameMap?.[item.path] || item.name,
              allowOverwrite: Boolean(approvedOverwrites?.has(item.path))
            })),
            Boolean(backupBeforeOverwrite)
          )
        },
        () => Promise.reject(new Error(t('app.finder.diffUnavailable')))
      )
    },
    [diffForPlan, enqueuePlan, getPane, isEndpointConnected, notify, runWithConflictCheck, takeTarget, uploadFileBlobs]
  )

  const handleTransferAction = useCallback(
    async (
      action: 'pause' | 'resume' | 'cancel' | 'retry' | 'remove' | 'pauseAll' | 'resumeAll' | 'clearCompleted',
      transferId?: string
    ) => {
      try {
        const res = await requestWorker('transfers.action', { action, transferId })
        setTransfers(res.snapshot)
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), true)
      }
    },
    [notify]
  )

  /** A row's action: queue transfers go to the worker, the panel's own uploads to their queue. */
  const handleRowAction = useCallback(
    (action: TransferRowAction, row: TransferRow) => {
      if (row.origin === 'panel') {
        const queue = panelUploadQueueRef.current!
        if (action === 'cancel') queue.cancel(row.id)
        else if (action === 'retry') queue.retry(row.id)
        else if (action === 'remove') queue.remove(row.id)
        return
      }
      void handleTransferAction(action, row.id)
    },
    [handleTransferAction]
  )

  const handleBulkAction = useCallback(
    (action: TransferBulkAction) => {
      if (action === 'clearCompleted') panelUploadQueueRef.current!.clearCompleted()
      void handleTransferAction(action)
    },
    [handleTransferAction]
  )

  const handleSetPriority = useCallback(async (transferId: string, priority: TransferPriority) => {
    const res = await requestWorker('transfers.setPriority', { transferId, priority })
    setTransfers(res.snapshot)
  }, [])

  const handleReorder = useCallback(
    async (transferId: string, move: 'top' | 'up' | 'down' | 'bottom') => {
      const res = await requestWorker('transfers.reorder', { transferId, move })
      setTransfers(res.snapshot)
    },
    []
  )

  const handleSaveHost = async (input: SaveHostInput, attachToPane?: PaneId) => {
    const res = await requestWorker('hosts.save', input)
    setHosts(res.hosts)
    hostsRef.current = res.hosts
    if (res.host) {
      await connectHostById(res.host.id, {
        forceReconnect: true,
        attachToPane: attachToPane || 'right'
      })
    }
  }

  const handleDeleteHost = async (hostId: string) => {
    const res = await requestWorker('hosts.delete', { hostId })
    setHosts(res.hosts)
    hostsRef.current = res.hosts
    setHostStates((prev) => {
      const copy = { ...prev }
      delete copy[hostId]
      return copy
    })
    for (const paneId of ['left', 'right'] as PaneId[]) {
      const ep = getPane(paneId).endpoint
      if (ep?.kind === 'remote' && ep.hostId === hostId) {
        const next: PaneEndpoint | null = paneId === 'left' ? { kind: 'local' } : null
        patchPane(paneId, (prev) => switchPaneEndpoint(prev, next, next ? localHomeRef.current : '.'))
        savePane(paneId, next)
        if (next) void loadPaneDirectory(paneId, next, lastLocalPathRef.current || localHomeRef.current || undefined)
      }
    }
    notify(t('app.hosts.removed'))
  }

  // === Follow workspace & bookmarks ===
  const workspaceFollow = useWorkspaceFollow({
    getPane,
    patchPane,
    loadPaneDirectory: listPaneDirectory,
    claimPane,
    connectHost: async (hostId) => {
      await connectHostById(hostId, { silent: true, autoAttach: false })
      return hostStatesRef.current[hostId]?.state === 'connected'
    },
    navTokens: navTokensRef.current,
    notify,
    hostsRef,
    hostStatesRef,
    localHomeRef,
    saveEndpoint: savePane
  })

  /** The header's "Go to workspace": a local workspace in the local pane, a remote one in the right pane. */
  const handleGoToWorkspace = async () => {
    const paneId: PaneId =
      workspaceFollow.target?.kind === 'local'
        ? leftPaneRef.current.endpoint?.kind !== 'local' && rightPaneRef.current.endpoint?.kind === 'local'
          ? 'right'
          : 'left'
        : 'right'
    if (effectiveLayout === 'tabs' && workspaceFollow.target) selectTab(paneId === 'left' ? 'local' : 'remote')
    await workspaceFollow.goTo(paneId)
  }

  const handleAddBookmark = async (paneId: PaneId, path: string) => {
    const endpoint = takeTarget(paneId)
    if (!endpoint || !path) return
    try {
      const res = await requestWorker('bookmarks.add', {
        side: endpoint.kind,
        path,
        label: posixBasename(path) || path,
        hostId: endpoint.kind === 'remote' ? endpoint.hostId : undefined
      })
      setBookmarks(res.bookmarks)
      notify(t(res.added ? 'app.bookmarks.added' : 'app.bookmarks.exists', { path: res.bookmark.path }))
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  const handleRemoveBookmark = async (id: string) => {
    try {
      const res = await requestWorker('bookmarks.remove', { id })
      setBookmarks(res.bookmarks)
      notify(t('app.bookmarks.removed'))
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true)
    }
  }

  /** Opens a bookmark: navigates a connected pane, or connects the pane's host there first. */
  const openBookmark = (paneId: PaneId, path: string) => {
    const ep = getPane(paneId).endpoint
    if (ep?.kind === 'remote' && !isEndpointConnected(ep)) {
      void connectHostById(ep.hostId, { attachToPane: paneId, overrideRemotePath: path })
      return
    }
    void navigatePane(paneId, path)
  }

  /** Saved sync pairs from the sync worker; none when this worker has no `sync.pairs.list`. */
  const loadSyncPairs = useCallback(async (): Promise<SyncPairSummary[]> => {
    const request = orca.plugin.request as unknown as (name: string) => Promise<unknown>
    const res = (await request('sync.pairs.list').catch(() => null)) as { pairs?: unknown } | null
    if (!res || !Array.isArray(res.pairs)) return []
    return res.pairs.filter(
      (p): p is SyncPairSummary =>
        !!p &&
        typeof p === 'object' &&
        typeof (p as SyncPairSummary).id === 'string' &&
        typeof (p as SyncPairSummary).localPath === 'string' &&
        typeof (p as SyncPairSummary).remoteHostId === 'string' &&
        typeof (p as SyncPairSummary).remotePath === 'string'
    )
  }, [])

  // The integrator connects this to the sync dialog.
  const openSyncPair = (pair: SyncPairSummary) => openSyncDialog(pair)

  const refreshHostsList = useCallback(() => {
    void requestWorker('hosts.list')
      .then((r) => {
        setHosts(r.hosts)
        hostsRef.current = r.hosts
        setHostStates(r.hostStates)
        hostStatesRef.current = r.hostStates
        notify(t('app.hosts.refreshed', { count: r.hosts.length }))
      })
      .catch((err) => notify(err instanceof Error ? err.message : String(err), true))
  }, [notify])

  // Real overall SFTP connection status across deduplicated hosts
  const displayHosts = useMemo(() => {
    const inUse = new Set<string>()
    if (leftPane.endpoint?.kind === 'remote') inUse.add(leftPane.endpoint.hostId)
    if (rightPane.endpoint?.kind === 'remote') inUse.add(rightPane.endpoint.hostId)
    return deduplicateHostsForDisplay(hosts, hostStates, inUse)
  }, [hosts, hostStates, leftPane.endpoint, rightPane.endpoint])

  const connectedHostCount = useMemo(
    () => displayHosts.filter((h) => hostStates[h.id]?.state === 'connected').length,
    [displayHosts, hostStates]
  )
  const anyConnecting = useMemo(
    () => displayHosts.some((h) => hostStates[h.id]?.state === 'connecting'),
    [displayHosts, hostStates]
  )
  const overallStatus: HostConnectionState = anyConnecting
    ? 'connecting'
    : connectedHostCount > 0
      ? 'connected'
      : 'disconnected'

  // Responsive layout breakpoints
  const canSplit = viewportWidth >= 520
  const effectiveLayout: LayoutMode = layout === 'split' && canSplit ? 'split' : 'tabs'
  const useCompactTabMenu = effectiveLayout === 'tabs' && viewportWidth < 370
  const useShortTabLabel = effectiveLayout === 'tabs' && viewportWidth < 430
  const minRatio = Math.min(50, Math.max(25, 24500 / viewportWidth))
  const visibleRatio = Math.max(minRatio, Math.min(100 - minRatio, splitRatio))
  // The toolbars must have the same height even with an asymmetric split.
  const narrowPanes = effectiveLayout === 'split'
    ? viewportWidth * Math.min(visibleRatio, 100 - visibleRatio) / 100 < 350
    : viewportWidth < 350

  // Queue transfers and the panel's own uploads, as the strip and the transfer list show them
  const transferRows = useMemo(() => mergeTransferRows(transfers, panelUploads), [transfers, panelUploads])
  const transferSummary = useMemo(() => stripSummary(transferRows), [transferRows])
  const pendingRows = transferSummary.running + transferSummary.queued

  // The split layout shows a one-line strip; the full list opens on request or when a transfer fails.
  const showTransferStrip = effectiveLayout === 'split' && !drawerOpen && transferRows.length > 0
  transferStripVisibleRef.current = effectiveLayout === 'split' && (drawerOpen || transferRows.length > 0)

  useEffect(() => {
    const seen = seenErrorIdsRef.current
    const current = errorIds(transferRows)
    const fresh = current.filter((id) => !seen.has(id))
    seenErrorIdsRef.current = new Set(current)
    // Opening the drawer moves no focus: typing in a dialog or the path field goes on undisturbed.
    if (fresh.length && effectiveLayout === 'split') setDrawerOpen(true)
  }, [transferRows, effectiveLayout])

  // Toasts and archive jobs float above the bottom chrome (pane footers, transfer strip or drawer,
  // workspace line), so they never cover its controls.
  useLayoutEffect(() => {
    const chrome = document.querySelectorAll<HTMLElement>(
      '.pane-footer, .tx-strip, .transfer-drawer, .follow-status-line'
    )
    let top = window.innerHeight
    chrome.forEach((el) => {
      const r = el.getBoundingClientRect()
      if (r.height > 0) top = Math.min(top, r.top)
    })
    const reserve = `${Math.max(0, Math.round(window.innerHeight - top))}px`
    if (document.documentElement.style.getPropertyValue('--bottom-reserve') !== reserve) {
      document.documentElement.style.setProperty('--bottom-reserve', reserve)
    }
  })

  const showTransferErrors = () => {
    setTransferFilter('errors')
    if (effectiveLayout === 'split') setDrawerOpen(true)
    else selectTab('transfers')
  }

  const renderTransferBadge = () => {
    if (pendingRows > 0) {
      return (
        <>
          <span class="tab-dot" />
          <span class="tab-badge">{pendingRows}</span>
          {transferSummary.errors > 0 && <span class="tab-badge error">{transferSummary.errors}</span>}
        </>
      )
    }
    if (transferSummary.errors > 0) {
      return <span class="tab-badge error">{transferSummary.errors}</span>
    }
    if (transferSummary.paused > 0) {
      return <span class="tab-badge paused">{transferSummary.paused}</span>
    }
    return null
  }

  const transferPanelEl = (onCollapse?: () => void) => (
    <TransferPanel
      rows={transferRows}
      onRowAction={handleRowAction}
      onBulkAction={handleBulkAction}
      onSetPriority={(id, p) => void handleSetPriority(id, p)}
      onReorder={(id, m) => void handleReorder(id, m)}
      onCollapse={onCollapse}
      filter={transferFilter}
      onFilterChange={setTransferFilter}
    />
  )

  // Folder sync compares the folders the two panes list
  const leftSyncFolder = syncEndpointOf(leftPane.listedEndpoint, leftPane.path)
  const rightSyncFolder = syncEndpointOf(rightPane.listedEndpoint, rightPane.path)

  const leftTitle = getEndpointTitle(leftPane.endpoint)
  const rightTitle = getEndpointTitle(rightPane.endpoint)
  const leftConnected = isEndpointConnected(leftPane.endpoint, hostStates)
  const rightConnected = isEndpointConnected(rightPane.endpoint, hostStates)
  const leftToRightDir = computeDirection(leftPane.endpoint, rightPane.endpoint)
  const rightToLeftDir = computeDirection(rightPane.endpoint, leftPane.endpoint)
  const canTransferLeftToRight = Boolean(leftToRightDir && leftConnected && rightConnected)
  const canTransferRightToLeft = Boolean(rightToLeftDir && leftConnected && rightConnected)

  // Context menu actions go to the endpoint its entries were listed from, or are refused
  const menuFrom = contextMenu?.from ?? null
  const openPaneModal = (paneId: PaneId, make: (endpoint: PaneEndpoint, path: string) => PaneModal) => {
    const endpoint = takeTarget(paneId, menuFrom)
    if (endpoint) setModal(make(endpoint, getPane(paneId).path))
  }

  /** Extracts an archive of `paneId`'s endpoint; existing files are handled according to `mode`. */
  const runExtract = async (
    paneId: PaneId,
    from: PaneEndpoint,
    entry: FileEntry,
    opts: { destinationDir: string; createSubfolder: boolean; subfolderName?: string; mode: ExtractMode }
  ): Promise<void> => {
    const endpoint = requireTarget(paneId, from)
    // Resolves once the job started (invalid input is rejected here); the job bar shows the rest.
    const res = await requestWorker('fs.extract', {
      side: endpoint.kind,
      archivePath: entry.path,
      ...opts,
      hostId: endpoint.kind === 'remote' ? endpoint.hostId : undefined
    })
    void followArchiveJob(res.jobId, t('app.extract.running', { name: entry.name })).then(async (state) => {
      if (state.status === 'done') notify(t('app.extract.done', { path: res.extractedTo }))
      else if (state.status === 'cancelled') notify(t('app.extract.cancelled', { path: res.extractedTo }))
      else notifyJobProblem(state)
      await refreshPane(paneId)
    })
  }

  /** Compresses `entries` of `paneId` into `archiveName`; `replace` replaces an existing archive. */
  const runCompress = async (
    paneId: PaneId,
    from: PaneEndpoint,
    cwd: string,
    entries: FileEntry[],
    archiveName: string,
    format: ArchiveFormat,
    replace: boolean
  ): Promise<void> => {
    const endpoint = requireTarget(paneId, from)
    const res = await requestWorker('fs.compress', {
      side: endpoint.kind,
      cwd,
      names: entries.map((e) => e.name),
      archiveName,
      format,
      replace,
      hostId: endpoint.kind === 'remote' ? endpoint.hostId : undefined
    })
    const name = posixBasename(res.archivePath)
    void followArchiveJob(res.jobId, t('app.compress.running', { name })).then(async (state) => {
      if (state.status === 'done') notify(t('app.compress.done', { name }))
      else if (state.status === 'cancelled') notify(t('app.compress.cancelled', { name }))
      else notifyJobProblem(state)
      await refreshPane(paneId)
    })
  }

  /**
   * Checks the archive name first: an existing archive opens the conflict dialog instead of being
   * replaced. Resolves to `false` when that dialog took over.
   */
  const compressOrAsk = async (
    paneId: PaneId,
    from: PaneEndpoint,
    cwd: string,
    entries: FileEntry[],
    archiveName: string,
    format: ArchiveFormat
  ): Promise<boolean> => {
    const endpoint = requireTarget(paneId, from)
    const side = endpoint.kind
    const check = await requestWorker('fs.compressCheck', {
      side,
      cwd,
      names: entries.map((e) => e.name),
      archiveName,
      format,
      hostId: endpoint.kind === 'remote' ? endpoint.hostId : undefined
    })
    if (check.exists) {
      setModal({ kind: 'compressConflict', paneId, side, endpoint, path: cwd, cwd, entries, format, check })
      return false
    }
    await runCompress(paneId, endpoint, cwd, entries, check.archiveName, format, false)
    return true
  }

  const contextCallbacks = {
    onClose: () => setContextMenu(null),
    // Open terminal here, Hand to an agent (terminal-agent-actions.ts, AgentHandoffDialog.tsx)
    onOpenTerminal: (paneId: PaneId, entry: FileEntry | null) => {
      const endpoint = takeTarget(paneId, menuFrom)
      if (endpoint) void openTerminalHere(endpoint, entry?.path ?? getPane(paneId).path, entry ? entry.isDirectory : true, notify)
    },
    onHandToAgent: (paneId: PaneId, entry: FileEntry) => {
      const endpoint = takeTarget(paneId, menuFrom)
      if (endpoint) setHandoffTarget({ endpoint, path: entry.path })
    },
    onOpenFolder: (paneId: PaneId, entry: FileEntry) => {
      if (takeTarget(paneId, menuFrom)) void navigatePane(paneId, entry.path, { kind: 'enter', name: entry.name })
    },
    onTransfer: (paneId: PaneId, entries: FileEntry[], priority: 'high' | 'normal' = 'normal') => {
      void enqueueTransfer(paneId, entries, priority, menuFrom)
    },
    onEdit: (paneId: PaneId, entry: FileEntry, forceText = false) => {
      void openEditorForEntry(paneId, entry, forceText, menuFrom)
    },
    onPreviewImage: (paneId: PaneId, entry: FileEntry) => {
      void openImagePreview(paneId, entry, menuFrom)
    },
    onTailLog: (paneId: PaneId, entry: FileEntry) => {
      void openLogTail(paneId, entry, menuFrom)
    },
    onCompress: (paneId: PaneId, entries: FileEntry[], format: ArchiveFormat) => {
      openPaneModal(paneId, (endpoint, path) => ({
        kind: 'compress',
        paneId,
        side: endpoint.kind,
        endpoint,
        path,
        entries,
        defaultFormat: format
      }))
    },
    onExtract: (paneId: PaneId, entry: FileEntry, createSubfolder: boolean) => {
      const endpoint = takeTarget(paneId, menuFrom)
      if (!endpoint) return
      const side = endpoint.kind
      const hostId = endpoint.kind === 'remote' ? endpoint.hostId : undefined
      const destinationDir = getPane(paneId).path
      // Look before extracting: existing files are never overwritten without asking.
      void requestWorker('fs.extractCheck', { side, archivePath: entry.path, destinationDir, createSubfolder, hostId })
        .then(async ({ jobId }) => {
          // Listing a large archive can take long: it is a job with a Cancel action, too.
          const state = await followArchiveJob(jobId, t('app.extractCheck.running', { name: entry.name }))
          if (state.status === 'cancelled') {
            notify(t('app.extractCheck.cancelled'))
            return
          }
          if (state.status !== 'done' || !state.check) {
            notifyJobProblem(state)
            return
          }
          const check = state.check
          if (check.checked && check.conflictCount === 0 && !check.truncated) {
            await runExtract(paneId, endpoint, entry, { destinationDir, createSubfolder, mode: 'keep' })
            return
          }
          setModal({
            kind: 'extractConflict',
            paneId,
            side,
            endpoint,
            path: destinationDir,
            entry,
            destinationDir,
            createSubfolder,
            check
          })
        })
        .catch((err) => notify(err instanceof Error ? err.message : String(err), true))
    },
    onNewFolder: (paneId: PaneId) => {
      openPaneModal(paneId, (endpoint, path) => ({ kind: 'mkdir', paneId, side: endpoint.kind, endpoint, path }))
    },
    onNewFile: (paneId: PaneId) => {
      openPaneModal(paneId, (endpoint, path) => ({ kind: 'newFile', paneId, side: endpoint.kind, endpoint, path }))
    },
    onRename: (paneId: PaneId, entry: FileEntry) => {
      openPaneModal(paneId, (endpoint, path) => ({ kind: 'rename', paneId, side: endpoint.kind, endpoint, path, entry }))
    },
    onChmod: (paneId: PaneId, entry: FileEntry) => {
      openPaneModal(paneId, (endpoint, path) => ({ kind: 'chmod', paneId, side: endpoint.kind, endpoint, path, entry }))
    },
    onCopyPath: (entry: FileEntry) => {
      void copyText(entry.path).then((copied) => notify(t(copied ? 'app.copyPath.done' : 'app.copyPath.failed'), !copied))
    },
    onDelete: (paneId: PaneId, entries: FileEntry[]) => {
      openPaneModal(paneId, (endpoint, path) => ({ kind: 'delete', paneId, side: endpoint.kind, endpoint, path, entries }))
    },
    onRefresh: (paneId: PaneId) => void refreshPane(paneId, { recover: true }),
    onBookmarkFolder: (paneId: PaneId, entry: FileEntry | null) => {
      const folder = !entry ? getPane(paneId).path : entry.isDirectory ? entry.path : posixDirname(entry.path)
      void handleAddBookmark(paneId, folder)
    },
    canTransfer: contextMenu
      ? contextMenu.paneId === 'left'
        ? canTransferLeftToRight
        : canTransferRightToLeft
      : false
  }

  const handleOpenSearchResult = useCallback(
    async (paneId: PaneId, res: SearchResultEntry, searchedOn: PaneEndpoint | null) => {
      if (!takeTarget(paneId, searchedOn)) return
      if (res.isDirectory) {
        await navigatePane(paneId, res.path)
        return
      }
      await navigatePane(paneId, res.parentDir)
      if (res.isImage) {
        await openImagePreview(paneId, { path: res.path, name: res.name }, searchedOn)
      } else if (res.isEditableText) {
        await openEditorForEntry(
          paneId,
          {
            name: res.name,
            path: res.path,
            isDirectory: false,
            isSymlink: false,
            size: 0,
            mtimeMs: 0,
            mode: 0,
            permissions: '',
            isHidden: res.name.startsWith('.'),
            isArchive: false,
            archiveType: null,
            isEditableText: true
          },
          false,
          searchedOn
        )
      }
    },
    [navigatePane, openEditorForEntry, openImagePreview, takeTarget]
  )

  const focusedPane = effectiveLayout === 'split' ? activePane : activeTab === 'remote' ? 'right' : 'left'
  const focusFiles = (id: PaneId) => {
    const pane = document.querySelector<HTMLElement>(`[data-pane="${id}"]`)
    const content = pane?.querySelector<HTMLElement>('[role=listbox]') ?? pane?.querySelector('button')
    content?.focus({ preventScroll: true })
  }
  const overlay = !!(modal || editorState || previewState || tailSession || connectionsOpen || hubOpen || contextMenu || handoffTarget)
  useLayoutEffect(() => {
    if (!overlay && document.activeElement === document.body) focusFiles(focusedPane)
  }, [overlay, focusedPane, effectiveLayout, activeTab])
  useLayoutEffect(() => {
    if (!modal) return
    document.querySelector<HTMLElement>('.modal-card [data-initial-focus="true"], .modal-card [autofocus]')?.focus()
  }, [modal])
  const buildPaneElement = (paneId: PaneId) => {
    const pane = paneId === 'left' ? leftPane : rightPane
    const otherId = otherPaneId(paneId)
    const ep = pane.endpoint
    const side = ep?.kind === 'remote' ? 'remote' : 'local'
    const title = paneId === 'left' ? leftTitle : rightTitle
    const otherTitle = paneId === 'left' ? rightTitle : leftTitle
    const connected = paneId === 'left' ? leftConnected : rightConnected
    const transferDir = paneId === 'left' ? leftToRightDir : rightToLeftDir
    const canTransfer = paneId === 'left' ? canTransferLeftToRight : canTransferRightToLeft
    const narrow = narrowPanes
    const hostId = ep?.kind === 'remote' ? ep.hostId : undefined
    const profile = hostId ? hosts.find((h) => h.id === hostId) : undefined
    // The endpoint the shown entries were listed from; actions on them are checked against it
    const from = paneActionTarget(pane)

    const transferLabel =
      transferDir === 'remote-to-remote'
        ? t('app.pane.sendTo', { target: otherTitle })
        : transferDir === 'download'
          ? t('app.pane.downloadToLocal')
          : t('app.pane.sendTo', { target: otherTitle })
    const transferIcon: 'upload' | 'download' | 'arrows-up-down' =
      transferDir === 'remote-to-remote'
        ? 'arrows-up-down'
        : transferDir === 'download'
          ? 'download'
          : 'upload'

    const workspaceHere = workspaceForPane(workspaceFollow.target, paneId, hostId ?? null, side === 'local')
    const focusedWorkspace = workspaceFollow.target
    const workspaceButton = (
      <WorkspaceButton
        paneId={paneId}
        workspaceName={focusedWorkspace?.name ?? null}
        auto={workspaceFollow.follow?.[paneId] ?? null}
        onGo={() => void workspaceFollow.goTo(paneId)}
        onToggleAuto={(on) => workspaceFollow.setFollow(paneId, on)}
      />
    )
    const headerAccessory = (
      <PaneWorkspaceBar
        workspaceHere={workspaceHere?.name ?? null}
        narrow={narrow}
      >
        <BookmarksMenu
          side={side}
          hostId={hostId ?? null}
          hostLabel={side === 'local' ? t('app.endpoint.local') : title}
          currentPath={from ? pane.path : ''}
          bookmarks={bookmarksOfHost(bookmarks, side, hostId)}
          activeWorkspace={workspaceHere ? { name: workspaceHere.name, path: workspaceHere.path } : null}
          hostName={(id) => hosts.find((h) => h.id === id)?.name || id}
          narrow={narrow}
          onNavigate={(p) => openBookmark(paneId, p)}
          onAdd={(p) => void handleAddBookmark(paneId, p)}
          onRemove={(id) => void handleRemoveBookmark(id)}
          loadSyncPairs={loadSyncPairs}
          onOpenSyncPair={openSyncPair}
        />
      </PaneWorkspaceBar>
    )

    return (
      <FilePane
        paneId={paneId}
        commandSlot={commandSlot}
        active={focusedPane === paneId && (effectiveLayout === 'split' || activeTab !== 'transfers')}
        blocked={overlay}
        onActivate={() => setActivePane(paneId)}
        onSwitch={() => {
          setActivePane(otherId)
          if (effectiveLayout === 'tabs') selectTab(otherId === 'left' ? 'local' : 'remote')
          requestAnimationFrame(() => focusFiles(otherId))
        }}
        targetPath={getPane(otherId).path}
        onCommand={(action, entries) => {
          if (overlay || !from) return
          const entry = entries[0]
          if (action === 'view') {
            if (entry.isImage) void openImagePreview(paneId, entry, from)
            else if (entry.isEditableText) void openEditorForEntry(paneId, entry, false, from, true)
            else setModal({ kind: 'details', host: title, entry })
          } else if (action === 'edit') void openEditorForEntry(paneId, entry, false, from)
          else if (action === 'copy' || action === 'move') {
            const plan = planTransfer(paneId, from)
            if (plan) setModal({ kind: 'transfer', plan, paneId, entries, move: action === 'move' })
          } else if (action === 'mkdir') setModal({ kind: 'mkdir', endpoint: from, paneId, side, path: pane.path })
          else if (action === 'delete') setModal({ kind: 'delete', endpoint: from, paneId, side, path: pane.path, entries })
        }}
        side={side}
        endpoint={ep}
        title={title}
        hostState={hostId ? hostStates[hostId] : undefined}
        hosts={hosts}
        hostStates={hostStates}
        otherPaneTitle={otherTitle}
        transferDirection={transferDir}
        path={pane.path}
        homePath={pane.homePath}
        workspaceButton={workspaceButton}
        entries={pane.entries}
        loading={pane.loading}
        error={pane.error}
        connected={connected}
        showHidden={pane.showHidden}
        narrow={narrow}
        headerAccessory={headerAccessory}
        selectedPaths={pane.selected}
        onSelectEndpoint={(nextEp) => void selectPaneEndpoint(paneId, nextEp)}
        onOpenConnectionsManager={() => setConnectionsOpen(true)}
        onToggleHidden={() => patchPane(paneId, (prev) => ({ ...prev, showHidden: !prev.showHidden }))}
        onNavigate={(p, rel) => void navigatePane(paneId, p, rel)}
        onRefresh={() => void refreshPane(paneId, { recover: true })}
        onSelectChange={(next) => patchPane(paneId, { selected: next })}
        onOpenEntry={(entry) => {
          if (entry.isDirectory) void navigatePane(paneId, entry.path, { kind: 'enter', name: entry.name })
          else if (entry.isImage) void openImagePreview(paneId, entry, from)
          else if (entry.isEditableText) void openEditorForEntry(paneId, entry, false, from)
          else setModal({ kind: 'details', host: title, entry })
        }}
        onContextMenu={(e, entries) =>
          setContextMenu({
            x: e.clientX,
            y: e.clientY,
            paneId,
            transferLabel,
            transferIcon,
            entries,
            from
          })
        }
        onTransferSelected={(entries) => {
          const plan = planTransfer(paneId, from)
          if (plan) setModal({ kind: 'transfer', plan, paneId, entries, move: false })
        }}
        onDropFromOtherPane={(entries, draggedFrom) => void enqueueTransfer(otherId, entries, 'normal', draggedFrom)}
        onDropExternalFiles={
          side === 'remote' ? (files) => void uploadExternalFinderFiles(paneId, files, from) : undefined
        }
        onRecursiveSearch={(q, signal) =>
          requestWorker(
            'fs.search',
            {
              side,
              rootPath: pane.path || pane.homePath || '.',
              query: q,
              hostId
            },
            { signal }
          )
        }
        onOpenSearchResult={(res) => void handleOpenSearchResult(paneId, res, from)}
        canTransfer={canTransfer && !!from && !!paneActionTarget(getPane(otherId)) && !getPane(otherId).loading}
        disconnectedAction={
          profile
            ? {
                label: profile.needsSshBinding
                  ? t('app.pane.bindSsh', { host: profile.name })
                  : t('app.pane.connectTo', { host: profile.name }),
                hint: profile.needsSshBinding
                  ? t('app.pane.bindSshHint', {
                      endpoint: profile.hostname || t('app.pane.endpointFallback')
                    })
                  : t('app.pane.readyHint', { host: profile.name, source: profile.sourceLabel }),
                onClick: () => void connectHostById(profile.id, { attachToPane: paneId }),
                secondaryLabel: t('app.pane.manageHosts'),
                onSecondaryClick: () => setConnectionsOpen(true)
              }
            : {
                label: t('app.pane.manageConnections'),
                hint: t('app.pane.noEndpointHint'),
                onClick: () => setConnectionsOpen(true),
                secondaryLabel: t('app.pane.newConnection'),
                onSecondaryClick: () => setModal({ kind: 'host', attachToPane: paneId })
              }
        }
      />
    )
  }

  const leftPaneEl = buildPaneElement('left')
  const rightPaneEl = buildPaneElement('right')

  const leftTabLabel = leftPane.endpoint?.kind === 'remote' ? leftTitle : t('app.endpoint.local')
  const rightTabLabel = rightPane.endpoint?.kind === 'remote' ? rightTitle : rightPane.endpoint?.kind === 'local' ? t('app.endpoint.local') : t('app.endpoint.remote')
  const activeTabLabel =
    activeTab === 'local' ? leftTabLabel : activeTab === 'remote' ? rightTabLabel : t('app.tabs.transfers')

  const leftRemoteState: HostConnectionState | null =
    leftPane.endpoint?.kind === 'remote'
      ? hostStates[leftPane.endpoint.hostId]?.state || 'disconnected'
      : null
  const rightRemoteState: HostConnectionState | null =
    rightPane.endpoint?.kind === 'remote'
      ? hostStates[rightPane.endpoint.hostId]?.state || 'disconnected'
      : null

  return (
    <div class="app">
      {/* Permanently Fixed Single-Row Top Header */}
      <div class="header" inert={!!modal || !!handoffTarget}>
        <div class="header-top">
          <div class="header-title-group">
            <span
              class={`status-dot ${dotClassForState(overallStatus)}`}
              title={
                overallStatus === 'connected'
                  ? t('app.header.status.connected', { count: connectedHostCount })
                  : overallStatus === 'connecting'
                    ? t('app.header.status.connecting')
                    : t('app.header.status.none')
              }
            />
            <span class="header-title">{viewportWidth < 340 ? 'SFTP' : 'SFTP Commander'}</span>
            {viewportWidth >= 430 && (
              <button
                class={`header-conn-pill ${connectionsOpen ? 'active' : ''}`}
                title={t('app.header.connectionsPill')}
                onClick={() => {
                  setHubOpen(false)
                  setConnectionsOpen((v) => !v)
                }}
              >
                {overallStatus === 'connecting'
                  ? t('app.header.connecting')
                  : connectedHostCount > 0
                    ? t('app.header.onlineCount', { count: connectedHostCount })
                    : t('app.header.offline')}
              </button>
            )}
          </div>

          <div class="header-actions">
            <SyncFolderButton
              enabled={canSyncFolders(leftSyncFolder, rightSyncFolder)}
              compact={viewportWidth < 640}
            />
            {effectiveLayout === 'split' && (
              <>
                <button
                  class={`icon-btn ${syncBrowsing ? 'icon-btn-accent' : ''}`}
                  title={
                    syncBrowsing
                      ? t('app.header.syncOn', { left: leftTitle, right: rightTitle })
                      : t('app.header.syncOff', { left: leftTitle, right: rightTitle })
                  }
                  onClick={toggleSyncBrowsing}
                >
                  <Icon name="link" size={14} />
                </button>
                <button
                  class={`icon-btn ${drawerOpen ? 'active' : ''}`}
                  title={t('app.header.transferQueue')}
                  onClick={() => {
                    setConnectionsOpen(false)
                    setDrawerOpen((v) => !v)
                  }}
                >
                  <Icon name="arrows-up-down" size={14} />
                  {transferSummary.errors > 0 ? (
                    <span class="icon-corner-badge error">{transferSummary.errors}</span>
                  ) : pendingRows > 0 ? (
                    <span class="icon-corner-badge">{pendingRows}</span>
                  ) : transferSummary.paused > 0 ? (
                    <span class="icon-corner-badge paused">{transferSummary.paused}</span>
                  ) : null}
                </button>
              </>
            )}
            <button
              class="icon-btn"
              title={t('app.header.goToWorkspace')}
              onClick={() => {
                setConnectionsOpen(false)
                void handleGoToWorkspace()
              }}
            >
              <Icon name="crosshair" size={14} />
            </button>
            {viewportWidth < 430 && (
              <button
                class={`icon-btn ${connectionsOpen ? 'icon-btn-accent' : ''}`}
                title={t('app.header.connections')}
                onClick={() => {
                  setHubOpen(false)
                  setConnectionsOpen((v) => !v)
                }}
              >
                <Icon name="server" size={14} />
              </button>
            )}
            <button
              class={`icon-btn ${hubOpen ? 'icon-btn-accent' : ''}`}
              title={t('app.header.quickHub')}
              onClick={() => setHubOpen((v) => !v)}
            >
              <Icon name="zap" size={14} />
            </button>
            {canSplit && (
              <button
                class={`icon-btn ${effectiveLayout === 'split' ? 'active' : ''}`}
                title={
                  effectiveLayout === 'tabs'
                      ? t('app.header.layoutToSplit')
                      : t('app.header.layoutToTabs')
                }
                onClick={() => {
                  setConnectionsOpen(false)
                  toggleLayout()
                }}
              >
                <Icon name={effectiveLayout === 'tabs' ? 'split' : 'tabs'} size={14} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Main Content Area below fixed header (overlays live inside here so header never disappears!) */}
      <div class="app-content" inert={!!modal || !!handoffTarget}>

      {/* Mode 1: Tabbed Layout (auto-used when < 520px or user selected Tabs) */}
      {effectiveLayout === 'tabs' && (
        <>
          {useCompactTabMenu ? (
            <div ref={compactMenuRef} class="compact-tab-menu-wrap">
              <button
                class="compact-tab-trigger"
                aria-expanded={compactTabMenuOpen}
                onClick={() => setCompactTabMenuOpen((v) => !v)}
              >
                <span class="compact-tab-trigger-left">
                  {activeTab === 'local' && leftRemoteState ? (
                    <span class={`status-dot sm ${dotClassForState(leftRemoteState)}`} />
                  ) : activeTab === 'remote' && rightRemoteState ? (
                    <span class={`status-dot sm ${dotClassForState(rightRemoteState)}`} />
                  ) : (
                    <Icon
                      name={activeTab === 'local' ? 'folder' : activeTab === 'remote' ? 'server' : 'arrows-up-down'}
                      size={13}
                    />
                  )}
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {activeTabLabel}
                  </span>
                  {activeTab !== 'transfers' && renderTransferBadge()}
                </span>
                <Icon name={compactTabMenuOpen ? 'chevron-up' : 'chevron-down'} size={14} />
              </button>

              {compactTabMenuOpen && (
                <div class="compact-tab-dropdown" role="menu">
                  <button
                    class={`compact-tab-option ${activeTab === 'local' ? 'active' : ''}`}
                    onClick={() => {
                      selectTab('local')
                      setCompactTabMenuOpen(false)
                    }}
                  >
                    <span class="compact-tab-trigger-left">
                      {leftRemoteState ? (
                        <span class={`status-dot sm ${dotClassForState(leftRemoteState)}`} />
                      ) : (
                        <Icon name="folder" size={13} />
                      )}
                      <span>{leftTabLabel}</span>
                    </span>
                    {activeTab === 'local' && <Icon name="check" size={13} />}
                  </button>
                  <button
                    class={`compact-tab-option ${activeTab === 'remote' ? 'active' : ''}`}
                    onClick={() => {
                      selectTab('remote')
                      setCompactTabMenuOpen(false)
                    }}
                  >
                    <span class="compact-tab-trigger-left">
                      {rightRemoteState ? (
                        <span class={`status-dot sm ${dotClassForState(rightRemoteState)}`} />
                      ) : (
                        <Icon name="server" size={13} />
                      )}
                      <span>{rightTabLabel}</span>
                    </span>
                    {activeTab === 'remote' && <Icon name="check" size={13} />}
                  </button>
                  <button
                    class={`compact-tab-option ${activeTab === 'transfers' ? 'active' : ''}`}
                    onClick={() => {
                      selectTab('transfers')
                      setCompactTabMenuOpen(false)
                    }}
                  >
                    <span class="compact-tab-trigger-left">
                      <Icon name="arrows-up-down" size={13} /> {t('app.tabs.transfers')}
                    </span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                      {renderTransferBadge()}
                      {activeTab === 'transfers' && <Icon name="check" size={13} />}
                    </span>
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div class="segmented-bar" role="tablist">
              <button
                role="tab"
                aria-selected={activeTab === 'local'}
                class={`seg-tab ${activeTab === 'local' ? 'active' : ''}`}
                onClick={() => selectTab('local')}
                title={leftTabLabel}
              >
                {leftRemoteState && <span class={`status-dot sm ${dotClassForState(leftRemoteState)}`} />}
                <span>{leftTabLabel}</span>
              </button>
              <button
                role="tab"
                aria-selected={activeTab === 'remote'}
                class={`seg-tab ${activeTab === 'remote' ? 'active' : ''}`}
                onClick={() => selectTab('remote')}
                title={rightTabLabel}
              >
                {rightRemoteState && <span class={`status-dot sm ${dotClassForState(rightRemoteState)}`} />}
                <span>{rightTabLabel}</span>
              </button>
              <button
                role="tab"
                aria-selected={activeTab === 'transfers'}
                class={`seg-tab ${activeTab === 'transfers' ? 'active' : ''}`}
                onClick={() => selectTab('transfers')}
                title={t('app.tabs.transferQueue')}
              >
                <span>{useShortTabLabel ? t('app.tabs.transfersShort') : t('app.tabs.transfers')}</span>
                {renderTransferBadge()}
              </button>
            </div>
          )}

          <div class="workspace-body">
            <div class="tab-pane" hidden={activeTab !== 'local'}>{leftPaneEl}</div>
            <div class="tab-pane" hidden={activeTab !== 'remote'}>{rightPaneEl}</div>
            {activeTab === 'transfers' && transferPanelEl()}
          </div>
        </>
      )}

      {/* Mode 2: Split Layout (active when >= 520px and Split chosen) */}
      {effectiveLayout === 'split' && (
        <div class="workspace-body">
          <div ref={splitContainerRef} class="split-container">
            <div class="split-pane" style={{ width: `${visibleRatio}%` }}>
              {leftPaneEl}
            </div>
            <div
              class={`split-divider ${draggingSplit ? 'dragging' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault()
                setDraggingSplit(true)
              }}
              title={t('app.split.dragToResize')}
            />
            <div class="split-pane" style={{ width: `${100 - visibleRatio}%` }}>
              {rightPaneEl}
            </div>
          </div>

          {showTransferStrip && (
            <TransferStrip
              summary={transferSummary}
              onDetails={() => setDrawerOpen(true)}
              onShowErrors={showTransferErrors}
              onPauseAll={() => void handleTransferAction('pauseAll')}
              onResumeAll={() => void handleTransferAction('resumeAll')}
              onClearDone={() => handleBulkAction('clearCompleted')}
            />
          )}
          {drawerOpen && (
            <div
              class={`transfer-drawer ${transferSummary.errors > 0 ? 'has-error' : pendingRows > 0 ? 'has-activity' : ''}`}
            >
              {transferPanelEl(() => setDrawerOpen(false))}
            </div>
          )}
        </div>
      )}

      <div class="command-slot" ref={setCommandSlot} />

      {/* Full-Panel Connections Manager Overlay */}
      {connectionsOpen && (
        <ConnectionsManager
          hosts={hosts}
          hostStates={hostStates}
          leftEndpoint={leftPane.endpoint || { kind: 'local' }}
          rightEndpoint={rightPane.endpoint}
          onClose={() => setConnectionsOpen(false)}
          onConnect={(id, force) => connectHostById(id, { forceReconnect: force })}
          onDisconnect={disconnectHostById}
          onAssignToPane={selectPaneEndpoint}
          onEditHost={(profile) => setModal({ kind: 'host', initial: profile })}
          onRefreshHosts={refreshHostsList}
        />
      )}

      {/* Shared Full-Panel Overlays: QuickEditor, ImagePreview, LogTailViewer */}
      {editorState && (
        <QuickEditor
          preview={editorState.preview}
          file={editorState.file}
          onSave={async (nextContent) => {
            const { file, paneId } = editorState
            // Leave editorState.file as loaded: a new payload would make the editor reload its text
            // and drop what the user typed while this save ran.
            await requestWorker('editor.write', {
              side: file.side,
              path: file.path,
              content: nextContent,
              hostId: file.hostId,
              lineEnding: file.lineEnding
            })
            notify(t('app.editor.saved', { name: file.name }))
            void refreshPane(paneId)
          }}
          onReload={async () => {
            const { file, paneId } = editorState
            const fresh = await requestWorker('editor.read', {
              side: file.side,
              path: file.path,
              hostId: file.hostId,
              forceText: true
            })
            setEditorState({ ...editorState, file: fresh })
            notify(t('app.editor.reloaded'))
          }}
          onClose={() => setEditorState(null)}
        />
      )}

      {previewState && (
        <ImagePreview
          image={previewState.image}
          canTransfer={previewState.paneId === 'left' ? canTransferLeftToRight : canTransferRightToLeft}
          onTransfer={() => {
            const { image, paneId, from } = previewState
            void enqueueTransfer(
              paneId,
              [
              {
                name: image.name,
                path: image.path,
                isDirectory: false,
                isSymlink: false,
                size: image.size,
                mtimeMs: Date.now(),
                mode: 0o100644,
                permissions: '',
                isHidden: image.name.startsWith('.'),
                isArchive: false,
                archiveType: null,
                isEditableText: false,
                isImage: true
              }
              ],
              'normal',
              from
            )
          }}
          onClose={() => setPreviewState(null)}
        />
      )}

      {tailSession && <LogTailViewer session={tailSession} onStop={closeLogTail} />}
      </div>

      {/* Floating Quick Hub Popover (triggered by Status Bar item or ⚡ button) */}
      {hubOpen && (
        <QuickHubPopover
          hosts={hosts}
          hostStates={hostStates}
          leftEndpoint={leftPane.endpoint || { kind: 'local' }}
          rightEndpoint={rightPane.endpoint}
          transfers={transfers}
          syncBrowsing={syncBrowsing}
          layout={effectiveLayout}
          canSplit={canSplit}
          onClose={() => setHubOpen(false)}
          onConnectHost={(id, force) => void connectHostById(id, { forceReconnect: force })}
          onDisconnectHost={(id) => void disconnectHostById(id)}
          onOpenConnectionsManager={() => setConnectionsOpen(true)}
          onToggleSync={toggleSyncBrowsing}
          onSyncWorkspace={() => void handleGoToWorkspace()}
          onToggleLayout={toggleLayout}
          onRefreshHosts={refreshHostsList}
          onNewHost={() => setModal({ kind: 'host' })}
          onAgentLinks={() => setModal({ kind: 'agentGuide' })}
          onOpenFullTransfers={() => {
            if (effectiveLayout === 'split') setDrawerOpen(true)
            else selectTab('transfers')
          }}
          onTransferAction={(a, id) => void handleTransferAction(a, id)}
        />
      )}

      {/* Right-click Context Menu */}
      {contextMenu && <ContextMenu menu={contextMenu} callbacks={contextCallbacks} />}
      {handoffTarget && (
        <AgentHandoffDialog
          target={handoffTarget}
          onClose={() => setHandoffTarget(null)}
          notify={notify}
          runGuide={runAgentGuide}
          onGuideInstalled={() => setGuideInstalled(true)}
        />
      )}

      {/* Modals */}
      {modal?.kind === 'host' && (
        <HostModal
          initial={modal.initial}
          onSave={(input) => handleSaveHost(input, modal.attachToPane)}
          onDelete={handleDeleteHost}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.kind === 'mkdir' && (
        <PromptModal
          title={t('app.mkdir.title', { endpoint: getEndpointTitle(modal.endpoint) })}
          label={t('app.mkdir.label')}
          placeholder={t('app.mkdir.placeholder')}
          confirmLabel={t('app.mkdir.confirm')}
          onConfirm={async (name) => {
            const endpoint = requireTarget(modal.paneId, modal.endpoint)
            await requestWorker('fs.mkdir', {
              side: endpoint.kind,
              parentPath: modal.path,
              name,
              hostId: endpoint.kind === 'remote' ? endpoint.hostId : undefined
            })
            notify(t('app.mkdir.done', { name }))
            await refreshPane(modal.paneId)
          }}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.kind === 'newFile' && (
        <PromptModal
          title={t('app.newFile.title', { endpoint: getEndpointTitle(modal.endpoint) })}
          label={t('app.newFile.label')}
          placeholder={t('app.newFile.placeholder')}
          confirmLabel={t('app.newFile.confirm')}
          onConfirm={async (name) => {
            const endpoint = requireTarget(modal.paneId, modal.endpoint)
            const hostId = endpoint.kind === 'remote' ? endpoint.hostId : undefined
            const res = await requestWorker('fs.createFile', {
              side: endpoint.kind,
              parentPath: modal.path,
              name,
              content: '',
              hostId
            })
            notify(t('app.newFile.done', { name }))
            await refreshPane(modal.paneId)
            setEditorState({
              paneId: modal.paneId,
              file: {
                side: endpoint.kind,
                hostId,
                path: res.createdPath,
                name,
                content: '',
                size: 0,
                mtimeMs: Date.now(),
                encoding: 'utf-8'
              }
            })
          }}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.kind === 'agentGuide' && (
        <AgentLinkSetupDialog
          hosts={displayHosts.filter((h) => hostStates[h.id]?.state === 'connected')}
          run={runAgentGuide}
          onInstalled={() => setGuideInstalled(true)}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.kind === 'rename' && (
        <PromptModal
          title={t('app.rename.action')}
          label={t('app.rename.label')}
          initialValue={modal.entry.name}
          confirmLabel={t('app.rename.action')}
          onConfirm={async (newName) => {
            const endpoint = requireTarget(modal.paneId, modal.endpoint)
            await requestWorker('fs.rename', {
              side: endpoint.kind,
              oldPath: modal.entry.path,
              newName,
              hostId: endpoint.kind === 'remote' ? endpoint.hostId : undefined
            })
            notify(t('app.rename.done', { name: newName }))
            await refreshPane(modal.paneId)
          }}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.kind === 'chmod' && (
        <PromptModal
          title={t('app.chmod.title', { name: modal.entry.name })}
          description={t('app.chmod.current', {
            permissions: modal.entry.permissions,
            octal: formatModeOctal(modal.entry.mode)
          })}
          label={t('app.chmod.label')}
          initialValue={formatModeOctal(modal.entry.mode)}
          confirmLabel={t('app.chmod.confirm')}
          onConfirm={async (mode) => {
            const endpoint = requireTarget(modal.paneId, modal.endpoint)
            await requestWorker('fs.chmod', {
              side: endpoint.kind,
              path: modal.entry.path,
              mode,
              hostId: endpoint.kind === 'remote' ? endpoint.hostId : undefined
            })
            notify(t('app.chmod.done', { mode }))
            await refreshPane(modal.paneId)
          }}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.kind === 'compress' && (
        <CompressModal
          side={modal.side}
          entries={modal.entries}
          defaultFormat={modal.defaultFormat || settings.defaultArchiveFormat}
          onConfirm={async (archiveName, format) => {
            return compressOrAsk(modal.paneId, modal.endpoint, modal.path, modal.entries, archiveName, format)
          }}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.kind === 'compressConflict' && (
        <CompressConflictModal
          key={modal.check.archivePath}
          check={modal.check}
          onReplace={() =>
            runCompress(modal.paneId, modal.endpoint, modal.cwd, modal.entries, modal.check.archiveName, modal.format, true)
          }
          onUseName={(name) => compressOrAsk(modal.paneId, modal.endpoint, modal.cwd, modal.entries, name, modal.format)}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.kind === 'extractConflict' && (
        <ExtractConflictModal
          archiveName={modal.entry.name}
          check={modal.check}
          onOverwrite={() =>
            runExtract(modal.paneId, modal.endpoint, modal.entry, {
              destinationDir: modal.destinationDir,
              createSubfolder: modal.createSubfolder,
              mode: 'overwrite'
            })
          }
          onKeepExisting={() =>
            runExtract(modal.paneId, modal.endpoint, modal.entry, {
              destinationDir: modal.destinationDir,
              createSubfolder: modal.createSubfolder,
              mode: 'keep'
            })
          }
          onNewFolder={(folderName) =>
            runExtract(modal.paneId, modal.endpoint, modal.entry, {
              destinationDir: modal.destinationDir,
              createSubfolder: true,
              subfolderName: folderName,
              mode: 'keep'
            })
          }
          onClose={() => setModal(null)}
        />
      )}

      {modal?.kind === 'details' && (
        <div class="modal-backdrop" onClick={() => setModal(null)} onKeyDown={e => { if (e.key === 'Escape') setModal(null) }}>
          <div class="modal-card" role="dialog" onClick={e => e.stopPropagation()}>
            <h3 class="command-path">{modal.host}</h3>
            <div class="command-path">{modal.entry.path}</div>
            <p>{!modal.entry.isDirectory && formatBytes(modal.entry.size)} {modal.entry.permissions} · {formatTimestamp(modal.entry.mtimeMs)}</p>
            <button data-initial-focus class="btn" onClick={() => setModal(null)}>OK</button>
          </div>
        </div>
      )}
      {modal?.kind === 'transfer' && (
        <div class="modal-backdrop" onClick={() => setModal(null)} onKeyDown={e => { if (e.key === 'Escape') setModal(null) }}>
          <div class="modal-card" role="dialog" onClick={e => e.stopPropagation()}>
            <h3>{t(modal.move ? 'panes.command.move' : 'panes.command.copy')}</h3>
            <strong class="command-path">{t('panes.command.source')} · {getEndpointTitle(modal.plan.source)}</strong>
            <div class="command-files">{modal.entries.map(e => <div key={e.path}>{e.path}</div>)}</div>
            <strong class="command-path">{t('panes.command.target')} · {getEndpointTitle(modal.plan.target)}</strong>
            <div class="command-path">{modal.plan.targetDir}</div>
            {modal.move && <p class="modal-desc">{t('panes.command.confirm')}</p>}
            <div class="modal-actions">
              <button data-initial-focus={modal.move} class="btn" onClick={() => setModal(null)}>{t('dialogs.common.cancel')}</button>
              <button data-initial-focus={!modal.move} class="btn primary" onClick={() => {
                const { paneId, plan, entries, move } = modal
                setModal(null)
                if (!takeTarget(paneId, plan.source) || !takeTarget(otherPaneId(paneId), plan.target)) return
                if (move) void enqueuePlan(plan, entries, { move })
                else void runWithConflictCheck(plan, entries, (items, renameMap, backupBeforeOverwrite) =>
                  enqueuePlan(plan, items, { renameMap, backupBeforeOverwrite }), conflict => diffForPlan(plan, conflict))
              }}>{t(modal.move ? 'panes.command.move' : 'panes.command.copy')}</button>
            </div>
          </div>
        </div>
      )}

      {modal?.kind === 'delete' && (
        <ConfirmDeleteModal
          side={modal.side}
          host={getEndpointTitle(modal.endpoint)}
          entries={modal.entries}
          onConfirm={async () => {
            const endpoint = requireTarget(modal.paneId, modal.endpoint)
            const res = await requestWorker('fs.delete', {
              side: endpoint.kind,
              paths: modal.entries.map((e) => e.path),
              hostId: endpoint.kind === 'remote' ? endpoint.hostId : undefined
            })
            notify(t('app.delete.done', { count: res.deletedCount }))
            await refreshPane(modal.paneId)
          }}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.kind === 'conflict' && (
        <ConflictModal
          direction={modal.direction}
          sourceLabel={modal.sourceLabel}
          targetLabel={modal.targetLabel}
          totalCount={modal.totalCount}
          conflicts={modal.conflicts}
          onRequestDiff={modal.diff}
          onOverwrite={modal.overwrite}
          onRename={modal.rename}
          onSkip={modal.skip}
          onClose={() => setModal(null)}
        />
      )}

      <SyncDialogHost
        left={leftSyncFolder}
        right={rightSyncFolder}
        hostName={(hostId) => hosts.find((h) => h.id === hostId)?.name || hostId}
        notify={notify}
      />
      <AgentLinkHint
        show={connectedHostCount > 0 && !connectionsOpen}
        installed={guideInstalled}
        onSetUp={() => setModal({ kind: 'agentGuide' })}
      />
      <FollowStatusLine target={workspaceFollow.target} follow={workspaceFollow.follow} />

      {(archiveJobs.length > 0 || toast) && (
        <div class="bottom-stack">
          {archiveJobs.map((job) => (
            <div key={job.jobId} class="archive-job" role="status">
              <span class="archive-job-spinner" aria-hidden="true" />
              <span class="archive-job-label" title={job.label}>
                {job.label}
              </span>
              <button
                class="btn xs"
                disabled={job.cancelling}
                title={t('app.archiveJob.cancelTitle')}
                onClick={() => cancelArchiveJob(job.jobId)}
              >
                {job.cancelling ? t('app.archiveJob.cancelling') : t('app.archiveJob.cancel')}
              </button>
            </div>
          ))}
          {toast && <div class={`toast ${toast.isError ? 'error' : ''}`}>{toast.text}</div>}
        </div>
      )}
    </div>
  )
}

// Orca's UI language, not the OS one (`navigator.language`). Older Orca builds without it fall back to English.
setLocale(typeof orca.locale === 'string' ? orca.locale : null)
document.documentElement.lang = getLocale()

const mountEl = document.getElementById('root')
if (mountEl) {
  render(<App />, mountEl)
}
