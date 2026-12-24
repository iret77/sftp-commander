import './helpers/isolated-home.ts'
import { connect, createServer, type AddressInfo } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import '../src/protocol.ts'
import type { WorkspaceFollowTarget } from '../src/shared/workspace-follow.ts'
import { loadedWithoutClick, parseAgentLink, rememberLink } from '../src/worker/agent-link.ts'
import { startExecSshServer } from './helpers/exec-ssh-server.ts'
import { newWorker, type Worker } from './helpers/worker.ts'

/** A worker that started long ago: right after a start, a loaded view does not count as a click. */
async function runningWorker(): Promise<Worker> {
  const now = Date.now
  Date.now = () => now() - 60_000
  try {
    return await newWorker()
  } finally {
    Date.now = now
  }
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
    await assert.rejects(worker.request('agentLink.open', { text: text(['a.log', 'gone.log']), auto: true, locale: 'de' }), /^Error: Nicht gefunden in .*: gone\.log$/)
    assert.equal((await worker.request('panes.get')).revision, 0)

    const shown = await worker.request('agentLink.open', { text: text(['a.log']), auto: true, locale: 'en' })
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
    const open = (body: string, auto: boolean) => worker.request('agentLink.open', { text: body, auto, locale: 'en' })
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

test('a new text waits for the button when Orca just started or the user returned to the workspace', async () => {
  assert.equal(loadedWithoutClick(100_000, 95_000, 0), true)
  assert.equal(loadedWithoutClick(100_000, 0, 98_000), true)
  assert.equal(loadedWithoutClick(100_000, 0, 90_000), false)

  const root = await mkdtemp(join(tmpdir(), 'sftp-commander-link-'))
  const worker = await runningWorker()
  try {
    const context = (id: string) => ({ context: { workspaceId: id, branch: 'main', displayName: id, terminals: [] } })
    await worker.emit('workspace.changed', context('a'))
    await worker.emit('workspace.changed', context('b'))
    const text = link({ id: '1', left: { host: 'local', path: root } })
    const open = (auto: boolean) => worker.request('agentLink.open', { text, auto, locale: 'en' })
    assert.equal((await open(true)).status, 'held')
    assert.equal((await worker.request('panes.get')).revision, 0)
    assert.equal((await open(false)).status, 'shown')
  } finally {
    await worker.deactivate()
    await rm(root, { recursive: true, force: true })
  }
})

test('a link that connects slowly does not undo a newer one', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-commander-link-'))
  const srv = await startExecSshServer({ setsid: true })
  let reached: () => void = () => undefined
  const connecting = new Promise<void>((resolve) => (reached = resolve))
  let release: () => void = () => undefined
  const released = new Promise<void>((resolve) => (release = resolve))
  const slow = createServer((client) => {
    client.on('error', () => undefined)
    reached()
    void released.then(() => {
      const upstream = connect(srv.port, '127.0.0.1')
      upstream.on('error', () => client.destroy())
      client.on('close', () => upstream.destroy())
      client.pipe(upstream).pipe(client)
    })
  })
  await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve))
  const worker = await runningWorker()
  try {
    const { host } = await worker.request('hosts.save', {
      name: 'Slow', hostname: '127.0.0.1', port: (slow.address() as AddressInfo).port,
      username: 'tester', authMethod: 'password', password: srv.password
    })
    const open = (hostId: string, id: string) =>
      worker.request('agentLink.open', { text: link({ id, right: { host: hostId, path: root } }), auto: true, locale: 'en' })
    const older = open(host.id, 'older').then(() => 'moved', (err: Error) => err.message)
    await connecting
    assert.equal((await open('local', 'newer')).status, 'shown')
    release()
    assert.match(await older, /a later request moved them/)
    const panes = await worker.request('panes.get')
    assert.equal(panes.revision, 1)
    assert.equal(panes.right.host, 'local')
  } finally {
    release()
    await worker.deactivate()
    slow.close()
    await srv.close()
    await rm(root, { recursive: true, force: true })
  }
})
