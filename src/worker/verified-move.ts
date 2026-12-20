import { lstat, mkdir, open, realpath, rmdir, unlink } from 'node:fs/promises'
import { posix } from 'node:path'
import { isSafeEntryName } from '../shared/file-utils.ts'
import { t } from '../shared/i18n/index.ts'
import type { TransferItem } from '../shared/types.ts'
import { listLocalDir } from './local-fs.ts'
import { type RemoteTransport, SFTP_OPEN_FLAGS } from './transport-types.ts'

type Endpoint = RemoteTransport | null
type Pair = { sourcePath: string; targetPath: string }
type FilePair = Pair & { size: number; stamp: string }
export interface MovePlan {
  files: FilePair[]
  folders: Pair[]
  created: number
}

function unsafe(path: string): never {
  throw new Error(t('panes.command.unsafe', { path }))
}

// Pin both the path and the file version. A replaced parent symlink must never redirect cleanup.
async function inspect(remote: Endpoint, path: string, directory: boolean) {
  const resolved = remote ? await remote.realpath(path) : await realpath(path)
  if (resolved !== path) unsafe(path)
  const st = remote ? await remote.stat(path) : await lstat(path)
  if ((st.mode & 0o170000) !== (directory ? 0o040000 : 0o100000)) unsafe(path)
  return {
    size: st.size,
    stamp: [st.size, st.mtimeMs, st.mode, ...('ino' in st ? [st.dev, st.ino, st.ctimeMs] : [])].join('/')
  }
}

// Only fresh directories. Never merge with an existing tree, follow links or recursively delete.
export async function planMove(item: TransferItem, src: Endpoint, dst: Endpoint, stopped: () => boolean) {
  const plan: MovePlan = { files: [], folders: [], created: 0 }
  if (
    !isSafeEntryName(item.name) ||
    posix.basename(item.sourcePath) !== item.name ||
    !posix.isAbsolute(item.sourcePath) ||
    !posix.isAbsolute(item.targetPath)
  )
    unsafe(item.sourcePath)
  if (
    item.sourceHostId === item.targetHostId &&
    (item.sourcePath === item.targetPath || item.targetPath.startsWith(item.sourcePath + '/'))
  )
    unsafe(item.targetPath)
  const visit = async (sourcePath: string, targetPath: string, directory: boolean) => {
    if (stopped()) unsafe(sourcePath)
    const metadata = await inspect(src, sourcePath, directory)
    if (!directory) {
      plan.files.push({ sourcePath, targetPath, ...metadata })
      return
    }
    plan.folders.push({ sourcePath, targetPath })
    const { entries } = src ? await src.listDir(sourcePath) : await listLocalDir(sourcePath, { strict: true })
    for (const e of entries) {
      if (e.isSymlink || !isSafeEntryName(e.name)) unsafe(e.path)
      await visit(posix.join(sourcePath, e.name), posix.join(targetPath, e.name), e.isDirectory)
    }
  }
  await visit(item.sourcePath, item.targetPath, item.isDirectory)
  await inspect(dst, posix.dirname(item.targetPath), true)
  return plan
}

export async function createMoveFolders(plan: MovePlan, dst: Endpoint, stopped: () => boolean) {
  while (plan.created < plan.folders.length && !stopped()) {
    const { targetPath } = plan.folders[plan.created]
    const name = posix.basename(targetPath)
    if (dst) {
      if (name.trim() !== name) unsafe(targetPath)
      await dst.mkdir(posix.dirname(targetPath), name)
    } else await mkdir(targetPath)
    plan.created++
  }
}

async function reader(remote: Endpoint, path: string) {
  if (!remote) {
    const file = await open(path, 'r')
    return {
      read: async (buf: Buffer, offset: number, length: number, pos: number) =>
        (await file.read(buf, offset, length, pos)).bytesRead,
      close: () => file.close()
    }
  }
  const handle = await remote.openHandle(path, SFTP_OPEN_FLAGS.READ)
  return {
    read: (buf: Buffer, offset: number, length: number, pos: number) =>
      remote.readChunk(handle, buf, offset, length, pos),
    close: () => remote.closeHandle(handle)
  }
}

async function compare(file: FilePair, src: Endpoint, dst: Endpoint, stopped: () => boolean) {
  const a = await reader(src, file.sourcePath)
  try {
    const b = await reader(dst, file.targetPath)
    try {
      const buffers = [Buffer.alloc(65536), Buffer.alloc(65536)]
      for (let pos = 0; pos < file.size; pos += buffers[0].length) {
        if (stopped()) unsafe(file.sourcePath)
        const length = Math.min(file.size - pos, buffers[0].length)
        for (const [i, handle] of [a, b].entries()) {
          let offset = 0
          while (offset < length) {
            const n = await handle.read(buffers[i], offset, length - offset, pos + offset)
            if (n <= 0) unsafe(file.sourcePath)
            offset += n
          }
        }
        if (!buffers[0].equals(buffers[1])) unsafe(file.sourcePath)
      }
    } finally {
      await b.close()
    }
  } finally {
    await a.close()
  }
}

export async function finishMove(plan: MovePlan, src: Endpoint, dst: Endpoint, stopped: () => boolean) {
  const targets = new Map<string, string>()
  // Check the whole tree before the first unlink, including every empty folder.
  for (const folder of plan.folders) await inspect(dst, folder.targetPath, true)
  for (const file of plan.files) {
    const target = await inspect(dst, file.targetPath, false)
    if (target.size !== file.size || (await inspect(src, file.sourcePath, false)).stamp !== file.stamp)
      unsafe(file.sourcePath)
    await compare(file, src, dst, stopped)
    targets.set(file.targetPath, target.stamp)
  }
  // Resume cleanup at the first remaining entry after a pause or permission error.
  while (plan.files.length) {
    const file = plan.files[plan.files.length - 1]
    if (
      (await inspect(dst, file.targetPath, false)).stamp !== targets.get(file.targetPath) ||
      (await inspect(src, file.sourcePath, false)).stamp !== file.stamp ||
      stopped()
    )
      unsafe(file.sourcePath)
    if (src) await src.unlink(file.sourcePath)
    else await unlink(file.sourcePath)
    plan.files.pop()
  }
  while (plan.folders.length) {
    const folder = plan.folders[plan.folders.length - 1]
    await inspect(dst, folder.targetPath, true)
    await inspect(src, folder.sourcePath, true)
    if (stopped()) unsafe(folder.sourcePath)
    if (src) await src.rmdir(folder.sourcePath)
    else await rmdir(folder.sourcePath)
    plan.folders.pop()
  }
}
