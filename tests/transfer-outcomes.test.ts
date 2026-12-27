import './helpers/isolated-home.ts'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, test } from 'orca/testing'
import '../src/protocol.ts'
import type { SyncJobState } from '../src/shared/sync-types.ts'
import type { HostProfile, TransferSnapshot } from '../src/shared/types.ts'
import { registerFolderSync, shutdownFolderSync } from '../src/worker/folder-sync.ts'
import { TransferManager, TransferOutcomeTracker } from '../src/worker/transfer-manager.ts'
import { folderTransport } from './helpers/folder-transport.ts'

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise((r) => setTimeout(r, 5))
  }
}

async function put(root: string, rel: string, content: string): Promise<void> {
  const p = join(root, ...rel.split('/'))
  await mkdir(dirname(p), { recursive: true })
  await writeFile(p, content)
}

test('clearCompleted removes completed transfers and keeps cancelled ones, which can still be restarted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-clear-'))
  try {
    const src = join(root, 'server')
    const dst = join(root, 'local')
    await put(src, 'done.txt', 'done')
    await put(src, 'stopped.txt', 'stopped')
    await mkdir(dst, { recursive: true })
    const transport = folderTransport('h1')
    const manager = new TransferManager({ getTransport: async () => transport, onSnapshot: () => {} }, 1)
    const enqueue = (name: string) =>
      manager.enqueue({
        hostId: 'h1',
        hostName: 'h1',
        direction: 'download',
        items: [{ sourcePath: join(src, name), targetDir: dst, isDirectory: false, name }]
      })
    // One slot: `stopped.txt` waits behind `done.txt` and is cancelled while queued.
    enqueue('done.txt')
    const stoppedId = enqueue('stopped.txt').items.find((i) => i.name === 'stopped.txt')!.id
    manager.cancel(stoppedId)
    await waitFor(() => manager.getSnapshot().items.some((i) => i.name === 'done.txt' && i.status === 'completed'))

    const cleared = manager.clearCompleted()
    assert.deepEqual(
      cleared.items.map((i) => `${i.name}:${i.status}`),
      ['stopped.txt:cancelled'],
      'only the completed transfer is gone'
    )
    assert.equal(cleared.completedCount, 0)

    manager.resume(stoppedId)
    await waitFor(() => manager.getSnapshot().items.some((i) => i.id === stoppedId && i.status === 'completed'))
    assert.equal(await readFile(join(dst, 'stopped.txt'), 'utf8'), 'stopped')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an outcome tracker keeps a completed outcome after the queue was cleared, and reports failures', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-outcome-'))
  try {
    const src = join(root, 'server')
    const dst = join(root, 'local')
    await put(src, 'a.txt', 'A')
    await mkdir(dst, { recursive: true })
    const transport = folderTransport('h1')
    let manager!: TransferManager
    // Clears the list the moment a transfer completes, as a user clicking "Clear" would.
    manager = new TransferManager(
      {
        getTransport: async () => transport,
        onSnapshot: (snap: TransferSnapshot) => {
          if (snap.completedCount > 0) manager.clearCompleted()
        }
      },
      2
    )
    const ok = manager.enqueueTracked({
      hostId: 'h1',
      hostName: 'h1',
      direction: 'download',
      items: [{ sourcePath: join(src, 'a.txt'), targetDir: dst, isDirectory: false, name: 'a.txt' }]
    })
    assert.equal(ok.ids.length, 1)
    assert.equal(await ok.outcomes.waitAllCompleted(), 'completed')
    assert.equal(manager.getSnapshot().items.length, 0, 'the completed item was cleared from the list')
    assert.equal(ok.outcomes.outcomeOf(ok.ids[0]), 'completed')

    const failing = manager.enqueueTracked({
      hostId: 'h1',
      hostName: 'h1',
      direction: 'download',
      items: [
        { sourcePath: join(src, 'missing.txt'), targetDir: dst, isDirectory: false, name: 'missing.txt' },
        { sourcePath: join(src, 'a.txt'), targetDir: dst, isDirectory: false, name: 'b.txt' }
      ]
    })
    assert.equal(await failing.outcomes.waitAllCompleted(), 'failed')
    assert.equal(failing.outcomes.outcomeOf(failing.ids[0]), 'error')
    // The other file of that enqueue still finishes, and its outcome is kept too.
    await waitFor(() => failing.outcomes.outcomeOf(failing.ids[1]) === 'completed')

    // Removing a transfer before it ends is a failure too; an abort ends the wait.
    const removed = manager.enqueueTracked({
      hostId: 'h1',
      hostName: 'h1',
      direction: 'download',
      items: [{ sourcePath: join(src, 'a.txt'), targetDir: dst, isDirectory: false, name: 'c.txt' }]
    })
    manager.pause(removed.ids[0])
    const aborter = new AbortController()
    const aborted = removed.outcomes.waitAllCompleted(aborter.signal)
    aborter.abort()
    assert.equal(await aborted, 'aborted')
    manager.remove(removed.ids[0])
    assert.equal(await removed.outcomes.waitAllCompleted(), 'failed')
    assert.equal(removed.outcomes.outcomeOf(removed.ids[0]), 'removed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function waitJob(status: (jobId: string) => Promise<SyncJobState>, jobId: string): Promise<SyncJobState> {
  const start = Date.now()
  for (;;) {
    const state = await status(jobId)
    if (state.status !== 'running') return state
    if (Date.now() - start > 10_000) throw new Error(`sync job still running: ${JSON.stringify(state)}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

test('folder sync still deletes target-only entries when completed transfers are cleared before it checks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-sync-cleared-'))
  try {
    const src = join(root, 'server')
    const dst = join(root, 'local')
    await put(src, 'new.txt', 'from the server')
    await put(src, 'dir/inner.txt', 'inner')
    await put(dst, 'target-only.txt', 'goes')

    const transport = folderTransport('srv')
    let manager!: TransferManager
    let clears = 0
    // The queue is cleared in the same tick a transfer completes: before any poll of the queue list
    // could ever have seen the completed item.
    manager = new TransferManager(
      {
        getTransport: async () => transport,
        onSnapshot: (snap) => {
          if (snap.completedCount > 0) {
            clears++
            manager.clearCompleted()
          }
        }
      },
      2
    )
    const handlers = new Map<string, (input: unknown) => Promise<unknown>>()
    registerFolderSync({
      handle: ((name: string, fn: (input: unknown) => Promise<unknown>) => handlers.set(name, fn)) as never,
      storage: { get: async () => undefined, set: async () => undefined },
      transferManager: manager,
      resolveTransport: async () => transport,
      getHostProfile: async (id) => ({ id, name: id, kind: 'manual', sourceLabel: '', authMethod: 'agent' }) as HostProfile
    })
    const call = <T>(name: string, input: unknown) => handlers.get(name)!(input) as Promise<T>
    const status = (jobId: string) => call<SyncJobState>('sync.status', { jobId })
    try {
      const { jobId: previewJob } = await call<{ jobId: string }>('sync.preview', {
        source: { side: 'remote', hostId: 'srv', path: src },
        target: { side: 'local', path: dst },
        excludes: []
      })
      const preview = await waitJob(status, previewJob)
      if (preview.status !== 'done' || !preview.preview) throw new Error(`preview: ${JSON.stringify(preview)}`)
      assert.deepEqual(preview.preview.counts, { new: 2, changed: 0, targetOnly: 1, equal: 0, skipped: 0 })

      const applied = await call<{ jobId: string; enqueued: number; deleting: number }>('sync.apply', {
        previewId: preview.preview.previewId,
        backupBeforeOverwrite: false,
        deleteTargetOnly: true
      })
      assert.equal(applied.enqueued, 2)
      assert.equal(applied.deleting, 1)
      assert.deepEqual(await waitJob(status, applied.jobId), { status: 'done', deleted: 1 })
      assert.ok(clears >= 2, 'both transfers were cleared from the list as they completed')
      assert.deepEqual((await readdir(dst)).sort(), ['dir', 'new.txt'])
      assert.equal(await readFile(join(dst, 'dir', 'inner.txt'), 'utf8'), 'inner')
    } finally {
      shutdownFolderSync()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// Every outcome used to search all ids and all outcomes so far: minutes of CPU time for a batch like this.
test('the outcome tracker handles a large batch without slowing down with its size', async () => {
  const ids = Array.from({ length: 100_000 }, (_, i) => `tx-${i}`)
  const tracker = new TransferOutcomeTracker(ids, () => undefined)
  const wait = tracker.waitAllCompleted()
  const started = performance.now()
  for (const id of ids) tracker.record(id, 'completed')
  const elapsed = performance.now() - started
  assert.equal(await wait, 'completed')
  assert.ok(elapsed < 2000, `recording ${ids.length} outcomes took ${Math.round(elapsed)} ms`)
})
