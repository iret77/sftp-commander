import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { backupRemoteBeforeOverwrite } from '../src/worker/no-overwrite.ts'
import { folderTransport, sftpError } from './helpers/folder-transport.ts'
import { withRemote, type Worker } from './helpers/worker.ts'

async function withHome(fn: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'upload-integrity-'))
  try {
    await fn(home)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

async function uploadChunks(worker: Worker, hostId: string, targetDir: string, content: string): Promise<void> {
  const { uploadId } = await worker.request('fs.uploadChunkInit', {
    hostId,
    targetDir,
    name: 'a.txt',
    allowOverwrite: true
  })
  const dataBase64 = Buffer.from(content).toString('base64')
  await worker.request('fs.uploadChunkWrite', { uploadId, offset: 0, dataBase64 })
  await worker.request('fs.uploadChunkFinish', { uploadId })
}

test('a dropped file is not written through a link planted under the old part-file name', async () => {
  await withHome(async (home) => {
    await writeFile(join(home, 'victim.txt'), 'keep me')
    await symlink('victim.txt', join(home, 'a.txt.orca-sftp.part'))
    await withRemote(true, home, (worker, { hostId }) => uploadChunks(worker, hostId, home, 'new'), { writable: true })
    assert.equal(await readFile(join(home, 'victim.txt'), 'utf8'), 'keep me')
    assert.equal(await readFile(join(home, 'a.txt'), 'utf8'), 'new')
  })
})

test('a write error the server reports only on closing fails an upload and an editor save', async () => {
  await withHome(async (home) => {
    await writeFile(join(home, 'a.txt'), 'old')
    let failing = false
    await withRemote(
      true,
      home,
      async (worker, { hostId }) => {
        failing = true
        await assert.rejects(uploadChunks(worker, hostId, home, 'new'))
        assert.deepEqual(await readdir(home), ['a.txt'], 'the incomplete file is removed')
        assert.equal(await readFile(join(home, 'a.txt'), 'utf8'), 'old', 'the existing file is kept')
        // A path that does not exist yet is written in place
        const path = join(home, 'new.txt')
        await assert.rejects(worker.request('editor.write', { side: 'remote', hostId, path, content: 'x' }))
        failing = false
        await worker.request('editor.write', { side: 'remote', hostId, path, content: 'x' })
      },
      { writable: true, failFileClose: () => failing }
    )
  })
})

test('a target that cannot be looked at is never overwritten without its backup', async () => {
  await withHome(async (home) => {
    await writeFile(join(home, 'a.txt'), 'old')
    const denied = async () => {
      throw sftpError(3, 'Permission denied')
    }
    const transport = { ...folderTransport('h'), lstat: denied, stat: denied }
    await assert.rejects(backupRemoteBeforeOverwrite(transport, join(home, 'a.txt')), /Permission denied/)
  })
})
