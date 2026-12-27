import { assert, test } from 'orca/testing'
import {
  acceptNavRevision,
  type AgentNavigationDeps,
  type AgentNavigationEvent,
  createNavigationInbox,
  markEntries,
  runAgentNavigation
} from '../src/panel/agent-navigation.ts'
import { beginPaneNavigation, createPaneNavTokens, type FollowJumpDeps, runFollowJump } from '../src/panel/follow-navigation.ts'
import { EMPTY_PANE, type PaneState, sameEndpoint } from '../src/panel/pane-state.ts'
import type { HostProfile, PaneEndpoint, PaneId } from '../src/shared/types.ts'

const LOCAL: PaneEndpoint = { kind: 'local' }
const X: PaneEndpoint = { kind: 'remote', hostId: 'x' }

type Listing = { paneId: PaneId; hostId: string | null; path: string }

/**
 * A model of the panel around `runAgentNavigation` and `runFollowJump`, sharing one set of
 * per-pane navigation tokens as the panel does. Every listing is a navigation of its pane (it takes
 * a token); a listing for an endpoint the pane does not show is dropped; folders in `missing` fail.
 * Connects finish only when the test releases them.
 */
function harness(opts: { connected?: string[]; missing?: string[]; applied?: number; unreachable?: string[] } = {}) {
  const panes: Record<PaneId, PaneState> = {
    left: { ...EMPTY_PANE, endpoint: LOCAL, path: '/start/left' },
    right: { ...EMPTY_PANE, endpoint: null }
  }
  const navTokens = createPaneNavTokens()
  const revision = { applied: opts.applied ?? 0 }
  const connected = new Set(opts.connected ?? [])
  const listings: Listing[] = []
  const notices: string[] = []
  const shown: PaneId[] = []
  const pending = new Map<string, { promise: Promise<void>; release: () => void }>()

  const loadPaneDirectory: AgentNavigationDeps['loadPaneDirectory'] = async (paneId, endpoint, targetPath) => {
    beginPaneNavigation(navTokens, paneId)
    if (!sameEndpoint(panes[paneId].endpoint, endpoint)) return 'stale'
    const path = targetPath ?? '(home)'
    if (opts.missing?.includes(path)) return 'failed'
    listings.push({ paneId, hostId: endpoint.kind === 'remote' ? endpoint.hostId : null, path })
    panes[paneId] = { ...panes[paneId], listedEndpoint: endpoint, path }
    return 'ok'
  }
  const connectHost = async (hostId: string) => {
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
    return true
  }
  const common = {
    navTokens,
    getPane: (paneId: PaneId) => panes[paneId],
    patchPane: (paneId: PaneId, updater: (prev: PaneState) => PaneState) => (panes[paneId] = updater(panes[paneId])),
    loadPaneDirectory,
    connectHost,
    isConnected: (hostId: string) => connected.has(hostId),
    remoteHome: () => '/home/u',
    localHome: () => '/Users/me'
  }
  const saved: Array<[PaneId, string | undefined]> = []
  const navDeps: AgentNavigationDeps = {
    ...common,
    revision,
    hostName: (hostId) => `host ${hostId}`,
    notify: (text) => notices.push(text),
    showPane: (paneId) => shown.push(paneId),
    savePane: (paneId, _endpoint, path) => saved.push([paneId, path])
  }
  let jumpSeq = 0
  const followDeps: FollowJumpDeps = {
    ...common,
    follow: () => ({ left: true, right: true }),
    claimPane: () => undefined,
    isLatestJump: (seq) => seq === jumpSeq,
    hosts: () => [{ id: 'x', name: 'x' } as HostProfile],
    saveEndpoint: () => undefined,
    notify: (text) => notices.push(text)
  }
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
  return {
    panes,
    listings,
    notices,
    shown,
    saved,
    revision,
    navigate: (event: AgentNavigationEvent) => runAgentNavigation(event, navDeps),
    followRemote: (path: string) =>
      runFollowJump(
        { key: path, name: path, kind: 'remote', path, hostId: 'x', hostName: 'x', orcaHostId: 'ssh:x' },
        ++jumpSeq,
        followDeps
      ),
    release: async (hostId: string) => {
      pending.get(hostId)?.release()
      await settle()
      await settle()
    },
    settle
  }
}

const local = (path: string) => ({ host: 'local', endpoint: LOCAL, path })
const onX = (path: string) => ({ host: 'x', endpoint: X, path })

test('an agent navigation switches the pane and lists exactly the folder; older revisions are ignored', async () => {
  const h = harness({ connected: ['x'] })
  await h.navigate({ revision: 3, left: local('/agent/left'), right: onX('/srv/agent') })
  assert.deepEqual(h.listings, [
    { paneId: 'left', hostId: null, path: '/agent/left' },
    { paneId: 'right', hostId: 'x', path: '/srv/agent' }
  ])
  assert.deepEqual(h.panes.right.endpoint, X)
  assert.equal(h.revision.applied, 3)

  // The same revision again, or an older one (a late duplicate), moves nothing.
  await h.navigate({ revision: 3, left: local('/again') })
  await h.navigate({ revision: 2, left: local('/older') })
  assert.equal(h.listings.length, 2)
  assert.equal(h.panes.left.path, '/agent/left')
})

test('a folder that cannot be listed is reported, with no fallback to a home folder', async () => {
  const h = harness({ missing: ['/gone'] })
  await h.navigate({ revision: 1, left: local('/gone') })
  assert.deepEqual(h.listings, [])
  assert.equal(h.notices.length, 1)
  assert.match(h.notices[0], /\/gone/)
  assert.equal(h.panes.left.path, '/start/left', 'the pane did not move to any other folder')
})

test('a workspace jump still waiting for its connect does not overwrite a newer agent navigation', async () => {
  const h = harness()
  const jump = h.followRemote('/srv/workspace')
  await h.settle()
  await h.navigate({ revision: 1, right: local('/agent/right') })
  await h.release('x')
  await jump
  assert.deepEqual(h.listings, [{ paneId: 'right', hostId: null, path: '/agent/right' }])
  assert.deepEqual(h.panes.right.endpoint, LOCAL)
})

test('an agent navigation waiting for its connect yields to a newer one in the same pane', async () => {
  const h = harness()
  const first = h.navigate({ revision: 1, right: onX('/srv/first') })
  await h.settle()
  await h.navigate({ revision: 2, right: local('/agent/second') })
  await h.release('x')
  await first
  assert.deepEqual(h.listings, [{ paneId: 'right', hostId: null, path: '/agent/second' }])
  // The pane only switched once its own connect was done, so the older one never touched it.
  assert.deepEqual(h.panes.right.endpoint, LOCAL)
})

test('an unreachable host leaves the pane where it is and says so', async () => {
  const h = harness({ unreachable: ['x'] })
  const nav = h.navigate({ revision: 1, right: onX('/srv/app') })
  await h.release('x')
  await nav
  assert.deepEqual(h.listings, [])
  assert.equal(h.panes.right.endpoint, null)
  assert.match(h.notices[0], /host x/)
})

test('a panel that bootstrapped at revision 4 ignores a replay of revision 4 and applies 5', async () => {
  const state = { applied: 4 }
  assert.equal(acceptNavRevision(state, 4), false)
  assert.equal(acceptNavRevision(state, 3), false)
  assert.equal(acceptNavRevision(state, 5), true)
  assert.equal(state.applied, 5)
  assert.equal(acceptNavRevision(state, Number.NaN), false)

  const h = harness({ applied: 4 })
  await h.navigate({ revision: 4, left: local('/replayed') })
  assert.deepEqual(h.listings, [])
  await h.navigate({ revision: 5, left: local('/new') })
  assert.deepEqual(h.listings, [{ paneId: 'left', hostId: null, path: '/new' }])
})

test('only a navigation the user asked for brings its pane up', async () => {
  const h = harness()
  await h.navigate({ revision: 1, left: local('/quiet') })
  assert.deepEqual(h.shown, [])
  await h.navigate({ revision: 2, left: local('/asked'), show: 'left' })
  await h.navigate({ revision: 1, left: local('/late'), show: 'left' })
  assert.deepEqual(h.shown, ['left'])
})

test('named entries are marked only while the pane still shows their folder', () => {
  const entry = (name: string, isHidden = false) => ({ name, path: `/d/${name}`, isHidden }) as PaneState['entries'][number]
  const pane: PaneState = { ...EMPTY_PANE, endpoint: LOCAL, listedEndpoint: LOCAL, path: '/d', entries: [entry('a'), entry('b'), entry('.c', true)], showHidden: false }
  const marked = markEntries(pane, { ...local('/d'), select: ['a', '.c'] })
  assert.deepEqual([...marked.selected], ['/d/a', '/d/.c'])
  assert.equal(marked.showHidden, true)
  assert.equal(markEntries(pane, { ...local('/other'), select: ['a'] }), pane)
  assert.equal(markEntries(pane, { ...onX('/d'), select: ['a'] }), pane)
})

test('navigations that arrive while the panel starts are all applied, each to its own pane', async () => {
  const h = harness()
  const at = (path: string) => ({ host: 'local', endpoint: LOCAL, path })
  const applied: Promise<void>[] = []
  const inbox = createNavigationInbox((event) => applied.push(h.navigate(event)))
  inbox.receive({ revision: 1, left: at('/a') })
  inbox.receive({ revision: 2, right: at('/b') })
  assert.equal(h.listings.length, 0, 'nothing moves before the panel has started')
  inbox.start()
  await Promise.all(applied)
  assert.equal(h.panes.left.path, '/a')
  assert.equal(h.panes.right.path, '/b')

  inbox.receive({ revision: 3, left: at('/c') })
  await Promise.all(applied)
  assert.equal(h.panes.left.path, '/c')
})
