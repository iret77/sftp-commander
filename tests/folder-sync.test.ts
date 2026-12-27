import './helpers/isolated-home.ts'
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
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
    // Same size, target newer: transfers keep the source's time, so it was changed on the target
    await put(src, 'edited.txt', 'abc', BASE_SEC)
    await put(dst, 'edited.txt', 'abd', BASE_SEC + 600)
    // A new folder is one queue entry that names exactly its compared entries
    await put(src, 'fresh/a.txt', 'a')
    await put(src, 'fresh/deep/b.txt', 'bb')
    // A new folder with an excluded entry below: the entry is not part of its queue entry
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

    assert.deepEqual(plan.counts, { new: 3, changed: 3, targetOnly: 3, equal: 3, skipped: 1 })
    const byKind = (kind: string) =>
      plan.changes
        .filter((c) => c.kind === kind)
        .map((c) => c.relPath)
        .sort()
    assert.deepEqual(byKind('changed'), ['edited.txt', 'newer.txt', 'size.txt'])
    assert.deepEqual(byKind('new'), ['fresh/a.txt', 'fresh/deep/b.txt', 'mixed/keep.txt'])
    assert.deepEqual(byKind('targetOnly'), ['keepdir/stale.txt', 'old.html', 'olddir/z.txt'])
    assert.equal(plan.transferFiles, 6)
    assert.equal(plan.transferBytes, 'longer content'.length + 3 + 3 + 1 + 2 + 1)

    const transfers = plan.transfers
      .map((i) => `${i.isDirectory ? 'dir' : 'file'} ${i.sourcePath} -> ${join(i.targetDir, i.name)}`)
      .sort()
    assert.deepEqual(transfers, [
      `dir ${join(src, 'fresh')} -> ${join(dst, 'fresh')}`,
      `dir ${join(src, 'mixed')} -> ${join(dst, 'mixed')}`,
      `file ${join(src, 'edited.txt')} -> ${join(dst, 'edited.txt')}`,
      `file ${join(src, 'newer.txt')} -> ${join(dst, 'newer.txt')}`,
      `file ${join(src, 'size.txt')} -> ${join(dst, 'size.txt')}`
    ])
    const entriesOf = (name: string) => plan.transfers.find((i) => i.name === name)?.entries
    const copied = (name: string) => {
      const { stamps, ...entries } = entriesOf(name)!
      return { ...entries, sizes: stamps?.map((stamp) => stamp.size) }
    }
    // Each file with what the comparison saw of it
    assert.deepEqual(copied('fresh'), { files: ['a.txt', 'deep/b.txt'], dirs: [], sizes: [1, 2] })
    assert.deepEqual(copied('mixed').files, ['keep.txt'])
    // Target-only entries: files one by one, then folders (removed only when empty afterwards)
    assert.deepEqual(plan.deletes.map(({ path, isDirectory }) => ({ path, isDirectory })), [
      { path: join(dst, 'keepdir', 'stale.txt'), isDirectory: false },
      { path: join(dst, 'old.html'), isDirectory: false },
      { path: join(dst, 'olddir', 'z.txt'), isDirectory: false },
      { path: join(dst, 'keepdir'), isDirectory: true },
      { path: join(dst, 'olddir'), isDirectory: true }
    ])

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
  // The root folder of a chrooted account
  assert.equal(isStrictlyInside('remote', '/', '/a.txt'), true)
  assert.equal(isStrictlyInside('remote', '/', '/'), false)
  assert.equal(isStrictlyInside('remote', '', '/a.txt'), false)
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
      assert.deepEqual(Object.keys(kept).sort(), ['deleting', 'enqueued', 'jobId'], 'the reply carries no queue snapshot')
      const mine = (await worker.request('transfers.list')).snapshot.items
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

test('sync: nothing is deleted when a transfer of the sync fails, although the server would delete', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-sync-fail-'))
  const locked = join(root, 'server', 'locked')
  try {
    const src = join(root, 'local')
    const dst = join(root, 'server')
    await put(src, 'locked/upload.txt', 'cannot be written')
    await put(dst, 'target-only.txt', 'stays')
    await mkdir(locked)
    // Only this folder refuses writes; the target-only file next to it could be deleted
    await chmod(locked, 0o555)
    const run = async (worker: Worker, hostId: string): Promise<SyncJobState> => {
      const preview = await previewOf(worker, {
        source: { side: 'local', path: src },
        target: { side: 'remote', hostId, path: dst },
        excludes: []
      })
      assert.equal(preview.counts.targetOnly, 1)
      const applied = await worker.request('sync.apply', {
        previewId: preview.previewId,
        backupBeforeOverwrite: true,
        deleteTargetOnly: true
      })
      assert.equal(applied.enqueued, 1)
      return waitJob(worker, applied.jobId)
    }
    await withRemote(
      false,
      root,
      async (worker, remote) => {
        assert.equal((await run(worker, remote.hostId)).status, 'deleteSkipped')
        assert.equal(await readFile(join(dst, 'target-only.txt'), 'utf8'), 'stays')
        // Counter-check: with the transfer possible, the same sync deletes it
        await chmod(locked, 0o755)
        assert.deepEqual(await run(worker, remote.hostId), { status: 'done', deleted: 1 })
        assert.equal(await exists(join(dst, 'target-only.txt')), false)
      },
      { writable: true }
    )
  } finally {
    await chmod(locked, 0o755).catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

test('sync: an upload over SFTP deletes remote files and emptied folders, keeps times and is in sync afterwards', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-sync-remote-delete-'))
  try {
    const src = join(root, 'local')
    const dst = join(root, 'server')
    await put(src, 'changed.txt', 'new content')
    await put(dst, 'changed.txt', 'old')
    await put(src, 'dir/new.txt', 'new')
    await put(dst, 'gone.txt', 'x')
    await put(dst, 'old/deep/a.txt', 'a')
    await put(dst, 'half/b.txt', 'b')
    await put(dst, 'half/.git/HEAD', 'excluded')
    await withRemote(
      false,
      root,
      async (worker, remote) => {
        const input = {
          source: { side: 'local' as const, path: src },
          target: { side: 'remote' as const, hostId: remote.hostId, path: dst },
          excludes: ['.git']
        }
        const preview = await previewOf(worker, input)
        assert.deepEqual(preview.counts, { new: 1, changed: 1, targetOnly: 3, equal: 0, skipped: 0 })
        const applied = await worker.request('sync.apply', {
          previewId: preview.previewId,
          backupBeforeOverwrite: false,
          deleteTargetOnly: true
        })
        // gone.txt, a.txt, b.txt, old/deep and old; half still holds the excluded folder
        assert.deepEqual(await waitJob(worker, applied.jobId), { status: 'done', deleted: 5 })
        assert.deepEqual((await readdir(dst)).sort(), ['changed.txt', 'dir', 'half'])
        assert.deepEqual(await readdir(join(dst, 'half')), ['.git'])
        assert.equal(await readFile(join(dst, 'changed.txt'), 'utf8'), 'new content')
        assert.equal((await lstat(join(dst, 'dir', 'new.txt'))).mtimeMs, BASE_SEC * 1000, 'the copy keeps the source time')
        assert.deepEqual((await previewOf(worker, input)).counts, { new: 0, changed: 0, targetOnly: 0, equal: 2, skipped: 0 })
      },
      { writable: true }
    )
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

async function exists(p: string): Promise<boolean> {
  return lstat(p).then(
    () => true,
    () => false
  )
}

test('sync: a new folder copies exactly the previewed entries, never an excluded or later entry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-sync-newdir-'))
  try {
    const src = join(root, 'server')
    const dst = join(root, 'local')
    await put(src, 'app/a.txt', 'A')
    await put(src, 'app/deep/b.txt', 'B')
    await mkdir(join(src, 'app', 'empty'), { recursive: true })
    await put(src, 'lib/keep.txt', 'K')
    await put(src, 'lib/.git/HEAD', 'excluded')
    await mkdir(dst, { recursive: true })
    await withRemote(false, root, async (worker, remote) => {
      const preview = await previewOf(worker, {
        source: { side: 'remote', hostId: remote.hostId, path: src },
        target: { side: 'local', path: dst },
        excludes: ['.git', 'node_modules']
      })
      assert.deepEqual(
        preview.changes.map((c) => c.relPath).sort(),
        ['app/a.txt', 'app/deep/b.txt', 'app/empty', 'lib/keep.txt']
      )
      // Appear after the comparison: the preview never showed them
      await put(src, 'app/node_modules/pkg/index.js', 'excluded and unseen')
      await put(src, 'app/late.txt', 'unseen')
      await put(src, 'app/empty/late.txt', 'unseen')
      const applied = await worker.request('sync.apply', {
        previewId: preview.previewId,
        backupBeforeOverwrite: false,
        deleteTargetOnly: false
      })
      assert.equal(applied.enqueued, 2)
      await waitForQueue(worker)
      assert.equal(await readFile(join(dst, 'app', 'a.txt'), 'utf8'), 'A')
      assert.equal(await readFile(join(dst, 'app', 'deep', 'b.txt'), 'utf8'), 'B')
      assert.equal(await exists(join(dst, 'app', 'node_modules')), false, 'an unseen excluded entry is never copied')
      assert.equal(await exists(join(dst, 'app', 'late.txt')), false, 'an entry the preview did not show is never copied')
      assert.equal(await exists(join(dst, 'lib', '.git')), false, 'an excluded entry is never copied')
      assert.deepEqual(await readdir(join(dst, 'app', 'empty')), [], 'the empty folder is created, empty')
      assert.equal(await readFile(join(dst, 'lib', 'keep.txt'), 'utf8'), 'K')
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sync: a target-only folder loses only its previewed files; folders go only when empty', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-sync-deldir-'))
  try {
    const src = join(root, 'server')
    const dst = join(root, 'local')
    const outside = join(root, 'outside')
    await put(src, 'same.txt', 'same')
    await put(dst, 'same.txt', 'same')
    await put(dst, 'old/a.txt', 'a')
    await put(dst, 'old/deep/b.txt', 'b')
    await put(dst, 'gone/sub/c.txt', 'c')
    await put(dst, 'linked/f.txt', 'f')
    await put(outside, 'precious.txt', 'must survive')
    await symlink(outside, join(dst, 'linked', 'out'))
    await withRemote(false, root, async (worker, remote) => {
      const preview = await previewOf(worker, {
        source: { side: 'remote', hostId: remote.hostId, path: src },
        target: { side: 'local', path: dst },
        excludes: ['.git']
      })
      assert.deepEqual(
        preview.changes.filter((c) => c.kind === 'targetOnly').map((c) => c.relPath).sort(),
        ['gone/sub/c.txt', 'linked/f.txt', 'old/a.txt', 'old/deep/b.txt']
      )
      // Appear after the comparison: an excluded entry and one the preview never showed
      await put(dst, 'old/.git/config', 'excluded')
      await put(dst, 'old/deep/unseen.txt', 'unseen')
      const applied = await worker.request('sync.apply', {
        previewId: preview.previewId,
        backupBeforeOverwrite: false,
        deleteTargetOnly: true
      })
      const state = await waitJob(worker, applied.jobId)
      assert.equal(state.status, 'done')
      assert.equal(await exists(join(dst, 'old', 'a.txt')), false)
      assert.equal(await exists(join(dst, 'old', 'deep', 'b.txt')), false)
      assert.equal(await readFile(join(dst, 'old', '.git', 'config'), 'utf8'), 'excluded')
      assert.equal(await readFile(join(dst, 'old', 'deep', 'unseen.txt'), 'utf8'), 'unseen')
      assert.equal(await exists(join(dst, 'gone')), false, 'a folder left empty is removed')
      assert.equal(await exists(join(dst, 'linked', 'f.txt')), false)
      assert.ok(await exists(join(dst, 'linked', 'out')), 'a symlink inside keeps its folder')
      assert.equal(await readFile(join(outside, 'precious.txt'), 'utf8'), 'must survive')
      assert.equal(await readFile(join(dst, 'same.txt'), 'utf8'), 'same')
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sync: an entry the scan cannot read fails the preview instead of authorizing deletions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-sync-strict-'))
  const locked = join(root, 'local', 'sub')
  try {
    const src = join(root, 'local')
    const dst = join(root, 'server')
    await put(src, 'sub/f.txt', 'source copy')
    await put(dst, 'sub/f.txt', 'target copy')
    // Readable but not searchable: readdir lists f.txt, its lstat fails (EACCES)
    await chmod(locked, 0o444)
    await withRemote(false, root, async (worker, remote) => {
      const { jobId } = await worker.request('sync.preview', {
        source: { side: 'local', path: src },
        target: { side: 'remote', hostId: remote.hostId, path: dst },
        excludes: []
      })
      const state = await waitJob(worker, jobId)
      assert.equal(state.status, 'failed', `an incomplete scan must not produce a preview: ${JSON.stringify(state)}`)
      if (state.status === 'failed') assert.match(state.error, /Cannot read .*f\.txt/)
    })
  } finally {
    await chmod(locked, 0o755).catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

test('sync: a target-only name that differs only in case from another name is never deleted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-sync-case-'))
  try {
    const src = join(root, 'server')
    const dst = join(root, 'local')
    await put(src, 'README.md', 'copied')
    await put(dst, 'readme.md', 'would be the copied file on a case-insensitive target')
    await put(src, 'docs/y.txt', 'y')
    await put(dst, 'Docs/x.txt', 'x')
    await put(dst, 'stale.txt', 'stale')
    await withRemote(false, root, async (worker, remote) => {
      const preview = await previewOf(worker, {
        source: { side: 'remote', hostId: remote.hostId, path: src },
        target: { side: 'local', path: dst },
        excludes: []
      })
      assert.deepEqual(preview.counts, { new: 2, changed: 0, targetOnly: 1, equal: 0, skipped: 2 })
      assert.deepEqual(
        preview.changes.filter((c) => c.kind === 'skipped').map((c) => `${c.relPath} ${c.skipReason}`).sort(),
        ['Docs caseCollision', 'readme.md caseCollision']
      )
      const applied = await worker.request('sync.apply', {
        previewId: preview.previewId,
        backupBeforeOverwrite: false,
        deleteTargetOnly: true
      })
      assert.equal(applied.deleting, 1)
      assert.deepEqual(await waitJob(worker, applied.jobId), { status: 'done', deleted: 1 })
      assert.equal(await readFile(join(dst, 'README.md'), 'utf8'), 'copied')
      assert.ok(await exists(join(dst, 'readme.md')), 'the colliding name is not deleted')
      assert.ok(await exists(join(dst, 'Docs', 'x.txt')), 'the colliding folder is not deleted')
      assert.equal(await exists(join(dst, 'stale.txt')), false)
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sync: preview rows and the apply reply stay far below the 1 MiB panel reply limit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-sync-size-'))
  try {
    const src = join(root, 'local')
    // Long relative paths: 500 rows of ~2.6 KB would be over 1 MiB
    const deep = join(src, ...Array.from({ length: 12 }, (_, i) => `${String(i).padStart(2, '0')}${'d'.repeat(190)}`))
    await mkdir(deep, { recursive: true })
    await Promise.all(Array.from({ length: 600 }, (_, i) => writeFile(join(deep, `${String(i).padStart(4, '0')}${'f'.repeat(190)}`), 'x')))
    // Not created in the same second as the source: this server cannot take the file that would settle it
    await utimes(root, 1, 1)
    await withRemote(false, root, async (worker, remote) => {
      const { jobId } = await worker.request('sync.preview', {
        source: { side: 'local', path: src },
        target: { side: 'remote', hostId: remote.hostId, path: join(root, 'missing-target') },
        excludes: []
      })
      const state = await waitJob(worker, jobId)
      assert.equal(state.status, 'done')
      if (state.status !== 'done' || !state.preview) return
      assert.equal(state.preview.totalChanges, 600)
      const replyBytes = Buffer.byteLength(JSON.stringify(state))
      assert.ok(replyBytes <= 512 * 1024, `preview reply of ${replyBytes} bytes`)
      assert.ok(state.preview.changes.length > 0 && state.preview.changes.length < 600)

      const applied = await worker.request('sync.apply', {
        previewId: state.preview.previewId,
        backupBeforeOverwrite: false,
        deleteTargetOnly: false
      })
      assert.deepEqual(Object.keys(applied).sort(), ['deleting', 'enqueued', 'jobId'])
      assert.ok(Buffer.byteLength(JSON.stringify(applied)) < 1024)
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
