import './helpers/isolated-home.ts'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, test } from 'orca/testing'
import '../src/protocol.ts'
import type { SyncJobState, SyncPreview } from '../src/shared/sync-types.ts'
import {
  buildSyncPlan,
  createExcludeMatcher,
  isStrictlyInside,
  localLister,
  walkTree,
  type WalkContext
} from '../src/worker/folder-sync.ts'
import { newWorker, type Worker, withRemote } from './helpers/worker.ts'

/** A whole second, so local (ms) and SFTP (s) modification times compare exactly. */
const BASE_SEC = Math.floor(Date.now() / 1000) - 3600

async function put(root: string, rel: string, content: string, mtimeSec = BASE_SEC): Promise<string> {
  const p = join(root, ...rel.split('/'))
  await mkdir(dirname(p), { recursive: true })
  await writeFile(p, content)
  await utimes(p, mtimeSec, mtimeSec)
  return p
}

function ctx(): WalkContext {
  return { scanned: 0, maxEntries: 100_000, concurrency: 4 }
}

async function planFor(src: string, dst: string, excludes: string[]) {
  const lister = localLister()
  const isExcluded = createExcludeMatcher(excludes)
  const s = await walkTree(lister, src, isExcluded, ctx())
  const d = await walkTree(lister, dst, isExcluded, ctx(), true)
  return buildSyncPlan(
    { root: s!.root, path: s!.path, join: lister.join },
    { root: d?.root ?? null, path: d?.path ?? dst, join: lister.join }
  )
}

async function waitJob(worker: Worker, jobId: string, timeoutMs = 20_000): Promise<SyncJobState> {
  const start = Date.now()
  for (;;) {
    const state = await worker.request('sync.status', { jobId })
    if (state.status !== 'running') return state
    if (Date.now() - start > timeoutMs) throw new Error(`sync job still running: ${JSON.stringify(state)}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

async function previewOf(worker: Worker, input: import('orca').PluginRequestInput<'sync.preview'>): Promise<SyncPreview> {
  const { jobId } = await worker.request('sync.preview', input)
  const state = await waitJob(worker, jobId)
  if (state.status !== 'done' || !state.preview) throw new Error(`preview ended as ${JSON.stringify(state)}`)
  return state.preview
}

test('compare: new, changed, equal, only on target, excludes, mtime tolerance and symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-sync-compare-'))
  try {
    const src = join(root, 'src')
    const dst = join(root, 'dst')
    await put(src, 'same.txt', 'same')
    await put(dst, 'same.txt', 'same')
    await put(src, 'size.txt', 'longer content')
    await put(dst, 'size.txt', 'short')
    // Same size, source newer by 5 s: changed
    await put(src, 'newer.txt', 'abc', BASE_SEC + 5)
    await put(dst, 'newer.txt', 'xyz', BASE_SEC)
    // Same size, source newer by 1 s: within the tolerance, equal
    await put(src, 'tolerance.txt', 'abc', BASE_SEC + 1)
    await put(dst, 'tolerance.txt', 'xyz', BASE_SEC)
    // Same size, target newer (a copy made by the queue): equal
    await put(src, 'copied.txt', 'abc', BASE_SEC)
    await put(dst, 'copied.txt', 'abc', BASE_SEC + 600)
    // A new folder without excluded entries is one queue entry
    await put(src, 'fresh/a.txt', 'a')
    await put(src, 'fresh/deep/b.txt', 'bb')
    // A new folder with an excluded entry below: its files are queued one by one
    await put(src, 'mixed/keep.txt', 'k')
    await put(src, 'mixed/.DS_Store', 'x')
    await put(src, 'node_modules/pkg/index.js', 'module')
    await put(src, 'logs/today.log', 'log')
    await put(src, 'assets/tmp/cache.bin', 'cache')
    await put(src, 'assets/app.css', 'css')
    await put(dst, 'assets/app.css', 'css')
    await symlink(join(src, 'same.txt'), join(src, 'link.txt'))
    // Only on the target
    await put(dst, 'old.html', 'old')
    await put(dst, 'olddir/z.txt', 'z')
    await put(dst, 'keepdir/.git/HEAD', 'ref')
    await put(dst, 'keepdir/stale.txt', 'stale')

    const plan = await planFor(src, dst, ['.git', 'node_modules', '.DS_Store', '*.log', 'assets/tmp'])

    assert.deepEqual(plan.counts, { new: 3, changed: 2, targetOnly: 3, equal: 4, skipped: 1 })
    const byKind = (kind: string) =>
      plan.changes
        .filter((c) => c.kind === kind)
        .map((c) => c.relPath)
        .sort()
    assert.deepEqual(byKind('changed'), ['newer.txt', 'size.txt'])
    assert.deepEqual(byKind('new'), ['fresh/a.txt', 'fresh/deep/b.txt', 'mixed/keep.txt'])
    assert.deepEqual(byKind('targetOnly'), ['keepdir/stale.txt', 'old.html', 'olddir/z.txt'])
    assert.equal(plan.transferFiles, 5)
    assert.equal(plan.transferBytes, 'longer content'.length + 3 + 1 + 2 + 1)

    const transfers = plan.transfers
      .map((i) => `${i.isDirectory ? 'dir' : 'file'} ${i.sourcePath} -> ${join(i.targetDir, i.name)}`)
      .sort()
    assert.deepEqual(transfers, [
      `dir ${join(src, 'fresh')} -> ${join(dst, 'fresh')}`,
      `file ${join(src, 'mixed', 'keep.txt')} -> ${join(dst, 'mixed', 'keep.txt')}`,
      `file ${join(src, 'newer.txt')} -> ${join(dst, 'newer.txt')}`,
      `file ${join(src, 'size.txt')} -> ${join(dst, 'size.txt')}`
    ])
    // A target-only folder with an excluded entry below is never deleted as a whole
    assert.deepEqual(plan.deletes.sort(), [join(dst, 'keepdir', 'stale.txt'), join(dst, 'old.html'), join(dst, 'olddir')])

    // A missing target folder is an empty one
    const toMissing = await planFor(src, join(root, 'missing'), ['.git', 'node_modules', '.DS_Store'])
    assert.equal(toMissing.counts.targetOnly, 0)
    assert.equal(toMissing.counts.equal, 0)
    assert.ok(toMissing.counts.new >= 9, `expected every source file as new: ${JSON.stringify(toMissing.counts)}`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('excludes are glob-style names, or paths when they contain a slash; deletes stay inside the target', () => {
  const ex = createExcludeMatcher(['*.log', 'build?', 'docs/private', '/dist/'])
  assert.equal(ex('error.log', 'var/error.log'), true)
  assert.equal(ex('build1', 'build1'), true)
  assert.equal(ex('build12', 'build12'), false)
  assert.equal(ex('private', 'docs/private'), true)
  assert.equal(ex('private', 'other/private'), false)
  assert.equal(ex('dist', 'dist'), true)
  assert.equal(ex('dist', 'app/dist'), false)

  assert.equal(isStrictlyInside('remote', '/srv/www', '/srv/www/a.txt'), true)
  assert.equal(isStrictlyInside('remote', '/srv/www', '/srv/www'), false)
  assert.equal(isStrictlyInside('remote', '/srv/www', '/srv/www2/a.txt'), false)
  assert.equal(isStrictlyInside('remote', '/srv/www', '/srv/www/../etc/passwd'), false)
  assert.equal(isStrictlyInside('local', '/home/u/site', '/home/u/site/x'), true)
  assert.equal(isStrictlyInside('local', '/home/u/site', '/home/u/site/../other'), false)
})

test('sync: preview over SFTP, apply enqueues the transfers, deletes only with the option and only inside the target', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-sync-apply-'))
  try {
    const src = join(root, 'server') // served over SFTP: the download source
    const dst = join(root, 'local', 'site') // local target
    const outside = join(root, 'outside')
    await put(src, 'same.txt', 'same')
    await put(dst, 'same.txt', 'same')
    await put(src, 'changed.txt', 'new content')
    await put(dst, 'changed.txt', 'old')
    await put(src, 'newdir/a.txt', 'A')
    await put(src, 'newdir/b.txt', 'BB')
    await put(src, 'node_modules/x.js', 'excluded')
    await put(dst, 'gone.txt', 'only on target')
    await put(dst, '.git/HEAD', 'excluded on target')
    await put(outside, 'precious.txt', 'must survive')
    await symlink(outside, join(dst, 'linkout'))
    await put(join(root, 'local'), 'sibling.txt', 'next to the target')

    await withRemote(false, root, async (worker, remote) => {
      const preview = await previewOf(worker, {
        source: { side: 'remote', hostId: remote.hostId, path: src },
        target: { side: 'local', path: dst },
        excludes: ['.git', 'node_modules', '.DS_Store']
      })
      assert.deepEqual(preview.counts, { new: 2, changed: 1, targetOnly: 1, equal: 1, skipped: 1 })
      assert.equal(preview.transferFiles, 3)
      assert.equal(preview.transferBytes, 'new content'.length + 1 + 2)

      // Without the delete option nothing is deleted
      const kept = await worker.request('sync.apply', {
        previewId: preview.previewId,
        backupBeforeOverwrite: false,
        deleteTargetOnly: false
      })
      assert.equal(kept.enqueued, 2)
      assert.equal(kept.deleting, 0)
      const mine = kept.snapshot.items
        .filter((i) => i.direction === 'download')
        .map((i) => `${i.isDirectory ? 'dir' : 'file'} ${i.sourcePath} -> ${i.targetPath}`)
        .sort()
      assert.deepEqual(mine, [
        `dir ${join(src, 'newdir')} -> ${join(dst, 'newdir')}`,
        `file ${join(src, 'changed.txt')} -> ${join(dst, 'changed.txt')}`
      ])
      assert.deepEqual(await waitJob(worker, kept.jobId), { status: 'done', deleted: 0 })
      await waitForQueue(worker)
      assert.equal(await readFile(join(dst, 'changed.txt'), 'utf8'), 'new content')
      assert.equal(await readFile(join(dst, 'newdir', 'b.txt'), 'utf8'), 'BB')
      assert.equal(await readFile(join(dst, 'gone.txt'), 'utf8'), 'only on target')

      // A preview is applied once
      await assert.rejects(
        worker.request('sync.apply', { previewId: preview.previewId, backupBeforeOverwrite: false, deleteTargetOnly: true }),
        /expired/
      )

      // With the option: target-only entries go after the transfers, with a .bak of replaced files
      await put(src, 'changed.txt', 'third version', BASE_SEC + 100)
      const second = await previewOf(worker, {
        source: { side: 'remote', hostId: remote.hostId, path: src },
        target: { side: 'local', path: dst },
        excludes: ['.git', 'node_modules', '.DS_Store']
      })
      assert.deepEqual(second.counts, { new: 0, changed: 1, targetOnly: 1, equal: 3, skipped: 1 })
      const applied = await worker.request('sync.apply', {
        previewId: second.previewId,
        backupBeforeOverwrite: true,
        deleteTargetOnly: true
      })
      assert.equal(applied.deleting, 1)
      assert.deepEqual(await waitJob(worker, applied.jobId), { status: 'done', deleted: 1 })
      assert.equal(await readFile(join(dst, 'changed.txt'), 'utf8'), 'third version')
      const names = await readdir(dst)
      assert.ok(
        names.some((n) => n.startsWith('changed.txt') && n.includes('.bak')),
        `expected a .bak of changed.txt: ${names.join(', ')}`
      )
      assert.ok(!names.includes('gone.txt'), 'the target-only file is deleted')
      // Excluded entries, symlinks (and what they point to) and everything outside the target stay
      assert.equal(await readFile(join(dst, '.git', 'HEAD'), 'utf8'), 'excluded on target')
      assert.ok(names.includes('linkout'))
      assert.equal(await readFile(join(outside, 'precious.txt'), 'utf8'), 'must survive')
      assert.equal(await readFile(join(root, 'local', 'sibling.txt'), 'utf8'), 'next to the target')
      assert.equal(await readFile(join(src, 'changed.txt'), 'utf8'), 'third version')
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sync: nothing is deleted when a transfer of the sync fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-sync-fail-'))
  try {
    const src = join(root, 'local')
    const dst = join(root, 'server') // the test server refuses every write
    await put(src, 'upload.txt', 'cannot be written')
    await put(dst, 'target-only.txt', 'stays')
    await withRemote(false, root, async (worker, remote) => {
      const preview = await previewOf(worker, {
        source: { side: 'local', path: src },
        target: { side: 'remote', hostId: remote.hostId, path: dst },
        excludes: []
      })
      assert.deepEqual(preview.counts, { new: 1, changed: 0, targetOnly: 1, equal: 0, skipped: 0 })
      const applied = await worker.request('sync.apply', {
        previewId: preview.previewId,
        backupBeforeOverwrite: true,
        deleteTargetOnly: true
      })
      assert.equal(applied.enqueued, 1)
      const state = await waitJob(worker, applied.jobId)
      assert.equal(state.status, 'deleteSkipped')
      assert.equal(await readFile(join(dst, 'target-only.txt'), 'utf8'), 'stays')
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sync: the preview of a large tree answers at once, reports progress and can be cancelled', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-sync-large-'))
  try {
    const src = join(root, 'src')
    const dirs = 60
    const perDir = 60
    for (let d = 0; d < dirs; d++) {
      const dir = join(src, `d${d}`)
      await mkdir(dir, { recursive: true })
      await Promise.all(Array.from({ length: perDir }, (_, f) => writeFile(join(dir, `f${f}.txt`), 'x')))
    }
    await withRemote(false, root, async (worker, remote) => {
      const input = {
        source: { side: 'local' as const, path: src },
        target: { side: 'remote' as const, hostId: remote.hostId, path: join(root, 'missing-target') },
        excludes: []
      }
      const started = await worker.request('sync.preview', input)
      assert.deepEqual(Object.keys(started), ['jobId'], 'the preview request answers with a job, not the result')
      const first = await worker.request('sync.status', { jobId: started.jobId })
      assert.equal(first.status, 'running', 'the comparison is still running when the request has answered')
      assert.deepEqual(await worker.request('sync.cancel', { jobId: started.jobId }), { found: true })
      assert.equal((await waitJob(worker, started.jobId)).status, 'cancelled')

      // Run to the end, watching the progress
      const { jobId } = await worker.request('sync.preview', input)
      let sawProgress = false
      let state: SyncJobState
      for (;;) {
        state = await worker.request('sync.status', { jobId })
        if (state.status !== 'running') break
        if (state.scanned > 0) sawProgress = true
        await new Promise((r) => setTimeout(r, 5))
      }
      assert.equal(state.status, 'done')
      if (state.status === 'done') {
        assert.equal(state.preview!.counts.new, dirs * perDir)
        assert.equal(state.preview!.transferFiles, dirs * perDir)
        assert.ok(state.preview!.changes.length <= 500, 'the change list sent to the panel is capped')
        assert.equal(state.preview!.totalChanges, dirs * perDir)
      }
      assert.ok(sawProgress, 'progress was reported while comparing')
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sync pairs: save, list, update and delete round-trip in the plugin storage', async () => {
  const worker = await newWorker()
  try {
    assert.deepEqual(await worker.request('sync.pairs.list'), { pairs: [] })
    const saved = await worker.request('sync.pairs.save', {
      pair: { localPath: '/home/u/site/dist', remoteHostId: 'manual:abc', remotePath: '/srv/www/site', direction: 'upload', label: 'Site' }
    })
    assert.deepEqual(Object.keys(saved.pair).sort(), ['direction', 'id', 'label', 'localPath', 'remoteHostId', 'remotePath'])
    const listed = await worker.request('sync.pairs.list')
    assert.deepEqual(listed, { pairs: [saved.pair] })

    // The same folders and direction update the pair instead of adding one
    const again = await worker.request('sync.pairs.save', {
      pair: { localPath: '/home/u/site/dist', remoteHostId: 'manual:abc', remotePath: '/srv/www/site', direction: 'upload', label: 'Renamed' }
    })
    assert.equal(again.pair.id, saved.pair.id)
    assert.equal(again.pairs.length, 1)
    assert.equal(again.pairs[0].label, 'Renamed')
    const other = await worker.request('sync.pairs.save', {
      pair: { localPath: '/home/u/site/dist', remoteHostId: 'manual:abc', remotePath: '/srv/www/site', direction: 'download' }
    })
    assert.equal(other.pairs.length, 2)

    await assert.rejects(
      worker.request('sync.pairs.save', {
        pair: { localPath: '', remoteHostId: 'manual:abc', remotePath: '/srv', direction: 'upload' }
      })
    )

    const afterDelete = await worker.request('sync.pairs.delete', { id: saved.pair.id })
    assert.deepEqual(afterDelete.pairs.map((p) => p.id), [other.pair.id])
    assert.deepEqual((await worker.request('sync.pairs.list')).pairs, afterDelete.pairs)
  } finally {
    await worker.deactivate()
  }
})

async function waitForQueue(worker: Worker, timeoutMs = 20_000): Promise<void> {
  const start = Date.now()
  for (;;) {
    const { snapshot } = await worker.request('transfers.list')
    if (snapshot.activeCount === 0 && snapshot.queuedCount === 0) {
      assert.equal(snapshot.errorCount, 0, JSON.stringify(snapshot.items.filter((i) => i.status === 'error')))
      return
    }
    if (Date.now() - start > timeoutMs) throw new Error('transfer queue did not settle')
    await new Promise((r) => setTimeout(r, 25))
  }
}
