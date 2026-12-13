import { assert, test } from 'orca/testing'
import {
  applyNavigation,
  applyPaneSave,
  panePathFor,
  reportPane,
  sanitizePaneFields
} from '../src/shared/pane-session.ts'
import type { PaneEndpoint, PersistedSessionState } from '../src/shared/types.ts'

const LOCAL: PaneEndpoint = { kind: 'local' }
const X: PaneEndpoint = { kind: 'remote', hostId: 'x' }
const Y: PaneEndpoint = { kind: 'remote', hostId: 'y' }

function session(raw: Partial<PersistedSessionState> = {}): PersistedSessionState {
  const lastLocalPath = raw.lastLocalPath ?? null
  const remotePathsByHost = raw.remotePathsByHost ?? {}
  return {
    lastHostId: raw.lastHostId ?? null,
    wasConnected: raw.wasConnected ?? false,
    lastLocalPath,
    remotePathsByHost,
    activeTab: 'local',
    ...sanitizePaneFields(raw, { lastLocalPath, remotePathsByHost })
  }
}

test('a session saved before panes had their own folders opens each pane at its host default', () => {
  const s = session({
    lastLocalPath: '/Users/me/src',
    remotePathsByHost: { x: '/srv/app' },
    leftEndpoint: LOCAL,
    rightEndpoint: X
  })
  assert.deepEqual(s.leftLocation, { endpoint: LOCAL, path: '/Users/me/src' })
  assert.deepEqual(s.rightLocation, { endpoint: X, path: '/srv/app' })
  assert.equal(s.navRevision, 0)
  assert.deepEqual(s.paneRevisions, { left: 0, right: 0 })
  assert.equal(panePathFor(s, 'right', X), '/srv/app')
  // Another endpoint than the stored one falls back to that host's default only.
  assert.equal(panePathFor(s, 'right', Y), null)
})

test('garbage in the stored pane fields is dropped, and the revision is never behind a pane', () => {
  const s = session({
    leftEndpoint: { kind: 'remote' } as unknown as PaneEndpoint,
    rightEndpoint: { kind: 'bogus' } as unknown as PaneEndpoint,
    leftLocation: { endpoint: Y, path: '/elsewhere' },
    navRevision: -4,
    paneRevisions: { left: 7, right: 'x' as unknown as number }
  })
  assert.deepEqual(s.leftEndpoint, LOCAL, 'a broken left endpoint falls back to this computer')
  assert.equal(s.rightEndpoint, undefined)
  assert.deepEqual(s.leftLocation, { endpoint: LOCAL, path: null }, 'a location from another endpoint is not used')
  assert.deepEqual(s.paneRevisions, { left: 7, right: 0 })
  assert.equal(s.navRevision, 7)
})

test('two panes on this computer keep their own folders', () => {
  let s = session()
  s = applyPaneSave(s, { paneId: 'left', endpoint: LOCAL, path: '/a', baseRevision: 0 }).session
  s = applyPaneSave(s, { paneId: 'right', endpoint: LOCAL, path: '/b', baseRevision: 0 }).session
  assert.equal(reportPane(s, 'left').path, '/a')
  assert.equal(reportPane(s, 'right').path, '/b')
  assert.equal(panePathFor(s, 'left', LOCAL), '/a')
  assert.equal(panePathFor(s, 'right', LOCAL), '/b')
})

test('two panes on the same remote host keep their own folders', () => {
  let s = session()
  s = applyPaneSave(s, { paneId: 'left', endpoint: X, path: '/srv/one', baseRevision: 0 }).session
  s = applyPaneSave(s, { paneId: 'right', endpoint: X, path: '/srv/two', baseRevision: 0 }).session
  assert.deepEqual(s.leftLocation, { endpoint: X, path: '/srv/one' })
  assert.deepEqual(s.rightLocation, { endpoint: X, path: '/srv/two' })
  assert.equal(s.lastHostId, 'x')
  // A navigation of one pane leaves the other pane's folder on the same host alone.
  s = applyNavigation(s, { left: { host: 'x', endpoint: X, path: '/srv/three' } }).session
  assert.equal(reportPane(s, 'left').path, '/srv/three')
  assert.equal(reportPane(s, 'right').path, '/srv/two')
})

test('switching a pane to another endpoint drops the folder from the old one', () => {
  let s = session()
  s = applyPaneSave(s, { paneId: 'right', endpoint: X, path: '/srv/app', baseRevision: 0 }).session
  s = applyPaneSave(s, { paneId: 'right', endpoint: Y, baseRevision: 0 }).session
  assert.deepEqual(s.rightLocation, { endpoint: Y, path: null })
  // The same endpoint without a folder keeps the stored folder.
  s = applyPaneSave(s, { paneId: 'right', endpoint: Y, path: '/data', baseRevision: 0 }).session
  s = applyPaneSave(s, { paneId: 'right', endpoint: Y, baseRevision: 0 }).session
  assert.deepEqual(s.rightLocation, { endpoint: Y, path: '/data' })
})

test('every navigation gets a new, higher revision and records it for the panes it moved', () => {
  let s = session()
  const first = applyNavigation(s, {
    left: { host: 'local', endpoint: LOCAL, path: '/l1' },
    right: { host: 'x', endpoint: X, path: '/r1' }
  })
  assert.equal(first.revision, 1)
  s = first.session
  assert.deepEqual(s.paneRevisions, { left: 1, right: 1 })
  assert.equal(s.lastHostId, 'x')
  assert.equal(s.wasConnected, true)
  const second = applyNavigation(s, { right: { host: 'y', endpoint: Y, path: '/r2' } })
  assert.equal(second.revision, 2)
  assert.deepEqual(second.session.paneRevisions, { left: 1, right: 2 })
  assert.deepEqual(second.session.rightEndpoint, Y)
  assert.deepEqual(second.session.leftLocation, { endpoint: LOCAL, path: '/l1' })
})

test('a save made before the panel saw a navigation never moves the navigated pane back', () => {
  let s = session()
  s = applyPaneSave(s, { paneId: 'left', endpoint: LOCAL, path: '/old', baseRevision: 0 }).session
  s = applyNavigation(s, { left: { host: 'x', endpoint: X, path: '/agent' } }).session
  // A listing of /old the panel committed before the navigation reached it
  const stale = applyPaneSave(s, { paneId: 'left', endpoint: LOCAL, path: '/old', baseRevision: 0 })
  assert.equal(stale.accepted, false)
  assert.equal(stale.session, s, 'the session is left exactly as it was')
  assert.deepEqual(reportPane(stale.session, 'left'), { host: 'x', endpoint: X, path: '/agent', revision: 1 })
  // An endpoint-only save from before the navigation is dropped as well.
  assert.equal(applyPaneSave(s, { paneId: 'left', endpoint: LOCAL, baseRevision: 0 }).accepted, false)
  // The other pane was not navigated: the same panel may still save it.
  assert.equal(applyPaneSave(s, { paneId: 'right', endpoint: Y, path: '/r', baseRevision: 0 }).accepted, true)
  // Once the panel applied revision 1, it moves the pane again.
  const fresh = applyPaneSave(s, { paneId: 'left', endpoint: X, path: '/agent/sub', baseRevision: 1 })
  assert.equal(fresh.accepted, true)
  assert.equal(reportPane(fresh.session, 'left').path, '/agent/sub')
  assert.equal(reportPane(fresh.session, 'left').revision, 1, 'a save keeps the revision of the navigation')
})
