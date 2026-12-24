import { assert, test } from 'orca/testing'
import {
  beginPaneNavigation,
  connectListingPath,
  createPaneNavTokens,
  type FollowJumpDeps,
  goToWorkspace,
  runFollowJump
} from '../src/panel/follow-navigation.ts'
import { EMPTY_PANE, type PaneState, sameEndpoint, switchPaneEndpoint } from '../src/panel/pane-state.ts'
import type { HostProfile, PaneEndpoint, PaneId } from '../src/shared/types.ts'
import type { FollowWorkspaceFlags, WorkspaceFollowTarget } from '../src/shared/workspace-follow.ts'

const X: PaneEndpoint = { kind: 'remote', hostId: 'x' }
const Y: PaneEndpoint = { kind: 'remote', hostId: 'y' }
const LOCAL: PaneEndpoint = { kind: 'local' }

const remoteTarget = (hostId: string, path: string): WorkspaceFollowTarget => ({
  key: `${hostId}:${path}`,
  name: path,
  kind: 'remote',
  path,
  hostId,
  hostName: hostId,
  orcaHostId: `ssh:${hostId}`
})

const localTarget = (path: string): WorkspaceFollowTarget => ({
  key: `local:${path}`,
  name: path,
  kind: 'local',
  path,
  hostId: null,
  hostName: null,
  orcaHostId: 'local'
})

type Listing = { paneId: PaneId; hostId: string | null; path: string; refresh: boolean }

/**
 * A model of the panel around `runFollowJump`: panes, per-pane navigation tokens, listings and a
 * connect that only finishes when the test releases it. Like the panel's `loadPaneDirectory`, every
 * listing that is not a refresh is a navigation of its pane, and a listing for an endpoint the pane
 * does not show is dropped. Like the panel's `connectHostById`, a finished connect lists every pane
 * that shows the host at the folder `connectListingPath` names (the connect answer's default folder
 * when it names none); a pane the connect was made for (`attachToPane`) shows the host from the start.
 */
function harness(opts: {
  follow: FollowWorkspaceFlags
  panes: Partial<Record<PaneId, Partial<PaneState>>>
  connected: string[]
  /** Hosts whose connect fails. */
  unreachable?: string[]
}) {
  const panes: Record<PaneId, PaneState> = {
    left: { ...EMPTY_PANE, ...opts.panes.left },
    right: { ...EMPTY_PANE, ...opts.panes.right }
  }
  const navTokens = createPaneNavTokens()
  const connected = new Set(opts.connected)
  const listings: Listing[] = []
  const notices: string[] = []
  const claimed: PaneId[] = []
  const connectCalls: unknown[][] = []
  const pending = new Map<string, { promise: Promise<void>; release: () => void }>()
  let jumpSeq = 0

  const loadPaneDirectory: FollowJumpDeps['loadPaneDirectory'] = async (paneId, endpoint, targetPath, o) => {
    const refresh = Boolean((o as { refresh?: boolean } | undefined)?.refresh)
    if (!refresh) beginPaneNavigation(navTokens, paneId)
    if (!sameEndpoint(panes[paneId].endpoint, endpoint)) return 'stale'
    const path = targetPath ?? '(default)'
    listings.push({ paneId, hostId: endpoint.kind === 'remote' ? endpoint.hostId : null, path, refresh })
    panes[paneId] = { ...panes[paneId], listedEndpoint: endpoint, path }
    return 'ok'
  }

  const connectHost = async (hostId: string, nav?: { attachToPane?: PaneId; overrideRemotePath?: string }) => {
    connectCalls.push(nav === undefined ? [hostId] : [hostId, nav])
    const hostEp: PaneEndpoint = { kind: 'remote', hostId }
    if (nav?.attachToPane) {
      const paneId = nav.attachToPane
      panes[paneId] = switchPaneEndpoint(panes[paneId], hostEp, '.')
    }
    let entry = pending.get(hostId)
    if (!entry) {
      let release!: () => void
      const promise = new Promise<void>((resolve) => (release = resolve))
      entry = { promise, release }
      pending.set(hostId, entry)
    }
    await entry.promise
    if (opts.unreachable?.includes(hostId)) return false
    connected.add(hostId)
    for (const paneId of ['left', 'right'] as PaneId[]) {
      if (!sameEndpoint(panes[paneId].endpoint, hostEp)) continue
      const path = connectListingPath(paneId, panes[paneId], hostEp, nav ?? {})
      await loadPaneDirectory(paneId, hostEp, path ?? '(default)', { refresh: paneId !== nav?.attachToPane } as never)
    }
    return true
  }

  const hosts: HostProfile[] = ['x', 'y'].map((id) => ({ id, name: id }) as HostProfile)
  const deps: FollowJumpDeps = {
    follow: () => opts.follow,
    navTokens,
    claimPane: (paneId) => claimed.push(paneId),
    isLatestJump: (seq) => seq === jumpSeq,
    getPane: (paneId) => panes[paneId],
    patchPane: (paneId, updater) => (panes[paneId] = updater(panes[paneId])),
    loadPaneDirectory,
    connectHost: connectHost as FollowJumpDeps['connectHost'],
    isConnected: (hostId) => connected.has(hostId),
    remoteHome: () => '/home/u',
    hosts: () => hosts,
    localHome: () => '/Users/me',
    saveEndpoint: () => undefined,
    notify: (text) => notices.push(text)
  }

  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
  return {
    claimed,
    panes,
    listings,
    notices,
    connectCalls,
    /** A workspace change arrives; resolves once the jump stops waiting or finishes. */
    jump: (target: WorkspaceFollowTarget) => runFollowJump(target, ++jumpSeq, deps),
    /** The user clicks the "Go to workspace" button of `paneId`. */
    goTo: (target: WorkspaceFollowTarget | null, paneId: PaneId) => goToWorkspace(target, paneId, deps),
    /** The user moves a pane by hand (a folder, a bookmark or another endpoint). */
    navigate: async (paneId: PaneId, endpoint: PaneEndpoint, path: string) => {
      panes[paneId] = switchPaneEndpoint(panes[paneId], endpoint, '.')
      await loadPaneDirectory(paneId, endpoint, path)
    },
    /** The slow connect to `hostId` finishes. */
    release: async (hostId: string) => {
      pending.get(hostId)?.release()
      await settle()
      await settle()
    },
    settle
  }
}

test('a connect never moves a pane it was not made for; the pane it was made for gets the requested folder', () => {
  const opts = { attachToPane: 'right' as PaneId, overrideRemotePath: '/srv/follow' }
  assert.equal(connectListingPath('left', { endpoint: X, path: '/home/u/a' }, X, opts), '/home/u/a')
  assert.equal(connectListingPath('right', { endpoint: X, path: '/old' }, X, opts), '/srv/follow')
  assert.equal(connectListingPath('right', { endpoint: X, path: '/old' }, X, { attachToPane: 'right' }), null)
  assert.equal(connectListingPath('left', { endpoint: X, path: '' }, X, opts), null)
})

test('a workspace jump that has to connect first leaves a pane with Follow off untouched', async () => {
  const h = harness({
    follow: { left: false, right: true },
    panes: { left: { endpoint: X, path: '/home/u/a' }, right: { endpoint: Y, path: '/y' } },
    connected: ['y']
  })
  const jump = h.jump(remoteTarget('x', '/srv/follow'))
  await h.settle()
  await h.release('x')
  await jump

  // The connect itself carries no navigation: only the host to connect to.
  assert.deepEqual(h.connectCalls, [['x']])
  assert.equal(
    h.listings.some((l) => l.paneId === 'left' && l.path === '/srv/follow'),
    false,
    'the left pane (Follow off) must not be moved to the workspace folder'
  )
  assert.equal(h.panes.left.path, '/home/u/a')
  assert.deepEqual(h.panes.right.endpoint, X)
  assert.equal(h.panes.right.path, '/srv/follow')
  assert.equal(h.listings.filter((l) => l.paneId === 'right' && l.path === '/srv/follow').length, 1)
})

test('a jump claims its pane before it connects, one with Follow off claims nothing', async () => {
  const h = harness({ follow: { left: false, right: true }, panes: { right: { endpoint: Y, path: '/y' } }, connected: [] })
  void h.jump(remoteTarget('x', '/srv/app'))
  assert.deepEqual(h.claimed, ['right'])
  await h.jump(localTarget('/w'))
  assert.deepEqual(h.claimed, ['right'])
})

test('a jump does not move a pane whose Follow is off, even to a connected host', async () => {
  const h = harness({ follow: { left: true, right: false }, panes: { right: { endpoint: Y, path: '/y' } }, connected: ['x', 'y'] })
  await h.jump(remoteTarget('x', '/srv/follow'))
  assert.deepEqual(h.listings, [])
  assert.deepEqual(h.connectCalls, [])
  assert.deepEqual(h.panes.right.endpoint, Y)
})

test('a slow connect does not override a later workspace jump', async () => {
  const h = harness({ follow: { left: true, right: true }, panes: { right: { endpoint: Y, path: '/y' } }, connected: ['y'] })
  const first = h.jump(remoteTarget('x', '/srv/first'))
  await h.settle()
  const second = h.jump(remoteTarget('x', '/srv/second'))
  await h.settle()
  await h.release('x')
  await Promise.all([first, second])

  assert.equal(
    h.listings.some((l) => l.paneId === 'right' && l.path === '/srv/first'),
    false,
    'the superseded jump must not list its folder'
  )
  assert.deepEqual(h.panes.right.endpoint, X)
  assert.equal(h.panes.right.path, '/srv/second')
  assert.deepEqual(h.notices, [])
})

test('a slow connect does not move the right pane after a later jump to a local workspace', async () => {
  const h = harness({
    follow: { left: true, right: true },
    panes: { left: { endpoint: LOCAL, path: '/Users/me' }, right: { endpoint: Y, path: '/y' } },
    connected: ['y']
  })
  const first = h.jump(remoteTarget('x', '/srv/first'))
  await h.settle()
  await h.jump(localTarget('/Users/me/app'))
  await h.release('x')
  await first

  assert.equal(h.panes.left.path, '/Users/me/app')
  assert.equal(h.listings.some((l) => l.path === '/srv/first'), false)
  assert.deepEqual(h.panes.right.endpoint, Y)
  assert.equal(h.panes.right.path, '/y')
})

test('a slow connect does not override a manual navigation in the pane', async () => {
  const h = harness({ follow: { left: true, right: true }, panes: { right: { endpoint: Y, path: '/y' } }, connected: ['y'] })
  const jump = h.jump(remoteTarget('x', '/srv/follow'))
  await h.settle()
  // While the host connects, the user opens a folder of that host in the right pane.
  await h.navigate('right', X, '/srv/bookmark')
  await h.release('x')
  await jump

  assert.equal(
    h.listings.some((l) => l.paneId === 'right' && l.path === '/srv/follow'),
    false,
    'the jump must not list its folder after the user navigated the pane'
  )
  assert.deepEqual(h.panes.right.endpoint, X)
  assert.equal(h.panes.right.path, '/srv/bookmark')
})

test('a slow connect does not override a manual navigation to another endpoint', async () => {
  const h = harness({ follow: { left: true, right: true }, panes: { right: { endpoint: Y, path: '/y' } }, connected: ['y'] })
  const jump = h.jump(remoteTarget('x', '/srv/follow'))
  await h.settle()
  await h.navigate('right', Y, '/y/sub')
  await h.release('x')
  await jump

  assert.deepEqual(h.panes.right.endpoint, Y)
  assert.equal(h.panes.right.path, '/y/sub')
  assert.equal(h.listings.some((l) => l.path === '/srv/follow'), false)
})

test('an unreachable host leaves the pane where it is and says so', async () => {
  const h = harness({
    follow: { left: true, right: true },
    panes: { right: { endpoint: Y, path: '/y' } },
    connected: ['y'],
    unreachable: ['x']
  })
  const jump = h.jump(remoteTarget('x', '/srv/follow'))
  await h.settle()
  assert.deepEqual(h.panes.right.endpoint, Y, 'the pane stays where it is while the host connects')
  await h.release('x')
  await jump

  assert.deepEqual(h.panes.right.endpoint, Y)
  assert.equal(h.panes.right.path, '/y')
  assert.deepEqual(h.listings, [])
  assert.equal(h.notices.length, 1)
})

// ---------------------------------------------------------------- Go to workspace (button)

test('the workspace button moves its own pane to the workspace folder, also with Follow off', async () => {
  const h = harness({ follow: { left: false, right: false }, panes: { right: { endpoint: X, path: '/srv/elsewhere' } }, connected: ['x'] })
  await h.goTo(remoteTarget('x', '/srv/ws'), 'right')
  assert.deepEqual(h.panes.right.endpoint, X)
  assert.equal(h.panes.right.path, '/srv/ws')
  assert.deepEqual(h.notices, [])
})

test('the workspace button switches the pane to the workspace\'s host, connecting it first', async () => {
  const h = harness({ follow: { left: true, right: true }, panes: { left: { endpoint: LOCAL, path: '/Users/me' } }, connected: [] })
  const go = h.goTo(remoteTarget('x', '/srv/ws'), 'left')
  await h.settle()
  assert.deepEqual(h.panes.left.endpoint, LOCAL, 'the pane stays while the host connects')
  await h.release('x')
  await go
  assert.deepEqual(h.connectCalls, [['x']])
  assert.deepEqual(h.panes.left.endpoint, X)
  assert.equal(h.panes.left.path, '/srv/ws')
})

test('the workspace button opens a local workspace in a pane that shows a remote host', async () => {
  const h = harness({ follow: { left: true, right: true }, panes: { right: { endpoint: Y, path: '/y' } }, connected: ['y'] })
  await h.goTo(localTarget('/Users/me/orca/workspaces/app/Feature'), 'right')
  assert.deepEqual(h.panes.right.endpoint, LOCAL)
  assert.equal(h.panes.right.path, '/Users/me/orca/workspaces/app/Feature')
})

test('a manual navigation while the workspace host connects wins over the button', async () => {
  const h = harness({ follow: { left: true, right: true }, panes: { right: { endpoint: Y, path: '/y' } }, connected: ['y'] })
  const go = h.goTo(remoteTarget('x', '/srv/ws'), 'right')
  await h.settle()
  await h.navigate('right', Y, '/y/sub')
  await h.release('x')
  await go
  assert.deepEqual(h.panes.right.endpoint, Y)
  assert.equal(h.panes.right.path, '/y/sub')
  assert.equal(h.listings.some((l) => l.path === '/srv/ws'), false)
})

test('the workspace button without a usable workspace leaves the pane and says why', async () => {
  const h = harness({ follow: { left: true, right: true }, panes: { right: { endpoint: Y, path: '/y' } }, connected: ['y'] })
  await h.goTo(null, 'right')
  const unknownHost: WorkspaceFollowTarget = { ...remoteTarget('x', '/srv/ws'), kind: 'unknown', hostId: null, hostName: null }
  await h.goTo(unknownHost, 'right')
  const unlisted: WorkspaceFollowTarget = { ...unknownHost, path: '', orcaHostId: null }
  await h.goTo(unlisted, 'right')
  assert.deepEqual(h.panes.right.endpoint, Y)
  assert.equal(h.panes.right.path, '/y')
  assert.deepEqual(h.listings, [])
  assert.equal(h.notices.length, 3)
  assert.notEqual(h.notices[1], h.notices[2], 'an unknown host and an unlisted workspace get different notices')
})
