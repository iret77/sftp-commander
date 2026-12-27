import { assert, test } from 'orca/testing'
import { type AgentNavigationDeps, runAgentNavigation } from '../src/panel/agent-navigation.ts'
import { beginPaneNavigation, createPaneNavTokens, runFollowJump } from '../src/panel/follow-navigation.ts'
import {
  failConnectedPanes,
  listConnectedPanes,
  loadPaneDirectory,
  type PaneListingDeps,
  refreshPane,
  restorePaneDirectory
} from '../src/panel/pane-listing.ts'
import { EMPTY_PANE, type PaneState } from '../src/panel/pane-state.ts'
import type { FileEntry, HostProfile, PaneEndpoint, PaneId } from '../src/shared/types.ts'

const X: PaneEndpoint = { kind: 'remote', hostId: 'x' }
const Y: PaneEndpoint = { kind: 'remote', hostId: 'y' }
const Z: PaneEndpoint = { kind: 'remote', hostId: 'z' }

const hostOf = (ep: PaneEndpoint) => (ep.kind === 'remote' ? ep.hostId : 'local')
const entry = (name: string) => ({ name, path: `/${name}`, isDirectory: false, size: 1, mtimeMs: 1 }) as FileEntry

/**
 * The panel's listing code (pane-listing.ts) with the real agent navigation on top. Each `fs.list`
 * waits until the test answers it; saves record the navigation revision they are sent with, as
 * `session.savePane` does. The right pane starts settled on host x in /srv/old; the left one is empty.
 */
function harness() {
  const panes: Record<PaneId, PaneState> = {
    left: { ...EMPTY_PANE },
    right: { ...EMPTY_PANE, endpoint: X, listedEndpoint: X, path: '/srv/old', homePath: '/home/x', entries: [entry('a')] }
  }
  const navTokens = createPaneNavTokens()
  const revision = { applied: 0 }
  const connected = new Set(['x', 'y'])
  const lists: Array<{ host: string; path: string | undefined; answer: (names: string[]) => void; fail: (reason: string) => void }> = []
  const saves: Array<{ paneId: PaneId; host: string; path: string; revision: number }> = []
  const connects = new Map<string, () => void>()
  let listingToken = 0

  const d: PaneListingDeps = {
    navTokens,
    getPane: (paneId) => panes[paneId],
    patchPane: (paneId, updater) => (panes[paneId] = updater(panes[paneId])),
    nextListingToken: () => ++listingToken,
    list: (endpoint, path) =>
      new Promise((resolve, reject) => {
        lists.push({
          host: hostOf(endpoint),
          path,
          fail: (reason) => reject(new Error(reason)),
          answer: (names) => resolve({ path: path ?? '(home)', entries: names.map(entry) })
        })
      }),
    shown: (paneId, endpoint, path) => saves.push({ paneId, host: hostOf(endpoint), path, revision: revision.applied })
  }
  const navDeps: AgentNavigationDeps = {
    revision,
    navTokens,
    getPane: d.getPane,
    patchPane: d.patchPane,
    loadPaneDirectory: (paneId, endpoint, path, opts) => loadPaneDirectory(d, paneId, endpoint, path, opts),
    connectHost: (hostId) =>
      new Promise((resolve) =>
        connects.set(hostId, () => {
          connected.add(hostId)
          resolve(true)
        })
      ),
    isConnected: (hostId) => connected.has(hostId),
    remoteHome: (hostId) => `/home/${hostId}`,
    localHome: () => '/Users/me',
    hostName: (hostId) => hostId,
    notify: () => undefined,
    showPane: () => undefined,
    savePane: (paneId, endpoint, path) => saves.push({ paneId, host: hostOf(endpoint!), path: path ?? '', revision: revision.applied })
  }
  const isConnected = (ep: PaneEndpoint) => ep.kind === 'local' || connected.has(ep.hostId)
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
  // Follow workspace on the same panes: `focused` counts the jumps, `follow` is its setting
  const follow = { left: true, right: true }
  const endpoints: Array<[PaneId, PaneEndpoint | null, string | undefined]> = []
  let focused = 0
  return {
    d,
    panes,
    lists,
    saves,
    follow,
    endpoints,
    followJump: (endpoint: PaneEndpoint, path: string) => {
      const host = endpoint.kind === 'remote' ? endpoint.hostId : null
      return runFollowJump(
        { key: path, name: path, kind: endpoint.kind, path, hostId: host, hostName: host, orcaHostId: host ?? 'local' },
        ++focused,
        {
          ...navDeps,
          follow: () => follow,
          claimPane: () => undefined,
          isLatestJump: (seq) => seq === focused,
          hosts: () => ['x', 'y', 'z'].map((id) => ({ id, name: id }) as HostProfile),
          saveEndpoint: (paneId, ep, savedPath) => endpoints.push([paneId, ep, savedPath])
        }
      )
    },
    navigate: (rev: number, paneId: PaneId, endpoint: PaneEndpoint, path: string) =>
      runAgentNavigation({ revision: rev, [paneId]: { host: hostOf(endpoint), endpoint, path } }, navDeps),
    keep: (rev: number, paneId: PaneId) => runAgentNavigation({ revision: rev, keep: [paneId] }, navDeps),
    /** What a finished transfer does (`refreshPane` on both panes). */
    transferCompleted: () =>
      Promise.all([refreshPane(d, 'left', isConnected), refreshPane(d, 'right', isConnected)]),
    refresh: (paneId: PaneId, opts?: { recover?: boolean }) => refreshPane(d, paneId, isConnected, opts),
    connect: async (hostId: string) => {
      connects.get(hostId)?.()
      await settle()
      await settle()
    },
    settle
  }
}

test('a transfer refresh while an agent navigation is in flight does not displace it and persists nothing old', async () => {
  const h = harness()
  const nav = h.navigate(1, 'right', X, '/srv/new')
  await h.settle()

  // Not awaited before the checks: a listing it started would wait for the test to answer it
  const refreshes = h.transferCompleted()
  await h.settle()
  assert.deepEqual(h.lists.map((l) => [l.host, l.path]), [['x', '/srv/new']], 'no listing of the old folder was started')

  h.lists.find((l) => l.path === '/srv/new')!.answer(['new'])
  await nav
  assert.deepEqual(await refreshes, ['skipped', 'skipped'], 'the busy pane is not refreshed')
  assert.equal(h.panes.right.path, '/srv/new')
  assert.deepEqual(h.panes.right.entries.map((e) => e.name), ['new'])
  assert.deepEqual(h.saves.filter((s) => s.paneId === 'right'), [{ paneId: 'right', host: 'x', path: '/srv/new', revision: 1 }])
})

test('a transfer refresh while an agent navigation switches endpoints never lists or saves the home folder', async () => {
  const h = harness()
  const nav = h.navigate(1, 'right', Y, '/data')
  await h.settle()
  // The pane switched to y and has no listing there yet: path is empty, homePath is y's home
  assert.equal(h.panes.right.path, '')
  assert.equal(h.panes.right.homePath, '/home/y')

  const refreshes = h.transferCompleted()
  await h.settle()
  assert.deepEqual(h.lists.map((l) => [l.host, l.path]), [['y', '/data']])

  h.lists.find((l) => l.path === '/data')!.answer(['d'])
  await nav
  assert.deepEqual(await refreshes, ['skipped', 'skipped'])
  assert.equal(h.panes.right.path, '/data')
  assert.deepEqual(h.saves.filter((s) => s.paneId === 'right'), [{ paneId: 'right', host: 'y', path: '/data', revision: 1 }])
})

test('a refresh that answers after an agent navigation started in the pane is dropped and saves nothing', async () => {
  const h = harness()
  const refresh = h.refresh('right')
  await h.settle()
  // The agent navigation waits for its connect to z; the refresh of /srv/old answers meanwhile
  const nav = h.navigate(1, 'right', Z, '/z')
  await h.settle()
  h.lists.find((l) => l.path === '/srv/old')!.answer(['stale'])
  assert.equal(await refresh, 'stale')
  assert.equal(h.panes.right.loading, false)
  assert.deepEqual(h.panes.right.entries.map((e) => e.name), ['a'], 'the old listing stays until the navigation lists')
  assert.deepEqual(h.saves, [])

  await h.connect('z')
  h.lists.find((l) => l.path === '/z')!.answer(['z1'])
  await nav
  assert.equal(h.panes.right.path, '/z')
  assert.deepEqual(h.saves, [{ paneId: 'right', host: 'z', path: '/z', revision: 1 }])
})

test('a refresh of a settled pane lists the folder it shows again, without saving it', async () => {
  const h = harness()
  const refresh = h.refresh('right')
  await h.settle()
  assert.deepEqual(h.lists.map((l) => [l.host, l.path]), [['x', '/srv/old']])
  h.lists[0].answer(['a', 'uploaded'])
  assert.equal(await refresh, 'ok')
  assert.equal(h.panes.right.path, '/srv/old')
  assert.deepEqual(h.panes.right.entries.map((e) => e.name), ['a', 'uploaded'])
  assert.equal(h.panes.right.loading, false)
  assert.deepEqual(h.saves, [])
})

test('only the user Refresh lists the home folder of a pane that shows no listing', async () => {
  const h = harness()
  h.panes.right = { ...h.panes.right, listedEndpoint: null, path: '', entries: [], error: 'boom' }
  const plain = h.refresh('right')
  await h.settle()
  assert.equal(h.lists.length, 0)
  assert.equal(await plain, 'skipped')

  const recover = h.refresh('right', { recover: true })
  await h.settle()
  assert.deepEqual(h.lists.map((l) => [l.host, l.path]), [['x', '/home/x']])
  h.lists[0].answer(['h'])
  assert.equal(await recover, 'ok')
  assert.deepEqual(h.saves, [{ paneId: 'right', host: 'x', path: '/home/x', revision: 0 }])
})

/**
 * Restoring a saved folder: `list` answers at once, failing for the folders in `gone`; `navigateDuring`
 * starts another navigation of the pane while the saved folder is still being listed.
 */
function restoreHarness(gone: Record<string, string>, navigateDuring?: () => void) {
  const panes: Record<PaneId, PaneState> = { left: { ...EMPTY_PANE }, right: { ...EMPTY_PANE, endpoint: X } }
  const listed: Array<string | undefined> = []
  const saves: string[] = []
  const fallbacks: Array<{ reason: string; path: string }> = []
  let listingToken = 0
  const d: PaneListingDeps = {
    navTokens: createPaneNavTokens(),
    getPane: (paneId) => panes[paneId],
    patchPane: (paneId, updater) => (panes[paneId] = updater(panes[paneId])),
    nextListingToken: () => ++listingToken,
    list: async (_endpoint, path) => {
      listed.push(path)
      if (listed.length === 1) navigateDuring?.()
      const reason = path !== undefined ? gone[path] : undefined
      if (reason) throw new Error(reason)
      return { path: path ?? '/home/x', entries: [entry('f')] }
    },
    shown: (_paneId, _endpoint, path) => saves.push(path)
  }
  const restore = (saved: string, home: string | undefined) =>
    restorePaneDirectory(d, 'right', X, saved, home, (reason, path) => fallbacks.push({ reason, path }))
  return { d, panes, listed, saves, fallbacks, restore }
}

test('a saved folder that is gone opens the home folder instead, with the reason and no leftover error', async () => {
  const h = restoreHarness({ '/srv/removed-worktree': 'Folder does not exist: /srv/removed-worktree' })
  assert.equal(await h.restore('/srv/removed-worktree', '/home/x'), 'ok')
  assert.deepEqual(h.listed, ['/srv/removed-worktree', '/home/x'])
  assert.equal(h.panes.right.path, '/home/x')
  assert.equal(h.panes.right.error, null)
  assert.deepEqual(h.saves, ['/home/x'])
  assert.deepEqual(h.fallbacks, [{ reason: 'Folder does not exist: /srv/removed-worktree', path: '/home/x' }])
})

test('a saved folder that still exists opens as it is, without a fallback or notice', async () => {
  const h = restoreHarness({})
  assert.equal(await h.restore('/srv/app', '/home/x'), 'ok')
  assert.deepEqual(h.listed, ['/srv/app'])
  assert.equal(h.panes.right.path, '/srv/app')
  assert.deepEqual(h.fallbacks, [])
})

test('when the home folder fails too, the pane shows that error and no fallback notice', async () => {
  const h = restoreHarness({ '/srv/gone': 'Folder does not exist: /srv/gone', '/home/x': 'Permission denied' })
  assert.equal(await h.restore('/srv/gone', '/home/x'), 'failed')
  assert.equal(h.panes.right.error, 'Permission denied')
  assert.deepEqual(h.fallbacks, [])
  assert.deepEqual(h.saves, [])
})

test('a navigation that starts while the saved folder is listed keeps the pane: no fallback to home', async () => {
  let h: ReturnType<typeof restoreHarness>
  h = restoreHarness({ '/srv/gone': 'Folder does not exist: /srv/gone' }, () => {
    void loadPaneDirectory(h.d, 'right', X, '/srv/agent-target')
  })
  assert.equal(await h.restore('/srv/gone', '/home/x'), 'stale')
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  assert.ok(!h.listed.includes('/home/x'), `home must not be listed: ${h.listed.join(', ')}`)
  assert.equal(h.panes.right.path, '/srv/agent-target')
  assert.deepEqual(h.fallbacks, [])
})

test('a navigation that still waits for its connect keeps the pane when the saved folder fails: no fallback to home', async () => {
  let h: ReturnType<typeof restoreHarness>
  h = restoreHarness({ '/srv/gone': 'Folder does not exist: /srv/gone' }, () => {
    beginPaneNavigation(h.d.navTokens, 'right')
  })
  assert.equal(await h.restore('/srv/gone', '/home/x'), 'stale')
  assert.deepEqual(h.listed, ['/srv/gone'])
  assert.deepEqual(h.saves, [])
  assert.deepEqual(h.fallbacks, [])
})

test('a listing that fails after a newer navigation started in the pane leaves no error there', async () => {
  const h = harness()
  const old = loadPaneDirectory(h.d, 'right', X, '/srv/slow')
  await h.settle()
  const nav = h.navigate(1, 'right', Z, '/z')
  await h.settle()
  h.lists[0].fail('Permission denied')
  assert.equal(await old, 'stale')
  assert.equal(h.panes.right.error, null)
  assert.equal(h.panes.right.loading, false)
  await h.connect('z')
  h.lists[1].answer(['z1'])
  await nav
  assert.equal(h.panes.right.path, '/z')
})

test('a reconnect refreshes the other pane on the host only when no folder is being opened there', async () => {
  const h = harness()
  h.panes.left = { ...h.panes.right, path: '/srv/left' }
  const connect = { endpoint: X, navAtStart: { left: 0, right: 0 } }
  const done = () => listConnectedPanes(h.d, ['left', 'right'], connect, '/home/x', { path: '/home/x', entries: [] }, () => undefined)

  // The user opened a folder in the left pane before the reconnect; its listing has not answered yet.
  const manual = loadPaneDirectory(h.d, 'left', X, '/srv/manual')
  connect.navAtStart = { ...h.d.navTokens }
  const listed = done()
  await h.settle()
  assert.deepEqual(h.lists.map((l) => l.path), ['/srv/manual', '/srv/old'], 'the old folder of the left pane is not listed again')
  h.lists[1].answer(['r'])
  h.lists[0].answer(['m'])
  assert.equal(await manual, 'ok')
  await listed
  assert.equal(h.panes.left.path, '/srv/manual')
  assert.deepEqual(h.panes.right.entries.map((e) => e.name), ['r'])
})

test('a failed connect shows its error only in panes that are not on their way elsewhere', () => {
  const h = harness()
  h.panes.left = { ...h.panes.right, loading: true }
  h.panes.right = { ...h.panes.right, loading: true }
  const connect = { endpoint: X, navAtStart: { ...h.d.navTokens } }
  beginPaneNavigation(h.d.navTokens, 'left')
  failConnectedPanes(h.d, connect, 'refused')
  assert.deepEqual([h.panes.left.error, h.panes.left.loading], [null, false])
  assert.deepEqual([h.panes.right.error, h.panes.right.loading], ['refused', false])
})

test('a followed folder that answers after the focus moved on or Follow was turned off is not shown', async () => {
  const run = async (endpoint: PaneEndpoint, cancel: (h: ReturnType<typeof harness>) => void) => {
    const h = harness()
    const before = { ...h.panes.right }
    const jump = h.followJump(endpoint, '/srv/followed')
    await h.settle()
    cancel(h)
    h.lists.find((l) => l.path === '/srv/followed')!.answer(['f'])
    await jump
    assert.deepEqual(h.panes.right, before, `${hostOf(endpoint)}: the pane is where it was`)
    assert.deepEqual(h.saves, [])
    return h.endpoints.filter(([paneId]) => paneId === 'right')
  }
  const focusMoves = (h: ReturnType<typeof harness>) => void h.followJump({ kind: 'local' }, '/Users/me/other')
  const followOff = (h: ReturnType<typeof harness>) => void (h.follow.right = false)
  for (const cancel of [focusMoves, followOff]) {
    assert.deepEqual(await run(X, cancel), [])
    assert.deepEqual(await run(Y, cancel), [['right', Y, undefined], ['right', X, '/srv/old']], 'saved where it was, too')
  }
})

test('a followed folder that answers in time is shown', async () => {
  const h = harness()
  const jump = h.followJump(Y, '/srv/followed')
  await h.settle()
  h.lists[0].answer(['f'])
  await jump
  assert.equal(h.panes.right.path, '/srv/followed')
  assert.deepEqual(h.saves, [{ paneId: 'right', host: 'y', path: '/srv/followed', revision: 0 }])
})

test('a dropped workspace jump does not take the pane back over a newer navigation that failed', async () => {
  const h = harness()
  await h.connect('y')
  const connecting = h.navigate(1, 'right', Y, '/first')
  await h.settle()
  await h.connect('y')
  h.lists.find((l) => l.path === '/first')!.answer(['f'])
  await connecting
  h.panes.right = { ...h.panes.right, endpoint: X, listedEndpoint: X, path: '/srv/old', error: null }

  const jump = h.followJump(Y, '/slow')
  await h.settle()
  const agent = h.navigate(2, 'right', Y, '/gone')
  await h.settle()
  h.lists.find((l) => l.path === '/gone')!.fail('No such file')
  await agent
  assert.ok(h.panes.right.error)
  h.lists.find((l) => l.path === '/slow')!.answer(['s'])
  await jump
  assert.deepEqual(h.panes.right.endpoint, Y, 'the pane stays where the newest navigation went')
  assert.ok(h.panes.right.error, 'and keeps saying why it shows nothing')
})

test('a workspace jump overtaken by one to a missing folder does not take the pane back', async () => {
  const h = harness()
  await h.connect('y')
  const connecting = h.navigate(1, 'right', Y, '/first')
  await h.settle()
  await h.connect('y')
  h.lists.find((l) => l.path === '/first')!.answer(['f'])
  await connecting
  h.panes.right = { ...h.panes.right, endpoint: X, listedEndpoint: X, path: '/srv/old', error: null }

  const older = h.followJump(Y, '/slow')
  await h.settle()
  const newer = h.followJump(Y, '/gone')
  await h.settle()
  h.lists.find((l) => l.path === '/gone')!.fail('No such file')
  await newer
  h.lists.find((l) => l.path === '/slow')!.answer(['s'])
  await older
  assert.deepEqual(h.panes.right.endpoint, Y, 'the pane stays where the newest jump went')
})

test('a pane that moved on while the worker stored a navigation stays, and is saved under its revision', async () => {
  const h = harness()
  await h.keep(4, 'right')
  assert.equal(h.lists.length, 0)
  assert.deepEqual(h.saves, [{ paneId: 'right', host: 'x', path: '/srv/old', revision: 4 }])
})
