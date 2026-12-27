import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { TransferItem } from '../src/shared/types.ts'
import { TransferManager } from '../src/worker/transfer-manager.ts'
import type { RemoteTransport } from '../src/worker/transport-types.ts'

const PART = '.orca-sftp.part'

interface MemoryTransport extends RemoteTransport {
  files: Map<string, Buffer>
  /** Highest number of handles that were open on one path at the same time. */
  maxOpenPerPath: number
  /** Called after every served read; lets a test grow the source while it is being copied. */
  onRead?: (path: string) => void
}

/** In-memory RemoteTransport that also records how many handles are open on a path at once. */
function createMemoryTransport(delayMs = 5, hostId = 'test-host'): MemoryTransport {
  const files = new Map<string, Buffer>()
  const handles = new Map<string, string>()
  const openPerPath = new Map<string, number>()
  let nextHandle = 1
  const wait = () => new Promise<void>((r) => setTimeout(r, delayMs))

  const transport: MemoryTransport = {
    hostId,
    hostName: hostId,
    mode: 'ssh2-sftp',
    isAlive: true,
    files,
    maxOpenPerPath: 0,
    async realpath(p) {
      return p
    },
    checkListable: async () => undefined,
    async listDir() {
      return { path: '/', entries: [] }
    },
    async stat(p) {
      await wait()
      const buf = files.get(p)
      if (!buf) throw new Error(`ENOENT: ${p}`)
      return { size: buf.length, mtimeMs: 0, mode: 0o100644, isDirectory: false, isSymlink: false }
    },
    async lstat(p) {
      return files.has(p) ? this.stat(p) : null
    },
    async mkdir() {
      return ''
    },
    async mkdirRecursive() {},
    async createFile() {
      return ''
    },
    async rename() {
      return ''
    },
    async renameOverwrite(oldPath, newPath) {
      await wait()
      const buf = files.get(oldPath)
      if (!buf) throw new Error(`ENOENT: ${oldPath}`)
      files.set(newPath, buf)
      files.delete(oldPath)
    },
    async renameNoOverwrite(oldPath, newPath) {
      await wait()
      const buf = files.get(oldPath)
      if (!buf) throw new Error(`ENOENT: ${oldPath}`)
      if (files.has(newPath)) throw new Error(`EEXIST: ${newPath}`)
      files.set(newPath, buf)
      files.delete(oldPath)
    },
    async deletePaths() {
      return 0
    },
    async chmod() {},
    async readText() {
      throw new Error('not used')
    },
    async readBytes() {
      throw new Error('not used')
    },
    async writeText() {
      return { mtimeMs: 0, size: 0 }
    },
    async openHandle(remotePath, flags) {
      await wait()
      const isCreate = (flags & 0x08) !== 0
      const isTrunc = (flags & 0x10) !== 0
      if (!files.has(remotePath)) {
        if (!isCreate) throw new Error(`ENOENT: ${remotePath}`)
        files.set(remotePath, Buffer.alloc(0))
      } else if (isTrunc) {
        files.set(remotePath, Buffer.alloc(0))
      }
      const key = `h${nextHandle++}`
      handles.set(key, remotePath)
      const open = (openPerPath.get(remotePath) || 0) + 1
      openPerPath.set(remotePath, open)
      transport.maxOpenPerPath = Math.max(transport.maxOpenPerPath, open)
      return Buffer.from(key)
    },
    async readChunk(handle, buffer, offset, length, position) {
      await wait()
      const remotePath = handles.get(handle.toString())
      if (!remotePath) throw new Error('bad handle')
      const src = files.get(remotePath) || Buffer.alloc(0)
      let n = 0
      if (position < src.length) {
        const end = Math.min(src.length, position + length)
        src.copy(buffer, offset, position, end)
        n = end - position
      }
      transport.onRead?.(remotePath)
      return n
    },
    async writeChunk(handle, buffer, offset, length, position) {
      await wait()
      const remotePath = handles.get(handle.toString())
      if (!remotePath) throw new Error('bad handle')
      const prev = files.get(remotePath) || Buffer.alloc(0)
      const needed = position + length
      const next =
        needed > prev.length ? Buffer.concat([prev, Buffer.alloc(needed - prev.length)]) : Buffer.from(prev)
      buffer.copy(next, position, offset, offset + length)
      files.set(remotePath, next)
    },
    async setMtime() {},
    async closeHandle(handle) {
      await wait()
      const key = handle.toString()
      const remotePath = handles.get(key)
      if (!remotePath) return
      handles.delete(key)
      openPerPath.set(remotePath, (openPerPath.get(remotePath) || 1) - 1)
    },
    async unlink(remotePath) {
      await wait()
      files.delete(remotePath)
    },
    async rmdir() {
      throw new Error('not used by these tests')
    },
    startCompress() {
      throw new Error('not used by these tests')
    },
    async checkCompress() {
      throw new Error('not used by these tests')
    },
    startExtract() {
      throw new Error('not used by these tests')
    },
    startCheckExtract() {
      throw new Error('not used by these tests')
    },
    async searchRecursive() {
      return { results: [], truncated: false }
    },
    startTail() {
      return { stop: async () => {} }
    },
    destroy() {}
  }
  return transport
}

function patterned(size: number, seed = 1): Buffer {
  const buf = Buffer.alloc(size)
  for (let i = 0; i < size; i++) buf[i] = (i * 31 + seed * 7 + (i >> 8)) & 0xff
  return buf
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000, what = 'condition'): Promise<void> {
  const start = Date.now()
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 5))
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

function item(manager: TransferManager, id: string): TransferItem {
  const found = manager.getSnapshot().items.find((i) => i.id === id)
  if (!found) throw new Error(`transfer ${id} not found`)
  return found
}

function assertCompleted(manager: TransferManager, id: string): void {
  const it = item(manager, id)
  assert.equal(it.status, 'completed', `status ${it.status}: ${it.error ?? 'no error'}`)
}

function isFinal(status: TransferItem['status']): boolean {
  return status === 'completed' || status === 'error'
}

// Bug: cancel deleted the .part file but kept the resume offset, so "Start" on a cancelled upload
// reopened the missing part without truncation and wrote from the old offset, leaving zeros in front.
test('restarting a cancelled upload writes the whole file, not a zero-filled hole', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-commander-cancel-up-'))
  try {
    const transport = createMemoryTransport(4)
    const payload = patterned(1024 * 1024)
    await writeFile(join(dir, 'up.bin'), payload)
    const manager = new TransferManager({ getTransport: async () => transport, onSnapshot: () => {} }, 1)
    const id = manager.enqueue({
      hostId: 'test-host',
      hostName: 'Test Host',
      direction: 'upload',
      items: [{ sourcePath: join(dir, 'up.bin'), targetDir: '/out', isDirectory: false, name: 'up.bin', size: payload.length }]
    }).items[0].id

    await waitFor(() => item(manager, id).bytesTransferred >= 256 * 1024, 5000, 'upload progress')
    manager.cancel(id)
    // Let the cancelled run finish and remove its part file before restarting.
    await waitFor(() => ![...transport.files.keys()].some((p) => p.endsWith(PART)), 5000, 'part cleanup')
    await new Promise((r) => setTimeout(r, 50))

    manager.resume(id)
    await waitFor(() => isFinal(item(manager, id).status), 5000, 'restart to finish')
    assertCompleted(manager, id)
    const uploaded = transport.files.get('/out/up.bin')
    assert.ok(uploaded, 'target exists')
    assert.equal(uploaded.length, payload.length)
    assert.ok(uploaded.equals(payload), 'uploaded bytes equal the source')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('restarting a cancelled download starts over instead of failing on the deleted .part file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-commander-cancel-down-'))
  try {
    const transport = createMemoryTransport(4)
    const payload = patterned(1024 * 1024, 2)
    transport.files.set('/remote/down.bin', payload)
    const manager = new TransferManager({ getTransport: async () => transport, onSnapshot: () => {} }, 1)
    const id = manager.enqueue({
      hostId: 'test-host',
      hostName: 'Test Host',
      direction: 'download',
      items: [{ sourcePath: '/remote/down.bin', targetDir: dir, isDirectory: false, name: 'down.bin', size: payload.length }]
    }).items[0].id

    await waitFor(() => item(manager, id).bytesTransferred >= 256 * 1024, 5000, 'download progress')
    manager.cancel(id)
    await waitFor(async () => !(await readdir(dir)).some((name) => name.endsWith(PART)), 5000, 'part cleanup')
    await new Promise((r) => setTimeout(r, 50))

    manager.resume(id)
    await waitFor(() => isFinal(item(manager, id).status), 5000, 'restart to finish')
    assertCompleted(manager, id)
    assert.ok((await readFile(join(dir, 'down.bin'))).equals(payload), 'downloaded bytes equal the source')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// Bug: pause/cancel set the status at once, but the old run kept going until its in-flight packets
// returned; a quick resume cleared the abort flag and pump() started a second run on the same file.
test('pause followed by an immediate resume never runs two copies of one transfer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-commander-pause-race-'))
  try {
    const transport = createMemoryTransport(15)
    const payload = patterned(4 * 1024 * 1024, 3)
    await writeFile(join(dir, 'race.bin'), payload)
    const manager = new TransferManager({ getTransport: async () => transport, onSnapshot: () => {} }, 2)
    const id = manager.enqueue({
      hostId: 'test-host',
      hostName: 'Test Host',
      direction: 'upload',
      items: [{ sourcePath: join(dir, 'race.bin'), targetDir: '/out', isDirectory: false, name: 'race.bin', size: payload.length }]
    }).items[0].id

    await waitFor(() => item(manager, id).bytesTransferred >= 512 * 1024, 5000, 'upload progress')
    manager.pause(id)
    manager.resume(id)
    // A second pause/resume while the first run may still be draining.
    await new Promise((r) => setTimeout(r, 7))
    manager.pause(id)
    await new Promise((r) => setTimeout(r, 7))
    manager.resume(id)

    await waitFor(() => isFinal(item(manager, id).status), 8000, 'transfer to finish')
    // Give a stray second run time to finish and clobber the target.
    await new Promise((r) => setTimeout(r, 300))
    assertCompleted(manager, id)
    assert.equal(transport.maxOpenPerPath, 1, 'only one run may have the part file open at a time')
    const uploaded = transport.files.get('/out/race.bin')
    assert.ok(uploaded && uploaded.equals(payload), 'uploaded bytes equal the source')
    assert.equal([...transport.files.keys()].some((p) => p.endsWith(PART)), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cancel followed by an immediate restart waits for the old run and its cleanup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-commander-cancel-race-'))
  try {
    const transport = createMemoryTransport(15)
    const payload = patterned(4 * 1024 * 1024, 4)
    await writeFile(join(dir, 'race.bin'), payload)
    const manager = new TransferManager({ getTransport: async () => transport, onSnapshot: () => {} }, 2)
    const id = manager.enqueue({
      hostId: 'test-host',
      hostName: 'Test Host',
      direction: 'upload',
      items: [{ sourcePath: join(dir, 'race.bin'), targetDir: '/out', isDirectory: false, name: 'race.bin', size: payload.length }]
    }).items[0].id

    await waitFor(() => item(manager, id).bytesTransferred >= 512 * 1024, 5000, 'upload progress')
    manager.cancel(id)
    manager.resume(id)

    await waitFor(() => isFinal(item(manager, id).status), 8000, 'restart to finish')
    await new Promise((r) => setTimeout(r, 300))
    assertCompleted(manager, id)
    assert.equal(transport.maxOpenPerPath, 1, 'only one run may have the part file open at a time')
    const uploaded = transport.files.get('/out/race.bin')
    assert.ok(uploaded && uploaded.equals(payload), 'uploaded bytes equal the source')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cancelling a paused transfer whose run is still draining keeps the restart intact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-commander-pause-cancel-'))
  try {
    const transport = createMemoryTransport(15)
    const payload = patterned(4 * 1024 * 1024, 5)
    await writeFile(join(dir, 'race.bin'), payload)
    const manager = new TransferManager({ getTransport: async () => transport, onSnapshot: () => {} }, 1)
    const id = manager.enqueue({
      hostId: 'test-host',
      hostName: 'Test Host',
      direction: 'upload',
      items: [{ sourcePath: join(dir, 'race.bin'), targetDir: '/out', isDirectory: false, name: 'race.bin', size: payload.length }]
    }).items[0].id

    await waitFor(() => item(manager, id).bytesTransferred >= 512 * 1024, 5000, 'upload progress')
    manager.pause(id)
    manager.cancel(id)
    manager.resume(id)

    await waitFor(() => isFinal(item(manager, id).status), 8000, 'restart to finish')
    await new Promise((r) => setTimeout(r, 300))
    assertCompleted(manager, id)
    assert.equal(transport.maxOpenPerPath, 1, 'only one run may have the part file open at a time')
    const uploaded = transport.files.get('/out/race.bin')
    assert.ok(uploaded && uploaded.equals(payload), 'uploaded bytes equal the source')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// Bug: a single-file download or remote->remote copy used the size from the directory listing, so a
// file that had grown since was silently cut to the old size and reported as completed.
test('a single-file download copies the current file, not the size from the listing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-commander-grown-'))
  try {
    const transport = createMemoryTransport(2)
    const payload = patterned(300 * 1024, 6)
    transport.files.set('/remote/log.txt', payload)
    const manager = new TransferManager({ getTransport: async () => transport, onSnapshot: () => {} }, 1)
    const id = manager.enqueue({
      hostId: 'test-host',
      hostName: 'Test Host',
      direction: 'download',
      // The panel passes the size it saw when it listed the folder.
      items: [{ sourcePath: '/remote/log.txt', targetDir: dir, isDirectory: false, name: 'log.txt', size: 100 * 1024 }]
    }).items[0].id

    await waitFor(() => isFinal(item(manager, id).status), 5000, 'download to finish')
    assertCompleted(manager, id)
    const downloaded = await readFile(join(dir, 'log.txt'))
    assert.equal(downloaded.length, payload.length)
    assert.ok(downloaded.equals(payload))
    assert.equal(item(manager, id).totalBytes, payload.length)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a remote-to-remote copy copies the current file, not the size from the listing', async () => {
  const a = createMemoryTransport(2, 'host-a')
  const b = createMemoryTransport(2, 'host-b')
  const payload = patterned(300 * 1024, 7)
  a.files.set('/srv/data.bin', payload)
  const manager = new TransferManager(
    { getTransport: async (hostId) => (hostId === 'host-a' ? a : b), onSnapshot: () => {} },
    1
  )
  const id = manager.enqueue({
    hostId: 'host-b',
    hostName: 'A → B',
    direction: 'remote-to-remote',
    sourceSide: 'remote',
    sourceHostId: 'host-a',
    targetSide: 'remote',
    targetHostId: 'host-b',
    items: [{ sourcePath: '/srv/data.bin', targetDir: '/dst', isDirectory: false, name: 'data.bin', size: 100 * 1024 }]
  }).items[0].id

  await waitFor(() => isFinal(item(manager, id).status), 5000, 'copy to finish')
  assertCompleted(manager, id)
  const copied = b.files.get('/dst/data.bin')
  assert.ok(copied, 'target exists')
  assert.equal(copied.length, payload.length)
  assert.ok(copied.equals(payload), 'copied bytes equal the source')
})

test('a download keeps reading until EOF when the file grows during the transfer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-commander-growing-'))
  try {
    const transport = createMemoryTransport(2)
    const initial = patterned(200 * 1024, 8)
    const appended = patterned(150 * 1024, 9)
    transport.files.set('/remote/app.log', initial)
    let grown = false
    transport.onRead = (path) => {
      if (path === '/remote/app.log' && !grown) {
        grown = true
        transport.files.set(path, Buffer.concat([initial, appended]))
      }
    }
    const manager = new TransferManager({ getTransport: async () => transport, onSnapshot: () => {} }, 1)
    const id = manager.enqueue({
      hostId: 'test-host',
      hostName: 'Test Host',
      direction: 'download',
      items: [{ sourcePath: '/remote/app.log', targetDir: dir, isDirectory: false, name: 'app.log', size: initial.length }]
    }).items[0].id

    await waitFor(() => isFinal(item(manager, id).status), 5000, 'download to finish')
    assertCompleted(manager, id)
    const downloaded = await readFile(join(dir, 'app.log'))
    assert.ok(downloaded.equals(Buffer.concat([initial, appended])), `got ${downloaded.length} bytes`)
    assert.equal(item(manager, id).totalBytes, initial.length + appended.length)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
