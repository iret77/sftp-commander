import { assert, test } from 'orca/testing'
import { type AgentNavigationDeps, runAgentNavigation } from '../src/panel/agent-navigation.ts'
import { createPaneNavTokens } from '../src/panel/follow-navigation.ts'
import { loadPaneDirectory, type PaneListingDeps, refreshPane } from '../src/panel/pane-listing.ts'
import { EMPTY_PANE, type PaneState } from '../src/panel/pane-state.ts'
import type { FileEntry, PaneEndpoint, PaneId } from '../src/shared/types.ts'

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
  const lists: Array<{ host: string; path: string | undefined; answer: (names: string[]) => void }> = []
  const saves: Array<{ paneId: PaneId; host: string; path: string; revision: number }> = []
  const connects = new Map<string, () => void>()
  let listingToken = 0

  const d: PaneListingDeps = {
    navTokens,
    getPane: (paneId) => panes[paneId],
    patchPane: (paneId, updater) => (panes[paneId] = updater(panes[paneId])),
    nextListingToken: () => ++listingToken,
    list: (endpoint, path) =>
      new Promise((resolve) => {
        lists.push({
          host: hostOf(endpoint),
          path,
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
    notify: () => undefined
  }
  const isConnected = (ep: PaneEndpoint) => ep.kind === 'local' || connected.has(ep.hostId)
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
  return {
    panes,
    lists,
    saves,
    navigate: (rev: number, paneId: PaneId, endpoint: PaneEndpoint, path: string) =>
      runAgentNavigation({ revision: rev, [paneId]: { host: hostOf(endpoint), endpoint, path } }, navDeps),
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
