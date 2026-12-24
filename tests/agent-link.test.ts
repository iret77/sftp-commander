import './helpers/isolated-home.ts'
import { connect, createServer, type AddressInfo } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import '../src/protocol.ts'
import * as workerMod from '../dist/worker.mjs'
import type { WorkspaceFollowTarget } from '../src/shared/workspace-follow.ts'
import { parseAgentLink, rememberLink } from '../src/worker/agent-link.ts'
import { LinkViews } from '../src/worker/link-views.ts'
import { startExecSshServer } from './helpers/exec-ssh-server.ts'
import type { Worker } from './helpers/worker.ts'

const focused = (id: string) => ({ workspaceId: id, branch: 'main', displayName: id, terminals: [] })

/** A worker with workspace `a` in focus: a link opens in a workspace. */
async function runningWorker(): Promise<Worker> {
  const worker = await mountWorker(workerMod, {
    host: mockHost({
      results: {
        'workspace.readContext': focused('a'),
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true },
        'notifications.show': { delivered: true }
      }
    })
  })
  await worker.request('app.bootstrap', { locale: 'en' })
  return worker
}

const on = (kind: WorkspaceFollowTarget['kind'], hostId: string | null): WorkspaceFollowTarget =>
  ({ key: 'k', name: 'w', kind, path: '/w', hostId, hostName: null, orcaHostId: null })
const link = (rest: object) => JSON.stringify({ version: 1, ...rest })

test('a link without a host means the host of the focused workspace; a named host stays', () => {
  const text = link({ right: { path: '/srv' } })
  assert.deepEqual(parseAgentLink(text, on('remote', 'orca-env:e')), { right: { path: '/srv', host: 'orca-env:e' } })
  assert.deepEqual(parseAgentLink(text, on('local', null)), { right: { path: '/srv', host: 'local' } })
  assert.deepEqual(parseAgentLink(link({ left: { path: '/x', host: 'orca-ssh:s' } }), null), {
    left: { path: '/x', host: 'orca-ssh:s' }
  })
  assert.throws(() => parseAgentLink(text, on('unknown', null)), /which host/)
  assert.throws(() => parseAgentLink(text, null), /which host/)
})

test('a file that is not a link of this version is refused', () => {
  const here = on('local', null)
  assert.throws(() => parseAgentLink(link({ left: { path: '/x' }, openPanel: true }), here), /unknown field "openPanel"/)
  assert.throws(() => parseAgentLink('{oops', here), /not valid JSON/)
  assert.throws(() => parseAgentLink('[]', here), /expected an object/)
  assert.throws(() => parseAgentLink('{"version":1,"id":5}', here), /id must be a string/)
  assert.throws(() => parseAgentLink('{"version":2}', here), /unsupported version/)
  assert.throws(() => parseAgentLink(link({ pad: 'x'.repeat(70_000) }), here), /too long/)
})

test('opening a link moves and brings up its pane, marks the files, and moves nothing when one is missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-commander-link-'))
  const worker = await runningWorker()
  try {
    await writeFile(join(root, 'a.log'), '')
    const text = (select: string[]) => link({ right: { host: 'local', path: root, select } })
    await assert.rejects(worker.request('agentLink.open', { text: text(['a.log', 'gone.log']), auto: true, view: 'v', locale: 'de' }), /^Error: Nicht gefunden in .*: gone\.log$/)
    assert.equal((await worker.request('panes.get')).revision, 0)

    const shown = await worker.request('agentLink.open', { text: text(['a.log']), auto: true, view: 'v', locale: 'en' })
    assert.equal(shown.status, 'shown')
    assert.deepEqual(shown.lines, [`This computer: ${root} (1 item marked)`])
    const posts = worker.posts.filter((p) => p.event === 'panes.navigate')
    assert.equal(posts.length, 1)
    assert.equal((posts[0].payload as { show?: string }).show, 'right')
    // The panel this opened missed the event: its bootstrap brings the pane up with the marks, once.
    const boot = await worker.request('app.bootstrap', { locale: 'en' })
    assert.equal(boot.session.activeTab, 'remote')
    assert.deepEqual(boot.pendingMarks?.right?.select, ['a.log'])
    assert.equal((await worker.request('app.bootstrap', { locale: 'en' })).pendingMarks, null)
  } finally {
    await worker.deactivate()
    await rm(root, { recursive: true, force: true })
  }
})

test('a link opens by itself once; after that its button, or a link with a new id, opens the same folder', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-commander-link-'))
  const worker = await runningWorker()
  try {
    const link1 = (id: string) => link({ id, left: { host: 'local', path: root } })
    const text = link1('1')
    const open = (body: string, auto: boolean) => worker.request('agentLink.open', { text: body, auto, view: 'v', locale: 'en' })
    const revision = async () => (await worker.request('panes.get')).revision
    assert.equal((await open(text, true)).status, 'shown')
    // Orca loads the view again on every return to its tab.
    assert.equal((await open(text, true)).status, 'alreadyShown')
    assert.equal(await revision(), 1)
    assert.equal((await open(text, false)).status, 'shown')
    assert.equal((await open(link1('2'), true)).status, 'shown')
    assert.equal(await revision(), 3)
  } finally {
    await worker.deactivate()
    await rm(root, { recursive: true, force: true })
  }
})

test('the remembered links stay bounded and unreadable storage starts afresh', () => {
  let known: string[] = []
  for (let i = 0; i < 210; i++) known = rememberLink(known, `h${i}`)
  assert.equal(known.length, 200)
  assert.equal(known.at(-1), 'h209')
  assert.deepEqual(rememberLink(['a', 'b'], 'a'), ['b', 'a'])
  assert.deepEqual(rememberLink('broken', 'a'), ['a'])
})

/** What the plugin's storage holds, across restarts of the worker. */
function memoryStorage() {
  const data = new Map<string, unknown>()
  return {
    get: async (key: string) => (data.get(key) ?? null) as never,
    set: async (key: string, value: unknown) => {
      data.set(key, structuredClone(value))
      return null as never
    }
  }
}

test('a view Orca restores after a start waits for the button; a click there, or in a new workspace, does not', async () => {
  const storage = memoryStorage()
  let clock = 0
  const start = () => new LinkViews(storage, () => clock)
  let views = start()
  assert.equal(await views.loaded('v1', 'a', 'w1'), true, 'the first link of a workspace is a click')
  clock += 60_000
  assert.equal(await views.loaded('v2', 'a', 'w1'), true, 'the tab was in the background')

  // Orca restarts. However late the restored view loads, it waits.
  views = start()
  clock += 3_600_000
  assert.equal(await views.loaded('v3', 'a', 'w2'), false)
  clock += 60_000
  assert.equal(await views.loaded('v4', 'a', 'w2'), false, 'a second restored tab waits too')
  assert.equal(await views.loaded('v5', 'b', 'w2'), true, 'a workspace without earlier links')
  await views.opened('v4', 'a', 'w2')
  clock += 60_000
  assert.equal(await views.loaded('v6', 'a', 'w2'), true, 'the user opened a link there since')
  assert.equal(await views.loaded('v7', null, 'w2'), false, 'an unknown workspace')
})

test('a view that comes back after a reload of the window waits, also in a workspace in the background', async () => {
  let clock = 0
  const views = new LinkViews(memoryStorage(), () => clock)
  await views.loaded('a1', 'a', 'w')
  clock += 2_000
  views.focusChanged('b')
  await views.loaded('b1', 'b', 'w')
  clock += 60_000
  views.alive('b1', 'b')
  // Reload: both views are gone; the one in focus comes back at once, the other when it is shown.
  clock += 3_000
  assert.equal(await views.loaded('b2', 'b', 'w'), false)
  clock += 600_000
  assert.equal(await views.loaded('a2', 'a', 'w'), false)
})

test('a view Orca kept while the user was elsewhere does not hold the next click', async () => {
  let clock = 0
  const views = new LinkViews(memoryStorage(), () => clock)
  await views.loaded('a1', 'a', 'w')
  views.focusChanged('b')
  clock += 60_000
  views.focusChanged('a')
  views.alive('a1', 'a')
  clock += 60_000
  assert.equal(await views.loaded('a2', 'a', 'w'), true)
})

test('links open nothing by themselves when the storage cannot be read', async () => {
  const views = new LinkViews({ ...memoryStorage(), get: async () => Promise.reject(new Error('locked')) })
  await assert.rejects(views.loaded('v', 'a', 'w'), /locked/)
})

/** Forwards to `port`, but only once released; `reached` resolves when somebody connects. */
async function slowServer(port: number) {
  let reached: () => void = () => undefined
  const connecting = new Promise<void>((resolve) => (reached = resolve))
  let release: () => void = () => undefined
  const released = new Promise<void>((resolve) => (release = resolve))
  const server = createServer((client) => {
    client.on('error', () => undefined)
    reached()
    void released.then(() => {
      const upstream = connect(port, '127.0.0.1')
      upstream.on('error', () => client.destroy())
      client.on('close', () => upstream.destroy())
      client.pipe(upstream).pipe(client)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { port: (server.address() as AddressInfo).port, reached: connecting, release: () => release(), close: () => server.close() }
}

test('a link that connects slowly does not undo a newer one', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-commander-link-'))
  const srv = await startExecSshServer({ setsid: true })
  const slow = await slowServer(srv.port)
  const worker = await runningWorker()
  try {
    const { host } = await worker.request('hosts.save', {
      name: 'Slow', hostname: '127.0.0.1', port: slow.port,
      username: 'tester', authMethod: 'password', password: srv.password
    })
    const open = (hostId: string, id: string) =>
      worker.request('agentLink.open', { text: link({ id, right: { host: hostId, path: root } }), auto: true, view: 'v', locale: 'en' })
    const older = open(host.id, 'older').then(() => 'moved', (err: Error) => err.message)
    await slow.reached
    assert.equal((await open('local', 'newer')).status, 'shown')
    slow.release()
    assert.match(await older, /another folder was opened meanwhile/)
    const panes = await worker.request('panes.get')
    assert.equal(panes.revision, 1)
    assert.equal(panes.right.host, 'local')
  } finally {
    slow.release()
    await worker.deactivate()
    slow.close()
    await srv.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a folder the user opened while a link connects stays, and a slow link does not switch the visible tab back', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-commander-link-'))
  const srv = await startExecSshServer({ setsid: true })
  const slow = await slowServer(srv.port)
  const worker = await runningWorker()
  try {
    const save = async (name: string) =>
      (await worker.request('hosts.save', {
        name, hostname: '127.0.0.1', port: slow.port, username: 'tester', authMethod: 'password', password: srv.password
      })).host.id
    const open = (body: object) =>
      worker.request('agentLink.open', { text: link(body), auto: false, view: 'v', locale: 'en' })
    const first = open({ right: { host: await save('One'), path: root } }).then(() => 'moved', (err: Error) => err.message)
    await slow.reached
    await worker.request('session.paneMoved', { paneId: 'right' })
    // Another link, for the right pane again, and then a newer one for the left pane.
    const second = open({ right: { host: await save('Two'), path: root } })
    await open({ left: { host: 'local', path: root } })
    slow.release()
    assert.match(await first, /another folder was opened meanwhile/)
    assert.equal((await second).status, 'shown')
    const shows = worker.posts.filter((p) => p.event === 'panes.navigate').map((p) => (p.payload as { show?: string }).show)
    assert.deepEqual(shows, ['left', undefined])
    assert.equal((await worker.request('app.bootstrap', { locale: 'en' })).session.activeTab, 'local')
  } finally {
    slow.release()
    await worker.deactivate()
    slow.close()
    await srv.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a later navigation to the folder clears the marks a link left for a panel that opens', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-commander-link-'))
  await writeFile(join(root, 'a.log'), '')
  const worker = await runningWorker()
  try {
    const left = { host: 'local', path: root }
    await worker.request('agentLink.open', { text: link({ left: { ...left, select: ['a.log'] } }), auto: false, view: 'v', locale: 'en' })
    await worker.request('panes.navigate', { left })
    assert.equal((await worker.request('app.bootstrap', { locale: 'en' })).pendingMarks?.left, undefined)
  } finally {
    await worker.deactivate()
    await rm(root, { recursive: true, force: true })
  }
})
