import { assert, test } from 'orca/testing'
import type { TransferItem, TransferSnapshot } from '../src/shared/types.ts'
import type { PanelUpload } from '../src/panel/panel-uploads.ts'
import {
  destinationLine,
  filterForNewError,
  filterPills,
  mergeTransferRows,
  nextMenuIndex,
  queuePosition,
  rowStats,
  selectionSummary,
  stripSummary,
  type TransferRow,
  visibleRows
} from '../src/panel/transfer-view.ts'

let seq = 0
function item(over: Partial<TransferItem>): TransferItem {
  seq++
  return {
    id: `tx-${seq}`,
    hostId: 'h1',
    hostName: 'prod',
    sourceSide: 'local',
    sourceHostName: 'Local',
    targetSide: 'remote',
    targetHostId: 'h1',
    targetHostName: 'prod',
    direction: 'upload',
    sourcePath: `/home/me/f${seq}.bin`,
    targetPath: `/srv/app/f${seq}.bin`,
    name: `f${seq}.bin`,
    isDirectory: false,
    status: 'queued',
    priority: 'normal',
    order: seq,
    bytesTransferred: 0,
    totalBytes: 1000,
    speedBps: 0,
    etaSeconds: null,
    filesCompleted: 0,
    filesTotal: 1,
    createdAt: 1000 + seq,
    updatedAt: 1000 + seq,
    ...over
  }
}

function snapshot(items: TransferItem[]): TransferSnapshot {
  return {
    items,
    activeCount: items.filter((i) => i.status === 'running').length,
    queuedCount: items.filter((i) => i.status === 'queued').length,
    pausedCount: items.filter((i) => i.status === 'paused').length,
    errorCount: items.filter((i) => i.status === 'error').length,
    completedCount: items.filter((i) => i.status === 'completed').length,
    maxConcurrent: 2
  }
}

const rows = (items: TransferItem[], uploads: PanelUpload[] = []): TransferRow[] =>
  mergeTransferRows(snapshot(items), uploads)

test('strip: overall bytes and speed of what runs, a batch position, and no made-up total time', () => {
  const a = item({ name: 'a.bin', status: 'completed', bytesTransferred: 1000, createdAt: 10, updatedAt: 20 })
  const b = item({ name: 'b.bin', status: 'running', bytesTransferred: 250, totalBytes: 1000, speedBps: 100, createdAt: 11 })
  const c = item({ name: 'c.bin', status: 'queued', createdAt: 12 })
  const s = stripSummary(rows([a, b, c]))
  assert.equal(s.title, '2/3 · b.bin', 'second file of a batch of three')
  assert.equal(s.symbol, '↑')
  assert.equal(s.bytesDone, 250)
  assert.equal(s.bytesTotal, 1000)
  assert.equal(s.percent, 25)
  assert.equal(s.speedBps, 100)
  assert.ok(!('etaSeconds' in s), 'the strip has no overall ETA')
  assert.equal(s.canPauseAll, true)
  assert.equal(s.canResumeAll, false)

  // A folder still being listed has no size yet: the total stays unknown instead of guessed.
  const dir = item({ name: 'dist', isDirectory: true, status: 'running', totalBytes: 0, bytesTransferred: 0, direction: 'download', speedBps: 50 })
  const mixed = stripSummary(rows([b, dir]))
  assert.equal(mixed.bytesTotal, null)
  assert.equal(mixed.percent, null)
  assert.equal(mixed.symbol, '⇅', 'uploads and downloads at once')
  assert.equal(mixed.speedBps, 150)

  // An older finished batch does not count into the current one.
  const old = item({ status: 'completed', createdAt: 1, updatedAt: 2 })
  const single = item({ name: 'only.bin', status: 'running', createdAt: 50 })
  assert.equal(stripSummary(rows([old, single])).title, 'only.bin')
})

test('strip: errors are counted while others run; Pause/Resume all only act on the queue', () => {
  const s = stripSummary(rows([item({ status: 'running' }), item({ status: 'error', error: 'denied' })]))
  assert.equal(s.errors, 1)
  assert.equal(s.running, 1)

  const upload: PanelUpload = {
    id: 'pu-1',
    name: 'drop.txt',
    hostId: 'h1',
    hostName: 'prod',
    targetDir: '/srv',
    targetPath: '/srv/drop.txt',
    status: 'running',
    bytesTransferred: 10,
    totalBytes: 100,
    speedBps: 5,
    etaSeconds: 18,
    createdAt: 1,
    updatedAt: 1
  }
  const onlyPanel = stripSummary(rows([item({ status: 'paused' })], [upload]))
  assert.equal(onlyPanel.running, 1, 'a panel upload runs in the strip')
  assert.equal(onlyPanel.canPauseAll, false, 'a panel upload cannot be paused')
  assert.equal(onlyPanel.canResumeAll, true)
})

test('rows: errors first, panel uploads merged in, filter pills only for states that exist', () => {
  const list = rows([
    item({ id: 'run', status: 'running' }),
    item({ id: 'done', status: 'completed', totalBytes: 300 }),
    item({ id: 'err', status: 'error' }),
    item({ id: 'stop', status: 'cancelled' })
  ])
  assert.deepEqual(
    list.map((r) => r.id),
    ['err', 'run', 'stop', 'done']
  )
  assert.deepEqual(filterPills(list), [
    { filter: 'all', count: 4 },
    { filter: 'active', count: 1 },
    { filter: 'errors', count: 1 },
    { filter: 'done', count: 1 }
  ])
  assert.deepEqual(filterPills([]), [])

  const all = visibleRows(list, 'all')
  assert.deepEqual(all.rows.map((r) => r.id), ['err', 'run', 'stop'], 'completed rows are folded away')
  assert.deepEqual(all.completed, { count: 1, bytes: 300 })
  const done = visibleRows(list, 'done')
  assert.deepEqual(done.rows.map((r) => r.id), ['done'])
  assert.equal(done.completed, null)
  assert.deepEqual(visibleRows(list, 'errors').rows.map((r) => r.id), ['err'])
})

test('row: the destination names the target host, and both hosts of a server-to-server copy', () => {
  const up = destinationLine(item({ targetPath: '/srv/app/a.txt', sourcePath: '/home/me/a.txt' }))
  assert.equal(up.text, '→ prod:/srv/app')
  assert.equal(up.title, '/home/me/a.txt → prod:/srv/app/a.txt')

  const down = destinationLine(
    item({
      direction: 'download',
      sourceSide: 'remote',
      sourceHostName: 'prod',
      targetSide: 'local',
      targetHostName: 'Local',
      sourcePath: '/var/log/x.log',
      targetPath: '/home/me/logs/x.log'
    })
  )
  assert.equal(down.text, 'prod → /home/me/logs')
  assert.equal(down.title, 'prod:/var/log/x.log → /home/me/logs/x.log')

  const r2r = destinationLine(
    item({
      direction: 'remote-to-remote',
      sourceSide: 'remote',
      sourceHostName: 'staging',
      targetHostName: 'prod',
      sourcePath: '/srv/a/site.tar',
      targetPath: '/srv/b/site.tar'
    })
  )
  assert.equal(r2r.text, 'staging → prod:/srv/b')
  assert.equal(r2r.title, 'staging:/srv/a/site.tar → prod:/srv/b/site.tar')
})

test('row: stats show percent, bytes, speed and time for a running file; only what is known otherwise', () => {
  const running = rowStats(item({ status: 'running', bytesTransferred: 512, totalBytes: 1024, speedBps: 256, etaSeconds: 2 }))
  assert.equal(running.full, '50% · 512 B/1.00 KB · 256 B/s · 2s')
  assert.equal(running.short, '50% · 256 B/s')

  const listing = rowStats(item({ status: 'running', isDirectory: true, totalBytes: 0, bytesTransferred: 0, speedBps: 0 }))
  assert.equal(listing.full, '0 B · —', 'no percent or time while the folder size is unknown')

  assert.equal(rowStats(item({ status: 'queued', totalBytes: 2048 })).full, '2.00 KB')
  assert.equal(rowStats(item({ status: 'paused', bytesTransferred: 100, totalBytes: 400 })).full, '25% · 100 B/400 B')
  assert.equal(rowStats(item({ status: 'cancelled', bytesTransferred: 0, totalBytes: 400 })).full, '400 B')
})

test('menu: queue position follows priority, and keys move through the menu wrapping around', () => {
  const list = rows([
    item({ id: 'n1', status: 'queued', priority: 'normal', order: 1 }),
    item({ id: 'h1', status: 'queued', priority: 'high', order: 2 }),
    item({ id: 'p1', status: 'paused', priority: 'normal', order: 0 })
  ])
  assert.deepEqual(queuePosition(list, 'h1'), { index: 0, count: 3 })
  assert.deepEqual(queuePosition(list, 'p1'), { index: 1, count: 3 })
  assert.deepEqual(queuePosition(list, 'n1'), { index: 2, count: 3 })

  assert.equal(nextMenuIndex(-1, 4, 'ArrowDown'), 0)
  assert.equal(nextMenuIndex(3, 4, 'ArrowDown'), 0)
  assert.equal(nextMenuIndex(0, 4, 'ArrowUp'), 3)
  assert.equal(nextMenuIndex(1, 4, 'Tab'), 2)
  assert.equal(nextMenuIndex(0, 4, 'Tab', true), 3)
  assert.equal(nextMenuIndex(2, 4, 'Home'), 0)
  assert.equal(nextMenuIndex(0, 4, 'End'), 3)
  assert.equal(nextMenuIndex(0, 4, 'a'), null)
})

test('selection bar: count, and a total size only when no folder is selected', () => {
  assert.deepEqual(selectionSummary([{ isDirectory: false, size: 100 }, { isDirectory: false, size: 50 }]), {
    count: 2,
    bytes: 150
  })
  assert.deepEqual(selectionSummary([{ isDirectory: true, size: 4096 }, { isDirectory: false, size: 50 }]), {
    count: 2,
    bytes: null
  })
})

test('a transfer that has just failed is listed under the filter the list opens with', () => {
  const list = rows([item({ status: 'error', name: 'failed.bin' }), item({ status: 'running' }), item({ status: 'completed' })])
  for (const { filter } of filterPills(list)) {
    const shown = visibleRows(list, filterForNewError(filter)).rows.map((r) => r.name)
    assert.ok(shown.includes('failed.bin'), filter)
  }
  assert.equal(filterForNewError('all'), 'all', 'a filter that lists it already stays')
})
