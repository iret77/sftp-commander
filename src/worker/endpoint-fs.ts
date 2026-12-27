import { randomBytes } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rmdir, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { isSafeEntryName } from '../shared/file-utils.ts'
import { posixJoin } from '../shared/file-utils.ts'
import { t } from '../shared/i18n/index.ts'
import type { Side } from '../shared/types.ts'
import { type RemoteTransport, SFTP_OPEN_FLAGS } from './transport-types.ts'

/** What lies under a path, as far as both sides can tell; symlinks are never followed. */
export interface EntryStamp {
  kind: 'file' | 'folder' | 'link' | 'other'
  size: number
  mtimeMs: number
  /** Device and inode; local only (SFTP v3 reports neither). */
  fileId?: string
}

/** The few file operations a folder sync and its transfers need alike on this computer and on a server. */
export interface EndpointFs {
  readonly side: Side
  /** null when nothing exists under the path; every other failure rejects. */
  lstat(path: string): Promise<EntryStamp | null>
  realpath(path: string): Promise<string>
  isEmptyFolder(path: string): Promise<boolean>
  names(path: string): Promise<string[]>
  /** Creates one folder; its parent must exist. */
  mkdir(path: string): Promise<void>
  /** Creates an empty file; fails when the name is taken. */
  createEmpty(path: string): Promise<void>
  unlink(path: string): Promise<void>
  rmdir(path: string): Promise<void>
  join(dir: string, name: string): string
  dirname(path: string): string
  basename(path: string): string
}

function kindOf(mode: number): EntryStamp['kind'] {
  const type = mode & 0o170000
  return type === 0o100000 ? 'file' : type === 0o040000 ? 'folder' : type === 0o120000 ? 'link' : 'other'
}

export function localFileId(st: { dev: number; ino: number }): string {
  return `${st.dev}:${st.ino}`
}

export const localEndpointFs: EndpointFs = {
  side: 'local',
  async lstat(path) {
    try {
      const st = await lstat(path)
      return { kind: kindOf(st.mode), size: st.size, mtimeMs: st.mtimeMs, fileId: localFileId(st) }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return null
      throw err
    }
  },
  realpath: (path) => realpath(path),
  isEmptyFolder: async (path) => (await readdir(path)).length === 0,
  names: (path) => readdir(path),
  mkdir: (path) => mkdir(path),
  createEmpty: (path) => writeFile(path, '', { flag: 'wx' }),
  unlink: (path) => unlink(path),
  rmdir: (path) => rmdir(path),
  join,
  dirname,
  basename
}

export function remoteEndpointFs(transport: RemoteTransport): EndpointFs {
  return {
    side: 'remote',
    async lstat(path) {
      const st = await transport.lstat(path)
      return st && { kind: kindOf(st.mode), size: st.size, mtimeMs: st.mtimeMs }
    },
    realpath: (path) => transport.realpath(path),
    isEmptyFolder: async (path) => (await transport.listDir(path)).entries.length === 0,
    names: async (path) => (await transport.listDir(path)).entries.map((e) => e.name),
    // Not transport.mkdir, which trims the name; with the parent in place this creates one folder
    mkdir: (path) => transport.mkdirRecursive(path),
    createEmpty: async (path) => transport.closeHandle(await transport.openHandle(path, SFTP_OPEN_FLAGS.WRITE_CREATE_EXCL)),
    unlink: (path) => transport.unlink(path),
    rmdir: (path) => transport.rmdir(path),
    join: posixJoin,
    dirname: posix.dirname,
    basename: posix.basename
  }
}

export function endpointFs(transport: RemoteTransport | null): EndpointFs {
  return transport ? remoteEndpointFs(transport) : localEndpointFs
}

/**
 * True when `now` still is the entry `before` described: same kind, and for a file the same size,
 * modification time and (local) inode. A folder's times change with its entries, so they do not count.
 */
export function isSameEntry(before: EntryStamp, now: EntryStamp): boolean {
  if (before.kind !== now.kind) return false
  if (before.fileId !== undefined && now.fileId !== undefined && before.fileId !== now.fileId) return false
  return before.kind === 'folder' || (before.size === now.size && before.mtimeMs === now.mtimeMs)
}

/** Longest file name common file systems take, in bytes. */
const MAX_NAME_BYTES = 255

/**
 * A name next to `path` that nobody can have put there in advance: `path`, a random token and `suffix`.
 * A file name that would get too long is shortened.
 */
export function privateSibling(path: string, suffix: string): string {
  const cut = Math.max(path.lastIndexOf(sep), path.lastIndexOf('/')) + 1
  const end = `.${randomBytes(6).toString('hex')}${suffix}`
  let name = path.slice(cut)
  if (Buffer.byteLength(name + end) > MAX_NAME_BYTES) name = [...name].slice(0, 50).join('')
  return `${path.slice(0, cut)}${name}${end}`
}

/**
 * Whether `name`, an untrusted entry name, stands for exactly one entry of `dir` there. Windows also
 * takes `\` as a separator and `:` for a drive or a hidden stream of another file.
 */
export function isEntryNameAt(fs: Pick<EndpointFs, 'side' | 'join' | 'dirname' | 'basename'>, dir: string, name: string): boolean {
  if (!isSafeEntryName(name)) return false
  const path = fs.join(dir, name)
  const windows = fs.side === 'local' && fs.basename('a\\b') === 'b'
  return fs.basename(path) === name && fs.dirname(path) === fs.dirname(fs.join(dir, 'x')) && !(windows && name.includes(':'))
}

/** True when `candidate` lies strictly inside `root` (local: resolved; remote: POSIX-normalized). */
export function isStrictlyInside(side: Side, root: string, candidate: string): boolean {
  if (side === 'local') {
    const rel = relative(resolve(root), resolve(candidate))
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  }
  const r = posix.normalize(root).replace(/\/+$/, '')
  const c = posix.normalize(candidate)
  // An empty `r` is the server's root folder (e.g. of a chrooted account)
  if (r === '.' || (!r && !root.startsWith('/'))) return false
  return c.length > r.length + 1 && c.startsWith(`${r}/`) && !c.split('/').includes('..')
}

/** The path with every symlink resolved; what does not exist yet is appended to its nearest existing folder. */
export async function canonicalPath(fs: EndpointFs, path: string): Promise<string> {
  const parent = fs.dirname(path)
  if (parent === path || (await fs.lstat(path)) !== null) return fs.realpath(path)
  return fs.join(await canonicalPath(fs, parent), fs.basename(path))
}

/** HFS+ stores names decomposed, so a server may answer with another spelling of the same path. */
function samePath(a: string, b: string): boolean {
  return a === b || a.normalize('NFC') === b.normalize('NFC')
}

function folderChanged(path: string): Error {
  return new Error(t('sync.error.folderChanged', { path }))
}

/**
 * Whether `dir` still is the real folder at that path: `root` was canonical when it was pinned, so a
 * path that now resolves elsewhere, or a symlink in place of `root` or a folder below it, means that one of
 * them was replaced. The links are looked up as well because some servers' REALPATH only normalises.
 */
async function isUnredirected(fs: EndpointFs, root: string, dir: string): Promise<boolean> {
  const below: string[] = []
  for (let p = dir; isStrictlyInside(fs.side, root, p); p = fs.dirname(p)) below.push(p)
  // Above `root`, on the way to creating it, `root` does not exist yet
  const top = below.length ? root : dir
  const [real, ...stamps] = await Promise.all([
    fs.realpath(dir).catch(async (err: unknown) => {
      if ((await fs.lstat(dir)) === null) return null
      throw err
    }),
    fs.lstat(top),
    ...below.map((p) => fs.lstat(p))
  ])
  return real !== null && samePath(real, dir) && stamps.every((st) => st?.kind === 'folder')
}

/** Rejects unless `dir` (the pinned `root` or a folder below it) still is the real folder at that path. */
export async function assertUnredirected(fs: EndpointFs, root: string, dir: string): Promise<void> {
  if (!(await isUnredirected(fs, root, dir))) throw folderChanged(dir)
}

/** Creates `dir` with its parents like `mkdir -p`, but never through a symlink or a replaced folder. */
export async function ensureUnredirectedFolder(fs: EndpointFs, root: string, dir: string): Promise<void> {
  if (await isUnredirected(fs, root, dir)) return
  const parent = fs.dirname(dir)
  if (parent === dir || (await fs.lstat(dir)) !== null) throw folderChanged(dir)
  await ensureUnredirectedFolder(fs, root, parent)
  await fs.mkdir(dir).catch(async (err: unknown) => {
    // Another transfer may have created it meanwhile
    if ((await fs.lstat(dir))?.kind !== 'folder') throw err
  })
  await assertUnredirected(fs, root, dir)
}

/** The key under which two names would be the same entry on a case-insensitive file system. */
export function caseKey(name: string): string {
  // Upper-casing first also folds letters with two lower-case forms (σ/ς) and ligatures (ß/ss)
  return name.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC')
}

/** True when one of two canonical paths is the other or lies inside it. */
export function pathsOverlap(a: string, b: string): boolean {
  const x = `${a.replace(/\/+$/, '')}/`
  const y = `${b.replace(/\/+$/, '')}/`
  return x.startsWith(y) || y.startsWith(x)
}

/** `path`, or its nearest parent folder that exists. */
export async function nearestExisting(fs: EndpointFs, path: string): Promise<{ path: string; stamp: EntryStamp | null }> {
  let stamp = await fs.lstat(path)
  while (stamp === null && fs.dirname(path) !== path) {
    path = fs.dirname(path)
    stamp = await fs.lstat(path)
  }
  return { path, stamp }
}

/** SFTP reports whole seconds. */
export function sameSecond(a: number, b: number): boolean {
  return Math.floor(a / 1000) === Math.floor(b / 1000)
}

/** SFTP status 3 or its local counterpart. */
function isPermissionDenied(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return code === 3 || code === 'EACCES' || code === 'EPERM'
}

/**
 * Whether two folders that cannot take a marker file list different names, so they are not the same.
 * False when they list the same, or when one changes meanwhile.
 */
async function listsDiffer(a: { fs: EndpointFs; path: string }, b: { fs: EndpointFs; path: string }): Promise<boolean> {
  const names = async (at: typeof a): Promise<string> => JSON.stringify((await at.fs.names(at.path)).sort())
  const [first, other] = [await names(a), await names(b)]
  return first !== other && first === (await names(a))
}

/**
 * Whether one of two folders is the other or lies inside it, under whatever paths they are reached: two
 * profiles of one server, a server that is this computer, or a folder mounted a second time. Compares
 * the target folder with the source folder, the folders above it and `source.folders` (those inside it
 * that may be the target), and the source folder with `target.folders` (those inside the target that
 * may be the source). Only when two look the same does a short-lived marker file, created on the target
 * side, settle it; where none can be created, their listings do. Rejects when that cannot be told.
 * Two accounts chrooted to different folders of one server see different paths and are not recognised.
 */
export async function sharesFolder(
  source: { fs: EndpointFs; root: string; folders?: readonly string[] },
  target: { fs: EndpointFs; root: string; folders?: readonly string[] }
): Promise<boolean> {
  const { path: base, stamp: before } = await nearestExisting(target.fs, target.root)
  const unknown = (cause: unknown): Error => new Error(t('sync.error.sameFolderUnknown', { path: base }), { cause })
  const key = (st: EntryStamp | null): string => (st ? `${st.kind}/${st.size}/${Math.floor(st.mtimeMs / 1000)}` : '')
  const candidates = new Set([source.root, ...(source.folders ?? [])])
  if (pathsOverlap(caseKey(source.root), caseKey(target.root))) candidates.add(base)
  const above = new Set<string>()
  // A target that does not exist yet cannot hold the source; its parent folder may well do
  if (base === target.root) {
    for (let p = source.root; source.fs.dirname(p) !== p; ) above.add((p = source.fs.dirname(p)))
  }
  const lookalikes: string[] = []
  for (const path of new Set([...candidates, ...above])) {
    let seen: EntryStamp | null
    try {
      seen = await source.fs.lstat(path)
    } catch (err) {
      // Some servers hide the folders above the allowed ones; `target.folders` finds the source as well
      if (!candidates.has(path) && isPermissionDenied(err)) continue
      throw unknown(err)
    }
    if (seen === null) continue
    // A folder that changed between the looks says nothing
    if (key(seen) !== key(before) && key(before) === key(await target.fs.lstat(base))) continue
    lookalikes.push(path)
  }

  /** Whether the target side's folder `dir` is one of the source side's `paths`. */
  const isOneOf = async (dir: string, paths: readonly string[]): Promise<boolean> => {
    const name = `.sftpc-${randomBytes(6).toString('hex')}`
    const marker = target.fs.join(dir, name)
    try {
      await target.fs.createEmpty(marker)
    } catch (err) {
      try {
        for (const path of paths) {
          if (!(await listsDiffer({ fs: target.fs, path: dir }, { fs: source.fs, path }))) throw err
        }
      } catch {
        throw unknown(err)
      }
      return false
    }
    try {
      for (const path of paths) if ((await source.fs.lstat(source.fs.join(path, name))) !== null) return true
      return false
    } finally {
      await target.fs.unlink(marker)
    }
  }
  if (lookalikes.length && (await isOneOf(base, lookalikes))) return true
  for (const dir of target.folders ?? []) {
    const seen = await target.fs.lstat(dir)
    if (seen?.kind === 'folder' && key(seen) === key(await source.fs.lstat(source.root)) && (await isOneOf(dir, [source.root]))) {
      return true
    }
  }
  return false
}
