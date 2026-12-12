import { mock } from 'node:test'
import { assert, test } from 'orca/testing'
import type { WorkspaceFollowTarget } from '../src/shared/workspace-follow.ts'
import { WorkspaceFollower } from '../src/worker/workspace-follow-service.ts'

const CONTEXT = { workspaceId: 'ws-home', branch: '', displayName: '~', terminals: [] }
const ROW = { id: 'ws-home', kind: 'folder', name: '~', path: '/home/me', branch: null, hostId: 'local' }

test('follow: a focused workspace Orca does not list yet right after start is looked up again', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    let listed = false
    const posts: Array<{ target: WorkspaceFollowTarget | null; jump: boolean }> = []
    const follower = new WorkspaceFollower({
      host: {
        has: () => true,
        call: async (method: string) =>
          method === 'workspace.list' ? { workspaces: listed ? [ROW] : [], truncated: false } : CONTEXT
      } as never,
      getHosts: async () => [],
      post: (p) => posts.push(p)
    })
    await follower.onChanged(CONTEXT)
    assert.equal(follower.target?.kind, 'unknown', 'not listed yet')
    listed = true
    mock.timers.tick(1000)
    for (let i = 0; i < 10; i++) await Promise.resolve()
    assert.equal(follower.target?.kind, 'local', 'found on the next lookup')
    assert.equal(follower.target?.path, '/home/me')
    assert.deepEqual(posts.at(-1)?.jump, false, 'a late lookup never moves a pane')

    // A replay of the same context is ignored once the workspace is known.
    const before = posts.length
    await follower.onChanged(CONTEXT)
    assert.equal(posts.length, before)
  } finally {
    mock.timers.reset()
  }
})

test('follow: the same unknown workspace reported again is resolved again', async () => {
  let listed = false
  const posts: Array<{ target: WorkspaceFollowTarget | null; jump: boolean }> = []
  const follower = new WorkspaceFollower({
    host: {
      has: () => true,
      call: async (method: string) =>
        method === 'workspace.list' ? { workspaces: listed ? [ROW] : [], truncated: false } : CONTEXT
    } as never,
    getHosts: async () => [],
    post: (p) => posts.push(p)
  })
  await follower.onChanged(CONTEXT)
  listed = true
  await follower.onChanged(CONTEXT)
  assert.equal(follower.target?.kind, 'local')
  assert.equal(posts.at(-1)?.jump, false, 'the same workspace does not move a pane')
})
