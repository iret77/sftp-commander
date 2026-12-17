import './helpers/isolated-home.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import '../src/protocol.ts'
import { newWorker, withRemote } from './helpers/worker.ts'

const missing = (path: string) => (err: unknown) => {
  assert.equal((err as Error).message, `Folder does not exist: ${path}`)
  return true
}

test('a folder that does not exist is named in plain words, locally and over SFTP, not as "No such file"', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sftp-commander-missing-'))
  try {
    const gone = join(root, 'removed-worktree')
    const worker = await newWorker()
    try {
      await assert.rejects(() => worker.request('fs.list', { side: 'local', path: gone }), missing(gone))
    } finally {
      await worker.deactivate()
    }
    await withRemote(false, root, async (remoteWorker, remote) => {
      await assert.rejects(() => remoteWorker.request('fs.list', { ...remote, path: gone }), missing(gone))
      // The folder that exists still lists.
      const ok = await remoteWorker.request('fs.list', { ...remote, path: root })
      assert.equal(ok.path, root)
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
