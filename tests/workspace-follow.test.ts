import './helpers/isolated-home.ts'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import '../src/protocol.ts'
import { addBookmark, findBookmark, normalizeBookmarkPath } from '../src/shared/bookmarks.ts'
import type { HostProfile } from '../src/shared/types.ts'
import {
  findFocusedWorkspace,
  mapOrcaHostId,
  type OrcaWorkspaceRow,
  parseWorktreeId,
  type WorkspaceFollowTarget
} from '../src/shared/workspace-follow.ts'
import * as workerMod from '../dist/worker.mjs'

// A stand-in Orca CLI for host discovery: one Orca SSH host and one Remote Orca Server.
const orcaDir = await mkdtemp(join(tmpdir(), 'sftp-commander-follow-orca-'))
const orcaCli = join(orcaDir, 'orca')
await writeFile(
  join(orcaDir, 'hosts.json'),
  JSON.stringify({
    ok: true,
    result: {
      hosts: [
        { kind: 'ssh', name: 'dev', id: 'ssh-1', connected: true },
        { kind: 'environment', name: 'staging', id: 'env-1', connected: true }
      ]
    }
  })
)
await writeFile(
  join(orcaDir, 'envs.json'),
  JSON.stringify({
    ok: true,
    result: {
      environments: [{ id: 'env-1', name: 'staging', endpoints: [{ id: 'w', kind: 'websocket', endpoint: 'ws://192.0.2.7:6768' }] }]
    }
  })
)
await writeFile(
  orcaCli,
  `#!/bin/sh\ncase "$1 $2" in\n  "host list") cat "${orcaDir}/hosts.json" ;;\n  "environment list") cat "${orcaDir}/envs.json" ;;\n  *) exit 1 ;;\nesac\n`
)
await chmod(orcaCli, 0o755)
process.env.ORCA_CLI_COMMAND = orcaCli
after(async () => {
  await rm(orcaDir, { recursive: true, force: true })
})

const ROWS: OrcaWorkspaceRow[] = [
  { id: 'ws-local', name: 'Umzug', path: '/home/me/orca/workspaces/app/Umzug', branch: 'umzug', hostId: 'local' },
  { id: 'ws-dev', name: 'Api', path: '/srv/www/api', branch: 'main', hostId: 'ssh:ssh-1' },
  { id: 'ws-staging', name: 'Stage', path: '/opt/stage', branch: 'stage', hostId: 'runtime:env-1' },
  { id: 'ws-gone', name: 'Gone', path: '/srv/gone', branch: 'gone', hostId: 'ssh:no-such-target' },
  // A workspace on a paired Orca server, as `workspace.list` names it (see PAIRED_ID)
  {
    id: 'identity:wt2:runtime:env-1:inst-1',
    name: 'Paired',
    path: '/home/me/orca/workspaces/x/Paired',
    branch: 'paired',
    hostId: 'runtime:env-1',
    projectId: 'repo-1'
  }
]

/** How the context names the paired-server workspace: its plain worktree id, `<projectId>::<path>`. */
const PAIRED_ID = 'repo-1::/home/me/orca/workspaces/x/Paired'

function context(workspaceId: string, terminals: { id: string }[] = []) {
  const row = ROWS.find((r) => r.id === workspaceId)!
  return { context: { workspaceId, branch: row.branch ?? '', displayName: row.name, terminals } }
}

async function mountFollowWorker(readContext: unknown = null) {
  const worker = await mountWorker(workerMod, {
    host: mockHost({
      results: {
        'workspace.readContext': readContext,
        'workspace.list': { workspaces: ROWS.map((r) => ({ ...r, kind: 'worktree' })), truncated: false },
        'statusBar.update': { ok: true },
        'notifications.show': { delivered: true }
      }
    })
  })
  await worker.request('app.bootstrap', { locale: 'en' })
  return worker
}

type FollowPost = { target: WorkspaceFollowTarget | null; jump: boolean }
const followPosts = (worker: Awaited<ReturnType<typeof mountFollowWorker>>): FollowPost[] =>
  worker.posts.filter((p) => p.event === 'workspace.follow').map((p) => p.payload as FollowPost)

test('mapOrcaHostId maps Orca host ids to the plugin host profiles', () => {
  const hosts = [
    { id: 'orca-ssh:ssh-1', name: 'dev', kind: 'orca-ssh' },
    { id: 'orca-env:env-1', name: 'staging', kind: 'orca-env', orcaEnvironmentId: 'env-1' },
    { id: 'orca-env:env-2', name: 'tunnelled', kind: 'orca-env', orcaEnvironmentId: 'env-2', orcaSshTargetId: 'ssh-2' },
    { id: 'manual:x', name: 'manual', kind: 'manual' }
  ] as HostProfile[]
  assert.deepEqual(mapOrcaHostId('local', hosts), { kind: 'local' })
  assert.deepEqual(mapOrcaHostId(null, hosts), { kind: 'local' })
  assert.equal(mapOrcaHostId('ssh:ssh-1', hosts)?.kind, 'remote')
  const ssh = mapOrcaHostId('ssh:ssh-1', hosts)
  assert.equal(ssh?.kind === 'remote' ? ssh.host.id : null, 'orca-ssh:ssh-1')
  const env = mapOrcaHostId('runtime:env-1', hosts)
  assert.equal(env?.kind === 'remote' ? env.host.id : null, 'orca-env:env-1')
  // An SSH target that Orca only lists as the tunnel of a Remote Orca Server
  const tunnel = mapOrcaHostId('ssh:ssh-2', hosts)
  assert.equal(tunnel?.kind === 'remote' ? tunnel.host.id : null, 'orca-env:env-2')
  assert.equal(mapOrcaHostId('ssh:unknown', hosts), null)
  assert.equal(mapOrcaHostId('runtime:unknown', hosts), null)
})

test('findFocusedWorkspace matches by id, or by a unique name when Orca leaves the id out', () => {
  assert.equal(findFocusedWorkspace({ workspaceId: 'ws-dev', branch: 'main', displayName: 'Api' }, ROWS)?.id, 'ws-dev')
  assert.equal(findFocusedWorkspace({ workspaceId: 'missing', branch: 'main', displayName: 'Api' }, ROWS), null)
  assert.equal(findFocusedWorkspace({ branch: 'stage', displayName: 'Stage' }, ROWS)?.id, 'ws-staging')
  const twins = [...ROWS, { ...ROWS[1], id: 'ws-dev-2' }]
  assert.equal(findFocusedWorkspace({ branch: 'main', displayName: 'Api' }, twins), null)
  assert.equal(findFocusedWorkspace(null, ROWS), null)
})

test('findFocusedWorkspace finds a paired-server workspace whose context id differs from its list id', () => {
  const ctx = { workspaceId: PAIRED_ID, branch: 'paired', displayName: 'Paired' }
  assert.equal(findFocusedWorkspace(ctx, ROWS)?.id, 'identity:wt2:runtime:env-1:inst-1')
  // The same folder on two hosts: the row of the context's project, else none.
  const elsewhere = { ...ROWS[4], id: 'identity:wt2:ssh:ssh-1:inst-9', hostId: 'ssh:ssh-1', projectId: 'repo-9' }
  assert.equal(findFocusedWorkspace(ctx, [...ROWS, elsewhere])?.id, 'identity:wt2:runtime:env-1:inst-1')
  const twin = { ...elsewhere, projectId: 'repo-1' }
  assert.equal(findFocusedWorkspace(ctx, [...ROWS, twin]), null)
  // The same folder in another project is another workspace; an Orca that names no project still finds it.
  assert.equal(findFocusedWorkspace(ctx, [elsewhere]), null)
  assert.equal(findFocusedWorkspace(ctx, [{ ...elsewhere, projectId: undefined }])?.hostId, 'ssh:ssh-1')
  // An id that is neither listed nor a worktree id finds nothing, even with a matching name.
  assert.equal(findFocusedWorkspace({ workspaceId: 'identity:other', branch: 'paired', displayName: 'Paired' }, ROWS), null)
  // A context branch given as a full ref still matches the row's short branch.
  assert.equal(findFocusedWorkspace({ branch: 'refs/heads/stage', displayName: 'Stage' }, ROWS)?.id, 'ws-staging')
  assert.equal(parseWorktreeId(PAIRED_ID)?.path, '/home/me/orca/workspaces/x/Paired')
  assert.equal(parseWorktreeId('identity:wt2:local:x'), null)
  assert.equal(parseWorktreeId('folder-1'), null)
})

test('the worker follows a paired-server workspace to its host instead of calling the host unknown', async () => {
  const worker = await mountFollowWorker()
  try {
    await worker.emit('workspace.changed', {
      context: { workspaceId: PAIRED_ID, branch: 'paired', displayName: 'Paired', terminals: [] }
    })
    const posts = followPosts(worker)
    const last = posts[posts.length - 1]
    assert.equal(last.jump, true)
    assert.equal(last.target?.kind, 'remote')
    assert.equal(last.target?.hostId, 'orca-env:env-1')
    assert.equal(last.target?.path, '/home/me/orca/workspaces/x/Paired')
  } finally {
    await worker.deactivate()
  }
})

test('the worker moves panes only when the focused workspace changes, mapped to its host and folder', async () => {
  const worker = await mountFollowWorker()
  try {
    // Orca replays the current context (here: none focused) to a new subscriber: a baseline, not a jump.
    let posts = followPosts(worker)
    assert.equal(posts.length, 1)
    assert.deepEqual(posts[0], { target: null, jump: false })

    await worker.emit('workspace.changed', context('ws-local'))
    posts = followPosts(worker)
    assert.equal(posts.length, 2)
    assert.equal(posts[1].jump, true)
    assert.equal(posts[1].target?.kind, 'local')
    assert.equal(posts[1].target?.path, '/home/me/orca/workspaces/app/Umzug')
    assert.equal(posts[1].target?.name, 'Umzug')

    // A terminal opened in the same workspace is no workspace change.
    await worker.emit('workspace.changed', context('ws-local', [{ id: 'term-1' }]))
    assert.equal(followPosts(worker).length, 2)

    await worker.emit('workspace.changed', context('ws-dev'))
    posts = followPosts(worker)
    assert.equal(posts.length, 3)
    assert.equal(posts[2].jump, true)
    assert.equal(posts[2].target?.kind, 'remote')
    assert.equal(posts[2].target?.hostId, 'orca-ssh:ssh-1')
    assert.equal(posts[2].target?.hostName, 'dev')
    assert.equal(posts[2].target?.path, '/srv/www/api')

    await worker.emit('workspace.changed', context('ws-staging'))
    posts = followPosts(worker)
    assert.equal(posts[3].target?.hostId, 'orca-env:env-1')
    assert.equal(posts[3].target?.path, '/opt/stage')

    // A host the plugin has no profile for: reported as unknown, so the panel shows a notice.
    await worker.emit('workspace.changed', context('ws-gone'))
    posts = followPosts(worker)
    assert.equal(posts[4].jump, true)
    assert.equal(posts[4].target?.kind, 'unknown')
    assert.equal(posts[4].target?.hostId, null)
    assert.equal(posts[4].target?.orcaHostId, 'ssh:no-such-target')

    // No workspace in focus: nothing to jump to.
    await worker.emit('workspace.changed', { context: null })
    posts = followPosts(worker)
    assert.equal(posts.length, 6)
    assert.deepEqual(posts[5], { target: null, jump: false })

    // The existing workspace hint stays.
    assert.ok(worker.posts.some((p) => p.event === 'workspace.follow'))
  } finally {
    await worker.deactivate()
  }
})

test('workspace.follow.current reports the focused workspace, workspace.follow.flags the persisted flags', async () => {
  const worker = await mountFollowWorker(context('ws-dev').context)
  try {
    const first = await worker.request('workspace.follow.current')
    assert.equal(first.target?.kind, 'remote')
    assert.equal(first.target?.hostId, 'orca-ssh:ssh-1')
    assert.deepEqual(await worker.request('workspace.follow.flags'), { left: true, right: true }, 'both panes follow by default')

    await worker.request('session.save', { followWorkspace: { left: false, right: true } })
    assert.deepEqual(await worker.request('workspace.follow.flags'), { left: false, right: true })
    const stored = worker.host.data().storage['sftp.session.v1'] as { followWorkspace?: unknown }
    assert.deepEqual(stored.followWorkspace, { left: false, right: true })

    // Orca replayed the focused workspace when the worker subscribed: reported, but no jump.
    const posts = followPosts(worker)
    assert.equal(posts.length, 1)
    assert.equal(posts[0].jump, false)
    assert.equal(posts[0].target?.hostId, 'orca-ssh:ssh-1')
    await worker.emit('workspace.changed', context('ws-dev', [{ id: 'term-2' }]))
    assert.equal(followPosts(worker).length, 1)
  } finally {
    await worker.deactivate()
  }
})

test('the follow flags survive a restart of the worker', async () => {
  const worker = await mountWorker(workerMod, {
    host: mockHost({
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      },
      storage: { 'sftp.session.v1': { followWorkspace: { left: true, right: false } } }
    })
  })
  try {
    const res = await worker.request('workspace.follow.current')
    assert.equal(res.target, null)
    assert.deepEqual(await worker.request('workspace.follow.flags'), { left: true, right: false })
  } finally {
    await worker.deactivate()
  }
})

test('bookmarks are stored per host and listed, added and removed through the worker', async () => {
  const worker = await mountWorker(workerMod, {
    host: mockHost({
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      },
      // A remote bookmark from before 0.6.0, made without a host
      storage: { 'sftp.bookmarks.v1': [{ id: 'old', side: 'remote', label: 'logs', path: '/var/log' }] }
    })
  })
  try {
    const local = await worker.request('bookmarks.add', { side: 'local', path: '/home/me/Sites/kunde-a/' })
    assert.equal(local.added, true)
    assert.equal(local.bookmark.path, '/home/me/Sites/kunde-a', 'stored without the trailing slash')
    assert.equal(local.bookmark.label, 'kunde-a')
    const again = await worker.request('bookmarks.add', { side: 'local', path: '/home/me/Sites/kunde-a' })
    assert.equal(again.added, false, 'the same folder is bookmarked once')
    assert.equal(again.bookmark.id, local.bookmark.id)

    const dev = await worker.request('bookmarks.add', { side: 'remote', hostId: 'orca-ssh:ssh-1', path: '/srv/www/kunde-a' })
    await worker.request('bookmarks.add', { side: 'remote', hostId: 'orca-env:env-1', path: '/srv/www/kunde-a' })
    await assert.rejects(() => worker.request('bookmarks.add', { side: 'remote', path: '/srv' }))

    const devList = await worker.request('bookmarks.list', { side: 'remote', hostId: 'orca-ssh:ssh-1' })
    assert.deepEqual(devList.bookmarks.map((b) => b.path), ['/var/log', '/srv/www/kunde-a'])
    assert.ok(devList.bookmarks.every((b) => b.side === 'remote' && (!b.hostId || b.hostId === 'orca-ssh:ssh-1')))
    const localList = await worker.request('bookmarks.list', { side: 'local' })
    assert.deepEqual(localList.bookmarks.map((b) => b.path), ['/home/me/Sites/kunde-a'])

    const removed = await worker.request('bookmarks.remove', { id: dev.bookmark.id })
    assert.equal(removed.bookmarks.length, 3)
    const stored = worker.host.data().storage['sftp.bookmarks.v1'] as { id: string; hostId?: string }[]
    assert.equal(stored.length, 3)
    assert.ok(!stored.some((b) => b.id === dev.bookmark.id))
    assert.ok(stored.some((b) => b.hostId === 'orca-env:env-1'))
    const devAfter = await worker.request('bookmarks.list', { side: 'remote', hostId: 'orca-ssh:ssh-1' })
    assert.deepEqual(devAfter.bookmarks.map((b) => b.path), ['/var/log'])
  } finally {
    await worker.deactivate()
  }
})

test('normalizeBookmarkPath drops trailing separators but keeps roots', () => {
  assert.equal(normalizeBookmarkPath('/srv/www/'), '/srv/www')
  assert.equal(normalizeBookmarkPath('/'), '/')
  assert.equal(normalizeBookmarkPath('C:\\Users\\me\\'), 'C:\\Users\\me')
  assert.equal(normalizeBookmarkPath('C:\\'), 'C:\\')
})

test('a bookmark keeps the path as listed: spaces at the end and, outside Windows, a backslash', () => {
  for (const path of ['/srv/kunde ', '/srv/odd\\', ' ']) {
    assert.equal(addBookmark([], { side: 'local', path }, () => 'id').entry.path, path)
  }
  const { list } = addBookmark([], { side: 'local', path: '/srv/kunde ' }, () => 'id')
  assert.equal(findBookmark(list, 'local', null, '/srv/kunde'), undefined, 'another folder')
})
