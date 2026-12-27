import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import '../protocol.ts'
import { setLocale, t } from '../shared/i18n/index.ts'
import { computeLineDiff } from '../shared/diff.ts'
import {
  applyLineEnding,
  getImageMimeType,
  looksBinary,
  posixBasename,
  posixJoin,
  suggestNonConflictingName
} from '../shared/file-utils.ts'
import type {
  BookmarkEntry,
  ConnectionStatus,
  HostProfile,
  HostSftpState,
  PaneId,
  PanesNavigateResult,
  PersistedSessionState,
  PluginUserSettings,
  ResolvedPaneTarget,
  Side,
  TransferConflict,
  TransferSnapshot,
  WorkspaceHint
} from '../shared/types.ts'
import {
  buildStoredBindingFromInput,
  discoverAllHosts,
  findPairedWorkspace,
  runOrcaCliJson,
  type StoredHostBinding
} from './host-discovery.ts'
import { ArchiveJobs } from './archive-jobs.ts'
import { registerFolderSync, shutdownFolderSync } from './folder-sync.ts'
import { addBookmark, bookmarksOfHost, removeBookmark } from '../shared/bookmarks.ts'
import { findFocusedWorkspace, sanitizeFollowFlags, workspaceKey } from '../shared/workspace-follow.ts'
import {
  applyNavigation,
  applyPaneSave,
  PANE_IDS,
  reportPane,
  sanitizeEndpoint,
  sanitizePaneFields
} from '../shared/pane-session.ts'
import { type ControlServer, resolveControlSocket, startControlServer } from './control-socket.ts'
import { PaneNavigationError, validateNavigation } from './pane-navigation.ts'
import { linkErrorText, linkHash, parseAgentLink, rememberLink } from './agent-link.ts'
import { AgentGuide, type GuideFs, localGuideFs, remoteGuideFs } from './agent-guide.ts'
import guideText from '../../skills/sftp-commander-link/SKILL.md'
import { LinkViews } from './link-views.ts'
import { WorkspaceFollower } from './workspace-follow-service.ts'
import {
  checkCompressLocal,
  chmodLocal,
  createFileLocal,
  deleteLocal,
  getLocalHome,
  listLocalDir,
  mkdirLocal,
  readLocalBytes,
  readLocalImage,
  readLocalText,
  renameLocal,
  searchLocalRecursive,
  startCheckExtractLocal,
  startCompressLocal,
  startExtractLocal,
  startLocalTail,
  writeLocalText
} from './local-fs.ts'
import { backupRemoteBeforeOverwrite, isAlreadyExists } from './no-overwrite.ts'
import { type RemoteTransport, SFTP_OPEN_FLAGS, SshSftpTransport } from './ssh-sftp-client.ts'
import type { RunningTask } from './running-command.ts'
import { TailSessions } from './tail-sessions.ts'
import { resolveTerminalSshRoute } from './ssh-sftp-client.ts'
import { deactivateTerminalAgent, registerTerminalAgent } from './terminal-agent.ts'
import { stagingPath, timeSetAnswer, TransferManager } from './transfer-manager.ts'
import type { TailHandle } from './transport-types.ts'

const STORAGE_HOSTS_KEY = 'sftp.savedHosts.v1'
const STORAGE_BOOKMARKS_KEY = 'sftp.bookmarks.v1'
const STORAGE_SESSION_KEY = 'sftp.session.v1'
const STORAGE_LINKS_KEY = 'sftp.agentLinks.v1'
/** Where the user set the guide for agents up: host id (or `local`) to the hash of the text written there. */
const STORAGE_GUIDE_KEY = 'sftp.agentGuide.v1'
const STORAGE_LOCALE_KEY = 'sftp.locale.v1'
const SECRET_PREFIX = 'host-secret:'
const FOCUS_SETTLE_MS = 600

const DEFAULT_SESSION: PersistedSessionState = {
  lastHostId: null,
  wasConnected: false,
  lastLocalPath: null,
  remotePathsByHost: {},
  activeTab: 'local'
}

const DEFAULT_SETTINGS: PluginUserSettings = {
  defaultLayout: 'split',
  maxConcurrentTransfers: 2,
  showHiddenFiles: true,
  defaultArchiveFormat: 'zip',
  notifyOnQueueComplete: true,
  maxEditableFileKB: 1024
}

let activeTransportsRef: Map<string, RemoteTransport> | null = null
let activeManager: TransferManager | null = null
let activeHostPollTimer: ReturnType<typeof setInterval> | null = null
let activeArchiveJobs: ArchiveJobs | null = null
let activeTailSessions: TailSessions | null = null
/** The local control socket (see control-socket.ts); resolves to null when it is off or failed. */
let activeControlServer: Promise<ControlServer | null> | null = null

export default function activate(orca: OrcaWorkerApi): void {
  const transports = new Map<string, RemoteTransport>()
  let localeFromPanel = false
  void orca.storage
    .get(STORAGE_LOCALE_KEY)
    .then((stored) => {
      if (!localeFromPanel && typeof stored === 'string') setLocale(stored)
    })
    .catch(() => undefined)
  activeTransportsRef = transports
  const archiveJobs = new ArchiveJobs()
  activeArchiveJobs = archiveJobs
  const tailSessions = new TailSessions()
  activeTailSessions = tailSessions
  const hostStates = new Map<string, HostSftpState>()
  /** Sessions `panes.navigate` opened itself: they do not end with Orca's own connection to the host. */
  const navigationSessions = new WeakSet<RemoteTransport>()
  const manuallyDisconnected = new Set<string>()
  const activeChunkUploads = new Map<
    string,
    {
      transport: RemoteTransport
      handle: Buffer
      tempPath: string
      targetPath: string
      mtimeMs: number | null
      backupBeforeOverwrite: boolean
      allowOverwrite: boolean
    }
  >()
  let cachedHosts: HostProfile[] = []
  let connectionStatus: ConnectionStatus = {
    hostId: null,
    hostName: null,
    connected: false,
    connecting: false
  }
  let currentSettings: PluginUserSettings = { ...DEFAULT_SETTINGS }

  function getHostStatesSnapshot(): Record<string, HostSftpState> {
    const out: Record<string, HostSftpState> = {}
    for (const [id, st] of hostStates) {
      if (st.state === 'connected') {
        const t = transports.get(id)
        // If synced from Orca (source === 'orca'), transport opens seamlessly on demand.
        // Only mark dropped if an opened SFTP transport died or a manual SFTP session lost its transport.
        if (t && !t.isAlive) {
          const dropped: HostSftpState = {
            hostId: id,
            hostName: st.hostName,
            state: 'disconnected'
          }
          hostStates.set(id, dropped)
          out[id] = dropped
          continue
        }
        if (!t && st.source !== 'orca') {
          const dropped: HostSftpState = {
            hostId: id,
            hostName: st.hostName,
            state: 'disconnected'
          }
          hostStates.set(id, dropped)
          out[id] = dropped
          continue
        }
      }
      out[id] = { ...st }
    }
    return out
  }

  function syncOrcaHostStates(hosts: HostProfile[]): boolean {
    let changed = false
    const seenIds = new Set<string>()

    for (const profile of hosts) {
      seenIds.add(profile.id)
      const cur = hostStates.get(profile.id)
      const live = transports.get(profile.id)

      if (
        profile.orcaStatus !== 'connected' &&
        cur?.state === 'connected' &&
        live?.isAlive &&
        (cur.source === 'sftp' || navigationSessions.has(live))
      ) {
        // A session opened here, by the user or for a navigation, goes on without Orca's connection
        if (cur.source !== 'sftp') {
          hostStates.set(profile.id, { ...cur, source: 'sftp' })
          changed = true
        }
      } else if (profile.orcaStatus === 'connecting') {
        if (cur?.state !== 'connecting') {
          hostStates.set(profile.id, {
            hostId: profile.id,
            hostName: profile.name,
            state: 'connecting',
            source: 'orca'
          })
          changed = true
        }
      } else if (
        profile.orcaStatus === 'connected' &&
        !profile.needsSshBinding &&
        !manuallyDisconnected.has(profile.id)
      ) {
        // Already connected in Orca -> automatically available & connected in SFTP Commander!
        if (!cur || cur.state === 'disconnected' || (cur.state === 'connecting' && cur.source === 'orca')) {
          hostStates.set(profile.id, {
            hostId: profile.id,
            hostName: profile.name,
            state: 'connected',
            source: 'orca',
            remoteHome: cur?.remoteHome
          })
          changed = true
        }
      } else if (
        (profile.kind === 'orca-env' || profile.kind === 'orca-ssh') &&
        profile.orcaStatus === 'disconnected'
      ) {
        // Disconnected in Orca -> mirror disconnected if it was Orca-synced (not manually forced)
        if (cur && cur.source === 'orca' && cur.state !== 'disconnected') {
          const t = transports.get(profile.id)
          if (t) {
            t.destroy()
            transports.delete(profile.id)
          }
          hostStates.set(profile.id, {
            hostId: profile.id,
            hostName: profile.name,
            state: 'disconnected',
            source: 'orca'
          })
          changed = true
        }
      }
    }

    // Remove state entries for Orca hosts that were deleted in Orca settings
    for (const [id, st] of [...hostStates.entries()]) {
      if (!seenIds.has(id) && st.source === 'orca') {
        const t = transports.get(id)
        if (t) {
          t.destroy()
          transports.delete(id)
        }
        hostStates.delete(id)
        changed = true
      }
    }

    return changed
  }

  function setHostState(next: HostSftpState): void {
    hostStates.set(next.hostId, next)
    post('hostStates.updated', getHostStatesSnapshot())
  }

  function refreshLegacyConnectionStatus(): void {
    const connected = Object.values(getHostStatesSnapshot()).filter((s) => s.state === 'connected')
    if (connected.length > 0) {
      const current =
        connected.find((c) => c.hostId === connectionStatus.hostId) || connected[connected.length - 1]
      connectionStatus = {
        hostId: current.hostId,
        hostName: current.hostName,
        connected: true,
        connecting: false,
        transportMode: current.transportMode,
        remoteHome: current.remoteHome
      }
    } else {
      connectionStatus = {
        hostId: null,
        hostName: null,
        connected: false,
        connecting: false
      }
    }
  }

  async function loadSettings(): Promise<PluginUserSettings> {
    try {
      const raw = await orca.settings.get()
      currentSettings = {
        defaultLayout: raw.defaultLayout === 'tabs' ? 'tabs' : 'split',
        maxConcurrentTransfers:
          typeof raw.maxConcurrentTransfers === 'number' ? raw.maxConcurrentTransfers : 2,
        showHiddenFiles: typeof raw.showHiddenFiles === 'boolean' ? raw.showHiddenFiles : true,
        defaultArchiveFormat: raw.defaultArchiveFormat === 'tar.gz' ? 'tar.gz' : 'zip',
        notifyOnQueueComplete:
          typeof raw.notifyOnQueueComplete === 'boolean' ? raw.notifyOnQueueComplete : true,
        maxEditableFileKB:
          typeof raw.maxEditableFileKB === 'number' ? raw.maxEditableFileKB : 1024
      }
    } catch {
      currentSettings = { ...DEFAULT_SETTINGS }
    }
    return currentSettings
  }

  async function loadSavedBindings(): Promise<StoredHostBinding[]> {
    const raw = await orca.storage.get(STORAGE_HOSTS_KEY)
    return Array.isArray(raw) ? (raw as unknown as StoredHostBinding[]) : []
  }

  function toJson<T>(value: T): T {
    return (value === undefined ? null : JSON.parse(JSON.stringify(value))) as T
  }

  function handle<K extends keyof import('orca').PluginRequests>(
    name: K,
    fn: (
      input: import('orca').PluginRequestInput<K>,
      context?: import('orca/worker').PanelRequestContext
    ) =>
      | import('orca').PluginRequestOutput<K>
      | Promise<import('orca').PluginRequestOutput<K>>
  ): void {
    orca.panels.handle(name, async (input, context) => toJson(await fn(input, context)))
  }

  function post<K extends keyof import('orca').PluginPanelEvents>(
    event: K,
    payload: import('orca').PluginPanelEvents[K]
  ): void {
    orca.panels.post(event, toJson(payload))
  }

  async function saveBindings(list: StoredHostBinding[]): Promise<void> {
    await orca.storage.set(STORAGE_HOSTS_KEY, toJson(list) as unknown as import('orca/worker').JsonValue)
  }

  async function loadBookmarks(): Promise<BookmarkEntry[]> {
    const raw = await orca.storage.get(STORAGE_BOOKMARKS_KEY)
    return Array.isArray(raw) ? (raw as unknown as BookmarkEntry[]) : []
  }

  async function saveBookmarks(list: BookmarkEntry[]): Promise<void> {
    await orca.storage.set(STORAGE_BOOKMARKS_KEY, toJson(list) as unknown as import('orca/worker').JsonValue)
  }

  let cachedSession: PersistedSessionState | null = null

  async function loadSession(): Promise<PersistedSessionState> {
    if (cachedSession) return cachedSession
    try {
      const raw = (await orca.storage.get(STORAGE_SESSION_KEY)) as Partial<PersistedSessionState> | null
      const lastLocalPath = typeof raw?.lastLocalPath === 'string' ? raw.lastLocalPath : null
      const remotePathsByHost: Record<string, string> = {}
      if (raw?.remotePathsByHost && typeof raw.remotePathsByHost === 'object') {
        for (const [hostId, path] of Object.entries(raw.remotePathsByHost)) {
          if (typeof path === 'string' && path) remotePathsByHost[hostId] = path
        }
      }
      const loaded: PersistedSessionState = {
        lastHostId: typeof raw?.lastHostId === 'string' ? raw.lastHostId : null,
        wasConnected: Boolean(raw?.wasConnected),
        lastLocalPath,
        remotePathsByHost,
        activeTab:
          raw?.activeTab === 'remote' || raw?.activeTab === 'transfers' ? raw.activeTab : 'local',
        layout: raw?.layout === 'split' || raw?.layout === 'tabs' ? raw.layout : undefined,
        splitRatio: typeof raw?.splitRatio === 'number' ? raw.splitRatio : undefined,
        syncBrowsing: Boolean(raw?.syncBrowsing),
        followWorkspace: sanitizeFollowFlags(raw?.followWorkspace),
        ...sanitizePaneFields(raw, { lastLocalPath, remotePathsByHost })
      }
      // A write that came in while the store was read wins over what was read.
      cachedSession ??= loaded
    } catch {
      cachedSession ??= {
        ...DEFAULT_SESSION,
        remotePathsByHost: {},
        ...sanitizePaneFields(null, { lastLocalPath: null, remotePathsByHost: {} })
      }
    }
    return cachedSession
  }

  let sessionWrites: Promise<unknown> = Promise.resolve()

  /**
   * Changes the session in one step: `update` gets the current session and nothing else can
   * change it in between, so concurrent updates never lose each other's changes. The new session
   * counts only once it is stored: a write that fails leaves the session as it was.
   */
  async function updateSession(
    update: (cur: PersistedSessionState) => PersistedSessionState
  ): Promise<PersistedSessionState> {
    const write = sessionWrites.then(async () => {
      const next = update(await loadSession())
      await orca.storage.set(STORAGE_SESSION_KEY, toJson(next) as unknown as import('orca/worker').JsonValue)
      cachedSession = next
      return next
    })
    sessionWrites = write.catch(() => undefined)
    return write
  }

  /** Session fields only `session.savePane` and `panes.navigate` may change. */
  const PANE_FIELDS = [
    'leftEndpoint',
    'rightEndpoint',
    'leftLocation',
    'rightLocation',
    'navRevision',
    'paneRevisions'
  ] as const

  async function patchSession(patch: Partial<PersistedSessionState>): Promise<PersistedSessionState> {
    const clean: Partial<PersistedSessionState> = { ...patch }
    for (const key of PANE_FIELDS) delete clean[key]
    return updateSession((cur) => ({
      ...cur,
      ...clean,
      remotePathsByHost: {
        ...cur.remotePathsByHost,
        ...(clean.remotePathsByHost || {})
      }
    }))
  }

  let publishedHosts = ''

  /** Tells the panels about the hosts when they changed since the last time. */
  function publishHosts(hosts: HostProfile[]): void {
    const signature = JSON.stringify(
      hosts.map((h) => [h.id, h.name, h.orcaStatus, h.hostname, h.orcaVpnHost, h.needsSshBinding])
    )
    if (signature === publishedHosts) return
    publishedHosts = signature
    post('hosts.updated', { hosts })
  }

  function publishHostStates(): void {
    refreshLegacyConnectionStatus()
    post('hostStates.updated', getHostStatesSnapshot())
    post('connection.updated', connectionStatus)
    updateStatusBar(transferManager.getSnapshot())
  }

  /** Discovers the hosts again. The panels hear of a new one before anything that refers to it. */
  async function refreshHosts(): Promise<HostProfile[]> {
    const bindings = await loadSavedBindings()
    cachedHosts = await discoverAllHosts(bindings)
    const statesChanged = syncOrcaHostStates(cachedHosts)
    publishHosts(cachedHosts)
    if (statesChanged) publishHostStates()
    return cachedHosts
  }

  async function getHostProfile(hostId: string): Promise<HostProfile> {
    if (!cachedHosts.length) await refreshHosts()
    const found = cachedHosts.find((h) => h.id === hostId)
    if (!found) throw new Error(t('worker.error.hostNotFound', { hostId }))
    return found
  }

  function updateStatusBar(snapshot: TransferSnapshot): void {
    const activeTotal = snapshot.activeCount + snapshot.queuedCount
    const allStates = getHostStatesSnapshot()
    const connectedHosts = Object.values(allStates).filter((s) => s.state === 'connected')
    const connectingHosts = Object.values(allStates).filter((s) => s.state === 'connecting')

    // Derive active pane endpoints so the footer accurately reflects Local × Remote vs Remote A ⇄ Remote B
    const leftEp = cachedSession?.leftEndpoint || { kind: 'local' as const }
    const rightEp = cachedSession?.rightEndpoint
    const leftRemote =
      leftEp.kind === 'remote' && allStates[leftEp.hostId]?.state === 'connected'
        ? allStates[leftEp.hostId]
        : null
    const rightRemote =
      rightEp?.kind === 'remote' && allStates[rightEp.hostId]?.state === 'connected'
        ? allStates[rightEp.hostId]
        : null

    let text = 'SFTP'
    let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'
    let tooltip = 'SFTP Commander'

    if (activeTotal > 0) {
      const running = snapshot.items.filter((i) => i.status === 'running')
      const totalBytes = running.reduce((s, i) => s + i.totalBytes, 0)
      const doneBytes = running.reduce((s, i) => s + i.bytesTransferred, 0)
      const pct = totalBytes > 0 ? Math.round((doneBytes / totalBytes) * 100) : 0
      text = `SFTP · ${activeTotal} (${pct}%)`
      tone = 'accent'
      tooltip = t('worker.status.activeTooltip', {
        running: snapshot.activeCount,
        queued: snapshot.queuedCount
      })
    } else if (snapshot.errorCount > 0) {
      text = t('worker.status.errors', { count: snapshot.errorCount })
      tone = 'danger'
      tooltip = t('worker.status.errorsTooltip')
    } else if (snapshot.pausedCount > 0) {
      text = t('worker.status.paused', { count: snapshot.pausedCount })
      tone = 'warning'
      tooltip = t('worker.status.pausedTooltip')
    } else if (leftRemote && rightRemote && leftRemote.hostId !== rightRemote.hostId) {
      text = `SFTP · ${leftRemote.hostName} ⇄ ${rightRemote.hostName}`
      tone = 'success'
      tooltip = t('worker.status.remoteToRemoteTooltip', {
        left: leftRemote.hostName,
        right: rightRemote.hostName
      })
    } else if (rightRemote || leftRemote) {
      const active = (rightRemote || leftRemote)!
      text = `SFTP · ${active.hostName}`
      tone = 'success'
      tooltip = t('worker.status.connectedTooltip', {
        host: active.hostName,
        online: t('worker.status.hostsOnline', { count: connectedHosts.length })
      })
    } else if (connectingHosts.length > 0) {
      text = t('worker.status.connecting')
      tone = 'warning'
      tooltip = t('worker.status.connectingTooltip', {
        hosts: connectingHosts.map((h) => h.hostName).join(', ')
      })
    } else if (connectedHosts.length > 0) {
      text = t('worker.status.online', { count: connectedHosts.length })
      tone = 'success'
      tooltip = t('worker.status.hostsReady', {
        count: connectedHosts.length,
        hosts: connectedHosts.map((h) => h.hostName).join(', ')
      })
    }

    void orca.host
      .call('statusBar.update', { id: 'sftp-status', text, tone, tooltip, visible: true })
      .catch(() => undefined)
  }

  const agentGuide = new AgentGuide(guideText)
  let guideRecordWrite: Promise<unknown> = Promise.resolve()

  async function loadGuideRecord(): Promise<Record<string, string>> {
    const stored = await orca.storage.get(STORAGE_GUIDE_KEY)
    return stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, string>) : {}
  }

  /** Remembers the text written to a host, or with null that the guide was removed there. */
  function recordGuide(id: string, hash: string | null): Promise<void> {
    const write = guideRecordWrite.then(async () => {
      const { [id]: _previous, ...others } = await loadGuideRecord()
      await orca.storage.set(STORAGE_GUIDE_KEY, hash ? { ...others, [id]: hash } : others)
    })
    guideRecordWrite = write.catch(() => undefined)
    return write
  }

  /** After a plugin update: brings the guide up to date, only where the user had set it up. */
  async function updateGuide(id: string, fs: GuideFs): Promise<void> {
    try {
      const written = (await loadGuideRecord())[id]
      if (!written || written === agentGuide.hash) return
      await agentGuide.update(fs)
      await recordGuide(id, agentGuide.hash)
    } catch (err) {
      orca.log(`Agent guide not updated: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  void updateGuide('local', localGuideFs)

  /** Connects in flight per host; concurrent callers share one instead of each opening a session. */
  const pendingConnects = new Map<string, Promise<RemoteTransport>>()

  async function getOrConnectTransport(hostId: string, forceReconnect = false): Promise<RemoteTransport> {
    if (forceReconnect) {
      const old = transports.get(hostId)
      if (old) {
        old.destroy()
        transports.delete(hostId)
      }
    } else {
      const existing = transports.get(hostId)
      if (existing && existing.isAlive) return existing
    }

    // A connect that is already running yields a fresh session, which also satisfies a reconnect.
    const inFlight = pendingConnects.get(hostId)
    if (inFlight) return inFlight

    const attempt = (async () => {
      const profile = await getHostProfile(hostId)
      if (profile.needsSshBinding) {
        const err = new Error(t('worker.error.needsSshBinding', { name: profile.name })) as Error & {
          code?: string
        }
        err.code = 'invalid_params'
        throw err
      }

      const secret = profile.hasSecret
        ? await orca.secrets.get(`${SECRET_PREFIX}${profile.id}`).catch(() => null)
        : null

      const transport = await SshSftpTransport.connect(profile, secret)
      const previous = transports.get(hostId)
      if (previous && previous !== transport) previous.destroy()
      transports.set(hostId, transport)
      void updateGuide(hostId, remoteGuideFs(transport))
      return transport
    })()
    pendingConnects.set(hostId, attempt)
    try {
      return await attempt
    } finally {
      if (pendingConnects.get(hostId) === attempt) pendingConnects.delete(hostId)
    }
  }

  async function resolveActiveTransport(hostId?: string): Promise<RemoteTransport> {
    const id = hostId || connectionStatus.hostId
    if (!id) throw new Error(t('worker.error.noRemoteHost'))
    const transport = transports.get(id)
    if (transport && transport.isAlive) return transport

    // Seamless on-demand SFTP open for Orca-connected hosts
    const state = hostStates.get(id)
    if (state?.state === 'connected' && state.source === 'orca') {
      try {
        const opened = await getOrConnectTransport(id, false)
        const homePath = await opened.realpath('.').catch(() => '.')
        setHostState({
          hostId: id,
          hostName: state.hostName,
          state: 'connected',
          source: 'orca',
          transportMode: opened.mode,
          remoteHome: homePath
        })
        refreshLegacyConnectionStatus()
        updateStatusBar(transferManager.getSnapshot())
        return opened
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        setHostState({
          hostId: id,
          hostName: state.hostName,
          state: 'error',
          error: message
        })
        throw err
      }
    }

    if (state && state.state === 'connected') {
      setHostState({ hostId: id, hostName: state.hostName, state: 'disconnected' })
    }
    throw new Error(t('worker.error.sessionDisconnected'))
  }

  async function computeWorkspaceHint(): Promise<WorkspaceHint> {
    try {
      const [ctx, wsList] = await Promise.all([
        orca.host.call('workspace.readContext', {}).catch(() => null),
        orca.host.call('workspace.list', {}).catch(() => null)
      ])
      if (!ctx || !wsList?.workspaces) {
        return { localPath: null, remotePath: null, hostId: null, workspaceName: ctx?.displayName || null }
      }
      const ws = findFocusedWorkspace(ctx, wsList.workspaces)
      if (!ws) {
        return { localPath: null, remotePath: null, hostId: null, workspaceName: ctx.displayName }
      }
      if (!ws.hostId || ws.hostId === 'local') {
        return {
          localPath: ws.path,
          remotePath: null,
          hostId: null,
          workspaceName: ws.name
        }
      }
      // Remote workspace: match hostId (`ssh:<id>` or `runtime:<id>`)
      let matchedHostId: string | null = null
      if (ws.hostId.startsWith('ssh:')) {
        matchedHostId = `orca-ssh:${ws.hostId.slice(4)}`
      } else if (ws.hostId.startsWith('runtime:')) {
        matchedHostId = `orca-env:${ws.hostId.slice(8)}`
      }
      return {
        localPath: null,
        remotePath: ws.path,
        hostId: matchedHostId,
        workspaceName: ws.name
      }
    } catch {
      return { localPath: null, remotePath: null, hostId: null, workspaceName: null }
    }
  }

  const transferManager = new TransferManager(
    {
      getTransport: getOrConnectTransport,
      onSnapshot: (snapshot) => {
        post('transfers.updated', snapshot)
        updateStatusBar(snapshot)
      },
      onQueueSettled: ({ completed, failed }) => {
        if (!currentSettings.notifyOnQueueComplete) return
        const title = failed > 0 ? t('worker.notify.failedTitle') : t('worker.notify.doneTitle')
        const body =
          failed > 0
            ? t('worker.notify.failedBody', {
                completed: t('worker.notify.completed', { count: completed }),
                failed: t('worker.notify.failed', { count: failed })
              })
            : t('worker.notify.doneBody', { count: completed })
        void orca.host.call('notifications.show', { title, body }).catch(() => undefined)
      }
    },
    currentSettings.maxConcurrentTransfers
  )
  activeManager = transferManager

  // Live settings sync
  void loadSettings().then((s) => transferManager.setMaxConcurrent(s.maxConcurrentTransfers))
  orca.settings.onDidChange(() => {
    void loadSettings().then((s) => transferManager.setMaxConcurrent(s.maxConcurrentTransfers))
  })

  // The order of everything that moves a pane (see `navigatePanes`), and the latest one per pane.
  let navigationsAsked = 0
  const appliedNavigation: Record<PaneId, number> = { left: 0, right: 0 }

  const workspaceFollower = new WorkspaceFollower({
    host: orca.host,
    getHosts: async (refresh) => (refresh || !cachedHosts.length ? refreshHosts() : cachedHosts),
    findOnPairedServers: findPairedWorkspace,
    askMove: () => ++navigationsAsked,
    movedSince: (paneId, asked) => appliedNavigation[paneId] > asked,
    post: (payload) => post('workspace.follow', payload)
  })

  const linkViews = new LinkViews(orca.storage)
  let focusedKey: string | null = null

  // Live workspace sync
  orca.events.on('workspace.changed', async (event) => {
    focusedKey = workspaceKey(event?.context ?? null)
    linkViews.focusChanged(focusedKey)
    await workspaceFollower.onChanged(event?.context ?? null)
  })

  handle('workspace.follow.current', async () => {
    return { target: await workspaceFollower.readCurrent() }
  })
  handle('workspace.follow.flags', async () => sanitizeFollowFlags((await loadSession()).followWorkspace))

  // Folder sync: compare, preview, apply through the queue, saved pairs (see folder-sync.ts)
  registerFolderSync({
    handle,
    storage: orca.storage,
    transferManager,
    resolveTransport: (hostId) => resolveActiveTransport(hostId),
    getHostProfile
  })

  // === Panel RPC Handlers ===

  handle('app.bootstrap', async (input) => {
    if (input?.locale) {
      localeFromPanel = true
      const locale = setLocale(input.locale)
      // Remembered so notifications and commands use Orca's language before a panel opens again.
      void orca.storage.set(STORAGE_LOCALE_KEY, locale).catch(() => undefined)
    }
    const [settings, hosts, bookmarks, workspaceHint, session] = await Promise.all([
      loadSettings(),
      refreshHosts(),
      loadBookmarks(),
      computeWorkspaceHint(),
      loadSession()
    ])
    transferManager.setMaxConcurrent(settings.maxConcurrentTransfers)
    const transfers = transferManager.getSnapshot()
    const states = getHostStatesSnapshot()
    refreshLegacyConnectionStatus()
    updateStatusBar(transfers)
    return {
      localHome: getLocalHome(),
      settings,
      hosts,
      connection: connectionStatus,
      hostStates: states,
      transfers,
      bookmarks,
      workspaceHint,
      session,
      pendingMarks: takePendingMarks()
    }
  })

  handle('session.save', async (patch) => ({ session: await patchSession(patch ?? {}) }))

  handle('session.savePane', async (input) => {
    const endpoint = input?.endpoint === null ? null : sanitizeEndpoint(input?.endpoint)
    if (
      !input ||
      (input.paneId !== 'left' && input.paneId !== 'right') ||
      typeof input.baseRevision !== 'number' ||
      (input.path !== undefined && input.path !== null && typeof input.path !== 'string') ||
      (endpoint === null && (input.endpoint !== null || input.paneId === 'left'))
    ) {
      const err = new Error('session.savePane: invalid input') as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }
    let accepted = false
    const session = await updateSession((cur) => {
      const result = applyPaneSave(cur, { ...input, endpoint })
      accepted = result.accepted
      return result.session
    })
    if (accepted) updateStatusBar(transferManager.getSnapshot())
    return { accepted, session }
  })

  /** Marks a host connected after `panes.navigate` opened its SFTP session, as a connect does. */
  async function markNavigatedHostConnected(profile: HostProfile): Promise<void> {
    const transport = transports.get(profile.id)
    if (!transport || !transport.isAlive) return
    manuallyDisconnected.delete(profile.id)
    const prev = hostStates.get(profile.id)
    const prevSource = prev?.state === 'connected' ? prev.source : undefined
    const remoteHome = prev?.remoteHome ?? (await transport.realpath('.').catch(() => undefined))
    hostStates.set(profile.id, {
      hostId: profile.id,
      hostName: profile.name,
      state: 'connected',
      source: prevSource ?? (profile.orcaStatus === 'connected' ? 'orca' : 'sftp'),
      transportMode: transport.mode,
      remoteHome
    })
  }

  /**
   * Agent navigation: validate everything (see pane-navigation.ts), then move the panes' persisted
   * state in one step under a new revision and tell the open panels. Checking a target can take long
   * (a connect), so requests may finish out of order: a pane keeps the target asked for last, by an
   * agent, a link, a focused workspace or the user in the panel (`session.paneMoved`).
   */
  handle('session.paneMoved', ({ paneId, asked }) => {
    if (paneId !== 'left' && paneId !== 'right') return { ok: false }
    const order = typeof asked === 'number' ? asked : ++navigationsAsked
    // A workspace jump asked for before the pane's latest move changes nothing about that one.
    if (order < appliedNavigation[paneId]) return { ok: true }
    appliedNavigation[paneId] = order
    if (recentMarks) delete recentMarks[paneId]
    return { ok: true }
  })
  /** `link`: the user opened a link; `asked` is its place in the order, taken when it was clicked. */
  async function navigatePanes(
    input: unknown,
    link?: { asked: number; signal?: AbortSignal }
  ): Promise<PanesNavigateResult> {
    const asked = link?.asked ?? ++navigationsAsked
    const validated = await validateNavigation(input, {
      session: loadSession,
      hosts: async (refresh) => (refresh || !cachedHosts.length ? refreshHosts() : cachedHosts),
      connect: async (hostId) => {
        const open = transports.get(hostId)
        const transport = await getOrConnectTransport(hostId, false)
        if (transport !== open) navigationSessions.add(transport)
        return transport
      }
    })
    for (const profile of validated.profiles.values()) await markNavigatedHostConnected(profile)
    link?.signal?.throwIfAborted()
    const { left, right } = validated.targets
    const moved = PANE_IDS.filter((pane) => validated.targets[pane])
    if (moved.some((pane) => appliedNavigation[pane] > asked)) {
      throw new PaneNavigationError('superseded', 'the pane was moved again meanwhile')
    }
    // In the tabs layout only one pane is visible: the user's own click brings the moved one up,
    // unless the other pane was asked for later.
    const newest = asked > Math.max(appliedNavigation.left, appliedNavigation.right)
    const show = link && newest && !(left && right) ? (left ? 'left' : 'right') : undefined
    const before = { ...appliedNavigation }
    for (const pane of moved) {
      appliedNavigation[pane] = asked
      if (recentMarks) delete recentMarks[pane]
    }
    if (link) recentMarks = { ...recentMarks, at: Date.now(), ...(left ? { left } : {}), ...(right ? { right } : {}) }
    let revision = 0
    await updateSession((cur) => {
      const result = applyNavigation(cur, validated.targets)
      revision = result.revision
      return show ? { ...result.session, activeTab: show === 'left' ? 'local' : 'remote' } : result.session
    }).catch((err: unknown) => {
      // Not stored, so no pane moved: what was asked for earlier still counts
      for (const pane of moved) {
        if (appliedNavigation[pane] === asked) appliedNavigation[pane] = before[pane]
        if (recentMarks) delete recentMarks[pane]
      }
      throw err
    })
    if (validated.profiles.size) {
      refreshLegacyConnectionStatus()
      post('hostStates.updated', getHostStatesSnapshot())
      post('connection.updated', connectionStatus)
    }
    updateStatusBar(transferManager.getSnapshot())
    // Moved again while the session was stored: the panel keeps that pane and saves it under this revision
    const keep = moved.filter((pane) => appliedNavigation[pane] !== asked)
    const event = {
      revision,
      left: keep.includes('left') ? undefined : left,
      right: keep.includes('right') ? undefined : right
    }
    post('panes.navigate', { ...event, ...(show && !keep.length ? { show } : {}), ...(keep.length ? { keep } : {}) })
    if (keep.length === moved.length) {
      throw new PaneNavigationError('superseded', 'the pane was moved again meanwhile')
    }
    return { ok: true, ...event }
  }

  async function reportPanes(): Promise<{
    revision: number
    left: ReturnType<typeof reportPane>
    right: ReturnType<typeof reportPane>
  }> {
    const session = await loadSession()
    return { revision: session.navRevision ?? 0, left: reportPane(session, 'left'), right: reportPane(session, 'right') }
  }

  // A panel that is closed misses the event; the one `agentLink.open` opens picks the marks up here.
  let recentMarks: { at: number; left?: ResolvedPaneTarget; right?: ResolvedPaneTarget } | null = null
  function takePendingMarks(): { left?: ResolvedPaneTarget; right?: ResolvedPaneTarget } | null {
    const marks = recentMarks
    recentMarks = null
    return marks && Date.now() - marks.at < 15_000 ? { left: marks.left, right: marks.right } : null
  }

  async function showPanel(): Promise<boolean> {
    const list = await runOrcaCliJson<unknown>(['plugin', 'list'])
    const key = /"pluginKey":"([^"]+\.sftp-commander)"/.exec(JSON.stringify(list ?? {}))?.[1]
    return key ? (await runOrcaCliJson(['plugin', 'open', key])) !== null : false
  }

  handle('agentLink.alive', ({ view }) => {
    linkViews.alive(view, focusedKey)
    return { ok: true }
  })
  handle('agentLink.open', async ({ text, auto, view, locale }, context) => {
    const asked = ++navigationsAsked
    // One id per plugin editor and Orca window: it stays while the window is there.
    const window = context?.panel.id ?? null
    if (locale) {
      localeFromPanel = true
      setLocale(locale)
    }
    try {
      const hash = linkHash(text)
      // Orca reports a change of the focused workspace a moment after it loads the workspace's tabs.
      if (auto) await new Promise((resolve) => setTimeout(resolve, FOCUS_SETTLE_MS))
      const focused = workspaceKey(await orca.host.call('workspace.readContext', {}).catch(() => null))
      if (!auto) await linkViews.opened(view, focused, window)
      const byUser = !auto || (await linkViews.loaded(view, focused, window))
      const remembered = await orca.storage.get(STORAGE_LINKS_KEY).catch(() => null)
      if (auto && Array.isArray(remembered) && remembered.includes(hash)) {
        return { status: 'alreadyShown' as const, lines: [], panel: false }
      }
      if (!byUser) {
        return { status: 'held' as const, lines: [], panel: false }
      }
      const request = parseAgentLink(text, await workspaceFollower.readCurrent())
      const result = await navigatePanes(request, { asked, signal: context?.signal })
      await orca.storage.set(STORAGE_LINKS_KEY, rememberLink(remembered, hash)).catch(() => undefined)
      const lines = [result.left, result.right]
        .filter((p) => p !== undefined)
        .map((p) => {
          const host = p.host === 'local' ? t('link.localHost') : (cachedHosts.find((h) => h.id === p.host)?.name ?? p.host)
          const marked = p.select?.length ? ` (${t('link.marked', { count: p.select.length })})` : ''
          return `${host}: ${p.path}${marked}`
        })
      return { status: 'shown' as const, lines, panel: await showPanel() }
    } catch (err) {
      throw Object.assign(new Error(linkErrorText(err)), { code: 'invalid_params' })
    }
  })

  handle('panes.navigate', (input) => navigatePanes(input))
  handle('panes.get', () => reportPanes())

  handle('hosts.list', async () => {
    const hosts = await refreshHosts()
    return { hosts, hostStates: getHostStatesSnapshot() }
  })

  handle('hosts.save', async (input) => {
    const bindings = await loadSavedBindings()
    const secretVal = input.password || input.passphrase
    const existing = bindings.find(
      (b) =>
        (input.id && b.id === input.id) ||
        (input.orcaEnvironmentId && b.orcaEnvironmentId === input.orcaEnvironmentId)
    )
    const hasSecret = Boolean(secretVal || existing?.hasSecret)
    const stored = buildStoredBindingFromInput(input, hasSecret)

    if (secretVal) {
      await orca.secrets.set(`${SECRET_PREFIX}${stored.id}`, secretVal)
    }

    const next = bindings.filter((b) => b.id !== stored.id)
    next.push(stored)
    await saveBindings(next)

    // Drop stale transport if host config changed
    const oldTransport = transports.get(stored.id)
    if (oldTransport) {
      oldTransport.destroy()
      transports.delete(stored.id)
    }

    const hosts = await refreshHosts()
    const savedProfile = hosts.find((h) => h.id === stored.id) || hosts[0]
    post('hosts.updated', { hosts })
    return { host: savedProfile, hosts }
  })

  handle('hosts.delete', async ({ hostId }) => {
    const bindings = await loadSavedBindings()
    const next = bindings.filter((b) => b.id !== hostId)
    await saveBindings(next)
    await orca.secrets.delete(`${SECRET_PREFIX}${hostId}`).catch(() => undefined)
    const t = transports.get(hostId)
    if (t) {
      t.destroy()
      transports.delete(hostId)
    }
    hostStates.delete(hostId)
    refreshLegacyConnectionStatus()
    post('hostStates.updated', getHostStatesSnapshot())
    post('connection.updated', connectionStatus)
    updateStatusBar(transferManager.getSnapshot())
    const hosts = await refreshHosts()
    post('hosts.updated', { hosts })
    return { hosts }
  })

  handle('connection.connect', async ({ hostId, forceReconnect }) => {
    const profile = await getHostProfile(hostId)
    manuallyDisconnected.delete(profile.id)
    setHostState({
      hostId: profile.id,
      hostName: profile.name,
      state: 'connecting',
      source: 'sftp'
    })
    connectionStatus = {
      hostId: profile.id,
      hostName: profile.name,
      connected: false,
      connecting: true
    }
    post('connection.updated', connectionStatus)
    updateStatusBar(transferManager.getSnapshot())

    try {
      const transport = await getOrConnectTransport(hostId, Boolean(forceReconnect))
      const session = await loadSession()
      const rememberedPath = session.remotePathsByHost[hostId]
      const initialPath = rememberedPath || profile.defaultRemotePath || '.'
      let listing: { path: string; entries: import('../shared/types.ts').FileEntry[] }
      try {
        listing = await transport.listDir(initialPath)
      } catch {
        listing = await transport.listDir('.')
      }
      const homePath = await transport.realpath('.').catch(() => listing.path)
      const nextHostState: HostSftpState = {
        hostId: profile.id,
        hostName: profile.name,
        state: 'connected',
        source: profile.orcaStatus === 'connected' ? 'orca' : 'sftp',
        transportMode: transport.mode,
        remoteHome: homePath
      }
      setHostState(nextHostState)
      connectionStatus = {
        hostId: profile.id,
        hostName: profile.name,
        connected: true,
        connecting: false,
        transportMode: transport.mode,
        remoteHome: homePath
      }
      await patchSession({
        lastHostId: profile.id,
        wasConnected: true,
        remotePathsByHost: { [profile.id]: listing.path }
      })
      post('connection.updated', connectionStatus)
      updateStatusBar(transferManager.getSnapshot())
      return {
        connection: connectionStatus,
        hostState: nextHostState,
        hostStates: getHostStatesSnapshot(),
        remotePath: listing.path,
        entries: listing.entries
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setHostState({
        hostId: profile.id,
        hostName: profile.name,
        state: 'error',
        error: message
      })
      connectionStatus = {
        hostId: profile.id,
        hostName: profile.name,
        connected: false,
        connecting: false,
        error: message
      }
      await patchSession({ lastHostId: profile.id, wasConnected: false }).catch(() => undefined)
      post('connection.updated', connectionStatus)
      updateStatusBar(transferManager.getSnapshot())
      throw err
    }
  })

  handle('connection.disconnect', async (input) => {
    const targetId = input?.hostId
    if (targetId) {
      manuallyDisconnected.add(targetId)
      const t = transports.get(targetId)
      if (t) {
        t.destroy()
        transports.delete(targetId)
      }
      const prev = hostStates.get(targetId)
      setHostState({
        hostId: targetId,
        hostName: prev?.hostName || targetId,
        state: 'disconnected'
      })
    } else {
      for (const [id, t] of transports) {
        manuallyDisconnected.add(id)
        t.destroy()
        const prev = hostStates.get(id)
        hostStates.set(id, {
          hostId: id,
          hostName: prev?.hostName || id,
          state: 'disconnected'
        })
      }
      transports.clear()
      for (const [id, st] of hostStates) {
        if (st.state === 'connected') {
          manuallyDisconnected.add(id)
          hostStates.set(id, { hostId: id, hostName: st.hostName, state: 'disconnected' })
        }
      }
      post('hostStates.updated', getHostStatesSnapshot())
    }
    refreshLegacyConnectionStatus()
    const stillConnected = Object.values(getHostStatesSnapshot()).some((s) => s.state === 'connected')
    await patchSession({ wasConnected: stillConnected }).catch(() => undefined)
    post('connection.updated', connectionStatus)
    updateStatusBar(transferManager.getSnapshot())
    return { connection: connectionStatus, hostStates: getHostStatesSnapshot() }
  })

  handle('fs.list', async ({ side, path, hostId }) => {
    // Listing never writes the session: the panel saves a pane once it shows the listing
    // (`session.savePane`), so a listing that arrives late cannot move a pane an agent moved since.
    // Opening the session stays outside: a missing key file is no missing folder.
    const transport = side === 'local' ? null : await resolveActiveTransport(hostId)
    try {
      const res = transport ? await transport.listDir(path || '.') : await listLocalDir(path)
      return { side, path: res.path, entries: res.entries }
    } catch (err) {
      // A missing folder in the user's words, not ssh2's bare "No such file" or Node's ENOENT text
      if (path && isMissingPathError(err)) throw new Error(t('worker.error.folderMissing', { path }))
      throw err
    }
  })

  const guideFsOf = async (hostId: string | null): Promise<GuideFs> =>
    hostId === null ? localGuideFs : remoteGuideFs(await resolveActiveTransport(hostId))

  handle('agentGuide.status', async ({ hostId }) => {
    if (hostId !== null && !transports.get(hostId)?.isAlive) {
      return { state: 'unknown' as const, removable: false, kept: [] }
    }
    return agentGuide.status(await guideFsOf(hostId))
  })

  handle('agentGuide.install', async ({ hostId }) => {
    const status = await agentGuide.install(await guideFsOf(hostId))
    if (status.removable) await recordGuide(hostId ?? 'local', agentGuide.hash)
    return status
  })

  handle('agentGuide.remove', async ({ hostId }) => {
    const fs = await guideFsOf(hostId)
    await recordGuide(hostId ?? 'local', null)
    return agentGuide.remove(fs)
  })

  handle('fs.mkdir', async ({ side, parentPath, name, hostId }) => {
    if (side === 'local') {
      return { createdPath: await mkdirLocal(parentPath, name) }
    }
    const transport = await resolveActiveTransport(hostId)
    return { createdPath: await transport.mkdir(parentPath, name) }
  })

  handle('fs.createFile', async ({ side, parentPath, name, content, hostId }) => {
    if (side === 'local') {
      return { createdPath: await createFileLocal(parentPath, name, content) }
    }
    const transport = await resolveActiveTransport(hostId)
    return { createdPath: await transport.createFile(parentPath, name, content) }
  })

  handle('fs.rename', async ({ side, oldPath, newName, hostId }) => {
    if (side === 'local') {
      return { newPath: await renameLocal(oldPath, newName) }
    }
    const transport = await resolveActiveTransport(hostId)
    return { newPath: await transport.rename(oldPath, newName) }
  })

  handle('fs.delete', async ({ side, paths, hostId }) => {
    if (side === 'local') {
      return { deletedCount: await deleteLocal(paths) }
    }
    const transport = await resolveActiveTransport(hostId)
    return { deletedCount: await transport.deletePaths(paths) }
  })

  handle('fs.chmod', async ({ side, path, mode, hostId }) => {
    if (side === 'local') {
      await chmodLocal(path, mode)
      return { ok: true as const }
    }
    const transport = await resolveActiveTransport(hostId)
    await transport.chmod(path, mode)
    return { ok: true as const }
  })

  handle('fs.search', async ({ side, rootPath, query, hostId, maxResults }, context) => {
    if (side === 'local') {
      return searchLocalRecursive(rootPath, query, maxResults)
    }
    const transport = await resolveActiveTransport(hostId)
    return transport.searchRecursive(rootPath, query, maxResults, context?.signal)
  })

  handle('fs.uploadChunkInit', async ({ hostId, targetDir, name, mtimeMs, backupBeforeOverwrite, allowOverwrite }) => {
    const cleanName = name.trim()
    if (!cleanName || cleanName.includes('/') || cleanName === '.' || cleanName === '..') {
      throw new Error(t('worker.error.invalidUploadName'))
    }
    const transport = await resolveActiveTransport(hostId)
    const targetPath = posixJoin(targetDir, cleanName)
    const tempPath = stagingPath(targetPath)
    const handleBuf = await transport.openHandle(tempPath, SFTP_OPEN_FLAGS.WRITE_CREATE_EXCL)
    const uploadId = `up-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
    activeChunkUploads.set(uploadId, {
      transport,
      handle: handleBuf,
      tempPath,
      targetPath,
      mtimeMs: typeof mtimeMs === 'number' && mtimeMs > 0 ? mtimeMs : null,
      backupBeforeOverwrite: Boolean(backupBeforeOverwrite),
      allowOverwrite: Boolean(allowOverwrite)
    })
    return { uploadId, targetPath }
  })

  handle('fs.uploadChunkWrite', async ({ uploadId, offset, dataBase64 }) => {
    const up = activeChunkUploads.get(uploadId)
    if (!up) throw new Error(t('worker.error.uploadSessionInvalid'))
    const buf = Buffer.from(dataBase64, 'base64')
    await up.transport.writeChunk(up.handle, buf, 0, buf.length, offset)
    return { bytesWritten: buf.length }
  })

  handle('fs.uploadChunkFinish', async ({ uploadId, cancel }) => {
    const up = activeChunkUploads.get(uploadId)
    if (!up) throw new Error(t('worker.error.uploadSessionNotFound'))
    activeChunkUploads.delete(uploadId)
    // Best effort, like a transfer's: sent along with the close
    const timeSet =
      cancel || up.mtimeMs === null
        ? null
        : up.transport.setMtime(up.handle, up.mtimeMs).then(
            () => true,
            () => false
          )
    try {
      await up.transport.closeHandle(up.handle)
      if (timeSet) await timeSetAnswer(timeSet)
    } catch (err) {
      // The server may report a failed write only now: never publish that file
      if (!cancel) {
        await up.transport.unlink(up.tempPath).catch(() => undefined)
        throw err
      }
    }
    if (cancel) {
      await up.transport.unlink(up.tempPath).catch(() => undefined)
      return { targetPath: up.targetPath, ok: true as const }
    }
    try {
      // A failed backup aborts here, so the target is never replaced without its backup
      if (up.backupBeforeOverwrite) await backupRemoteBeforeOverwrite(up.transport, up.targetPath)
      if (up.allowOverwrite && !up.backupBeforeOverwrite) {
        await up.transport.renameOverwrite(up.tempPath, up.targetPath)
      } else {
        // Nothing (more) may be replaced: a file that appeared at the target meanwhile stays
        await up.transport.renameNoOverwrite(up.tempPath, up.targetPath)
      }
    } catch (err) {
      // A retry uploads into a new part file
      await up.transport.unlink(up.tempPath).catch(() => undefined)
      throw err
    }
    return { targetPath: up.targetPath, ok: true as const }
  })

  handle('preview.readImage', async ({ side, path, hostId }) => {
    const maxBytes = 650 * 1024
    if (side === 'local') {
      return readLocalImage(path, maxBytes)
    }
    const transport = await resolveActiveTransport(hostId)
    const name = posixBasename(path)
    const mimeType = getImageMimeType(name)
    if (!mimeType) throw new Error(t('worker.error.unsupportedImage', { name }))
    const buf = await transport.readBytes(path, maxBytes)
    return {
      side: 'remote' as const,
      hostId: transport.hostId,
      path,
      name,
      mimeType,
      dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
      size: buf.length
    }
  })

  handle('tail.start', async ({ side, path, hostId, lines }) => {
    const tailId = `tail-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    let buffer = ''
    let timer: ReturnType<typeof setTimeout> | null = null
    let closed = false

    const flush = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (!buffer) return
      const payload = buffer.length > 180_000 ? buffer.slice(-180_000) : buffer
      buffer = ''
      post('tail.data', { tailId, chunk: payload })
    }

    const onChunk = (chunk: string) => {
      if (closed) return
      buffer += chunk
      if (buffer.length >= 64 * 1024) {
        flush()
      } else if (!timer) {
        timer = setTimeout(flush, 200)
      }
    }

    const onClose = (reason?: string) => {
      if (closed) return
      closed = true
      flush()
      tailSessions.ended(tailId)
      post('tail.closed', { tailId, reason })
    }

    let handleTail: TailHandle
    if (side === 'local') {
      handleTail = startLocalTail(path, lines || 200, onChunk, onClose)
    } else {
      const transport = await resolveActiveTransport(hostId)
      handleTail = transport.startTail(path, lines || 200, onChunk, onClose)
    }

    tailSessions.add(tailId, async () => {
      closed = true
      if (timer) clearTimeout(timer)
      await handleTail.stop()
    })

    return { tailId, path, side }
  })

  // Answers at once; stopping a remote tail (a kill over a second exec channel) goes on meanwhile.
  handle('tail.stop', async ({ tailId }) => {
    void tailSessions.stop(tailId)
    return { ok: true as const }
  })

  // The viewer's lease on its tail: an aborted watch (the panel closed) stops the tail.
  handle('tail.watch', async ({ tailId }, context) => ({
    open: await tailSessions.watch(tailId, context?.signal)
  }))

  // Archive jobs: no time limit; the panel waits with `archive.wait` and can cancel them.
  handle('fs.compress', async ({ side, cwd, names, archiveName, format, replace, hostId }) => {
    const { archivePath, task } =
      side === 'local'
        ? startCompressLocal(cwd, names, archiveName, format, Boolean(replace))
        : (await resolveActiveTransport(hostId)).startCompress(cwd, names, archiveName, format, Boolean(replace))
    return { jobId: archiveJobs.start(mapTask(task, () => ({}))), archivePath }
  })

  handle('fs.compressCheck', async ({ side, cwd, names, archiveName, format, hostId }) => {
    if (side === 'local') {
      return checkCompressLocal(cwd, names, archiveName, format)
    }
    const transport = await resolveActiveTransport(hostId)
    return transport.checkCompress(cwd, names, archiveName, format)
  })

  handle('fs.extract', async ({ side, archivePath, destinationDir, createSubfolder, subfolderName, mode, hostId }) => {
    const options = { mode: mode === 'overwrite' ? ('overwrite' as const) : ('keep' as const), subfolderName }
    const { extractedTo, task } =
      side === 'local'
        ? startExtractLocal(archivePath, destinationDir, createSubfolder, options)
        : (await resolveActiveTransport(hostId)).startExtract(archivePath, destinationDir, createSubfolder, options)
    return { jobId: archiveJobs.start(mapTask(task, () => ({}))), extractedTo }
  })

  handle('fs.extractCheck', async ({ side, archivePath, destinationDir, createSubfolder, hostId }) => {
    const task =
      side === 'local'
        ? startCheckExtractLocal(archivePath, destinationDir, createSubfolder)
        : (await resolveActiveTransport(hostId)).startCheckExtract(archivePath, destinationDir, createSubfolder)
    return { jobId: archiveJobs.start(mapTask(task, (check) => ({ check }))) }
  })

  handle('archive.wait', async ({ jobId }, context) => archiveJobs.wait(jobId, context?.signal))

  handle('archive.cancel', async ({ jobId }) => ({ found: archiveJobs.cancel(jobId) }))

  handle('editor.read', async ({ side, path, hostId, forceText }) => {
    // Cap at 700 KB so JSON RPC stays comfortably under Orca's 1 MiB response limit
    const maxBytes = Math.min(currentSettings.maxEditableFileKB * 1024, 700 * 1024)
    if (side === 'local') {
      return readLocalText(path, maxBytes, forceText)
    }
    const transport = await resolveActiveTransport(hostId)
    return transport.readText(path, maxBytes, forceText)
  })

  handle('editor.write', async ({ side, path, content: editorContent, hostId, lineEnding }) => {
    const content = lineEnding ? applyLineEnding(editorContent, lineEnding) : editorContent
    if (side === 'local') {
      return writeLocalText(path, content)
    }
    const transport = await resolveActiveTransport(hostId)
    return transport.writeText(path, content)
  })

  handle('transfers.checkConflicts', async ({ hostId, targetSide: reqTargetSide, targetHostId, direction, items }) => {
    const conflicts: TransferConflict[] = []
    if (!items.length) return { conflicts }

    const targetSide: Side = reqTargetSide || (direction === 'download' ? 'local' : 'remote')
    const targetTransport =
      targetSide === 'remote' ? await resolveActiveTransport(targetHostId || hostId) : null
    const dirNamesCache = new Map<string, Set<string>>()

    const getExistingNames = async (dir: string): Promise<Set<string>> => {
      const cached = dirNamesCache.get(dir)
      if (cached) return cached
      const names = new Set<string>()
      try {
        if (targetSide === 'local') {
          const list = await readdir(dir)
          for (const n of list) names.add(n)
        } else if (targetTransport) {
          const { entries } = await targetTransport.listDir(dir)
          for (const e of entries) names.add(e.name)
        }
      } catch {
        // Directory may not exist yet -> no conflicts
      }
      dirNamesCache.set(dir, names)
      return names
    }

    for (const item of items) {
      const existingNames = await getExistingNames(item.targetDir)
      if (!existingNames.has(item.name)) continue

      const targetPath =
        targetSide === 'remote'
          ? posixJoin(item.targetDir, item.name)
          : join(item.targetDir, item.name)

      let targetSize = 0
      let targetMtimeMs = 0
      let targetIsDirectory = false

      try {
        if (targetSide === 'local') {
          const st = await stat(targetPath)
          targetSize = st.isDirectory() ? 0 : st.size
          targetMtimeMs = st.mtimeMs
          targetIsDirectory = st.isDirectory()
        } else if (targetTransport) {
          const st = await targetTransport.stat(targetPath)
          targetSize = st.isDirectory ? 0 : st.size
          targetMtimeMs = st.mtimeMs
          targetIsDirectory = st.isDirectory
        }
      } catch {
        continue
      }

      const suggestedName = suggestNonConflictingName(item.name, item.isDirectory, existingNames)
      existingNames.add(suggestedName)

      conflicts.push({
        sourcePath: item.sourcePath,
        targetPath,
        name: item.name,
        isDirectory: item.isDirectory,
        sourceSize: item.size || 0,
        sourceMtimeMs: item.mtimeMs,
        targetSize,
        targetMtimeMs,
        targetIsDirectory,
        suggestedName
      })
    }

    return { conflicts }
  })

  handle(
    'transfers.diffConflict',
    async ({ hostId, sourceSide: reqSrcSide, sourceHostId, targetSide: reqDstSide, targetHostId, direction, sourcePath, targetPath }) => {
      const MAX_DIFF_BYTES = 256 * 1024
      const sourceSide: Side = reqSrcSide || (direction === 'upload' ? 'local' : 'remote')
      const targetSide: Side = reqDstSide || (direction === 'download' ? 'local' : 'remote')
      const srcTransport = sourceSide === 'remote' ? await resolveActiveTransport(sourceHostId || hostId) : null
      const dstTransport = targetSide === 'remote' ? await resolveActiveTransport(targetHostId || hostId) : null

      let sourceBuf: Buffer
      let targetBuf: Buffer
      let sourceSize = 0
      let targetSize = 0

      try {
        const [sStat, tStat] = await Promise.all([
          sourceSide === 'local' ? stat(sourcePath) : srcTransport!.stat(sourcePath),
          targetSide === 'local' ? stat(targetPath) : dstTransport!.stat(targetPath)
        ])
        sourceSize = sStat.size
        targetSize = tStat.size
        if (sourceSize > MAX_DIFF_BYTES || targetSize > MAX_DIFF_BYTES) {
          return { binary: false, tooLarge: true, sourceSize, targetSize, added: 0, removed: 0, lines: [] }
        }
        ;[sourceBuf, targetBuf] = await Promise.all([
          sourceSide === 'local'
            ? readLocalBytes(sourcePath, MAX_DIFF_BYTES)
            : srcTransport!.readBytes(sourcePath, MAX_DIFF_BYTES),
          targetSide === 'local'
            ? readLocalBytes(targetPath, MAX_DIFF_BYTES)
            : dstTransport!.readBytes(targetPath, MAX_DIFF_BYTES)
        ])
      } catch (err) {
        throw new Error(err instanceof Error ? err.message : t('worker.error.diffReadFailed'))
      }

      if (looksBinary(sourceBuf) || looksBinary(targetBuf)) {
        return { binary: true, sourceSize, targetSize, added: 0, removed: 0, lines: [] }
      }

      const diff = computeLineDiff(targetBuf.toString('utf8'), sourceBuf.toString('utf8'))
      return {
        binary: false,
        sourceSize,
        targetSize,
        added: diff.added,
        removed: diff.removed,
        truncated: diff.truncated,
        lines: diff.lines
      }
    }
  )

  handle(
    'transfers.enqueue',
    async ({ hostId, sourceSide: reqSrcSide, sourceHostId, targetSide: reqDstSide, targetHostId, direction, items, priority }) => {
      const sourceSide: Side = reqSrcSide || (direction === 'upload' ? 'local' : 'remote')
      const targetSide: Side = reqDstSide || (direction === 'download' ? 'local' : 'remote')
      const resolvedSrcHostId =
        sourceSide === 'remote' ? sourceHostId || hostId || connectionStatus.hostId || undefined : undefined
      const resolvedDstHostId =
        targetSide === 'remote' ? targetHostId || hostId || connectionStatus.hostId || undefined : undefined

      if (sourceSide === 'remote' && !resolvedSrcHostId) {
        throw new Error(t('worker.error.connectSourceHost'))
      }
      if (targetSide === 'remote' && !resolvedDstHostId) {
        throw new Error(t('worker.error.connectTargetHost'))
      }

      const srcProfile = resolvedSrcHostId ? await getHostProfile(resolvedSrcHostId) : null
      const dstProfile = resolvedDstHostId ? await getHostProfile(resolvedDstHostId) : null
      const primaryProfile = dstProfile || srcProfile
      if (!primaryProfile) {
        throw new Error(t('worker.error.selectRemoteHost'))
      }

      const snapshot = transferManager.enqueue({
        hostId: primaryProfile.id,
        hostName: primaryProfile.name,
        sourceSide,
        sourceHostId: srcProfile?.id,
        sourceHostName: srcProfile?.name,
        targetSide,
        targetHostId: dstProfile?.id,
        targetHostName: dstProfile?.name,
        direction,
        items,
        priority
      })
      return { snapshot }
    }
  )

  handle('transfers.list', async () => ({
    snapshot: transferManager.getSnapshot()
  }))

  handle('transfers.action', async ({ action, transferId }) => {
    let snapshot: TransferSnapshot
    switch (action) {
      case 'pause':
        snapshot = transferId ? transferManager.pause(transferId) : transferManager.getSnapshot()
        break
      case 'resume':
      case 'retry':
        snapshot = transferId ? transferManager.resume(transferId) : transferManager.getSnapshot()
        break
      case 'cancel':
        snapshot = transferId ? transferManager.cancel(transferId) : transferManager.getSnapshot()
        break
      case 'remove':
        snapshot = transferId ? transferManager.remove(transferId) : transferManager.getSnapshot()
        break
      case 'pauseAll':
        snapshot = transferManager.pauseAll()
        break
      case 'resumeAll':
        snapshot = transferManager.resumeAll()
        break
      case 'clearCompleted':
        snapshot = transferManager.clearCompleted()
        break
    }
    return { snapshot }
  })

  handle('transfers.setPriority', async ({ transferId, priority }) => ({
    snapshot: transferManager.setPriority(transferId, priority)
  }))

  handle('transfers.reorder', async ({ transferId, move }) => ({
    snapshot: transferManager.reorder(transferId, move)
  }))

  handle('bookmarks.toggle', async ({ side, path, label, hostId }) => {
    const list = await loadBookmarks()
    const idx = list.findIndex((b) => b.side === side && b.path === path && (b.hostId || '') === (hostId || ''))
    if (idx >= 0) {
      list.splice(idx, 1)
    } else {
      list.push({
        id: `bm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        side,
        hostId,
        label: label || path,
        path
      })
    }
    await saveBookmarks(list)
    return { bookmarks: list }
  })

  handle('bookmarks.list', async ({ side, hostId }) => ({
    bookmarks: bookmarksOfHost(await loadBookmarks(), side, hostId)
  }))

  handle('bookmarks.add', async ({ side, path, label, hostId }) => {
    if (typeof path !== 'string' || !path.trim()) throw new Error(t('worker.error.bookmarkPathMissing'))
    if (side === 'remote' && !hostId) throw new Error(t('worker.error.bookmarkHostMissing'))
    const result = addBookmark(
      await loadBookmarks(),
      { side, path, label, hostId },
      () => `bm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    )
    if (result.added) await saveBookmarks(result.list)
    return { bookmark: result.entry, added: result.added, bookmarks: result.list }
  })

  handle('bookmarks.remove', async ({ id }) => {
    const before = await loadBookmarks()
    const list = removeBookmark(before, id)
    if (list.length !== before.length) await saveBookmarks(list)
    return { bookmarks: list }
  })

  // === Palette Commands ===

  orca.commands.register('sftp.status', () => {
    post('quickHub.toggle', {})
    const snap = transferManager.getSnapshot()
    const connection = connectionStatus.connected
      ? t('worker.command.connectedTo', { host: connectionStatus.hostName ?? '' })
      : t('worker.command.disconnected')
    return t('worker.command.status', {
      connection,
      active: t('worker.command.active', { count: snap.activeCount }),
      queued: t('worker.command.queued', { count: snap.queuedCount }),
      paused: t('worker.command.paused', { count: snap.pausedCount }),
      completed: t('worker.command.completed', { count: snap.completedCount })
    })
  })

  orca.commands.register('sftp.pauseAll', () => {
    transferManager.pauseAll()
    return t('worker.command.pausedAll')
  })

  orca.commands.register('sftp.resumeAll', () => {
    transferManager.resumeAll()
    return t('worker.command.resumedAll')
  })

  orca.commands.register('sftp.refreshHosts', async () => {
    const hosts = await refreshHosts()
    post('hosts.updated', { hosts })
    return t('worker.command.hostsFound', { count: hosts.length })
  })

  // Background auto-sync with Orca's live hosts (picks up new, connected, reconnecting or disconnected hosts automatically)
  let hostPollBusy = false
  if (activeHostPollTimer) clearInterval(activeHostPollTimer)
  activeHostPollTimer = setInterval(() => {
    if (hostPollBusy || !cachedHosts.length) return
    hostPollBusy = true
    void (async () => {
      try {
        const bindings = await loadSavedBindings()
        const fresh = await discoverAllHosts(bindings)
        const prevStatesSig = JSON.stringify(getHostStatesSnapshot())
        cachedHosts = fresh
        const stateChanged = syncOrcaHostStates(fresh)
        const nextStatesSig = JSON.stringify(getHostStatesSnapshot())
        publishHosts(fresh)
        if (stateChanged || nextStatesSig !== prevStatesSig) publishHostStates()
      } catch {
        // Ignore transient Orca CLI poll errors
      } finally {
        hostPollBusy = false
      }
    })()
  }, 10_000)
  activeHostPollTimer.unref?.()

  // Open terminal here, Hand to an agent (terminal-agent.ts)
  registerTerminalAgent({
    orca,
    handle,
    getHostProfile,
    liveTransport: (id) => {
      const live = transports.get(id)
      return live && live.isAlive ? live : null
    },
    resolveTransport: (id) => resolveActiveTransport(id),
    terminalSshRoute: resolveTerminalSshRoute,
    getHosts: async (refresh) => (refresh || !cachedHosts.length ? refreshHosts() : cachedHosts)
  })

  // Local control socket for agents on this computer (scripts/sftp-commander-ctl.mjs)
  const socketLocation = resolveControlSocket(process.env, homedir())
  if (socketLocation.enabled) {
    activeControlServer = startControlServer(socketLocation, {
      'hosts.list': async () => {
        const hosts = await refreshHosts()
        const states = getHostStatesSnapshot()
        return {
          hosts: hosts.map((h) => ({
            id: h.id,
            name: h.name,
            kind: h.kind,
            source: h.sourceLabel,
            state: states[h.id]?.state ?? 'disconnected',
            needsSshBinding: Boolean(h.needsSshBinding)
          }))
        }
      },
      'panes.get': () => reportPanes(),
      'panes.navigate': (params) => navigatePanes(params)
    }).then(
      (server) => {
        orca.log(`SFTP Commander control socket: ${server.path}`)
        return server
      },
      (err: unknown) => {
        orca.log(`SFTP Commander control socket not started: ${err instanceof Error ? err.message : String(err)}`)
        return null
      }
    )
  } else {
    orca.log(`SFTP Commander control socket off: ${socketLocation.reason}`)
  }

  orca.log('SFTP Commander worker activated')
}

/** A path that does not exist: SFTP status 2 (SSH_FX_NO_SUCH_FILE, ssh2's `code`) or Node's ENOENT. */
function isMissingPathError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return code === 2 || code === 'ENOENT'
}

/** Maps a task's result, keeping its cancel. */
function mapTask<T, U>(task: RunningTask<T>, map: (value: T) => U): RunningTask<U> {
  return { result: task.result.then(map), cancel: () => task.cancel() }
}

export async function deactivate(): Promise<void> {
  // First, so no agent request starts while the rest shuts down.
  const controlServer = activeControlServer
  activeControlServer = null
  await (await controlServer)?.close()
  if (activeHostPollTimer) {
    clearInterval(activeHostPollTimer)
    activeHostPollTimer = null
  }
  // Stop running archive jobs (local process groups, remote commands) before the connections close.
  await activeArchiveJobs?.cancelAll()
  activeArchiveJobs = null
  await deactivateTerminalAgent()
  // Stop the tails (remote ones over their still open connection) before the connections close.
  await activeTailSessions?.stopAll()
  activeTailSessions = null
  // Stop comparisons and pending sync deletions before the queue and the connections go away.
  shutdownFolderSync()
  activeManager?.shutdown()
  if (activeTransportsRef) {
    for (const t of activeTransportsRef.values()) t.destroy()
    activeTransportsRef.clear()
  }
  activeTransportsRef = null
  activeManager = null
}
