import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, rmdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { listLocalDir } from '../../src/worker/local-fs.ts'
import { AlreadyExistsError } from '../../src/worker/no-overwrite.ts'
import type { RemoteStat, RemoteTransport } from '../../src/worker/transport-types.ts'

type FileHandle = Awaited<ReturnType<typeof open>>

/** An SFTP v3 failure: a status code instead of an errno, as ssh2 reports it. */
export function sftpError(code: number, message: string): Error {
  return Object.assign(new Error(message), { code })
}

const asSftp = (err: NodeJS.ErrnoException): never => {
  const code = err.code === 'ENOENT' || err.code === 'ENOTDIR' ? 2 : err.code === 'EACCES' || err.code === 'EPERM' ? 3 : 4
  throw sftpError(code, code === 2 ? 'No such file' : code === 3 ? 'Permission denied' : 'Failure')
}

const toStat = (st: { size: number; mtimeMs: number; mode: number }): RemoteStat => ({
  size: st.size,
  mtimeMs: Math.floor(st.mtimeMs / 1000) * 1000,
  mode: st.mode,
  isDirectory: (st.mode & 0o170000) === 0o040000,
  isSymlink: (st.mode & 0o170000) === 0o120000
})

/**
 * A "remote" host whose files are the local file system, with the limits of SFTP v3 (whole seconds,
 * status codes, no inode). Tests replace single methods to let something happen or fail at that point.
 */
export function folderTransport(hostId: string): RemoteTransport {
  const handles = new Map<string, FileHandle>()
  let next = 1
  const unused = (): never => {
    throw new Error('not used by these tests')
  }
  const fd = (handle: Buffer): FileHandle => {
    const found = handles.get(handle.toString())
    if (!found) throw sftpError(4, 'bad handle')
    return found
  }
  return {
    hostId,
    hostName: hostId,
    mode: 'ssh2-sftp',
    isAlive: true,
    realpath: (p) => realpath(p).catch(asSftp),
    checkListable: async () => undefined,
    async listDir(p) {
      const { entries } = await listLocalDir(p, { strict: true }).catch(asSftp)
      return {
        path: await realpath(p),
        entries: entries.map(({ fileId: _, ...e }) => ({ ...e, mtimeMs: Math.floor(e.mtimeMs / 1000) * 1000 }))
      }
    },
    stat: (p) => stat(p).then(toStat, asSftp),
    lstat: (p) =>
      lstat(p).then(toStat, (err: NodeJS.ErrnoException) =>
        err.code === 'ENOENT' || err.code === 'ENOTDIR' ? null : asSftp(err)
      ),
    async mkdir(parent, name) {
      await mkdir(join(parent, name)).catch(asSftp)
      return join(parent, name)
    },
    mkdirRecursive: async (p) => {
      await mkdir(p, { recursive: true }).catch(asSftp)
    },
    createFile: async () => unused(),
    rename: async () => unused(),
    async renameNoOverwrite(oldPath, newPath) {
      if (await lstat(newPath).catch(() => null)) throw new AlreadyExistsError(newPath, newPath)
      await rename(oldPath, newPath).catch(asSftp)
    },
    renameOverwrite: (oldPath, newPath) => rename(oldPath, newPath).catch(asSftp),
    deletePaths: async () => unused(),
    chmod: async () => unused(),
    readText: async () => unused(),
    readBytes: async () => unused(),
    writeText: async () => unused(),
    async openHandle(p, flags) {
      const mode =
        (flags & 0x2 ? constants.O_RDWR : constants.O_RDONLY) |
        (flags & 0x8 ? constants.O_CREAT : 0) |
        (flags & 0x10 ? constants.O_TRUNC : 0) |
        (flags & 0x20 ? constants.O_EXCL : 0)
      const key = `h${next++}`
      handles.set(key, await open(p, mode).catch(asSftp))
      return Buffer.from(key)
    },
    async readChunk(handle, buffer, offset, length, position) {
      return (await fd(handle).read(buffer, offset, length, position)).bytesRead
    },
    async writeChunk(handle, buffer, offset, length, position) {
      await fd(handle).write(buffer, offset, length, position)
    },
    async setMtime(handle, mtimeMs) {
      await fd(handle).utimes(Math.floor(mtimeMs / 1000), Math.floor(mtimeMs / 1000))
    },
    async closeHandle(handle) {
      await fd(handle).close()
      handles.delete(handle.toString())
    },
    unlink: (p) => unlink(p).catch(asSftp),
    rmdir: (p) => rmdir(p).catch(asSftp),
    startCompress: () => unused(),
    checkCompress: async () => unused(),
    startExtract: () => unused(),
    startCheckExtract: () => unused(),
    searchRecursive: async () => unused(),
    startTail: () => unused(),
    destroy() {}
  }
}
