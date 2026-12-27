import './helpers/isolated-home.ts'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import '../src/protocol.ts'
import * as workerMod from '../dist/worker.mjs'
import { startExecSshServer } from './helpers/exec-ssh-server.ts'

// A stand-in Orca CLI for host discovery; `setOrcaHosts` changes the SSH hosts it lists.
const root = await mkdtemp(join(tmpdir(), 'sftp-commander-order-'))
after(() => rm(root, { recursive: true, force: true }))
const orcaCli = join(root, 'orca')
await writeFile(orcaCli, `#!/bin/sh\n[ "$1 $2" = "host list" ] && cat "${root}/hosts.json" || exit 1\n`)
await chmod(orcaCli, 0o755)
process.env.ORCA_CLI_COMMAND = orcaCli
const setOrcaHosts = (hosts: { name: string; id: string; connected?: boolean; connectionStatus?: string }[]) =>
  writeFile(
    join(root, 'hosts.json'),
    JSON.stringify({ ok: true, result: { hosts: hosts.map((h) => ({ kind: 'ssh', ...h })) } })
  )

const a = join(root, 'a')
const b = join(root, 'b')
await mkdir(a)
await mkdir(b)

const workspace = (id: string, path: string, hostId: string) => ({ id, name: id, path, branch: 'main', hostId, kind: 'worktree' })
const focus = (id: string) => ({ context: { workspaceId: id, branch: 'main', displayName: id, terminals: [] } })

async function mount(workspaces: ReturnType<typeof workspace>[] = []) {
  const worker = await mountWorker(workerMod, {
    host: mockHost({
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces, truncated: false },
        'statusBar.update': { ok: true },
        'notifications.show': { delivered: true }
      }
    })
  })
  await worker.request('app.bootstrap', { locale: 'en' })
  return worker
}
type Worker = Awaited<ReturnType<typeof mount>>

/** Orca answers `workspace.list` only once the returned function is called. */
function holdWorkspaceList(worker: Worker, workspaces: ReturnType<typeof workspace>[]): () => void {
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  worker.host.respond('workspace.list', () => gate.then(() => ({ workspaces, truncated: false })))
  return release
}
const lastFollow = (worker: Worker) =>
  worker.posts.filter((p) => p.event === 'workspace.follow').at(-1)!.payload as { jump: boolean; asked?: number }

test('a focus change that resolves after a newer navigation of its pane moves no pane', async () => {
  await setOrcaHosts([])
  const rows = [workspace('ws', b, 'local')]
  const worker = await mount(rows)
  /** `move` happens while the focus change to `ws` is still being resolved; answers whether it jumps. */
  const jumpsAfter = async (move: () => Promise<unknown>, applied: () => boolean): Promise<boolean> => {
    await worker.emit('workspace.changed', { context: null })
    const release = holdWorkspaceList(worker, rows)
    const changed = worker.emit('workspace.changed', focus('ws'))
    // The test host answers a request only once no host call is pending, so its effect counts here.
    const moved = move()
    const deadline = Date.now() + 5000
    do await new Promise((r) => setTimeout(r, 5))
    while (!applied() && Date.now() < deadline)
    release()
    await Promise.all([changed, moved])
    return lastFollow(worker).jump
  }
  const told = () => worker.posts.some((p) => p.event === 'panes.navigate')
  try {
    assert.equal(await jumpsAfter(() => worker.request('panes.navigate', { left: { host: 'local', path: a } }), told), false)
    assert.equal(await jumpsAfter(() => worker.request('session.paneMoved', { paneId: 'left' }), () => true), false)
    // Only the pane the workspace belongs to counts.
    assert.equal(await jumpsAfter(() => worker.request('session.paneMoved', { paneId: 'right' }), () => true), true)
  } finally {
    await worker.deactivate()
  }
})

test('a workspace jump the panel reports late does not refuse a navigation asked for after the focus change', async () => {
  await setOrcaHosts([])
  const worker = await mount([workspace('ws', b, 'local')])
  try {
    await worker.emit('workspace.changed', focus('ws'))
    const { jump, asked } = lastFollow(worker)
    assert.equal(jump, true)
    await worker.request('panes.navigate', { left: { host: 'local', path: a } })
    // The next request is still being checked when the panel starts the older jump.
    const navigation = worker.request('panes.navigate', { left: { host: 'local', path: b } })
    await worker.request('session.paneMoved', { paneId: 'left', asked })
    assert.equal((await navigation).ok, true)
  } finally {
    await worker.deactivate()
  }
})

test('a workspace on a host paired just now: the panels get the host before the jump to it', async () => {
  await setOrcaHosts([{ name: 'dev', id: 'ssh-1', connected: true }])
  const worker = await mount([workspace('ws', '/srv/new', 'ssh:ssh-2')])
  try {
    await setOrcaHosts([
      { name: 'dev', id: 'ssh-1', connected: true },
      { name: 'fresh', id: 'ssh-2', connected: true }
    ])
    const before = worker.posts.length
    await worker.emit('workspace.changed', focus('ws'))
    const posts = worker.posts.slice(before)
    const jump = posts.findIndex((p) => p.event === 'workspace.follow')
    assert.equal((posts[jump].payload as { target: { hostId: string } }).target.hostId, 'orca-ssh:ssh-2')
    const told = posts.slice(0, jump)
    const hosts = told.find((p) => p.event === 'hosts.updated')?.payload as { hosts: { id: string }[] } | undefined
    assert.ok(hosts?.hosts.some((h) => h.id === 'orca-ssh:ssh-2'), 'the new host is listed')
    const states = told.find((p) => p.event === 'hostStates.updated')?.payload as Record<string, { state: string }> | undefined
    assert.equal(states?.['orca-ssh:ssh-2']?.state, 'connected')
  } finally {
    await worker.deactivate()
  }
})

test('a session change that cannot be stored moves no pane and does not count afterwards', async () => {
  await setOrcaHosts([])
  const worker = await mount()
  try {
    await worker.request('panes.navigate', { left: { host: 'local', path: a } })
    const before = await worker.request('panes.get')
    const posts = worker.posts.length
    worker.host.respond('storage.set', () => {
      throw hostError('internal_error', 'disk full')
    })
    await assert.rejects(worker.request('panes.navigate', { left: { host: 'local', path: b } }), /disk full/)
    await assert.rejects(
      worker.request('session.savePane', { paneId: 'left', endpoint: { kind: 'local' }, path: b, baseRevision: 1 }),
      /disk full/
    )
    assert.deepEqual(await worker.request('panes.get'), before)
    assert.ok(!worker.posts.slice(posts).some((p) => p.event === 'panes.navigate'))
  } finally {
    await worker.deactivate()
  }
})

test("a session an agent's navigation opened outlives Orca's own connection to the host", async () => {
  const srv = await startExecSshServer()
  await setOrcaHosts([{ name: 'dev', id: 'ssh-1', connected: false }])
  const worker = await mount()
  const id = 'orca-ssh:ssh-1'
  const orcaReports = async (connectionStatus: string) => {
    await setOrcaHosts([{ name: 'dev', id: 'ssh-1', connected: connectionStatus === 'connected', connectionStatus }])
    return (await worker.request('hosts.list')).hostStates[id]?.state
  }
  try {
    await worker.request('hosts.save', {
      id,
      name: 'dev',
      hostname: '127.0.0.1',
      port: srv.port,
      username: 'tester',
      authMethod: 'password',
      password: srv.password,
      // a small folder: the test server lists a whole folder in one SFTP packet
      defaultRemotePath: a
    })
    // Orca has disconnected from the host before the agent's request, or does so after it.
    for (const first of ['disconnected', 'connected']) {
      await worker.request('connection.disconnect', { hostId: id })
      // A connect clears the user's own disconnect; it goes with Orca's connection again below.
      await orcaReports('connected')
      await worker.request('connection.connect', { hostId: id })
      assert.equal(await orcaReports('disconnected'), 'disconnected', "a session that came with Orca's connection ends with it")
      await orcaReports(first)
      await worker.request('panes.navigate', { right: { host: id, path: a } })
      assert.equal(await orcaReports('connecting'), 'connected', first)
      assert.equal(await orcaReports('disconnected'), 'connected', first)
      assert.equal((await worker.request('fs.list', { side: 'remote', hostId: id, path: a })).path, a)
    }
  } finally {
    await worker.deactivate()
    await srv.close()
  }
})

test('a missing key file is not reported as a missing folder', async () => {
  await setOrcaHosts([{ name: 'dev', id: 'ssh-1', connected: true }])
  const worker = await mount()
  try {
    const key = join(root, 'no-such-key')
    await worker.request('hosts.save', {
      id: 'orca-ssh:ssh-1',
      name: 'dev',
      hostname: '127.0.0.1',
      port: 1,
      username: 'tester',
      authMethod: 'key',
      identityFile: key
    })
    await assert.rejects(worker.request('fs.list', { side: 'remote', hostId: 'orca-ssh:ssh-1', path: '/srv' }), (err) => {
      const { message } = err as Error
      assert.match(message, /no-such-key/)
      assert.ok(!message.includes('Folder does not exist'), message)
      return true
    })
  } finally {
    await worker.deactivate()
  }
})

test('a click while a navigation is being stored wins: the pane stays and its saves count', async () => {
  await setOrcaHosts([])
  const worker = await mount()
  try {
    let stored!: () => void
    let storing!: () => void
    const reached = new Promise<void>((r) => (storing = r))
    const gate = new Promise<void>((r) => (stored = r))
    worker.host.respond('storage.set', () => {
      storing()
      return gate.then(() => ({ ok: true }) as never)
    })
    const navigation = worker.request('panes.navigate', { left: { host: 'local', path: b } })
    navigation.catch(() => undefined)
    await reached
    const click = worker.request('session.paneMoved', { paneId: 'left' })
    await new Promise((r) => setTimeout(r, 20))
    stored()
    await click
    await assert.rejects(navigation, /moved again/)
    const event = worker.posts.filter((p) => p.event === 'panes.navigate').at(-1)!.payload as { revision: number; left?: unknown; keep?: string[] }
    assert.equal(event.left, undefined)
    assert.deepEqual(event.keep, ['left'])
    const saved = await worker.request('session.savePane', { paneId: 'left', endpoint: { kind: 'local' }, path: a, baseRevision: event.revision })
    assert.equal(saved.accepted, true)
  } finally {
    await worker.deactivate()
  }
})
