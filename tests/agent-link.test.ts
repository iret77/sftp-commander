import './helpers/isolated-home.ts'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import '../src/protocol.ts'
import type { WorkspaceFollowTarget } from '../src/shared/workspace-follow.ts'
import { parseAgentLink } from '../src/worker/agent-link.ts'
import { newWorker } from './helpers/worker.ts'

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
  assert.throws(() => parseAgentLink('{"version":2}', here), /unsupported version/)
  assert.throws(() => parseAgentLink(link({ pad: 'x'.repeat(70_000) }), here), /too long/)
})

test('opening a link moves and brings up its pane, marks the files, and moves nothing when one is missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-commander-link-'))
  const worker = await newWorker()
  try {
    await writeFile(join(root, 'a.log'), '')
    const text = (select: string[]) => link({ right: { host: 'local', path: root, select } })
    await assert.rejects(worker.request('agentLink.open', { text: text(['a.log', 'gone.log']) }), /gone\.log/)
    assert.equal((await worker.request('panes.get')).revision, 0)

    await worker.request('agentLink.open', { text: text(['a.log']) })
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
