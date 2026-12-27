import type {
  ArchiveFormat,
  CompressCheckResult,
  EditorFilePayload,
  ExtractCheckResult,
  ExtractMode,
  FileEntry,
  SearchResultEntry
} from '../shared/types.ts'
import type { RunningTask } from './running-command.ts'

export interface TailHandle {
  /** Stops the tail process (on a remote host too) and resolves once it has stopped. */
  stop: () => Promise<void>
}

export interface RemoteStat {
  size: number
  mtimeMs: number
  mode: number
  isDirectory: boolean
  isSymlink: boolean
}

export interface RemoteTransport {
  readonly hostId: string
  readonly hostName: string
  readonly mode: 'openssh-sftp' | 'ssh2-sftp'
  readonly isAlive: boolean
  realpath(remotePath: string): Promise<string>
  listDir(remotePath: string): Promise<{ path: string; entries: FileEntry[] }>
  /** Rejects when the folder's entries cannot be read, even where `stat` works. */
  checkListable(remotePath: string): Promise<void>
  stat(remotePath: string): Promise<RemoteStat>
  /** Like `stat`, but describes a symlink itself; null when nothing exists under the path. */
  lstat(remotePath: string): Promise<RemoteStat | null>
  mkdir(parentPath: string, name: string): Promise<string>
  mkdirRecursive(remotePath: string): Promise<void>
  createFile(parentPath: string, name: string, content?: string): Promise<string>
  rename(oldPath: string, newName: string): Promise<string>
  /** Rename that fails with AlreadyExistsError instead of replacing an existing entry. */
  renameNoOverwrite(oldPath: string, newPath: string): Promise<void>
  /** Rename that replaces an existing file; only for an overwrite the user already confirmed. */
  renameOverwrite(oldPath: string, newPath: string): Promise<void>
  deletePaths(paths: string[]): Promise<number>
  chmod(remotePath: string, modeStr: string): Promise<void>
  readText(remotePath: string, maxBytes: number, forceText?: boolean): Promise<EditorFilePayload>
  readBytes(remotePath: string, maxBytes: number): Promise<Buffer>
  writeText(remotePath: string, content: string): Promise<{ mtimeMs: number; size: number }>
  openHandle(remotePath: string, flags: number): Promise<Buffer>
  readChunk(handle: Buffer, buffer: Buffer, offset: number, length: number, position: number): Promise<number>
  writeChunk(handle: Buffer, buffer: Buffer, offset: number, length: number, position: number): Promise<void>
  /** Sets the modification time (whole seconds) of an open file; rejects when the server refuses it. */
  setMtime(handle: Buffer, mtimeMs: number): Promise<void>
  closeHandle(handle: Buffer): Promise<void>
  unlink(remotePath: string): Promise<void>
  /** Removes an empty folder; fails when it is not empty. */
  rmdir(remotePath: string): Promise<void>
  /** Starts compressing on the host; no time limit, cancellable. Invalid input throws right away. */
  startCompress(
    cwd: string,
    names: string[],
    archiveName: string,
    format: ArchiveFormat,
    replace?: boolean
  ): { archivePath: string; task: RunningTask<void> }
  checkCompress(cwd: string, names: string[], archiveName: string, format: ArchiveFormat): Promise<CompressCheckResult>
  /** Starts extracting on the host; no time limit, cancellable. Invalid input throws right away. */
  startExtract(
    archivePath: string,
    destinationDir: string,
    createSubfolder?: boolean,
    options?: { mode?: ExtractMode; subfolderName?: string }
  ): { extractedTo: string; task: RunningTask<void> }
  /** Starts the extract conflict check on the host; no time limit, cancellable. */
  startCheckExtract(archivePath: string, destinationDir: string, createSubfolder?: boolean): RunningTask<ExtractCheckResult>
  /** `signal` aborts the search (the panel stopped waiting); the remote search process is stopped. */
  searchRecursive(
    rootPath: string,
    query: string,
    maxResults?: number,
    signal?: AbortSignal
  ): Promise<{ results: SearchResultEntry[]; truncated: boolean }>
  startTail(
    remotePath: string,
    lines: number,
    onChunk: (chunk: string) => void,
    onClose: (reason?: string) => void
  ): TailHandle
  destroy(): void
}

/** Standard SFTP v3 FXF_OPEN bitmask flags (draft-ietf-secsh-filexfer-02) */
export const SFTP_OPEN_FLAGS = {
  READ: 0x00000001,
  WRITE_CREATE_TRUNC: 0x00000002 | 0x00000008 | 0x00000010,
  /** WRITE only: opens an existing file without truncating it, never creates one */
  WRITE_EXISTING: 0x00000002,
  /** WRITE | CREAT | EXCL: fails when the file already exists */
  WRITE_CREATE_EXCL: 0x00000002 | 0x00000008 | 0x00000020
} as const
