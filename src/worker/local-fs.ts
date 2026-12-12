import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import type { BigIntStats, Stats } from 'node:fs'
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import {
  detectArchiveType,
  formatModeRwx,
  getImageMimeType,
  isEditableTextFile,
  isLogFilename,
  isMarkdownFile,
  isPreviewableImage
} from '../shared/file-utils.ts'
import { t } from '../shared/i18n/index.ts'
import type {
  ArchiveFormat,
  CompressCheckResult,
  EditorFilePayload,
  ExtractCheckResult,
  ExtractMode,
  FileEntry,
  ImagePreviewPayload,
  SearchResultEntry
} from '../shared/types.ts'
import {
  buildCompressCommand,
  buildExtractCheckCommand,
  buildExtractCommand,
  parseExtractCheckOutput,
  resolveArchiveName,
  suggestFreeArchiveName
} from './archive-commands.ts'
import { commandTask, KILL_GRACE_MS, type RunningTask, startLocalCommand } from './running-command.ts'
import { decodeEditorText } from './editor-text.ts'
import { AlreadyExistsError, moveAsideAsBackup } from './no-overwrite.ts'
import type { TailHandle } from './transport-types.ts'

export function getLocalHome(): string {
  return homedir()
}

export async function listLocalDir(targetPath?: string): Promise<{ path: string; entries: FileEntry[] }> {
  const resolved = resolve(targetPath && targetPath.trim() ? targetPath : homedir())
  const dirents = await readdir(resolved, { withFileTypes: true })

  const entries = await Promise.all(
    dirents.map(async (d): Promise<FileEntry | null> => {
      const fullPath = join(resolved, d.name)
      try {
        const lst = await lstat(fullPath)
        const isSymlink = lst.isSymbolicLink()
        let isDirectory = lst.isDirectory()
        let size = lst.size
        let mtimeMs = lst.mtimeMs
        let mode = lst.mode

        if (isSymlink) {
          try {
            const st = await stat(fullPath)
            isDirectory = st.isDirectory()
            size = st.size
            mtimeMs = st.mtimeMs
            mode = st.mode
          } catch {
            // Broken symlink: keep lstat values
          }
        }

        const archiveType = isDirectory ? null : detectArchiveType(d.name)
        return {
          name: d.name,
          path: fullPath,
          isDirectory,
          isSymlink,
          size: isDirectory ? 0 : size,
          mtimeMs,
          mode,
          permissions: formatModeRwx(mode),
          isHidden: d.name.startsWith('.'),
          isArchive: archiveType !== null,
          archiveType,
          isEditableText: !isDirectory && isEditableTextFile(d.name),
          isImage: !isDirectory && isPreviewableImage(d.name),
          isLogFile: !isDirectory && isLogFilename(d.name),
          isMarkdown: !isDirectory && isMarkdownFile(d.name)
        }
      } catch {
        return null
      }
    })
  )

  return {
    path: resolved,
    entries: entries.filter((e): e is FileEntry => e !== null)
  }
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code
}

/** lstat that returns null when nothing exists under the path (other errors propagate). */
async function lstatIfExists(path: string) {
  try {
    return await lstat(path, { bigint: true })
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return null
    throw err
  }
}

export async function localPathExists(path: string): Promise<boolean> {
  return (await lstatIfExists(path)) !== null
}

export async function mkdirLocal(parentPath: string, name: string): Promise<string> {
  const clean = name.trim()
  if (!clean || clean.includes('/') || clean.includes('\\') || clean === '.' || clean === '..') {
    throw new Error(t('worker.error.invalidFolderName'))
  }
  const target = join(resolve(parentPath), clean)
  try {
    await mkdir(target)
  } catch (err) {
    if (errorCode(err) === 'EEXIST') throw new AlreadyExistsError(target, clean)
    throw err
  }
  return target
}

export async function createFileLocal(parentPath: string, name: string, content = ''): Promise<string> {
  const clean = name.trim()
  if (!clean || clean.includes('/') || clean.includes('\\') || clean === '.' || clean === '..') {
    throw new Error(t('worker.error.invalidFileName'))
  }
  const target = join(resolve(parentPath), clean)
  try {
    // 'wx' creates exclusively (O_CREAT | O_EXCL): an existing file is never truncated
    await writeFile(target, content, { encoding: 'utf8', flag: 'wx' })
  } catch (err) {
    if (errorCode(err) === 'EEXIST') throw new AlreadyExistsError(target, clean)
    throw err
  }
  return target
}

/** Test seam for the no-overwrite rename; production callers never pass it. */
export interface RenameNoOverwriteHooks {
  /** Runs after the source was inspected and right before the target name is claimed. */
  beforeClaim?: () => Promise<void>
  /** Behaves as on a file system without hard links, so the placeholder path runs. */
  noHardLinks?: boolean
}

/** `link()` errors that mean "no hard link possible here", not "the rename would fail too". */
const HARD_LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK', 'EINVAL'])

/** Errors a rename returns when its target is taken (a non-empty folder, or a file vs. folder clash). */
const TARGET_TAKEN = new Set(['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR'])

function sameEntry(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.ino !== 0n
}

/**
 * Renames without replacing an existing entry (fs.rename would replace it silently). A target that
 * is the source itself (a case-only rename on a case-insensitive file system, or a hard link) is allowed.
 *
 * Node exposes no `renameat2(RENAME_NOREPLACE)`, so the target name is claimed with an operation the
 * OS refuses atomically when the name is taken, and a lost race surfaces as AlreadyExistsError:
 * - file (and, on Linux, symlink): `link()` to the new name, then `unlink()` of the old one. Atomic.
 *   `link()` does not follow a symlink on Linux; other systems may, so a symlink takes the next path.
 * - file where hard links are unavailable (FAT, some network or FUSE mounts, protected_hardlinks),
 *   and symlinks outside Linux: an exclusive (O_EXCL) empty placeholder, then `rename()` over it.
 * - folder: an exclusive `mkdir()` placeholder, then `rename()`, which replaces only an empty folder.
 * - folder on Windows: plain `rename()` after a check (see `renameWindowsFolder`).
 */
export async function renameLocalNoOverwrite(
  oldPath: string,
  newPath: string,
  hooks: RenameNoOverwriteHooks = {}
): Promise<void> {
  const source = await lstat(oldPath, { bigint: true })
  await hooks.beforeClaim?.()
  if (source.isDirectory()) {
    if (process.platform === 'win32') return renameWindowsFolder(oldPath, newPath, source)
    return renameFolderOverPlaceholder(oldPath, newPath, source)
  }
  const hardLinkSafe = !source.isSymbolicLink() || process.platform === 'linux'
  if (hardLinkSafe && !hooks.noHardLinks) {
    try {
      await link(oldPath, newPath)
    } catch (err) {
      const code = errorCode(err)
      if (code === 'EEXIST') return renameOntoExisting(oldPath, newPath, source)
      if (!code || !HARD_LINK_UNSUPPORTED.has(code)) throw err
      return renameFileOverPlaceholder(oldPath, newPath, source)
    }
    // Both names point to the file now; a crash here leaves two names, never a lost file.
    try {
      await unlink(oldPath)
    } catch (err) {
      await unlink(newPath).catch(() => undefined)
      throw err
    }
    return
  }
  return renameFileOverPlaceholder(oldPath, newPath, source)
}

/** The target name exists: allowed only when it is the source itself, else a conflict. */
async function renameOntoExisting(oldPath: string, newPath: string, source: BigIntStats): Promise<void> {
  const existing = await lstatIfExists(newPath)
  if (!existing || !sameEntry(source, existing)) throw new AlreadyExistsError(newPath, basename(newPath))
  await rename(oldPath, newPath)
}

/**
 * Claims the name with an exclusive empty file, then renames over it. Remaining window: a process
 * that deletes this placeholder and creates its own entry under the name between the two steps has
 * that entry replaced. No atomic primitive closes it without hard links.
 */
async function renameFileOverPlaceholder(oldPath: string, newPath: string, source: BigIntStats): Promise<void> {
  let placeholder: BigIntStats
  try {
    const fh = await open(newPath, 'wx', 0o600)
    try {
      placeholder = await fh.stat({ bigint: true })
    } finally {
      await fh.close()
    }
  } catch (err) {
    if (errorCode(err) === 'EEXIST') return renameOntoExisting(oldPath, newPath, source)
    throw err
  }
  try {
    await rename(oldPath, newPath)
  } catch (err) {
    const current = await lstatIfExists(newPath).catch(() => null)
    if (current && sameEntry(current, placeholder)) await unlink(newPath).catch(() => undefined)
    if (TARGET_TAKEN.has(errorCode(err) ?? '')) throw new AlreadyExistsError(newPath, basename(newPath))
    throw err
  }
}

/**
 * Claims the name with an exclusive empty folder, then renames the folder over it: a folder rename
 * replaces an empty folder, but fails on a file or a non-empty folder. Remaining window: a process
 * that removes this placeholder and creates its own empty folder under the name between the two
 * steps has that empty folder replaced; nothing with content can be lost.
 */
async function renameFolderOverPlaceholder(oldPath: string, newPath: string, source: BigIntStats): Promise<void> {
  try {
    await mkdir(newPath)
  } catch (err) {
    if (errorCode(err) === 'EEXIST') return renameOntoExisting(oldPath, newPath, source)
    throw err
  }
  try {
    await rename(oldPath, newPath)
  } catch (err) {
    // rmdir removes the placeholder only while it is still empty
    await rmdir(newPath).catch(() => undefined)
    if (TARGET_TAKEN.has(errorCode(err) ?? '')) throw new AlreadyExistsError(newPath, basename(newPath))
    throw err
  }
}

/**
 * Windows: a folder rename onto an existing folder fails instead of replacing it, so the placeholder
 * would block the rename. Remaining window (unverified on Windows): an entry created between the
 * check and `rename()`; the OS is expected to refuse it rather than replace it.
 */
async function renameWindowsFolder(oldPath: string, newPath: string, source: BigIntStats): Promise<void> {
  if (await lstatIfExists(newPath)) return renameOntoExisting(oldPath, newPath, source)
  try {
    await rename(oldPath, newPath)
  } catch (err) {
    if (TARGET_TAKEN.has(errorCode(err) ?? '') || errorCode(err) === 'EPERM') {
      if (await lstatIfExists(newPath)) throw new AlreadyExistsError(newPath, basename(newPath))
    }
    throw err
  }
}

export async function renameLocal(oldPath: string, newName: string): Promise<string> {
  const clean = newName.trim()
  if (!clean || clean.includes('/') || clean.includes('\\') || clean === '.' || clean === '..') {
    throw new Error(t('worker.error.invalidNewName'))
  }
  const resolvedOld = resolve(oldPath)
  const target = join(dirname(resolvedOld), clean)
  if (target === resolvedOld) return target
  await renameLocalNoOverwrite(resolvedOld, target)
  return target
}

/** Moves an existing local file aside to a free backup name; returns the backup path or null. */
export function backupLocalBeforeOverwrite(targetPath: string): Promise<string | null> {
  return moveAsideAsBackup(
    { exists: localPathExists, renameNoOverwrite: renameLocalNoOverwrite },
    targetPath,
    basename(targetPath)
  )
}

export async function deleteLocal(paths: string[]): Promise<number> {
  let deleted = 0
  for (const p of paths) {
    const resolved = resolve(p)
    if (resolved === '/' || resolved === homedir()) {
      throw new Error(t('worker.error.deletePathBlocked', { path: resolved }))
    }
    await rm(resolved, { recursive: true, force: true })
    deleted++
  }
  return deleted
}

export async function chmodLocal(filePath: string, modeStr: string): Promise<void> {
  if (!/^[0-7]{3,4}$/.test(modeStr.trim())) {
    throw new Error(t('worker.error.invalidMode'))
  }
  await chmod(resolve(filePath), Number.parseInt(modeStr.trim(), 8))
}

export async function readLocalText(
  filePath: string,
  maxBytes: number,
  forceText = false
): Promise<EditorFilePayload> {
  const resolved = resolve(filePath)
  const st = await stat(resolved)
  if (st.isDirectory()) throw new Error(t('worker.error.folderInEditor'))
  if (st.size > maxBytes) {
    throw new Error(
      t('worker.error.fileTooLargeForEditor', {
        size: Math.ceil(st.size / 1024),
        limit: Math.ceil(maxBytes / 1024)
      })
    )
  }
  const buf = await readFile(resolved)
  return {
    side: 'local',
    path: resolved,
    name: basename(resolved),
    ...decodeEditorText(buf, forceText),
    size: buf.length,
    mtimeMs: st.mtimeMs,
    encoding: 'utf-8'
  }
}

export async function writeLocalText(filePath: string, content: string): Promise<{ mtimeMs: number; size: number }> {
  const resolved = resolve(filePath)
  const buf = Buffer.from(content, 'utf8')
  await replaceLocalFile(resolved, buf)
  const st = await stat(resolved)
  return { mtimeMs: st.mtimeMs, size: st.size }
}

/**
 * Replaces an existing file's content without ever leaving it truncated: writes a temporary file
 * in the same folder (same permission bits and, where possible, owner), flushes it, then renames it
 * over the original. A symlink is followed, so the link stays and its target gets the content.
 * Falls back to writing in place only where a replacement is impossible without changing the file:
 * no write access to the folder, or an owner the temporary file cannot take over.
 */
async function replaceLocalFile(filePath: string, data: Buffer): Promise<void> {
  let target = filePath
  let original: Stats
  try {
    target = await realpath(filePath)
    original = await stat(target)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    await writeFile(filePath, data)
    return
  }

  const mode = original.mode & 0o7777
  const tmp = join(dirname(target), `.${basename(target)}.${randomBytes(6).toString('hex')}.sftp-commander.tmp`)
  let fh: Awaited<ReturnType<typeof open>>
  try {
    fh = await open(tmp, 'wx', mode)
  } catch {
    await writeFile(target, data)
    return
  }

  let ownerKept = true
  try {
    await fh.writeFile(data)
    await fh.chmod(mode)
    const tmpStat = await fh.stat()
    if (tmpStat.uid !== original.uid || tmpStat.gid !== original.gid) {
      ownerKept = await fh.chown(original.uid, original.gid).then(
        () => true,
        () => false
      )
    }
    await fh.sync()
  } catch (err) {
    await fh.close().catch(() => undefined)
    await rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
  try {
    await fh.close()
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }

  if (!ownerKept) {
    await rm(tmp, { force: true })
    await writeFile(target, data)
    return
  }
  try {
    await rename(tmp, target)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}

/**
 * Starts compressing (no time limit; see `startLocalCommand`). Invalid input throws right away;
 * the archive path is known before the archiver runs.
 */
export function startCompressLocal(
  cwd: string,
  names: string[],
  archiveName: string,
  format: ArchiveFormat,
  replace = false
): { archivePath: string; task: RunningTask<void> } {
  const plan = buildCompressCommand(resolve(cwd), names, archiveName, format, { replace })
  const command = startLocalCommand(plan.command, { tempPaths: plan.tempPaths })
  return { archivePath: plan.outputPath, task: commandTask(command, () => undefined) }
}

/** Reports whether the archive that `compressLocal` would write already exists. */
export async function checkCompressLocal(
  cwd: string,
  names: string[],
  archiveName: string,
  format: ArchiveFormat
): Promise<CompressCheckResult> {
  const dir = resolve(cwd)
  const { finalName, outputPath } = resolveArchiveName(dir, names, archiveName, format)
  const exists = await localPathExists(outputPath)
  const suggestedName = exists
    ? await suggestFreeArchiveName(finalName, (name) => localPathExists(join(dir, name)))
    : null
  return { archivePath: outputPath, archiveName: finalName, exists, suggestedName }
}

/** Starts extracting (no time limit); the target folder is known before the extractor runs. */
export function startExtractLocal(
  archivePath: string,
  destinationDir: string,
  createSubfolder = false,
  options: { mode?: ExtractMode; subfolderName?: string } = {}
): { extractedTo: string; task: RunningTask<void> } {
  const plan = buildExtractCommand(resolve(archivePath), resolve(destinationDir), createSubfolder, options)
  const command = startLocalCommand(plan.command, { tempPaths: plan.tempPaths })
  return { extractedTo: plan.destinationDir, task: commandTask(command, () => undefined) }
}

/**
 * Lists the archive and reports which entries already exist in the extraction target. Listing a
 * large compressed archive reads all of it, so this is a cancellable task without a time limit.
 */
export function startCheckExtractLocal(
  archivePath: string,
  destinationDir: string,
  createSubfolder = false
): RunningTask<ExtractCheckResult> {
  const plan = buildExtractCheckCommand(resolve(archivePath), resolve(destinationDir), createSubfolder)
  const command = startLocalCommand(plan.command, { maxBuffer: 8 * 1024 * 1024 })
  return commandTask(command, (stdout) => parseExtractCheckOutput(stdout, plan))
}

export async function readLocalBytes(filePath: string, maxBytes: number): Promise<Buffer> {
  const resolved = resolve(filePath)
  const st = await stat(resolved)
  if (st.isDirectory()) throw new Error(t('worker.error.pathIsFolder'))
  if (st.size > maxBytes) {
    throw new Error(
      t('worker.error.fileTooLarge', { size: Math.ceil(st.size / 1024), limit: Math.ceil(maxBytes / 1024) })
    )
  }
  return readFile(resolved)
}

export async function readLocalImage(filePath: string, maxBytes = 650 * 1024): Promise<ImagePreviewPayload> {
  const resolved = resolve(filePath)
  const name = basename(resolved)
  const mimeType = getImageMimeType(name)
  if (!mimeType) throw new Error(t('worker.error.unsupportedImage', { name }))
  const buf = await readLocalBytes(resolved, maxBytes)
  return {
    side: 'local',
    path: resolved,
    name,
    mimeType,
    dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
    size: buf.length
  }
}

export async function searchLocalRecursive(
  rootPath: string,
  query: string,
  maxResults = 100
): Promise<{ results: SearchResultEntry[]; truncated: boolean }> {
  const q = query.trim().toLowerCase()
  if (!q) return { results: [], truncated: false }
  const root = resolve(rootPath)
  const results: SearchResultEntry[] = []
  let truncated = false
  const skipDirs = new Set(['node_modules', '.git', '.orca'])
  const deadline = Date.now() + 4500

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 6 || truncated || Date.now() > deadline) return
    let dirents
    try {
      dirents = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const d of dirents) {
      if (results.length >= maxResults) {
        truncated = true
        return
      }
      const full = join(dir, d.name)
      const isDir = d.isDirectory()
      if (d.name.toLowerCase().includes(q)) {
        results.push({
          name: d.name,
          path: full,
          relativePath: relative(root, full) || d.name,
          parentDir: dirname(full),
          isDirectory: isDir,
          isEditableText: !isDir && isEditableTextFile(d.name),
          isImage: !isDir && isPreviewableImage(d.name)
        })
      }
      if (isDir && !d.isSymbolicLink() && !skipDirs.has(d.name)) {
        await walk(full, depth + 1)
      }
    }
  }

  await walk(root, 0)
  return { results, truncated }
}

export function startLocalTail(
  filePath: string,
  lines: number,
  onChunk: (chunk: string) => void,
  onClose: (reason?: string) => void
): TailHandle {
  const resolved = resolve(filePath)
  // `tail` itself, without a shell in between: SIGTERM reaches the process that reads the file.
  const proc = spawn('tail', ['-n', String(Math.max(10, Math.min(2000, lines))), '-F', resolved], {
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const closed = new Promise<void>((res) => {
    proc.on('close', () => res())
    proc.on('error', () => res())
  })
  proc.stdout.on('data', (d: Buffer) => onChunk(d.toString('utf8')))
  proc.stderr.on('data', (d: Buffer) => onChunk(d.toString('utf8')))
  proc.on('error', (err) => onClose(err.message))
  proc.on('close', (code) => onClose(code ? t('worker.tail.tailExited', { code }) : undefined))
  return {
    stop: async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) return
      proc.kill('SIGTERM')
      const killTimer = setTimeout(() => proc.kill('SIGKILL'), KILL_GRACE_MS)
      await closed
      clearTimeout(killTimer)
    }
  }
}
