import './helpers/isolated-home.ts'
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, win32 } from 'node:path'
import { assert, test } from 'orca/testing'
import '../src/protocol.ts'
import type { SyncEndpoint, SyncJobState, SyncPreview } from '../src/shared/sync-types.ts'
import type { HostProfile, TransferItem } from '../src/shared/types.ts'
import {
  buildSyncPlan,
  createExcludeMatcher,
  localLister,
  registerFolderSync,
  shutdownFolderSync,
  walkTree
} from '../src/worker/folder-sync.ts'
import { listLocalDir, VanishedEntryError } from '../src/worker/local-fs.ts'
import { endpointFs, isEntryNameAt, sharesFolder } from '../src/worker/endpoint-fs.ts'
import { TransferManager } from '../src/worker/transfer-manager.ts'
import type { RemoteTransport } from '../src/worker/transport-types.ts'
import { folderTransport, sftpError } from './helpers/folder-transport.ts'

const NOW_SEC = Math.floor(Date.now() / 1000)
const BASE_SEC = NOW_SEC - 3600

async function put(root: string, rel: string, content: string, mtimeSec = BASE_SEC): Promise<string> {
  const p = join(root, ...rel.split('/'))
  await mkdir(dirname(p), { recursive: true })
  await writeFile(p, content)
  await utimes(p, mtimeSec, mtimeSec)
  return p
}

const text = (...parts: string[]) => readFile(join(...parts), 'utf8')
const exists = (p: string) =>
  lstat(p).then(
    () => true,
    () => false
  )

interface Rig {
  root: string
  src: string
  dst: string
  /** The hosts, all serving the local file system; `srv` is the usual one. */
  host(id: string): RemoteTransport
  storage: Map<string, unknown>
  preview(source: SyncEndpoint, target: SyncEndpoint, excludes?: string[]): Promise<SyncPreview>
  apply(preview: SyncPreview, options?: { backup?: boolean; keep?: boolean }): Promise<SyncJobState>
  items(): TransferItem[]
  manager: TransferManager
}

/** The folder sync with its real transfer queue, `src` and `dst` below a temp folder. */
async function withRig(fn: (rig: Rig) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'sftp-sync-safety-'))
  const hosts = new Map<string, RemoteTransport>()
  const host = (id: string): RemoteTransport => {
    if (!hosts.has(id)) hosts.set(id, folderTransport(id))
    return hosts.get(id)!
  }
  const manager = new TransferManager({ getTransport: async (id) => host(id), onSnapshot: () => {} }, 1)
  const storage = new Map<string, unknown>()
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>()
  registerFolderSync({
    handle: ((name: string, handler: (input: unknown) => Promise<unknown>) => handlers.set(name, handler)) as never,
    storage: { get: async (key) => storage.get(key), set: async (key, value) => storage.set(key, value) },
    transferManager: manager,
    resolveTransport: async (id) => host(id),
    getHostProfile: async (id) => ({ id, name: id, kind: 'manual', sourceLabel: '', authMethod: 'agent' }) as HostProfile
  })
  const call = <T>(name: string, input: unknown) => handlers.get(name)!(input) as Promise<T>
  const wait = async (jobId: string): Promise<SyncJobState> => {
    for (let i = 0; i < 2000; i++) {
      const state = await call<SyncJobState>('sync.status', { jobId })
      if (state.status !== 'running') return state
      await new Promise((r) => setTimeout(r, 5))
    }
    throw new Error('sync job still running')
  }
  const src = join(root, 'src')
  const dst = join(root, 'dst')
  try {
    await mkdir(src)
    await mkdir(dst)
    await fn({
      root,
      src,
      dst,
      host,
      storage,
      manager,
      items: () => manager.getSnapshot().items,
      async preview(source, target, excludes = []) {
        const { jobId } = await call<{ jobId: string }>('sync.preview', { source, target, excludes })
        const state = await wait(jobId)
        if (state.status !== 'done' || !state.preview) throw new Error(JSON.stringify(state))
        return state.preview
      },
      async apply(preview, { backup = false, keep = false } = {}) {
        const { jobId } = await call<{ jobId: string }>('sync.apply', {
          previewId: preview.previewId,
          backupBeforeOverwrite: backup,
          deleteTargetOnly: !keep
        })
        const state = await wait(jobId)
        for (let i = 0; i < 2000 && manager.getSnapshot().activeCount + manager.getSnapshot().queuedCount > 0; i++) {
          await new Promise((r) => setTimeout(r, 5))
        }
        return state
      }
    })
  } finally {
    shutdownFolderSync()
    await rm(root, { recursive: true, force: true })
  }
}

const local = (path: string): SyncEndpoint => ({ side: 'local', path })
const remote = (path: string, hostId = 'srv'): SyncEndpoint => ({ side: 'remote', hostId, path })

for (const [label, target] of [['server', remote], ['local', local]] as const) {
  const source = label === 'server' ? local : remote

  test(`sync (${label} target): a folder replaced by a symlink after the preview is neither written nor deleted through`, async () => {
    await withRig(async ({ root, src, dst, preview, apply, items }) => {
      await put(src, 'sub/changed.txt', 'new content')
      await put(dst, 'sub/changed.txt', 'old')
      const seen = await preview(source(src), target(dst))
      const outside = join(root, 'outside')
      await put(outside, 'changed.txt', 'old')
      await rename(join(dst, 'sub'), join(root, 'moved'))
      await symlink(outside, join(dst, 'sub'))
      await apply(seen)
      assert.equal(await text(outside, 'changed.txt'), 'old')
      assert.deepEqual(await readdir(outside), ['changed.txt'], 'no part file either')
      assert.match(items()[0].error ?? '', /no longer the folder/)
    })

    // The deletion alone, with the very same entry behind the link
    await withRig(async ({ root, src, dst, preview, apply }) => {
      await put(dst, 'sub/stale.txt', 'stale')
      const seen = await preview(source(src), target(dst))
      await rename(join(dst, 'sub'), join(root, 'moved'))
      await symlink(join(root, 'moved'), join(dst, 'sub'))
      const state = await apply(seen)
      assert.equal(state.status, 'failed')
      assert.equal(await text(root, 'moved', 'stale.txt'), 'stale')
    })
  })

  test(`sync (${label} target): an entry that changed since the preview is neither replaced nor deleted`, async () => {
    await withRig(async ({ src, dst, preview, apply, items }) => {
      await put(dst, 'stale.txt', 'stale')
      await put(dst, 'really-stale.txt', 'x')
      await put(dst, 'back.txt', 'on both sides soon')
      const deletesOnly = await preview(source(src), target(dst))
      await put(dst, 'stale.txt', 'valuable, written meanwhile')
      await put(src, 'back.txt', 'recreated by a build')
      assert.deepEqual(await apply(deletesOnly), { status: 'done', deleted: 1, kept: 2 })
      assert.deepEqual((await readdir(dst)).sort(), ['back.txt', 'stale.txt'])

      await put(src, 'file.txt', 'from the source')
      await put(dst, 'file.txt', 'old')
      await put(src, 'fresh.txt', 'from the source')
      const copies = await preview(source(src), target(dst))
      await put(dst, 'file.txt', 'edited meanwhile')
      await put(dst, 'fresh.txt', 'created meanwhile')
      await apply(copies, { backup: true })
      assert.equal(await text(dst, 'file.txt'), 'edited meanwhile')
      assert.equal(await text(dst, 'fresh.txt'), 'created meanwhile')
      assert.deepEqual(
        items().filter((i) => i.status === 'error').map((i) => i.name).sort(),
        ['file.txt', 'fresh.txt']
      )
      assert.deepEqual((await readdir(dst)).filter((name) => name.endsWith('.part')), [])
    })
  })
}

test('sync: a source folder or file replaced by a symlink after the preview is not copied from', async () => {
  await withRig(async ({ root, src, dst, preview, apply, items }) => {
    await put(src, 'sub/a.txt', 'a')
    await mkdir(join(dst, 'sub'))
    const seen = await preview(local(src), remote(dst))
    await put(root, 'private/a.txt', 'secret')
    await rename(join(src, 'sub'), join(root, 'moved'))
    await symlink(join(root, 'private'), join(src, 'sub'))
    await apply(seen)
    assert.equal(items()[0].status, 'error')
    assert.deepEqual(await readdir(join(dst, 'sub')), [])
  })
  // The file itself, on a server whose OPEN follows links
  await withRig(async ({ root, src, dst, preview, apply, items }) => {
    const file = await put(src, 'a.txt', 'a')
    const seen = await preview(remote(src), local(dst))
    await rm(file)
    await symlink(await put(root, 'private.txt', 'secret'), file)
    await apply(seen)
    assert.equal(items()[0].status, 'error')
    assert.deepEqual(await readdir(dst), [])
  })
})

test('sync: a source that is gone when the deletions are due deletes nothing', async () => {
  await withRig(async ({ root, src, dst, preview, apply }) => {
    await put(dst, 'stale.txt', 'stale')
    const seen = await preview(local(src), remote(dst))
    await rename(src, join(root, 'unmounted'))
    assert.equal((await apply(seen)).status, 'failed')
    assert.ok(await exists(join(dst, 'stale.txt')))
  })
})

test('sync: two profiles of one server are refused when the folders overlap, two servers with equal paths are not', async () => {
  await withRig(async ({ root, dst, host, preview, apply }) => {
    // Source /…/dst/site inside target /…/dst: deleting the target-only "site" would remove the source
    const site = join(dst, 'site')
    await put(site, 'index.html', 'the only copy')
    const overlapping = await preview(remote(site, 'profile-a'), remote(dst, 'profile-b'))
    assert.equal(overlapping.counts.targetOnly, 1)
    await assert.rejects(apply(overlapping), /same folder/)
    assert.equal(await text(site, 'index.html'), 'the only copy')
    assert.deepEqual(await readdir(dst), ['site'], 'the marker is removed')

    // Through a symlink the chosen paths look unrelated; also on one profile
    await symlink(dst, join(root, 'alias'))
    await assert.rejects(preview(remote(site), remote(join(root, 'alias'))), /same folder/)

    // Not writable: it cannot be told, so nothing happens
    const readOnly = await preview(remote(site, 'profile-a'), remote(dst, 'profile-b'))
    const open = host('profile-b').openHandle
    host('profile-b').openHandle = async () => {
      throw sftpError(3, 'Permission denied')
    }
    await assert.rejects(apply(readOnly), /Cannot tell/)
    host('profile-b').openHandle = open

    // Another server that has a folder of the same path, size and time: the marker does not appear there
    const other = host('other-server')
    const { lstat: look } = other
    other.lstat = async (p) => (basename(p).startsWith('.sftpc-') ? null : look(p))
    const equalPaths = await preview(remote(dst, 'other-server'), remote(dst, 'profile-b'))
    assert.deepEqual(await apply(equalPaths), { status: 'done', deleted: 0 })
  })
})

test('sync: names a case-insensitive target cannot tell apart never overwrite each other', async () => {
  await withRig(async ({ src, dst, host, preview, apply, items }) => {
    await put(src, 'docs/README', 'first')
    await put(src, 'docs/Readme', 'second')
    // Below dst the server ignores case, like macOS and Windows servers do
    const srv = host('srv')
    const fold = (p: string) => (p.startsWith(dst) ? dst + p.slice(dst.length).toLowerCase() : p)
    const raw = { ...srv }
    srv.lstat = (p) => raw.lstat(fold(p))
    srv.stat = (p) => raw.stat(fold(p))
    srv.realpath = async (p) => (await raw.realpath(fold(p)), p)
    srv.mkdirRecursive = (p) => raw.mkdirRecursive(fold(p))
    srv.openHandle = (p, flags) => raw.openHandle(fold(p), flags)
    srv.renameNoOverwrite = (a, b) => raw.renameNoOverwrite(fold(a), fold(b))
    srv.renameOverwrite = (a, b) => raw.renameOverwrite(fold(a), fold(b))
    await apply(await preview(local(src), remote(dst)), { keep: true })
    assert.equal(await text(dst, 'docs', 'readme'), 'first')
    assert.match(items()[0].error ?? '', /Readme.*already exists/)
  })
})

test('sync: a target-only name that is another spelling of an excluded or a source name is not deleted', async () => {
  await withRig(async ({ src, dst }) => {
    await put(src, 'node_modules/a.js', 'excluded')
    await put(dst, 'Node_Modules/a.js', 'the excluded folder on a case-insensitive target')
    // Capital sigma, and both small forms it folds to
    await put(src, '\u03a3.txt', 'x')
    await put(dst, '\u03c3.txt', 'x')
    await put(dst, '\u03c2.txt', 'x')
    const isExcluded = createExcludeMatcher(['node_modules'])
    const ctx = () => ({ scanned: 0, maxEntries: 1000, concurrency: 4 })
    const lister = localLister()
    const s = (await walkTree(lister, src, isExcluded, ctx()))!
    const d = (await walkTree(lister, dst, isExcluded, ctx()))!
    const plan = buildSyncPlan({ ...s, join }, { ...d, join })
    assert.deepEqual(plan.deletes, [])
    assert.equal(plan.counts.skipped, 3)
  })
})

test('sync: an entry that vanishes while its folder is listed restarts the listing, then fails the comparison', async () => {
  // Reading /proc/self/fd lists the descriptor used for reading it, which is gone right after
  if (process.platform === 'linux') {
    await assert.rejects(listLocalDir('/proc/self/fd', { strict: true }), (err: unknown) => err instanceof VanishedEntryError)
  }
  const walk = async (failures: number): Promise<number> => {
    let calls = 0
    const lister = {
      ...localLister(),
      list: async (path: string) => {
        if (++calls <= failures) throw new VanishedEntryError(`${path}/x`)
        return { path, entries: [] }
      }
    }
    await walkTree(lister, '/src', () => false, { scanned: 0, maxEntries: 10, concurrency: 1 })
    return calls
  }
  assert.equal(await walk(1), 2)
  await assert.rejects(walk(100), (err: unknown) => err instanceof VanishedEntryError)
})

test('sync: a folder that cannot be removed is reported, one that is not empty stays silently', async () => {
  await withRig(async ({ src, dst, host, preview, apply }) => {
    await mkdir(join(dst, 'denied'))
    await mkdir(join(dst, 'other'))
    await mkdir(join(dst, 'filled'))
    const srv = host('srv')
    const { rmdir } = srv
    srv.rmdir = async (p) => (basename(p) === 'denied' ? Promise.reject(sftpError(3, 'Permission denied')) : rmdir(p))
    const seen = await preview(local(src), remote(dst))
    await put(dst, 'filled/late.txt', 'x')
    const state = await apply(seen)
    assert.ok(state.status === 'failed' && /denied.*Permission denied/.test(state.error), JSON.stringify(state))
    assert.deepEqual((await readdir(dst)).sort(), ['denied', 'filled'], 'the other empty folder is removed')
  })
})

test('sync: a write error the server reports only on closing publishes nothing and deletes nothing', async () => {
  await withRig(async ({ src, dst, host, preview, apply, items, manager }) => {
    await put(src, 'a.txt', 'new content')
    await put(dst, 'a.txt', 'old')
    await put(dst, 'stale.txt', 'stale')
    const srv = host('srv')
    const { closeHandle, writeChunk } = srv
    let writes = 0
    srv.writeChunk = async (...args) => {
      writes++
      return writeChunk(...args)
    }
    srv.closeHandle = async (handle) => {
      await closeHandle(handle)
      if (writes === 1) throw sftpError(4, 'No space left on device')
    }
    assert.equal((await apply(await preview(local(src), remote(dst)))).status, 'deleteSkipped')
    assert.equal(items()[0].status, 'error')
    assert.equal(await text(dst, 'a.txt'), 'old')
    assert.ok(await exists(join(dst, 'stale.txt')))
    // A retry writes the bytes again instead of trusting the part file
    manager.resume(items()[0].id)
    for (let i = 0; i < 400 && items()[0].status !== 'completed'; i++) await new Promise((r) => setTimeout(r, 5))
    assert.equal(writes, 2)
    assert.equal(await text(dst, 'a.txt'), 'new content')
    assert.deepEqual((await readdir(dst)).sort(), ['a.txt', 'stale.txt'], 'the first part file is gone')
  })
})

test('sync: a file edited on the target counts as changed, except where the server keeps no times', async () => {
  await withRig(async ({ src, dst, host, storage, preview, apply }) => {
    await put(src, 'a.txt', 'aaa')
    await apply(await preview(local(src), remote(dst)))
    assert.equal((await preview(local(src), remote(dst))).counts.equal, 1)
    await put(dst, 'a.txt', 'bbb', BASE_SEC + 60)
    const again = await preview(local(src), remote(dst))
    assert.equal(again.counts.changed, 1)
    await apply(again)
    assert.equal(await text(dst, 'a.txt'), 'aaa')

    // A server that accepts the request and ignores it: every copy is newer than its source
    host('plain').setMtime = async () => undefined
    const plain = join(dst, 'plain')
    // A source written just now would match by chance and settles nothing
    await put(src, '0-fresh.txt', 'x', Math.floor(Date.now() / 1000))
    await apply(await preview(local(src), remote(plain, 'plain')))
    assert.deepEqual((await preview(local(src), remote(plain, 'plain'))).counts.equal, 2, 'not copied again and again')
    assert.deepEqual([...storage.values()], [['plain']], 'remembered across restarts')
  })
})

test('sync: planning a folder with very many files takes no quadratic time', async () => {
  await withRig(async ({ dst, manager, host, items }) => {
    const files = Array.from({ length: 60_000 }, (_, i) => `f${i}`)
    host('srv').listDir = async () => {
      throw new Error('planned')
    }
    const started = performance.now()
    manager.enqueue({
      hostId: 'srv',
      hostName: 'srv',
      direction: 'download',
      items: [{ sourcePath: '/big', targetDir: dst, isDirectory: true, name: 'big', entries: { files, dirs: [] } }]
    })
    while (items()[0].status !== 'error') await new Promise((r) => setTimeout(r, 5))
    assert.equal(items()[0].error, 'planned')
    const elapsed = performance.now() - started
    assert.ok(elapsed < 1500, `grouping took ${Math.round(elapsed)} ms`)
  })
})

test('transfers never write through a link planted under the old part-file name', async () => {
  await withRig(async ({ root, src, dst, host, manager, items }) => {
    const victim = await put(root, 'victim.txt', 'must survive')
    for (const name of ['up.txt', 'down.txt']) {
      await put(src, name, 'payload')
      await symlink(victim, join(dst, `${name}.orca-sftp.part`))
    }
    host('srv')
    for (const [name, direction] of [['up.txt', 'upload'], ['down.txt', 'download']] as const) {
      manager.enqueue({
        hostId: 'srv',
        hostName: 'srv',
        direction,
        items: [{ sourcePath: join(src, name), targetDir: dst, isDirectory: false, name }]
      })
    }
    for (let i = 0; i < 1000 && items().some((it) => it.status !== 'completed'); i++) await new Promise((r) => setTimeout(r, 5))
    assert.equal(await text(victim), 'must survive')
    assert.equal(await text(dst, 'up.txt'), 'payload')
    assert.equal(await text(dst, 'down.txt'), 'payload')
  })
})

/** Starts a download, pauses it after some bytes, lets `meanwhile` act, resumes and waits for the end. */
async function pausedDownload(
  rig: Rig,
  size: number,
  meanwhile: (source: string, part: string) => Promise<void>,
  mtimeSec = BASE_SEC
): Promise<{ target: string; source: string }> {
  const { src, dst, host, manager, items } = rig
  const source = join(src, 'big.bin')
  await writeFile(source, Buffer.alloc(size, 1))
  await utimes(source, mtimeSec, mtimeSec)
  const srv = host('srv')
  const { readChunk } = srv
  // The later chunks come only after the pause, however slow this computer is
  let pausedNow = (): void => undefined
  const pause = new Promise<void>((r) => (pausedNow = r))
  srv.readChunk = async (...args) => {
    if (args[4] >= 128 * 1024) await pause
    return readChunk(...args)
  }
  const { id } = manager.enqueue({
    hostId: 'srv',
    hostName: 'srv',
    direction: 'download',
    items: [{ sourcePath: source, targetDir: dst, isDirectory: false, name: 'big.bin' }]
  }).items[0]
  while (items()[0].bytesTransferred < 64 * 1024) await new Promise((r) => setTimeout(r, 2))
  manager.pause(id)
  pausedNow()
  await new Promise((r) => setTimeout(r, 250))
  assert.ok(items()[0].bytesTransferred > 0 && items()[0].bytesTransferred < size, 'paused half-way')
  const part = (await readdir(dst)).find((name) => name.endsWith('.part'))!
  await meanwhile(source, join(dst, part))
  srv.readChunk = readChunk
  manager.resume(id)
  for (let i = 0; i < 1000 && items()[0].status !== 'completed'; i++) await new Promise((r) => setTimeout(r, 5))
  assert.equal(items()[0].status, 'completed', items()[0].error)
  return { target: join(dst, 'big.bin'), source }
}

test('a paused transfer starts over when its source changed, instead of mixing two versions', async () => {
  await withRig(async (rig) => {
    const { target, source } = await pausedDownload(rig, 400 * 1024, async (path) => {
      await writeFile(path, Buffer.alloc(400 * 1024, 2))
    })
    assert.ok((await readFile(target)).equals(await readFile(source)))
    assert.deepEqual(await readdir(rig.dst), ['big.bin'])
  })
})

test('a paused transfer starts over when its source changed within the second it was read in', async () => {
  await withRig(async (rig) => {
    const { target, source } = await pausedDownload(rig, 400 * 1024, async (path) => {
      await writeFile(path, Buffer.alloc(400 * 1024, 2))
      await utimes(path, NOW_SEC, NOW_SEC)
    }, NOW_SEC)
    assert.ok((await readFile(target)).equals(await readFile(source)))
  })
})

test('a paused remote part file replaced by a longer file is not resumed into', async () => {
  await withRig(async ({ src, dst, host, manager, items }) => {
    const size = 400 * 1024
    await put(src, 'big.bin', 'x'.repeat(size))
    const srv = host('srv')
    const { writeChunk } = srv
    let pausedNow = (): void => undefined
    const pause = new Promise<void>((r) => (pausedNow = r))
    srv.writeChunk = async (...args) => {
      if (args[4] >= 128 * 1024) await pause
      return writeChunk(...args)
    }
    const { id } = manager.enqueue({
      hostId: 'srv',
      hostName: 'srv',
      direction: 'upload',
      items: [{ sourcePath: join(src, 'big.bin'), targetDir: dst, isDirectory: false, name: 'big.bin' }]
    }).items[0]
    while (items()[0].bytesTransferred < 64 * 1024) await new Promise((r) => setTimeout(r, 2))
    manager.pause(id)
    pausedNow()
    await new Promise((r) => setTimeout(r, 250))
    const part = (await readdir(dst)).find((name) => name.endsWith('.part'))!
    await rm(join(dst, part))
    await writeFile(join(dst, part), Buffer.alloc(450 * 1024, 9))
    srv.writeChunk = writeChunk
    manager.resume(id)
    for (let i = 0; i < 1000 && items()[0].status !== 'completed'; i++) await new Promise((r) => setTimeout(r, 5))
    assert.equal(await text(dst, 'big.bin'), 'x'.repeat(size))
  })
})

test('a part file replaced by a longer one while the pause closes it is not resumed into', async () => {
  await withRig(async ({ src, dst, host, manager, items }) => {
    const size = 400 * 1024
    await put(src, 'big.bin', 'x'.repeat(size))
    const srv = host('srv')
    const { closeHandle } = srv
    let closed = false
    srv.closeHandle = async (handle) => {
      await closeHandle(handle)
      if (closed) return
      closed = true
      manager.pause(items()[0].id)
      const part = (await readdir(dst)).find((name) => name.endsWith('.part'))!
      await rm(join(dst, part))
      await writeFile(join(dst, part), Buffer.alloc(450 * 1024, 9))
    }
    const { id } = manager.enqueue({
      hostId: 'srv',
      hostName: 'srv',
      direction: 'upload',
      items: [{ sourcePath: join(src, 'big.bin'), targetDir: dst, isDirectory: false, name: 'big.bin' }]
    }).items[0]
    for (let i = 0; i < 400 && items()[0].status !== 'paused'; i++) await new Promise((r) => setTimeout(r, 5))
    await new Promise((r) => setTimeout(r, 100))
    manager.resume(id)
    for (let i = 0; i < 1000 && items()[0].status !== 'completed'; i++) await new Promise((r) => setTimeout(r, 5))
    assert.equal(await text(dst, 'big.bin'), 'x'.repeat(size))
  })
})

test('a paused download does not resume into something that took the place of its part file', async () => {
  await withRig(async (rig) => {
    const victim = join(rig.root, 'victim.bin')
    await writeFile(victim, Buffer.alloc(400 * 1024, 9))
    const { target, source } = await pausedDownload(rig, 400 * 1024, async (_, part) => {
      await rm(part)
      await symlink(victim, part)
    })
    assert.ok((await readFile(victim)).equals(Buffer.alloc(400 * 1024, 9)), 'the file behind the link is untouched')
    assert.ok((await readFile(target)).equals(await readFile(source)))
  })
  await withRig(async (rig) => {
    const { target, source } = await pausedDownload(rig, 400 * 1024, async (_, part) => {
      // Another regular file, long enough to resume into
      await writeFile(`${part}.new`, Buffer.alloc(400 * 1024, 9))
      await rename(`${part}.new`, part)
    })
    assert.ok((await readFile(target)).equals(await readFile(source)))
  })
})

// ---- Moves through symlinked parent folders ----

async function move(rig: Rig, sourcePath: string, targetDir: string, isDirectory = false): Promise<TransferItem> {
  const { manager, items } = rig
  const { items: queued } = manager.enqueue({
    hostId: 'srv',
    hostName: 'srv',
    direction: 'upload',
    items: [{ sourcePath, targetDir, isDirectory, name: basename(sourcePath), move: true }]
  })
  const { id } = queued.find((i) => i.sourcePath === sourcePath)!
  const item = () => items().find((i) => i.id === id)!
  for (let i = 0; i < 1000 && !['completed', 'error'].includes(item().status); i++) await new Promise((r) => setTimeout(r, 5))
  return item()
}

test('move works through stable symlinked parent folders on both sides', async () => {
  await withRig(async (rig) => {
    const { root, src, dst } = rig
    await put(src, 'a.txt', 'a')
    await put(src, 'folder/b.txt', 'b')
    await symlink(src, join(root, 'src-link'))
    await symlink(dst, join(root, 'dst-link'))
    assert.equal((await move(rig, join(root, 'src-link', 'a.txt'), join(root, 'dst-link'))).status, 'completed')
    assert.equal((await move(rig, join(root, 'src-link', 'folder'), join(root, 'dst-link'), true)).status, 'completed')
    assert.deepEqual(await readdir(src), [])
    assert.equal(await text(dst, 'a.txt'), 'a')
    assert.equal(await text(dst, 'folder', 'b.txt'), 'b')
    assert.equal((await lstat(join(dst, 'a.txt'))).mtimeMs, BASE_SEC * 1000)

    // A link selected as the entry itself is still refused
    const victim = await put(root, 'victim.txt', 'x')
    await symlink(victim, join(src, 'link.txt'))
    assert.equal((await move(rig, join(root, 'src-link', 'link.txt'), dst)).status, 'error')
    assert.ok(await exists(join(src, 'link.txt')))
  })
})

for (const side of ['source', 'target'] as const) {
  test(`move keeps the source when the symlinked ${side} parent leads elsewhere before the cleanup`, async () => {
    await withRig(async (rig) => {
      const { root, src, dst, host } = rig
      await put(src, 'a.txt', 'a')
      await put(root, 'elsewhere/a.txt', 'a')
      const links = { source: join(root, 'src-link'), target: join(root, 'dst-link') }
      await symlink(src, links.source)
      await symlink(dst, links.target)
      const srv = host('srv')
      const { renameNoOverwrite } = srv
      srv.renameNoOverwrite = async (a, b) => {
        await renameNoOverwrite(a, b)
        await rm(links[side])
        await symlink(join(root, 'elsewhere'), links[side])
      }
      assert.equal((await move(rig, join(links.source, 'a.txt'), links.target)).status, 'error')
      assert.equal(await text(src, 'a.txt'), 'a', 'the source is kept')
      assert.equal(await text(root, 'elsewhere', 'a.txt'), 'a', 'so is what the link leads to now')
    })
  })
}

// ---- Findings of the review before 1.1.2 ----

test('a server that never answers the request for the file time holds up no transfer', async () => {
  await withRig(async ({ src, dst, host, manager, items }) => {
    await put(src, 'a.txt', 'payload')
    host('srv').setMtime = () => new Promise(() => undefined)
    manager.enqueue({
      hostId: 'srv',
      hostName: 'srv',
      direction: 'upload',
      items: [{ sourcePath: join(src, 'a.txt'), targetDir: dst, isDirectory: false, name: 'a.txt' }]
    })
    for (let i = 0; i < 800 && items()[0].status !== 'completed'; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(items()[0].status, 'completed')
    assert.equal(await text(dst, 'a.txt'), 'payload')

    // It is not asked again on this connection
    let asked = 0
    host('srv').setMtime = () => new Promise(() => void asked++)
    await put(src, 'b.txt', 'second')
    manager.enqueue({
      hostId: 'srv',
      hostName: 'srv',
      direction: 'upload',
      items: [{ sourcePath: join(src, 'b.txt'), targetDir: dst, isDirectory: false, name: 'b.txt' }]
    })
    const done = () => items().every((i) => i.status === 'completed')
    for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 10))
    assert.ok(done())
    assert.equal(asked, 0)
  })
})

test('sync: a pause while the server confirms the final rename does not make the sync refuse its own file', async () => {
  await withRig(async ({ src, dst, host, manager, preview, apply, items }) => {
    await put(src, 'a.txt', 'new content')
    await put(dst, 'a.txt', 'old')
    await put(dst, 'extra.txt', 'x')
    const srv = host('srv')
    const { renameOverwrite } = srv
    srv.renameOverwrite = async (from, to) => {
      await renameOverwrite(from, to)
      manager.pause(items()[0].id)
      setTimeout(() => manager.resume(items()[0].id), 50)
    }
    const state = await apply(await preview(local(src), remote(dst)))
    assert.equal(items()[0].status, 'completed', items()[0].error)
    assert.equal(state.status, 'done')
    assert.equal(await exists(join(dst, 'extra.txt')), false, 'the pending deletion ran')
  })
})

test('sync: a source file replaced, or a target file deleted, after the preview is left alone and reported', async () => {
  for (const inFolder of [false, true]) {
    await withRig(async ({ src, dst, preview, apply, items }) => {
      const name = inFolder ? 'new/a.txt' : 'a.txt'
      await put(src, name, 'compared')
      const seen = await preview(local(src), remote(dst))
      await put(src, name, 'something else', BASE_SEC + 60)
      await apply(seen)
      assert.equal(items()[0].status, 'error')
      assert.equal(await exists(join(dst, ...name.split('/'))), false)
    })
  }
  await withRig(async ({ src, dst, preview, apply, items }) => {
    await put(src, 'a.txt', 'new content')
    await put(dst, 'a.txt', 'old')
    const seen = await preview(local(src), remote(dst))
    await rm(join(dst, 'a.txt'))
    await apply(seen)
    assert.equal(items()[0].status, 'error')
    assert.deepEqual(await readdir(dst), [])
  })
})

test('sync: the target folder itself replaced by a link is noticed below it too, where REALPATH only normalises', async () => {
  await withRig(async ({ root, src, dst, host, preview, apply }) => {
    await put(src, 'sub/a.txt', 'new content')
    await put(dst, 'sub/a.txt', 'old')
    host('srv').realpath = async (p) => p
    const seen = await preview(local(src), remote(dst))
    const outside = join(root, 'outside')
    await rename(dst, outside)
    await symlink(outside, dst)
    await apply(seen)
    assert.equal(await text(outside, 'sub', 'a.txt'), 'old')
  })
})

test('sharesFolder finds a folder mounted a second time under an unrelated path', async () => {
  await withRig(async ({ root, host }) => {
    const real = join(root, 'real')
    await put(real, 'site/index', 'x')
    await mkdir(join(real, 'site', 'deep'))
    await mkdir(join(root, 'unrelated'))
    // `/alias` is a bind mount of the folder `real`
    const mounted = (mount: string) => {
      const map = (p: string) => (p === '/alias' || p.startsWith('/alias/') ? mount + p.slice(6) : p)
      const fs = endpointFs(host('srv'))
      return {
        ...fs,
        lstat: (p: string) => fs.lstat(map(p)),
        createEmpty: (p: string) => fs.createEmpty(map(p)),
        unlink: (p: string) => fs.unlink(map(p))
      }
    }
    const source = { fs: endpointFs(host('srv')), root: join(real, 'site') }
    assert.equal(await sharesFolder(source, { fs: mounted(real), root: '/alias' }), true, 'the target holds the source')
    assert.equal(await sharesFolder(source, { fs: mounted(source.root), root: '/alias' }), true, 'the same folder')
    const deep = join(source.root, 'deep')
    assert.equal(
      await sharesFolder({ ...source, folders: [deep] }, { fs: mounted(deep), root: '/alias' }),
      true,
      'the target lies inside the source'
    )
    assert.equal(await sharesFolder(source, { fs: mounted(join(root, 'unrelated')), root: '/alias' }), false)
    assert.deepEqual((await readdir(real)).concat(await readdir(source.root)).sort(), ['deep', 'index', 'site'], 'no marker left')
  })
})

test('sync: a source that lies inside the target through a second mount is refused, not deleted', async () => {
  await withRig(async ({ dst, host, preview, apply }) => {
    await put(dst, 'site/index', 'precious')
    await put(dst, 'site/skipped.log', 'x')
    await put(dst, 'site/deep/x', 'x')
    // `/alias` is a bind mount of the folder `site` in the target
    const site = join(dst, 'site')
    const alias = host('alias')
    const there = (p: string) => (p === '/alias' || p.startsWith('/alias/') ? site + p.slice(6) : p)
    const back = (p: string) => (p === site || p.startsWith(`${site}/`) ? `/alias${p.slice(site.length)}` : p)
    const { realpath, listDir, lstat: look, stat } = alias
    alias.realpath = async (p) => back(await realpath(there(p)))
    alias.lstat = (p) => look(there(p))
    alias.stat = (p) => stat(there(p))
    alias.listDir = async (p) => {
      const { path, entries } = await listDir(there(p))
      return { path: back(path), entries: entries.map((e) => ({ ...e, path: back(e.path) })) }
    }
    const seen = await preview(remote('/alias', 'alias'), remote(dst), ['*.log'])
    await assert.rejects(() => apply(seen), /inside each other/)
    assert.equal(await text(site, 'index'), 'precious')
    assert.deepEqual((await readdir(site)).sort(), ['deep', 'index', 'skipped.log'], 'no marker left')
  })
})

test('sync: folders the server hides, or that take no marker file, do not stop a sync of unrelated folders', async () => {
  await withRig(async ({ root, src, dst, host, preview, apply }) => {
    await put(src, 'a.txt', 'a')
    await put(src, 'sub/b.txt', 'b')
    await put(dst, 'sub/keep.txt', 'k')
    const denied = () => Promise.reject(sftpError(3, 'Permission denied'))
    const [from, to] = [host('from'), host('to')]
    const { lstat: look } = from
    from.lstat = (p) => (p === root ? denied() : look(p))
    const { openHandle } = to
    to.openHandle = (p, flags) => (basename(p).startsWith('.sftpc-') ? denied() : openHandle(p, flags))
    // Both look alike: changed in the same second, of the same size
    await utimes(src, BASE_SEC, BASE_SEC)
    await utimes(dst, BASE_SEC, BASE_SEC)
    await apply(await preview(remote(src, 'from'), remote(dst, 'to')))
    assert.equal(await text(dst, 'a.txt'), 'a')

    // Where the listings are the same as well, nothing tells that they are two folders
    const twin = join(root, 'twin')
    await put(twin, 'a.txt', 'other')
    await put(twin, 'sub/b.txt', 'other')
    await utimes(twin, BASE_SEC, BASE_SEC)
    await utimes(src, BASE_SEC, BASE_SEC)
    const same = await preview(remote(src, 'from'), remote(twin, 'to'))
    await assert.rejects(() => apply(same))
    assert.equal(await text(twin, 'a.txt'), 'other')
  })
})

test('sync: a source file that changes between the last look and its opening is not copied', async () => {
  await withRig(async ({ src, dst, host, preview, apply, items }) => {
    await put(src, 'a.txt', 'as compared')
    await put(dst, 'a.txt', 'old')
    const srv = host('srv')
    const seen = await preview(remote(src), local(dst))
    const { lstat: look } = srv
    srv.lstat = async (p) => {
      const st = await look(p)
      if (basename(p) === 'a.txt') await writeFile(p, 'something else, longer')
      return st
    }
    await apply(seen)
    assert.equal(items()[0].status, 'error')
    assert.equal(await text(dst, 'a.txt'), 'old')
  })
})

test('an entry name from a server that Windows would read as a path is refused there', () => {
  const windows = { side: 'local' as const, join: win32.join, dirname: win32.dirname, basename: win32.basename }
  for (const name of ['..\\..\\note.txt', 'a\\b', 'C:x', 'file:stream', '..']) {
    assert.equal(isEntryNameAt(windows, 'C:\\work\\site', name), false, name)
  }
  assert.equal(isEntryNameAt(windows, 'C:\\work\\site', 'note.txt'), true)
  const posixFs = endpointFs(folderTransport('srv'))
  for (const name of ['a\\b', 'file:stream', ' x ']) assert.equal(isEntryNameAt(posixFs, '/srv/', name), true, name)
})

test('a copy replaces a file that appeared after the conflict check only when overwriting was approved', async () => {
  await withRig(async ({ src, dst, manager, items }) => {
    await put(src, 'a.txt', 'mine')
    const copy = async (direction: 'upload' | 'download', allowOverwrite?: boolean) => {
      await put(dst, 'a.txt', 'appeared')
      const { items: queued } = manager.enqueue({
        hostId: 'srv',
        hostName: 'srv',
        direction,
        items: [{ sourcePath: join(src, 'a.txt'), targetDir: dst, isDirectory: false, name: 'a.txt', allowOverwrite }]
      })
      const id = queued.map((i) => i.id).find((i) => !done.has(i))!
      done.add(id)
      const item = () => items().find((i) => i.id === id)!
      for (let i = 0; i < 1000 && !['completed', 'error'].includes(item().status); i++) await new Promise((r) => setTimeout(r, 5))
      return [item().status, await text(dst, 'a.txt')]
    }
    const done = new Set<string>()
    for (const direction of ['upload', 'download'] as const) {
      assert.deepEqual(await copy(direction), ['error', 'appeared'])
      assert.deepEqual(await copy(direction, true), ['completed', 'mine'])
    }
  })
})
