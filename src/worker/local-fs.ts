import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { type BigIntStats, constants, type Stats } from 'node:fs'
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
import { localFileId } from './endpoint-fs.ts'
import { AlreadyExistsError, moveAsideAsBackup } from './no-overwrite.ts'
import type { TailHandle } from './transport-types.ts'

export function getLocalHome(): string {
  return homedir()
}

/** An entry vanished between reading its folder and looking at it: the listing is out of date. */
export class VanishedEntryError extends Error {
  constructor(path: string) {
    super(t('sync.error.vanishedEntry', { path }))
    this.name = 'VanishedEntryError'
  }
}

/**
 * Lists a local folder. An entry whose lstat fails is left out, unless `strict`: then it fails the
 * listing (a sync must never treat it as missing), with VanishedEntryError when it is gone, and the
 * entries carry their `fileId`.
 */
export async function listLocalDir(
  targetPath?: string,
  options: { strict?: boolean } = {}
): Promise<{ path: string; entries: Array<FileEntry & { fileId?: string }> }> {
  const resolved = resolve(targetPath && targetPath.trim() ? targetPath : homedir())
  const dirents = await readdir(resolved, { withFileTypes: true })

  const entries = await Promise.all(
    dirents.map(async (d): Promise<(FileEntry & { fileId?: string }) | null> => {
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
          isMarkdown: !isDirectory && isMarkdownFile(d.name),
          ...(options.strict ? { fileId: localFileId(lst) } : {})
        }
      } catch (err) {
        if (options.strict) {
          if (errorCode(err) === 'ENOENT') throw new VanishedEntryError(fullPath)
          throw new Error(t('sync.error.unreadableEntry', { path: fullPath, error: errorCode(err) ?? String(err) }))
        }
        return null
      }
    })
  )

  return {
    path: resolved,
    entries: entries.filter((e) => e !== null)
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
  /** Runs right before the target name is claimed (hard-link path: after the source was staged). */
  beforeClaim?: () => Promise<void>
  /** Hard-link path: runs after the target name was claimed and before the staging name is removed. */
  beforeRelease?: () => Promise<void>
  /** Fallback path: runs after the new name was found free, right before the plain rename to it. */
  beforePlainRename?: () => Promise<void>
  /** Behaves as on a volume without hard links, so the fallback path (no hard links, folders) runs. */
  noHardLinks?: boolean
  /**
   * Replaces the no-replace rename of the fallback path (to inject a competitor right at the file
   * system operation). `null` behaves as where none is available (0.5.1 check-then-rename).
   */
  renameNoReplace?: ((oldPath: string, newPath: string) => Promise<NoReplaceResult>) | null
  /** Replaces every `link()` of the rename (to inject failures). */
  link?: (existingPath: string, newPath: string) => Promise<void>
  /** Replaces every `rename()` of the hard-link path (to inject failures). */
  rename?: (oldPath: string, newPath: string) => Promise<void>
}

/** Errors a rename returns when its target is taken (a non-empty folder, or a file vs. folder clash). */
const TARGET_TAKEN = new Set(['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR'])

const MAX_SHORT_NAME_ATTEMPTS = 16

function sameEntry(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.ino !== 0n
}

/**
 * `sameEntry` plus birth and modification time: an inode number freed by a deleted file is often
 * handed to the next file created, so device and inode alone cannot tell a renamed file from a new
 * one. A rename keeps both times.
 */
function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  if (!sameEntry(a, b) || a.birthtimeNs !== b.birthtimeNs) return false
  // A folder's modification time changes whenever an entry inside it is added or removed, which may
  // happen while it is renamed; only a file's must match.
  return a.isDirectory() || a.mtimeNs === b.mtimeNs
}

/** A short hidden name next to `path` (independent of its name, so a long name never gets too long). */
function shortTempName(path: string): string {
  return join(dirname(path), `.sftpc-${randomBytes(6).toString('hex')}`)
}

function namesLeftError(name: string, path: string, cause: unknown): Error {
  return new Error(t('worker.error.renameLeftStaged', { name, path }), { cause })
}

/** Keeps every error of a failure and its recovery (`cause` of the reported error). */
function bothErrors(first: unknown, second: unknown): unknown {
  if (first === undefined || first === null) return second
  if (second === undefined || second === null) return first
  return new AggregateError([first, second], 'rename and recovery failed')
}

/**
 * Removes a hard link this process created under `path`, but only while it still is a second name of
 * `expected` (same entry, at least one other name), so nothing anyone else put there is deleted.
 * Otherwise the name is left alone and reported with its full path (`leftError`, given the cause).
 */
async function removeOwnLink(
  path: string,
  expected: BigIntStats,
  leftError: (cause: unknown) => Error,
  cause?: unknown
): Promise<void> {
  const current = await lstat(path, { bigint: true }).catch(() => null)
  if (!current) return
  if (!sameEntry(current, expected) || current.nlink < 2n) throw leftError(cause)
  try {
    await unlink(path)
  } catch (err) {
    throw leftError(bothErrors(cause, err))
  }
}

/**
 * Probes with the actual source whether it can be hard-linked here (FAT, some network or FUSE mounts,
 * and Linux protected_hardlinks for another user's file refuse it). Returns false for "use the plain
 * rename"; the probe link is always removed again, or reported with its full path.
 */
async function canHardLinkSource(
  oldPath: string,
  doLink: (a: string, b: string) => Promise<void>
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_SHORT_NAME_ATTEMPTS; attempt++) {
    const probe = shortTempName(oldPath)
    try {
      await doLink(oldPath, probe)
    } catch (err) {
      if (errorCode(err) === 'EEXIST') continue
      return false
    }
    const linked = await lstat(probe, { bigint: true }).catch(() => null)
    if (!linked) return true
    await removeOwnLink(probe, linked, (cause) => namesLeftError(basename(oldPath), probe, cause))
    return true
  }
  throw new Error(t('worker.error.noFreeStagingName', { name: basename(oldPath) }))
}

/** Reserves a short staging name with an exclusive (O_EXCL) empty file; returns it with its identity. */
async function reserveStagingName(path: string): Promise<{ staging: string; reservation: BigIntStats }> {
  for (let attempt = 0; attempt < MAX_SHORT_NAME_ATTEMPTS; attempt++) {
    const staging = shortTempName(path)
    let fh: Awaited<ReturnType<typeof open>>
    try {
      fh = await open(staging, 'wx', 0o600)
    } catch (err) {
      if (errorCode(err) === 'EEXIST') continue
      throw err
    }
    try {
      return { staging, reservation: await fh.stat({ bigint: true }) }
    } finally {
      await fh.close()
    }
  }
  throw new Error(t('worker.error.noFreeStagingName', { name: basename(path) }))
}

/**
 * Deletes the staging reservation only while it still is our empty file; else leaves it and reports it
 * with its full path (also when deleting it fails), keeping `cause` and the cleanup error.
 */
async function releaseReservation(staging: string, reservation: BigIntStats, name: string, cause: unknown): Promise<void> {
  const current = await lstat(staging, { bigint: true }).catch(() => null)
  if (!current) return
  if (!current.isFile() || current.size !== 0n || !sameEntry(current, reservation)) {
    throw namesLeftError(name, staging, cause)
  }
  try {
    await unlink(staging)
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') throw namesLeftError(name, staging, bothErrors(cause, err))
  }
}

/**
 * Renames without replacing an existing entry (fs.rename would replace it silently). A target that is
 * the source itself (a case-only rename on a case-insensitive file system, or a hard link) is allowed.
 *
 * Node exposes no `renameat2(RENAME_NOREPLACE)`. Where the source can be hard-linked (probed with the
 * source itself), the rename also never deletes what another process writes under the old or the new
 * name meanwhile: the file or symlink is renamed to a reserved staging name first (atomic; takes
 * whatever is under the old name right now, like a plain rename), then hard-linked to the new name
 * (`link()` fails atomically on a taken name), then the staging name is removed. On a taken name it
 * is linked back to the old name the same way; a lost race surfaces as AlreadyExistsError. Names
 * this process created are removed only after checking they are still its own; otherwise they are
 * left and reported with their full path.
 *
 * Folders, sources that cannot be hard-linked, and symlinks outside Linux (where `link()` may follow
 * them) use `mv -n -T` on Linux with GNU coreutils >= 8.30, which renames with renameat2(RENAME_NOREPLACE)
 * and so never replaces what appears under the new name. Elsewhere a folder claims the new name with
 * mkdir (atomic) and is then renamed over that empty folder, which fails as soon as anything is in it
 * (on Windows a plain rename already refuses a taken name for folders).
 * Files and symlinks there, and everything on file systems without that flag, keep the 0.5.1 behaviour:
 * check that the new name is free, then rename. Remaining window: an entry created under the new name
 * between the check and the rename is replaced if it is a file, or an empty folder when a folder is
 * renamed.
 */
export async function renameLocalNoOverwrite(
  oldPath: string,
  newPath: string,
  hooks: RenameNoOverwriteHooks = {}
): Promise<void> {
  const doLink = hooks.link ?? link
  const doRename = hooks.rename ?? rename
  const source = await lstat(oldPath, { bigint: true })
  const linkable =
    !hooks.noHardLinks &&
    !source.isDirectory() &&
    (!source.isSymbolicLink() || process.platform === 'linux') &&
    (await canHardLinkSource(oldPath, doLink))
  if (!linkable) return renameCheckThenAct(oldPath, newPath, source, hooks)

  const { staging, reservation } = await reserveStagingName(oldPath)
  try {
    await doRename(oldPath, staging)
  } catch (err) {
    // The rename may have happened although it reported an error (e.g. a lost NFS reply)
    await releaseReservation(staging, reservation, basename(oldPath), err)
    throw err
  }
  let claimError: unknown
  try {
    await hooks.beforeClaim?.()
    await doLink(staging, newPath)
  } catch (err) {
    claimError = err
  }
  if (claimError === undefined) {
    await hooks.beforeRelease?.()
    const published = await lstat(newPath, { bigint: true }).catch(() => null)
    if (!published) throw namesLeftError(basename(newPath), staging, undefined)
    await removeOwnLink(
      staging,
      published,
      (cause) => new Error(t('worker.error.renameDoneLeftStaged', { name: basename(newPath), path: staging }), { cause })
    )
    return
  }

  let reported = claimError
  if (errorCode(claimError) === 'EEXIST') {
    const existing = await lstatIfExists(newPath).catch(() => null)
    const staged = await lstat(staging, { bigint: true }).catch(() => null)
    // The new name is another hard link of the same file: as with rename(), nothing to do.
    const same = existing !== null && staged !== null && sameEntry(existing, staged)
    reported = same ? null : new AlreadyExistsError(newPath, basename(newPath))
  }
  try {
    await doLink(staging, oldPath)
  } catch (err) {
    // One message per outcome: both names taken by others, or the rename and the way back failed.
    const bothTaken = reported instanceof AlreadyExistsError && errorCode(err) === 'EEXIST'
    const names = { name: basename(newPath), source: basename(oldPath), kept: staging }
    throw new Error(t(bothTaken ? 'worker.error.renameSourceReplaced' : 'worker.error.renameNotRestored', names), {
      cause: bothErrors(reported, err)
    })
  }
  const notRenamedLeft = (cause: unknown) =>
    new Error(t('worker.error.renameRefusedLeftStaged', { source: basename(oldPath), path: staging }), { cause })
  const restored = await lstat(oldPath, { bigint: true }).catch(() => null)
  if (!restored) throw namesLeftError(basename(oldPath), staging, reported ?? undefined)
  await removeOwnLink(staging, restored, notRenamedLeft, reported ?? undefined)
  if (reported) throw reported
}

/** What a no-replace rename reports; the caller decides the outcome by looking at both names. */
export interface NoReplaceResult {
  /** Exit status of the helper (0 also when GNU mv up to 9.1 or from 9.5 on skipped a taken name). */
  code: number | null
  stderr: string
}

/** Oldest GNU coreutils whose `mv -n` tries renameat2(RENAME_NOREPLACE) first (NEWS of 8.30). */
const MIN_GNU_MV_NOREPLACE: [number, number] = [8, 30]

let noReplaceSupport: Promise<boolean> | undefined

/**
 * Whether `mv -n -T --no-copy` here renames with renameat2(RENAME_NOREPLACE): Linux with GNU coreutils
 * >= 8.30 (mv.c and copy.c call gnulib's renameatu with RENAME_NOREPLACE) whose mv also has
 * `--no-copy`. Without `--no-copy`, mv answers EXDEV (another file system, or a lower OverlayFS layer)
 * by copying and then deleting the source, which can lose what is written meanwhile; such an mv is not
 * used. Where the file system lacks the flag, renameatu itself falls back to check-then-rename, the
 * same window as 0.5.1. Checked once per process.
 */
export function hasNoReplaceRename(): Promise<boolean> {
  if (process.platform !== 'linux') return Promise.resolve(false)
  const env = { ...process.env, LC_ALL: 'C' }
  noReplaceSupport ??= new Promise((done) => {
    execFile('mv', ['--version'], { env, timeout: 10_000 }, (err, stdout) => {
      const match = !err && /\(GNU coreutils\) (\d+)\.(\d+)/.exec(String(stdout).split('\n')[0] ?? '')
      if (!match) return done(false)
      const [major, minor] = [Number(match[1]), Number(match[2])]
      const [minMajor, minMinor] = MIN_GNU_MV_NOREPLACE
      if (!(major > minMajor || (major === minMajor && minor >= minMinor))) return done(false)
      execFile('mv', ['--help'], { env, timeout: 10_000 }, (helpErr, help) =>
        done(!helpErr && /(^|\s)--no-copy\b/m.test(String(help)))
      )
    })
  })
  return noReplaceSupport
}

/**
 * `mv -n -T --no-copy`: renames only if `newPath` is free, never into a folder there, and never by
 * copying (see hasNoReplaceRename).
 */
export function mvNoReplace(oldPath: string, newPath: string): Promise<NoReplaceResult> {
  return new Promise((done) => {
    execFile(
      'mv',
      ['-n', '-T', '--no-copy', '--', oldPath, newPath],
      { env: { ...process.env, LC_ALL: 'C' }, timeout: 60_000 },
      (err, _stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : null) : 0
        done({ code, stderr: String(stderr) })
      }
    )
  })
}

/** Linux open(2) flag: refers to the entry itself, without reading it or following a symlink. */
const O_PATH = 0o10000000

/**
 * Keeps the inode of `path` in use, so its number cannot be given to another file meanwhile. Only
 * needed next to a no-replace rename, which exists on Linux only; null where it cannot be opened.
 */
async function pinEntry(path: string): Promise<Awaited<ReturnType<typeof open>> | null> {
  return open(path, O_PATH | constants.O_NOFOLLOW).catch(() => null)
}

/**
 * Folders, volumes without hard links and symlinks outside Linux: an atomic no-replace rename where the
 * system has one (see hasNoReplaceRename), else refuse a taken name, then rename (see the window
 * described above); a folder claims the name in between.
 */
async function renameCheckThenAct(
  oldPath: string,
  newPath: string,
  source: BigIntStats,
  hooks: RenameNoOverwriteHooks
): Promise<void> {
  await hooks.beforeClaim?.()
  const existing = await lstatIfExists(newPath)
  if (existing && !sameEntry(source, existing)) throw new AlreadyExistsError(newPath, basename(newPath))
  const noReplace =
    hooks.renameNoReplace !== undefined ? hooks.renameNoReplace : (await hasNoReplaceRename()) ? mvNoReplace : null
  // A target that is the source itself (another hard link of it) is refused by a no-replace rename.
  if (noReplace && !existing) {
    const pin = await pinEntry(oldPath)
    let result: NoReplaceResult
    let now: BigIntStats | null
    let renamed: boolean
    try {
      const pinned = await pin?.stat({ bigint: true })
      result = await noReplace(oldPath, newPath)
      now = await lstatIfExists(newPath).catch(() => null)
      // Renamed only when the source itself now is the new name (a rename keeps device and inode). The
      // exit status alone does not tell: GNU mv -n exits 0 also when it skipped a taken name, and a
      // source that vanished while another process created the new name is no success.
      renamed = now !== null && (pinned ? sameEntry(now, pinned) : sameFile(now, source))
    } finally {
      await pin?.close()
    }
    if (renamed) return
    if (now !== null) throw new AlreadyExistsError(newPath, basename(newPath))
    throw new Error(
      t('worker.error.renameFailed', {
        name: basename(oldPath),
        reason: result.stderr.trim() || t('worker.error.toolExited', { tool: 'mv', code: String(result.code) })
      })
    )
  }
  // Windows never renames a folder over an existing one, not even an empty one, so no claim there
  const claimed = source.isDirectory() && !existing && process.platform !== 'win32'
  let claim: BigIntStats | null = null
  if (claimed) {
    try {
      await mkdir(newPath)
      claim = await lstatIfExists(newPath)
    } catch (err) {
      if (errorCode(err) === 'EEXIST') throw new AlreadyExistsError(newPath, basename(newPath))
      throw err
    }
  }
  try {
    await hooks.beforePlainRename?.()
    await rename(oldPath, newPath)
  } catch (err) {
    // Removes only the empty folder that claimed the name; one that got entries or replaced it stays
    const now = claim && (await lstatIfExists(newPath).catch(() => null))
    if (claim && now && sameEntry(claim, now) && (await rmdir(newPath).then(() => true, () => false))) throw err
    if (TARGET_TAKEN.has(errorCode(err) ?? '') && (await lstatIfExists(newPath).catch(() => null))) {
      throw new AlreadyExistsError(newPath, basename(newPath))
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
  const command = startLocalCommand(plan.command, { tempPaths: plan.tempPaths, claims: plan.claims })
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
  const command = startLocalCommand(plan.command, { tempPaths: plan.tempPaths, claims: plan.claims })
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
