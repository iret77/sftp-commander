import './helpers/isolated-home.ts'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import '../src/protocol.ts'
import * as workerMod from '../dist/worker.mjs'
import { startExecSshServer } from './helpers/exec-ssh-server.ts'
import { newWorker, type Worker, withRemote } from './helpers/worker.ts'

async function tempTree(): Promise<{ root: string; a: string; b: string; file: string; link: string; done: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'sftp-commander-nav-'))
  const a = join(root, 'a')
  const b = join(root, 'b')
  await mkdir(a)
  await mkdir(b)
  const file = join(root, 'notes.txt')
  await writeFile(file, 'not a folder')
  const link = join(root, 'link-to-b')
  await symlink(b, link)
  return { root, a, b, file, link, done: () => rm(root, { recursive: true, force: true }) }
}

function navPosts(worker: Worker) {
  return worker.posts.filter((p) => p.event === 'panes.navigate').map((p) => p.payload as { revision: number })
}

async function refused(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    const e = err as { code?: string; message?: string }
    assert.equal(e.code, 'invalid_params')
    assert.match(String(e.message), pattern)
    return true
  })
}

test('panes.navigate moves both local panes to their own canonical folders under one new revision', async () => {
  const tree = await tempTree()
  const worker = await newWorker()
  try {
    const res = await worker.request('panes.navigate', {
      left: { host: 'local', path: tree.a },
      right: { host: 'local', path: tree.link }
    })
    assert.equal(res.ok, true)
    assert.equal(res.revision, 1)
    assert.deepEqual(res.left, { host: 'local', endpoint: { kind: 'local' }, path: tree.a })
    // The symlink resolves to the folder it points at.
    assert.deepEqual(res.right, { host: 'local', endpoint: { kind: 'local' }, path: tree.b })

    const panes = await worker.request('panes.get')
    assert.equal(panes.revision, 1)
    assert.deepEqual(panes.left, { host: 'local', endpoint: { kind: 'local' }, path: tree.a, revision: 1 })
    assert.deepEqual(panes.right, { host: 'local', endpoint: { kind: 'local' }, path: tree.b, revision: 1 })
    assert.deepEqual(navPosts(worker), [{ revision: 1, left: res.left, right: res.right }])

    // host left out: the pane keeps its endpoint; only that pane moves.
    const second = await worker.request('panes.navigate', { right: { path: tree.a } })
    assert.equal(second.revision, 2)
    const after = await worker.request('panes.get')
    assert.equal(after.left.path, tree.a)
    assert.equal(after.left.revision, 1)
    assert.equal(after.right.path, tree.a)
    assert.equal(after.right.revision, 2)

    // A panel opened later bootstraps straight into the navigated folders.
    const boot = await worker.request('app.bootstrap', { locale: 'en' })
    assert.equal(boot.session.navRevision, 2)
    assert.deepEqual(boot.session.rightLocation, { endpoint: { kind: 'local' }, path: tree.a })
  } finally {
    await worker.deactivate()
    await tree.done()
  }
})

test('panes.navigate validates both panes before it changes anything', async () => {
  const tree = await tempTree()
  const worker = await newWorker()
  try {
    await worker.request('panes.navigate', { left: { host: 'local', path: tree.a }, right: { host: 'local', path: tree.b } })
    const before = await worker.request('panes.get')
    const postsBefore = navPosts(worker).length
    const host = (
      await worker.request('hosts.save', {
        name: 'Build box',
        hostname: '127.0.0.1',
        port: 1,
        username: 'tester',
        authMethod: 'agent'
      })
    ).host

    const cases: [unknown, RegExp][] = [
      // a valid left pane next to a right pane that is refused
      [{ left: { host: 'local', path: tree.b }, right: { host: 'local', path: join(tree.root, 'missing') } }, /right pane: no such folder/],
      [{ left: { host: 'local', path: tree.b }, right: { host: 'local', path: tree.file } }, /right pane: not a folder/],
      [{ left: { host: 'local', path: join(tree.root, 'missing') }, right: { host: 'local', path: tree.a } }, /left pane: no such folder/],
      // hosts match by their exact id only: never by name or a part of the id
      [{ left: { host: 'local', path: tree.b }, right: { host: 'Build box', path: '/' } }, /unknown host id "Build box"/],
      [{ left: { host: 'local', path: tree.b }, right: { host: host.id.slice(0, -1), path: '/' } }, /unknown host id/],
      [{ right: { host: host.id.toUpperCase(), path: '/' } }, new RegExp(`known host ids: .*${host.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)],
      [{ left: { host: 'local', path: 'relative/dir' } }, /must be absolute/],
      [{ left: { host: 'local', path: `${tree.a}\u0000x` } }, /control characters/],
      [{ left: { host: 'local', path: '   ' } }, /non-empty/],
      [{ left: { host: 'local', path: tree.a }, top: true }, /unknown field "top"/],
      [{ openPanel: true }, /at least one of left and right/],
      [{ left: { host: 'local', path: tree.a }, openPanel: 'yes' }, /openPanel must be a boolean/]
    ]
    for (const [input, pattern] of cases) {
      await refused(worker.request('panes.navigate', input as never), pattern)
    }
    assert.deepEqual(await worker.request('panes.get'), before, 'no refused request changed a pane')
    assert.equal(navPosts(worker).length, postsBefore, 'no refused request told the panels anything')
  } finally {
    await worker.deactivate()
    await tree.done()
  }
})

test('the right pane without a host needs one; it never falls back to a home folder', async () => {
  const tree = await tempTree()
  const worker = await newWorker()
  try {
    await refused(worker.request('panes.navigate', { right: { path: tree.a } }), /right pane: the pane shows no host yet/)
    const panes = await worker.request('panes.get')
    assert.deepEqual(panes.right, { host: null, endpoint: null, path: null, revision: 0 })
  } finally {
    await worker.deactivate()
    await tree.done()
  }
})

test('listing a folder never writes the panes, and a save from before a navigation is dropped', async () => {
  const tree = await tempTree()
  const worker = await newWorker()
  try {
    await worker.request('panes.navigate', { left: { host: 'local', path: tree.a } })
    // A listing the panel asked for before the navigation answers after it.
    await worker.request('fs.list', { side: 'local', path: tree.b })
    assert.equal((await worker.request('panes.get')).left.path, tree.a)
    // The panel committed that listing and saves it with the revision it knew then.
    const stale = await worker.request('session.savePane', {
      paneId: 'left',
      endpoint: { kind: 'local' },
      path: tree.b,
      baseRevision: 0
    })
    assert.equal(stale.accepted, false)
    assert.equal((await worker.request('panes.get')).left.path, tree.a)
    // session.save cannot move a pane at all.
    await worker.request('session.save', {
      leftEndpoint: { kind: 'remote', hostId: 'h' },
      leftLocation: { endpoint: { kind: 'local' }, path: tree.b },
      navRevision: 0
    } as never)
    const panes = await worker.request('panes.get')
    assert.equal(panes.revision, 1)
    assert.deepEqual(panes.left, { host: 'local', endpoint: { kind: 'local' }, path: tree.a, revision: 1 })
    // With the navigation applied, the panel moves the pane again.
    const fresh = await worker.request('session.savePane', {
      paneId: 'left',
      endpoint: { kind: 'local' },
      path: tree.b,
      baseRevision: 1
    })
    assert.equal(fresh.accepted, true)
    assert.equal((await worker.request('panes.get')).left.path, tree.b)
  } finally {
    await worker.deactivate()
    await tree.done()
  }
})

test('a navigated pane survives a restart of the worker, and older sessions still load', async () => {
  const worker = await mountWorker(workerMod, {
    host: mockHost({
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      },
      storage: {
        'sftp.session.v1': {
          lastHostId: 'x',
          wasConnected: true,
          lastLocalPath: '/legacy/local',
          remotePathsByHost: { x: '/legacy/remote' },
          activeTab: 'local',
          leftEndpoint: { kind: 'local' },
          rightEndpoint: { kind: 'remote', hostId: 'x' },
          navRevision: 3,
          paneRevisions: { left: 3, right: 0 },
          leftLocation: { endpoint: { kind: 'local' }, path: '/agent/target' }
        }
      }
    })
  })
  try {
    const panes = await worker.request('panes.get')
    assert.equal(panes.revision, 3)
    assert.deepEqual(panes.left, { host: 'local', endpoint: { kind: 'local' }, path: '/agent/target', revision: 3 })
    // No location stored for the right pane: it gets the host's folder from the older format.
    assert.deepEqual(panes.right, { host: 'x', endpoint: { kind: 'remote', hostId: 'x' }, path: '/legacy/remote', revision: 0 })
  } finally {
    await worker.deactivate()
  }
})

test('remote panes: exact host id, canonical folder, independent folders on one host, nothing changed on a refusal', async () => {
  const tree = await tempTree()
  try {
    await withRemote(false, tree.root, async (worker, remote) => {
      const res = await worker.request('panes.navigate', {
        left: { host: remote.hostId, path: tree.a },
        right: { host: remote.hostId, path: tree.b }
      })
      assert.deepEqual(res.left, { host: remote.hostId, endpoint: { kind: 'remote', hostId: remote.hostId }, path: tree.a })
      assert.deepEqual(res.right, { host: remote.hostId, endpoint: { kind: 'remote', hostId: remote.hostId }, path: tree.b })
      const panes = await worker.request('panes.get')
      assert.equal(panes.left.path, tree.a)
      assert.equal(panes.right.path, tree.b, 'two panes on one host keep their own folders')

      const before = await worker.request('panes.get')
      await refused(
        worker.request('panes.navigate', {
          left: { host: 'local', path: tree.b },
          right: { host: remote.hostId, path: join(tree.root, 'missing') }
        }),
        /right pane: no such folder/
      )
      await refused(
        worker.request('panes.navigate', { left: { path: tree.file } }),
        /left pane: not a folder/
      )
      assert.deepEqual(await worker.request('panes.get'), before)
    })
  } finally {
    await tree.done()
  }
})

test('a host that is not connected yet is connected on demand and reported connected to the panels', async () => {
  const tree = await tempTree()
  const srv = await startExecSshServer()
  const worker = await newWorker()
  try {
    const host = (
      await worker.request('hosts.save', {
        name: 'On demand',
        hostname: '127.0.0.1',
        port: srv.port,
        username: 'tester',
        authMethod: 'password',
        password: srv.password
      })
    ).host
    const res = await worker.request('panes.navigate', { right: { host: host.id, path: tree.a } })
    assert.equal(res.right?.path, tree.a)
    const states = worker.posts.filter((p) => p.event === 'hostStates.updated').at(-1)?.payload as
      | Record<string, { state: string; remoteHome?: string }>
      | undefined
    assert.equal(states?.[host.id]?.state, 'connected')
    // The state reaches the panels before the navigation, so they list without connecting again.
    const order = worker.posts.map((p) => p.event)
    assert.ok(order.lastIndexOf('hostStates.updated') < order.lastIndexOf('panes.navigate'))
    const list = await worker.request('fs.list', { side: 'remote', hostId: host.id, path: tree.a })
    assert.equal(list.path, tree.a)
  } finally {
    await worker.deactivate()
    await srv.close()
    await tree.done()
  }
})

test('a remote folder that can be entered but not listed is refused', async () => {
  const tree = await tempTree()
  await chmod(tree.a, 0o311)
  try {
    await withRemote(true, tree.b, async (worker, { hostId }) => {
      await refused(worker.request('panes.navigate', { right: { host: hostId, path: tree.a } }), /right pane: cannot list/)
      assert.equal((await worker.request('panes.navigate', { right: { host: hostId, path: tree.b } })).ok, true)
    })
  } finally {
    await chmod(tree.a, 0o755)
    await tree.done()
  }
})
