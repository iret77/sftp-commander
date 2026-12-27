import { assert, test } from 'orca/testing'
import {
  type ChunkUploadApi,
  type PanelUpload,
  PanelUploadQueue,
  type RetryConflictCheck,
  UPLOAD_CHUNK_BYTES,
  type UploadDecision
} from '../src/panel/panel-uploads.ts'

/** A dropped file of `size` bytes whose content is its byte offsets modulo 251. */
function source(size: number) {
  const bytes = new Uint8Array(size).map((_, i) => i % 251)
  return {
    size,
    bytes,
    slice: (start: number, end: number) => ({ arrayBuffer: async () => bytes.slice(start, end).buffer })
  }
}

interface Call {
  kind: 'init' | 'write' | 'finish'
  input: Record<string, unknown>
}

/** Records every worker request; writes can be held until the test releases them. */
function fakeApi(options: { failWriteAt?: number; failName?: string } = {}) {
  const calls: Call[] = []
  const written = new Map<string, Uint8Array>()
  let gate: Promise<void> | null = null
  let open: (() => void) | null = null
  let n = 0
  const api: ChunkUploadApi = {
    async init(input) {
      calls.push({ kind: 'init', input })
      const uploadId = `up-${++n}`
      written.set(uploadId, new Uint8Array(0))
      return { uploadId, targetPath: `${input.targetDir}/${input.name}` }
    },
    async write(input) {
      calls.push({ kind: 'write', input })
      if (gate) await gate
      const data = Uint8Array.from(atob(input.dataBase64), (c) => c.charCodeAt(0))
      if (options.failWriteAt !== undefined && input.offset === options.failWriteAt) throw new Error('disk full')
      const prev = written.get(input.uploadId)!
      const next = new Uint8Array(Math.max(prev.length, input.offset + data.length))
      next.set(prev)
      next.set(data, input.offset)
      written.set(input.uploadId, next)
      return { bytesWritten: data.length }
    },
    async finish(input) {
      calls.push({ kind: 'finish', input })
      return { ok: true }
    }
  }
  return {
    api,
    calls,
    written,
    hold() {
      gate = new Promise((r) => (open = r))
    },
    release() {
      gate = null
      open?.()
    }
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise((r) => setTimeout(r, 2))
  }
}

const target = { hostId: 'h1', hostName: 'prod', targetDir: '/srv/drop', backupBeforeOverwrite: false }

/** A conflict check that finds nothing at the target: Retry restarts under the same name, without overwrite. */
const noConflict: RetryConflictCheck = (upload, restart) =>
  restart({ name: upload.name, allowOverwrite: false, backupBeforeOverwrite: false })

test('panel uploads: every chunk is sent once, progress is reported and the upload completes', async () => {
  const fake = fakeApi()
  const snapshots: PanelUpload[][] = []
  const settled: Array<{ upload: PanelUpload; remaining: number }> = []
  // A clock that moves 100 ms per reading, so throttled progress reports come through.
  let clock = 0
  const queue = new PanelUploadQueue({
    api: fake.api,
    onChange: (list) => snapshots.push(list),
    onSettled: (upload, remaining) => settled.push({ upload, remaining }),
    checkRetry: noConflict,
    now: () => (clock += 100)
  })
  const file = source(UPLOAD_CHUNK_BYTES * 5 + 123)
  const [id] = queue.add([{ source: file, name: 'big.bin' }], target)
  await waitFor(() => settled.length === 1)

  const done = queue.list().find((u) => u.id === id)!
  assert.equal(done.status, 'completed')
  assert.equal(done.bytesTransferred, file.size)
  assert.equal(done.targetPath, '/srv/drop/big.bin')
  assert.deepEqual(Array.from(fake.written.get('up-1')!), Array.from(file.bytes), 'the bytes arrive complete and in place')
  assert.deepEqual(fake.calls.filter((c) => c.kind === 'finish').map((c) => c.input), [{ uploadId: 'up-1' }])
  assert.equal(settled[0].remaining, 0)
  assert.ok(
    snapshots.some((list) => list[0]?.status === 'running' && list[0].bytesTransferred > 0 && list[0].bytesTransferred < file.size),
    'progress between start and end was reported'
  )

  queue.clearCompleted()
  assert.deepEqual(queue.list(), [])
})

test('panel uploads: Cancel stops a running upload after its chunks in flight and drops the part file', async () => {
  const fake = fakeApi()
  const queue = new PanelUploadQueue({ api: fake.api, onChange: () => {}, checkRetry: noConflict })
  fake.hold()
  const [running, waiting] = queue.add(
    [
      { source: source(UPLOAD_CHUNK_BYTES * 20), name: 'a.bin' },
      { source: source(10), name: 'b.bin' }
    ],
    target
  )
  await waitFor(() => fake.calls.some((c) => c.kind === 'write'))
  queue.cancel(waiting)
  queue.cancel(running)
  const writesAtCancel = fake.calls.filter((c) => c.kind === 'write').length
  fake.release()
  await waitFor(() => queue.list().every((u) => u.status === 'cancelled'))

  assert.equal(fake.calls.filter((c) => c.kind === 'write').length, writesAtCancel, 'no chunk is sent after Cancel')
  assert.deepEqual(
    fake.calls.filter((c) => c.kind === 'finish').map((c) => c.input),
    [{ uploadId: 'up-1', cancel: true }],
    'the worker is told to discard the upload, never to publish it'
  )
  assert.equal(fake.calls.filter((c) => c.kind === 'init').length, 1, 'the queued upload never started')
})

test('panel uploads: a failed upload reports its error, the next file still goes, and Retry starts it again', async () => {
  const fake = fakeApi({ failWriteAt: UPLOAD_CHUNK_BYTES })
  const queue = new PanelUploadQueue({ api: fake.api, onChange: () => {}, checkRetry: noConflict })
  const [bad, good] = queue.add(
    [
      { source: source(UPLOAD_CHUNK_BYTES * 2), name: 'bad.bin' },
      { source: source(100), name: 'good.bin' }
    ],
    target
  )
  await waitFor(() => queue.list().every((u) => u.status !== 'queued' && u.status !== 'running'))
  const byId = new Map(queue.list().map((u) => [u.id, u]))
  assert.equal(byId.get(bad)!.status, 'error')
  assert.equal(byId.get(bad)!.error, 'disk full')
  assert.equal(byId.get(good)!.status, 'completed')
  assert.deepEqual(fake.calls.filter((c) => c.kind === 'finish').map((c) => c.input), [
    { uploadId: 'up-1', cancel: true },
    { uploadId: 'up-2' }
  ])

  queue.retry(bad)
  await waitFor(() => queue.list().find((u) => u.id === bad)!.status === 'error')
  assert.equal(fake.calls.filter((c) => c.kind === 'init').length, 3, 'Retry started the upload again')
  queue.remove(bad)
  assert.deepEqual(queue.list().map((u) => u.id), [good])
})

test('panel uploads: Retry runs the conflict check again and never reuses the earlier overwrite approval', async () => {
  const fake = fakeApi()
  const checks: PanelUpload[] = []
  let decide: ((decision: UploadDecision) => void) | null = null
  const queue = new PanelUploadQueue({
    api: fake.api,
    onChange: () => {},
    checkRetry: (upload, restart) => {
      checks.push(upload)
      decide = restart
    }
  })
  const initCalls = () => fake.calls.filter((c) => c.kind === 'init').map((c) => c.input)

  // First run: the user chose to overwrite the clashing file with a backup, then cancelled the upload.
  fake.hold()
  const [id] = queue.add([{ source: { ...source(UPLOAD_CHUNK_BYTES * 4), lastModified: 1_700_000_000_000 }, name: 'report.pdf', allowOverwrite: true }], {
    ...target,
    backupBeforeOverwrite: true
  })
  await waitFor(() => fake.calls.some((c) => c.kind === 'write'))
  queue.cancel(id)
  fake.release()
  await waitFor(() => queue.list()[0].status === 'cancelled')
  assert.deepEqual(initCalls(), [
    { hostId: 'h1', targetDir: '/srv/drop', name: 'report.pdf', mtimeMs: 1_700_000_000_000, backupBeforeOverwrite: true, allowOverwrite: true }
  ])

  // Retry asks the conflict check first; nothing restarts until it decides.
  queue.retry(id)
  assert.equal(checks.length, 1, 'Retry ran the conflict check')
  assert.equal(checks[0].name, 'report.pdf')
  assert.equal(checks[0].targetDir, '/srv/drop')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(initCalls().length, 1, 'no upload starts before the check decided')
  assert.equal(queue.list()[0].status, 'cancelled')

  // A file appeared meanwhile and the user renames: the new run neither overwrites nor backs up.
  decide!({ name: 'report (1).pdf', allowOverwrite: false, backupBeforeOverwrite: false })
  await waitFor(() => queue.list()[0].status === 'completed')
  assert.deepEqual(initCalls()[1], {
    hostId: 'h1',
    targetDir: '/srv/drop',
    name: 'report (1).pdf',
    mtimeMs: 1_700_000_000_000,
    backupBeforeOverwrite: false,
    allowOverwrite: false
  })
  assert.equal(queue.list()[0].targetPath, '/srv/drop/report (1).pdf')
})

test('panel uploads: a Retry the user skips or cancels in the conflict dialog leaves the upload as it is', async () => {
  const fake = fakeApi({ failWriteAt: 0 })
  let checks = 0
  const queue = new PanelUploadQueue({
    api: fake.api,
    onChange: () => {},
    checkRetry: () => {
      checks++
    }
  })
  const [id] = queue.add([{ source: source(100), name: 'a.txt' }], target)
  await waitFor(() => queue.list()[0].status === 'error')
  queue.retry(id)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(checks, 1)
  assert.equal(queue.list()[0].status, 'error')
  assert.equal(fake.calls.filter((c) => c.kind === 'init').length, 1, 'the upload did not start again')
})

test('panel uploads: with the last upload, every folder that got a file is named once, also when that one fails', async () => {
  const fake = fakeApi({ failWriteAt: UPLOAD_CHUNK_BYTES })
  const written: unknown[] = []
  const queue = new PanelUploadQueue({
    api: fake.api,
    onChange: () => {},
    onSettled: (_upload, _remaining, folders) => written.push(folders.map((f) => `${f.hostId}:${f.targetDir}`)),
    checkRetry: noConflict
  })
  queue.add([{ source: source(10), name: 'a' }, { source: source(10), name: 'b' }], target)
  queue.add([{ source: source(10), name: 'a' }], { ...target, hostId: 'h2' })
  queue.add([{ source: source(UPLOAD_CHUNK_BYTES * 2), name: 'bad' }], { ...target, targetDir: '/srv/bad' })
  await waitFor(() => written.length === 4)
  assert.deepEqual(written, [[], [], [], ['h1:/srv/drop', 'h2:/srv/drop']])

  queue.add([{ source: source(10), name: 'c' }], { ...target, targetDir: '/srv/later' })
  await waitFor(() => written.length === 5)
  assert.deepEqual(written[4], ['h1:/srv/later'], 'folders reported before are not named again')
})
