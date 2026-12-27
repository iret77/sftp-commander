import type {
  AgentGuideStatus,
  ArchiveFormat,
  ArchiveJobState,
  BookmarkEntry,
  CompressCheckResult,
  ConflictDiffResult,
  ConnectionStatus,
  EditorFilePayload,
  ExtractMode,
  FileEntry,
  HostProfile,
  HostSftpState,
  ImagePreviewPayload,
  LineEnding,
  PaneId,
  PaneNavigateTarget,
  PaneSaveInput,
  PanesNavigateResult,
  PaneStateReport,
  PersistedSessionState,
  PluginUserSettings,
  ResolvedPaneTarget,
  SaveHostInput,
  SearchResultEntry,
  Side,
  TransferConflict,
  TransferDirection,
  TransferPriority,
  TransferSnapshot,
  WorkspaceHint
} from './shared/types.ts'
import type { SyncEndpoint, SyncJobState, SyncPair } from './shared/sync-types.ts'
import type { FollowWorkspaceFlags, WorkspaceFollowTarget } from './shared/workspace-follow.ts'

export {}

declare module 'orca' {
  interface PluginRequests {
    // Bootstrap & settings
    'app.bootstrap': {
      /** `locale`: the panel's resolved UI language, so worker messages, notifications and the status bar follow Orca's language. */
      input: { locale?: string }
      output: {
        localHome: string
        settings: PluginUserSettings
        hosts: HostProfile[]
        connection: ConnectionStatus
        hostStates: Record<string, HostSftpState>
        transfers: TransferSnapshot
        bookmarks: BookmarkEntry[]
        workspaceHint: WorkspaceHint
        session: PersistedSessionState
        /** A navigation with marks made just before this panel opened (it opened the panel). */
        pendingMarks: { left?: ResolvedPaneTarget; right?: ResolvedPaneTarget } | null
      }
    }
    /**
     * Saves the panel's session fields. The per-pane fields (endpoints, locations, revisions) are
     * ignored here: they change only through `session.savePane` and `panes.navigate`.
     */
    'session.save': {
      input: Partial<PersistedSessionState>
      output: { session: PersistedSessionState }
    }
    /**
     * Saves one pane: its endpoint and, once listed, its folder. Dropped (`accepted: false`) when
     * `baseRevision` is older than the `panes.navigate` that last moved the pane.
     */
    'session.savePane': {
      input: PaneSaveInput
      output: { accepted: boolean; session: PersistedSessionState }
    }

    /**
     * The user, or following the workspace, starts to move a pane: anything asked for earlier no longer
     * moves it. `asked`: the place in that order a `workspace.follow` jump came with; without it, now.
     */
    'session.paneMoved': { input: { paneId: PaneId; asked?: number }; output: { ok: boolean } }

    // Agent navigation (also served over the local control socket)
    /**
     * Points one or both panes at a host and folder. Everything is validated first (exact host
     * id, folder exists and is a folder, canonical path); on any problem nothing changes and the
     * request fails with `invalid_params`. On success the panes' persisted state moves under a new
     * revision and open panels get `panes.navigate`. `openPanel` is for the CLI helper, which
     * opens the panel with `orca plugin open`; the worker cannot open panels itself.
     */
    'panes.navigate': {
      input: { left?: PaneNavigateTarget; right?: PaneNavigateTarget; openPanel?: boolean }
      output: PanesNavigateResult
    }
    /** The text of an opened `.sftpcmd` file (see agent-link.ts); also shows the panel. */
    'agentLink.open': {
      /** `auto`: the view just loaded, so maybe not a click (see link-views.ts); `view`: names the view; `locale`: Orca's UI language. */
      input: { text: string; auto: boolean; view: string; locale: string | null }
      /** `alreadyShown`: nothing moved, this text was shown before; `held`: nothing moved, Orca restored the view. `lines`: what each pane shows. */
      output: { status: 'shown' | 'alreadyShown' | 'held'; lines: string[]; panel: boolean }
    }
    /** An open view of a `.sftpcmd` file is still there (see link-views.ts). */
    'agentLink.alive': { input: { view: string }; output: { ok: boolean } }
    /**
     * The guide for agents on this computer (`hostId: null`) or a host. `status` opens no connection;
     * `install` and `remove` run only on the user's click.
     */
    'agentGuide.status': { input: { hostId: string | null }; output: AgentGuideStatus }
    'agentGuide.install': { input: { hostId: string | null }; output: AgentGuideStatus }
    'agentGuide.remove': { input: { hostId: string | null }; output: AgentGuideStatus }
    /** The panes as persisted: endpoint, folder and the revision that last moved each. */
    'panes.get': {
      output: { revision: number; left: PaneStateReport; right: PaneStateReport }
    }

    // Host discovery & connection management
    'hosts.list': {
      output: { hosts: HostProfile[]; hostStates: Record<string, HostSftpState> }
    }
    'hosts.save': {
      input: SaveHostInput
      output: { host: HostProfile; hosts: HostProfile[] }
    }
    'hosts.delete': {
      input: { hostId: string }
      output: { hosts: HostProfile[] }
    }
    'connection.connect': {
      input: { hostId: string; forceReconnect?: boolean }
      output: {
        connection: ConnectionStatus
        hostState: HostSftpState
        hostStates: Record<string, HostSftpState>
        remotePath: string
        entries: FileEntry[]
      }
    }
    'connection.disconnect': {
      input: { hostId?: string }
      output: { connection: ConnectionStatus; hostStates: Record<string, HostSftpState> }
    }

    // File system navigation & CRUD (local or remote)
    'fs.list': {
      input: { side: Side; path?: string; hostId?: string }
      output: { side: Side; path: string; entries: FileEntry[] }
    }
    'fs.mkdir': {
      input: { side: Side; parentPath: string; name: string; hostId?: string }
      output: { createdPath: string }
    }
    'fs.createFile': {
      input: { side: Side; parentPath: string; name: string; content?: string; hostId?: string }
      output: { createdPath: string }
    }
    'fs.rename': {
      input: { side: Side; oldPath: string; newName: string; hostId?: string }
      output: { newPath: string }
    }
    'fs.delete': {
      input: { side: Side; paths: string[]; hostId?: string }
      output: { deletedCount: number }
    }
    'fs.chmod': {
      input: { side: Side; path: string; mode: string; hostId?: string }
      output: { ok: true }
    }
    'fs.search': {
      input: { side: Side; rootPath: string; query: string; hostId?: string; maxResults?: number }
      output: { results: SearchResultEntry[]; truncated: boolean }
    }

    // Finder / browser-file chunked upload (works even when isolated iframe strips File.path)
    'fs.uploadChunkInit': {
      input: {
        hostId?: string
        targetDir: string
        name: string
        /** The dropped file's modification time; the uploaded file gets it. */
        mtimeMs?: number
        backupBeforeOverwrite?: boolean
        /** The user approved replacing an existing target; without it (or a backup) an existing target is kept. */
        allowOverwrite?: boolean
      }
      output: { uploadId: string; targetPath: string }
    }
    'fs.uploadChunkWrite': {
      input: { uploadId: string; offset: number; dataBase64: string }
      output: { bytesWritten: number }
    }
    'fs.uploadChunkFinish': {
      input: { uploadId: string; cancel?: boolean }
      output: { targetPath: string; ok: true }
    }

    // Preview & Live Tail
    'preview.readImage': {
      input: { side: Side; path: string; hostId?: string }
      output: ImagePreviewPayload
    }
    'tail.start': {
      input: { side: Side; path: string; hostId?: string; lines?: number }
      output: { tailId: string; path: string; side: Side }
    }
    'tail.stop': {
      input: { tailId: string }
      output: { ok: true }
    }
    /**
     * The viewer's lease on its tail: the panel keeps one open while the viewer shows the tail.
     * Answers within 20 s; `open: false` once the tail is gone. An aborted watch (the panel
     * closed), or none for 30 s, stops the tail.
     */
    'tail.watch': {
      input: { tailId: string }
      output: { open: boolean }
    }

    // Archive / Extract (server-side or local)
    // Archive jobs: compress, extract and the extract check start a job and answer at once with its
    // id; `archive.wait` reports how it ended. They have no time limit and can be cancelled.
    /** Starts compressing; the result comes from `archive.wait`. Invalid input is rejected at once. */
    'fs.compress': {
      input: {
        side: Side
        cwd: string
        names: string[]
        archiveName: string
        format: ArchiveFormat
        /** Replace an existing archive of the same name. Without it, an existing archive is never touched. */
        replace?: boolean
        hostId?: string
      }
      output: { jobId: string; archivePath: string }
    }
    /** Resolves the archive name and reports whether it already exists (no changes on disk). */
    'fs.compressCheck': {
      input: {
        side: Side
        cwd: string
        names: string[]
        archiveName: string
        format: ArchiveFormat
        hostId?: string
      }
      output: CompressCheckResult
    }
    /** Starts extracting; the result comes from `archive.wait`. */
    'fs.extract': {
      input: {
        side: Side
        archivePath: string
        destinationDir: string
        createSubfolder?: boolean
        /** Name of the subfolder (default: the archive name without extension). */
        subfolderName?: string
        /** Existing files: 'keep' (default) skips them, 'overwrite' replaces them. */
        mode?: ExtractMode
        hostId?: string
      }
      output: { jobId: string; extractedTo: string }
    }
    /**
     * Starts listing the archive to find the entries that already exist in the target (no changes
     * on disk); `archive.wait` answers with `check` when it is done.
     */
    'fs.extractCheck': {
      input: {
        side: Side
        archivePath: string
        destinationDir: string
        createSubfolder?: boolean
        hostId?: string
      }
      output: { jobId: string }
    }
    /**
     * Waits for an archive job: answers with its final state as soon as it ends, or `running`
     * after at most 20 s (then wait again). Keep one wait open while the job runs: when the panel
     * closes, the aborted wait cancels the job.
     */
    'archive.wait': {
      input: { jobId: string }
      output: ArchiveJobState
    }
    /** Stops a running archive job (and every process it started); `archive.wait` then reports it. */
    'archive.cancel': {
      input: { jobId: string }
      output: { found: boolean }
    }

    // Quick text editor
    'editor.read': {
      input: { side: Side; path: string; hostId?: string; forceText?: boolean }
      output: EditorFilePayload
    }
    'editor.write': {
      /** `lineEnding`: the one `editor.read` reported; `content` (LF) is written back with it. */
      input: { side: Side; path: string; content: string; hostId?: string; lineEnding?: LineEnding }
      output: { mtimeMs: number; size: number }
    }

    // Transfer queue
    'transfers.checkConflicts': {
      input: {
        hostId?: string
        sourceSide?: Side
        sourceHostId?: string
        targetSide?: Side
        targetHostId?: string
        direction: TransferDirection
        items: {
          sourcePath: string
          targetDir: string
          isDirectory: boolean
          name: string
          size?: number
          mtimeMs?: number
        }[]
      }
      output: { conflicts: TransferConflict[] }
    }
    'transfers.diffConflict': {
      input: {
        hostId?: string
        sourceSide?: Side
        sourceHostId?: string
        targetSide?: Side
        targetHostId?: string
        direction: TransferDirection
        sourcePath: string
        targetPath: string
      }
      output: ConflictDiffResult
    }
    'transfers.enqueue': {
      input: {
        hostId?: string
        sourceSide?: Side
        sourceHostId?: string
        targetSide?: Side
        targetHostId?: string
        direction: TransferDirection
        items: {
          move?: boolean
          sourcePath: string
          targetDir: string
          isDirectory: boolean
          name: string
          targetName?: string
          backupBeforeOverwrite?: boolean
          /** The user approved replacing what exists there; without it (or a backup) an existing file is kept. */
          allowOverwrite?: boolean
          size?: number
        }[]
        priority?: TransferPriority
      }
      output: { snapshot: TransferSnapshot }
    }
    'transfers.list': {
      output: { snapshot: TransferSnapshot }
    }
    'transfers.action': {
      input: {
        action: 'pause' | 'resume' | 'cancel' | 'retry' | 'remove' | 'pauseAll' | 'resumeAll' | 'clearCompleted'
        transferId?: string
      }
      output: { snapshot: TransferSnapshot }
    }
    'transfers.setPriority': {
      input: {
        transferId: string
        priority: TransferPriority
      }
      output: { snapshot: TransferSnapshot }
    }
    'transfers.reorder': {
      input: {
        transferId: string
        move: 'top' | 'up' | 'down' | 'bottom'
      }
      output: { snapshot: TransferSnapshot }
    }

    // Bookmarks
    'bookmarks.toggle': {
      input: { side: Side; path: string; label: string; hostId?: string }
      output: { bookmarks: BookmarkEntry[] }
    }

    // Folder sync (compare two folders, preview, apply through the transfer queue)
    /** Starts comparing; answers at once with a job id. Poll `sync.status` for progress and the preview. */
    'sync.preview': {
      input: { source: SyncEndpoint; target: SyncEndpoint; excludes: string[] }
      output: { jobId: string }
    }
    /** A sync job's current state; answers at once. A preview job nobody polls for 30 s is cancelled. */
    'sync.status': {
      input: { jobId: string }
      output: SyncJobState
    }
    'sync.cancel': {
      input: { jobId: string }
      output: { found: boolean }
    }
    /**
     * Enqueues the preview's transfers at once. With `deleteTargetOnly`, the returned job deletes the
     * target-only entries after every transfer of this sync has completed (none if one fails).
     */
    'sync.apply': {
      input: { previewId: string; backupBeforeOverwrite: boolean; deleteTargetOnly: boolean }
      output: { jobId: string; enqueued: number; deleting: number }
    }
    'sync.pairs.list': {
      output: { pairs: SyncPair[] }
    }
    /** Saves a pair; the same folders and direction update the existing pair. */
    'sync.pairs.save': {
      input: { pair: Omit<SyncPair, 'id' | 'label'> & { id?: string; label?: string } }
      output: { pair: SyncPair; pairs: SyncPair[] }
    }
    'sync.pairs.delete': {
      input: { id: string }
      output: { pairs: SyncPair[] }
    }
    /** The bookmarks of one host (this computer for `side: 'local'`), in the order they were added. */
    'bookmarks.list': {
      input: { side: Side; hostId?: string }
      output: { bookmarks: BookmarkEntry[] }
    }
    /** Bookmarks a folder; a folder the host already has a bookmark for keeps it. `bookmarks`: all of them. */
    'bookmarks.add': {
      input: { side: Side; path: string; label?: string; hostId?: string }
      output: { bookmark: BookmarkEntry; added: boolean; bookmarks: BookmarkEntry[] }
    }
    'bookmarks.remove': {
      input: { id: string }
      output: { bookmarks: BookmarkEntry[] }
    }

    // Follow workspace
    /** Which panes follow the focused workspace; answers at once, without asking Orca. */
    'workspace.follow.flags': { output: FollowWorkspaceFlags }
    /** The focused Orca workspace; `workspace.follow` reports changes. */
    'workspace.follow.current': {
      output: { target: WorkspaceFollowTarget | null }
    }
  }

  interface PluginPanelEvents {
    'transfers.updated': TransferSnapshot
    'connection.updated': ConnectionStatus
    'hostStates.updated': Record<string, HostSftpState>
    /**
     * The focused workspace; `jump` is true only when it changed (not for terminal changes or the first
     * report) and its pane was not moved since; `asked` is then the change's place in the order of moves.
     */
    'workspace.follow': { target: WorkspaceFollowTarget | null; jump: boolean; asked?: number }
    'hosts.updated': { hosts: HostProfile[] }
    'tail.data': { tailId: string; chunk: string }
    'tail.closed': { tailId: string; reason?: string }
    'quickHub.toggle': { open?: boolean }
    /** An agent moved panes (`panes.navigate`); a panel that applied a newer revision ignores it. */
    'panes.navigate': {
      revision: number
      left?: ResolvedPaneTarget
      right?: ResolvedPaneTarget
      /** The pane to bring up in the tabs layout: set when the user opened a link. */
      show?: 'left' | 'right'
      /** Panes that moved again meanwhile: they stay, and the panel saves them under this revision. */
      keep?: Array<'left' | 'right'>
    }
  }
}
