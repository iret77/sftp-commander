export type Side = 'local' | 'remote'

export type PaneId = 'left' | 'right'

export type PaneEndpoint =
  | { kind: 'local' }
  | { kind: 'remote'; hostId: string }

export type HostConnectionState = 'connected' | 'connecting' | 'disconnected' | 'error'

export interface HostSftpState {
  hostId: string
  hostName: string
  state: HostConnectionState
  /** 'orca' when synced from an already-connected Orca host (opens SFTP seamlessly on demand) */
  source?: 'orca' | 'sftp'
  transportMode?: 'openssh-sftp' | 'ssh2-sftp'
  remoteHome?: string
  error?: string
}

export type LayoutMode = 'tabs' | 'split'

export type HostKind = 'orca-ssh' | 'orca-env' | 'ssh-config' | 'manual'

export type AuthMethod = 'openssh' | 'agent' | 'key' | 'password'

export interface HostProfile {
  id: string
  name: string
  kind: HostKind
  /** Display badge / source info */
  sourceLabel: string
  /** Whether Orca currently reports this host as connected */
  connected?: boolean
  /** Live connection status reported by Orca for Orca-managed hosts */
  orcaStatus?: 'connected' | 'connecting' | 'disconnected'
  /** OpenSSH alias (from Orca SSH host or ~/.ssh/config) */
  sshAlias?: string
  /** Resolved hostname or VPN IP */
  hostname?: string
  port?: number
  username?: string
  identityFile?: string
  authMethod: AuthMethod
  /** Orca environment metadata when kind === 'orca-env' */
  orcaEnvironmentId?: string
  orcaSshTargetId?: string
  orcaEndpoint?: string
  /** Live VPN/direct IP extracted from Orca's connected environment endpoint */
  orcaVpnHost?: string
  /** True when an Orca Remote Server (VPN) still needs user/SSH binding */
  needsSshBinding?: boolean
  /** Suggested default remote directory (e.g. from active workspace) */
  defaultRemotePath?: string
  /** Whether a password or passphrase is stored in secrets:own */
  hasSecret?: boolean
}

/** Where one pane is: its endpoint and the folder it lists there. */
export interface PersistedPaneLocation {
  endpoint: PaneEndpoint
  /** The folder on `endpoint`; null while the pane switched there but listed nothing yet. */
  path: string | null
}

export interface PersistedSessionState {
  lastHostId: string | null
  wasConnected: boolean
  /** The last folder listed on this computer, by any pane: only a default for a pane without its own. */
  lastLocalPath: string | null
  /** The last folder listed per host, by any pane: only a default for a pane without its own. */
  remotePathsByHost: Record<string, string>
  activeTab: 'local' | 'remote' | 'transfers'
  layout?: LayoutMode
  splitRatio?: number
  syncBrowsing?: boolean
  leftEndpoint?: PaneEndpoint
  rightEndpoint?: PaneEndpoint | null
  /** Panes that follow Orca's focused workspace (default: both). */
  followWorkspace?: { left: boolean; right: boolean }
  /**
   * Each pane's own folder, so two panes on the same host (or both on this computer) keep their
   * own. Only `session.savePane` and `panes.navigate` change them.
   */
  leftLocation?: PersistedPaneLocation
  rightLocation?: PersistedPaneLocation
  /** The revision the latest `panes.navigate` got; 0 before the first. Only ever grows. */
  navRevision?: number
  /** Per pane, the revision of the latest `panes.navigate` that moved it (0: none did). */
  paneRevisions?: Record<PaneId, number>
}

/** A pane target an agent asks for: `host` 'local', a host id, or left out for the pane's endpoint. */
export interface PaneNavigateTarget {
  host?: string
  path: string
}

/** A validated pane target: the endpoint and the canonical folder there. */
export interface ResolvedPaneTarget {
  /** 'local' or the host id. */
  host: string
  endpoint: PaneEndpoint
  path: string
  /** Names of entries in the folder to mark; every one exists. */
  select?: string[]
}

export interface PanesNavigateResult {
  ok: true
  revision: number
  left?: ResolvedPaneTarget
  right?: ResolvedPaneTarget
}

/** What the panel saves for one pane: its endpoint and, once listed, the folder it shows. */
export interface PaneSaveInput {
  paneId: PaneId
  /** Null only for the right pane, when it shows no host. */
  endpoint: PaneEndpoint | null
  /** The folder the pane lists; left out keeps the stored one while the endpoint stays the same. */
  path?: string | null
  /** The latest `panes.navigate` revision the panel has applied. */
  baseRevision: number
}

/** One pane as `panes.get` reports it. */
export interface PaneStateReport {
  host: string | null
  endpoint: PaneEndpoint | null
  path: string | null
  /** The revision of the latest `panes.navigate` that moved this pane (0: none did). */
  revision: number
}

export interface SaveHostInput {
  id?: string
  name: string
  hostname: string
  port?: number
  username: string
  authMethod: AuthMethod
  sshAlias?: string
  identityFile?: string
  password?: string
  passphrase?: string
  orcaEnvironmentId?: string
  defaultRemotePath?: string
}

export interface FileEntry {
  name: string
  path: string
  isDirectory: boolean
  isSymlink: boolean
  size: number
  mtimeMs: number
  mode: number
  permissions: string
  owner?: string
  isHidden: boolean
  isArchive: boolean
  archiveType: ArchiveType | null
  isEditableText: boolean
  isImage?: boolean
  isLogFile?: boolean
  isMarkdown?: boolean
}

export interface DiffLine {
  kind: 'same' | 'add' | 'remove'
  oldLine?: number
  newLine?: number
  text: string
}

export interface ConflictDiffResult {
  binary: boolean
  tooLarge?: boolean
  sourceSize: number
  targetSize: number
  added: number
  removed: number
  truncated?: boolean
  lines: DiffLine[]
}

export interface SearchResultEntry {
  name: string
  path: string
  relativePath: string
  parentDir: string
  isDirectory: boolean
  isEditableText: boolean
  isImage: boolean
}

export interface ImagePreviewPayload {
  side: Side
  hostId?: string
  path: string
  name: string
  mimeType: string
  dataUrl: string
  size: number
}

export type ArchiveFormat = 'zip' | 'tar.gz'

export type ArchiveType =
  | 'zip'
  | 'tar.gz'
  | 'tgz'
  | 'tar'
  | 'tar.bz2'
  | 'tar.xz'
  | 'gz'
  | '7z'
  | 'rar'

/** What extraction does with files that already exist in the target folder. */
export type ExtractMode = 'overwrite' | 'keep'

/** Result of checking which archive entries already exist in the extraction target. */
export interface ExtractCheckResult {
  archiveType: ArchiveType
  /** Folder the archive would be extracted into. */
  targetDir: string
  /** False when the archive's contents could not be listed; conflicts are then unknown. */
  checked: boolean
  uncheckedReason?: 'toolMissing' | 'listFailed'
  /** Number of archive entries that were checked. */
  entriesChecked: number
  /** Entry paths (relative to `targetDir`) that already exist as files; capped. */
  conflicts: string[]
  /** Total number of conflicts found among the checked entries (may exceed `conflicts.length`). */
  conflictCount: number
  /** The archive has more entries than were checked. */
  truncated: boolean
  /** Entries with `..` components, which were not checked. */
  unsafeCount: number
  /** A folder name that does not exist yet next to the target, for "extract into a new folder". */
  suggestedSubfolder: string | null
}

/** Result of checking whether a compression target already exists. */
export interface CompressCheckResult {
  archivePath: string
  archiveName: string
  exists: boolean
  /** A file name that does not exist yet in the same folder. */
  suggestedName: string | null
}

/**
 * State of a long-running archive job (compress, extract, extract check) as `archive.wait`
 * reports it. `unknown`: the worker does not know the job (already reported, or the worker
 * restarted meanwhile).
 */
export type ArchiveJobState =
  | { status: 'running' }
  | { status: 'done'; check?: ExtractCheckResult }
  | { status: 'failed'; error: string }
  | { status: 'cancelled' }
  | { status: 'unknown' }

export type TransferDirection = 'upload' | 'download' | 'remote-to-remote'

export type TransferStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'completed'
  | 'error'
  | 'cancelled'

export type TransferPriority = 'high' | 'normal' | 'low'

export interface TransferItem {
  move?: boolean
  id: string
  hostId: string
  hostName: string
  sourceSide: Side
  sourceHostId?: string
  sourceHostName?: string
  targetSide: Side
  targetHostId?: string
  targetHostName?: string
  direction: TransferDirection
  sourcePath: string
  targetPath: string
  name: string
  isDirectory: boolean
  status: TransferStatus
  priority: TransferPriority
  order: number
  bytesTransferred: number
  totalBytes: number
  speedBps: number
  etaSeconds: number | null
  filesCompleted: number
  filesTotal: number
  error?: string
  createdAt: number
  updatedAt: number
}

export interface TransferConflict {
  sourcePath: string
  targetPath: string
  name: string
  isDirectory: boolean
  sourceSize: number
  sourceMtimeMs?: number
  targetSize: number
  targetMtimeMs: number
  targetIsDirectory: boolean
  suggestedName: string
}

export interface TransferSnapshot {
  items: TransferItem[]
  activeCount: number
  queuedCount: number
  pausedCount: number
  errorCount: number
  completedCount: number
  maxConcurrent: number
}

export interface BookmarkEntry {
  id: string
  side: Side
  hostId?: string
  label: string
  path: string
}

export interface ConnectionStatus {
  hostId: string | null
  hostName: string | null
  connected: boolean
  connecting: boolean
  transportMode?: 'openssh-sftp' | 'ssh2-sftp'
  remoteHome?: string
  error?: string
}

export interface PluginUserSettings {
  defaultLayout: LayoutMode
  maxConcurrentTransfers: number
  showHiddenFiles: boolean
  defaultArchiveFormat: ArchiveFormat
  notifyOnQueueComplete: boolean
  maxEditableFileKB: number
}

export interface EditorFilePayload {
  side: Side
  hostId?: string
  path: string
  name: string
  content: string
  size: number
  mtimeMs: number
  encoding: 'utf-8'
  /** The file's line ending, restored on save; `content` itself always uses LF, as the editor's
   *  textarea does. Absent (a file the panel just created) means LF. */
  lineEnding?: LineEnding
  /** Set when the file is not valid UTF-8: the editor shows it but must not save it. */
  readonly?: boolean
}

export type LineEnding = 'lf' | 'crlf' | 'cr'

export interface WorkspaceHint {
  localPath: string | null
  remotePath: string | null
  hostId: string | null
  workspaceName: string | null
}

/** The guide that teaches agents the chat links, on one computer (see agent-guide.ts). */
export interface AgentGuideStatus {
  /**
   * `incomplete`: some agents lack it or have the text of another version; `kept`: every place holds
   * a file that is not this plugin's; `unknown`: not looked up, as no file connection is open.
   */
  state: 'missing' | 'incomplete' | 'installed' | 'kept' | 'unknown'
  /** There are unchanged copies of this plugin to remove. */
  removable: boolean
  /** Files in the guide's place that are changed or not this plugin's; they are never touched. */
  kept: string[]
}
