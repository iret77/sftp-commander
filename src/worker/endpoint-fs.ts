import { randomBytes } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rmdir, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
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
 * path that now resolves elsewhere, or a symlink among the folders below `root`, means that one of
 * them was replaced. The links are looked up as well because some servers' REALPATH only normalises.
 */
async function isUnredirected(fs: EndpointFs, root: string, dir: string): Promise<boolean> {
  const below: string[] = []
  for (let p = dir; isStrictlyInside(fs.side, root, p); p = fs.dirname(p)) below.push(p)
  const [real, ...stamps] = await Promise.all([
    fs.realpath(dir).catch(async (err: unknown) => {
      if ((await fs.lstat(dir)) === null) return null
      throw err
    }),
    fs.lstat(dir),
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

/**
 * Whether two folders with overlapping canonical paths, reached through different connections (two
 * profiles of one server, or a server that is this computer), are in the same place. Looks at the
 * target folder from both sides; only when both see the same folder does a short-lived marker file,
 * created in the target folder, settle it. Rejects when that cannot be told.
 * Two accounts chrooted to different folders of one server see different paths and are not recognised.
 */
export async function sharesFolder(
  source: { fs: EndpointFs; root: string },
  target: { fs: EndpointFs; root: string }
): Promise<boolean> {
  if (!pathsOverlap(caseKey(source.root), caseKey(target.root))) return false
  let base = target.root
  let before = await target.fs.lstat(base)
  while (before === null && target.fs.dirname(base) !== base) {
    base = target.fs.dirname(base)
    before = await target.fs.lstat(base)
  }
  const unknown = (cause: unknown): Error => new Error(t('sync.error.sameFolderUnknown', { path: base }), { cause })
  const seen = await source.fs.lstat(base).catch((err: unknown) => {
    throw unknown(err)
  })
  if (seen === null) return false
  // SFTP reports whole seconds; a folder that changed between the looks says nothing
  const key = (st: EntryStamp | null): string => (st ? `${st.kind}/${st.size}/${Math.floor(st.mtimeMs / 1000)}` : '')
  if (key(seen) !== key(before) && key(before) === key(await target.fs.lstat(base))) return false
  const marker = target.fs.join(base, `.sftpc-${randomBytes(6).toString('hex')}`)
  try {
    await target.fs.createEmpty(marker)
  } catch (err) {
    throw unknown(err)
  }
  try {
    return (await source.fs.lstat(marker)) !== null
  } finally {
    await target.fs.unlink(marker)
  }
}
