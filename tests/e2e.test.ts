import { generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { Server as Ssh2ServerType } from 'ssh2'
import '../src/protocol.ts'
import { installFakeSsh } from './fake-ssh.ts'
import * as workerMod from '../dist/worker.mjs'

const require = createRequire(import.meta.url)
const { Server: Ssh2Server } = require('ssh2') as { Server: typeof Ssh2ServerType }
const { STATUS_CODE } = require('ssh2/lib/protocol/SFTP.js') as { STATUS_CODE: Record<string, number> }

// The ssh2 transport records unknown hosts in ~/.ssh/known_hosts: point HOME at a temp dir so these
// tests never read or write the real one (node:test runs each test file in its own process).
const isolatedHome = await mkdtemp(join(tmpdir(), 'sftp-commander-e2e-home-'))
process.env.HOME = isolatedHome
after(() => rm(isolatedHome, { recursive: true, force: true }))
// The ssh2 transport asks `ssh -G` for the user's host key settings: put a fake `ssh` first on
// PATH so the real one (and the real ~/.ssh/config) is never used. It has no configuration, so the
// plugin keeps its defaults.
const fakeSsh = await installFakeSsh()
Object.assign(process.env, fakeSsh.env)
after(() => fakeSsh.cleanup())

interface MemFile {
  data: Buffer
  mode: number
  mtimeSec: number
}

/**
 * Starts an ephemeral in-process SSH2 + SFTP v3 server on 127.0.0.1 for true E2E testing.
 * Uses a freshly generated RSA host key (no hardcoded credentials or personal data).
 */
async function startTestSftpServer(): Promise<{
  port: number
  password: string
  files: Map<string, MemFile>
  dirs: Set<string>
  /** Names no rename may put anything under, with the status it gets. */
  lockedNames: Map<string, number>
  close: () => Promise<void>
}> {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' }
  })
  const password = 'e2e-test-pass'
  const files = new Map<string, MemFile>()
  const lockedNames = new Map<string, number>()
  const dirs = new Set<string>(['/root', '/root/sub'])
  files.set('/root/hello.txt', {
    data: Buffer.from('remote-hello-v1\nline-2\n'),
    mode: 0o100644,
    mtimeSec: Math.floor(Date.now() / 1000)
  })
  // Tiny 1x1 PNG
  files.set('/root/icon.png', {
    data: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    ),
    mode: 0o100644,
    mtimeSec: Math.floor(Date.now() / 1000)
  })

  const normalize = (p: string): string => {
    if (!p || p === '.') return '/root'
    if (p === '/') return '/'
    return p.replace(/\/+$/, '') || '/'
  }

  const server = new Ssh2Server({ hostKeys: [privateKey] }, (client) => {
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === 'tester' && ctx.password === password) {
        ctx.accept()
      } else {
        ctx.reject(['password'])
      }
    })

    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept()
        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp()
          const openHandles = new Map<string, { kind: 'dir' | 'file'; path: string; readOnce?: boolean }>()
          let nextH = 1

          const ok = (reqId: number) => sftp.status(reqId, STATUS_CODE.OK)
          const fail = (reqId: number, code = STATUS_CODE.NO_SUCH_FILE) => sftp.status(reqId, code)

          sftp.on('REALPATH', (reqId, path) => {
            const p = normalize(path)
            sftp.name(reqId, [{ filename: p, longname: p, attrs: { mode: 0o040755, size: 0, uid: 0, gid: 0, atime: 0, mtime: 0 } }])
          })

          sftp.on('STAT', (reqId, path) => {
            const p = normalize(path)
            if (dirs.has(p)) {
              sftp.attrs(reqId, { mode: 0o040755, size: 0, uid: 0, gid: 0, atime: 0, mtime: Math.floor(Date.now() / 1000) })
              return
            }
            const f = files.get(p)
            if (!f) return fail(reqId)
            sftp.attrs(reqId, { mode: f.mode, size: f.data.length, uid: 0, gid: 0, atime: f.mtimeSec, mtime: f.mtimeSec })
          })

          sftp.on('LSTAT', (reqId, path) => {
            const p = normalize(path)
            if (dirs.has(p)) {
              sftp.attrs(reqId, { mode: 0o040755, size: 0, uid: 0, gid: 0, atime: 0, mtime: Math.floor(Date.now() / 1000) })
              return
            }
            const f = files.get(p)
            if (!f) return fail(reqId)
            sftp.attrs(reqId, { mode: f.mode, size: f.data.length, uid: 0, gid: 0, atime: f.mtimeSec, mtime: f.mtimeSec })
          })

          sftp.on('OPENDIR', (reqId, path) => {
            const p = normalize(path)
            if (!dirs.has(p)) return fail(reqId)
            const id = Buffer.from(`d${nextH++}`)
            openHandles.set(id.toString(), { kind: 'dir', path: p })
            sftp.handle(reqId, id)
          })

          sftp.on('READDIR', (reqId, handle) => {
            const entry = openHandles.get(handle.toString())
            if (!entry || entry.readOnce) return sftp.status(reqId, STATUS_CODE.EOF)
            entry.readOnce = true
            const prefix = entry.path === '/' ? '/' : `${entry.path}/`
            const items: Array<{ filename: string; longname: string; attrs: { mode: number; size: number; uid: number; gid: number; atime: number; mtime: number } }> = []
            for (const d of dirs) {
              if (!d.startsWith(prefix)) continue
              const rest = d.slice(prefix.length)
              if (rest && !rest.includes('/')) {
                items.push({ filename: rest, longname: rest, attrs: { mode: 0o040755, size: 0, uid: 0, gid: 0, atime: 0, mtime: Math.floor(Date.now() / 1000) } })
              }
            }
            for (const [fp, f] of files) {
              if (!fp.startsWith(prefix)) continue
              const rest = fp.slice(prefix.length)
              if (rest && !rest.includes('/')) {
                items.push({ filename: rest, longname: rest, attrs: { mode: f.mode, size: f.data.length, uid: 0, gid: 0, atime: f.mtimeSec, mtime: f.mtimeSec } })
              }
            }
            sftp.name(reqId, items)
          })

          sftp.on('OPEN', (reqId, filename, flags) => {
            const p = normalize(filename)
            const isWrite = (flags & 0x02) !== 0
            const isCreat = (flags & 0x08) !== 0
            const isTrunc = (flags & 0x10) !== 0
            const isExcl = (flags & 0x20) !== 0
            if (dirs.has(p)) return fail(reqId, STATUS_CODE.FAILURE)
            // Like OpenSSH (O_CREAT | O_EXCL): an exclusive create fails when the file exists
            if (isCreat && isExcl && files.has(p)) return fail(reqId, STATUS_CODE.FAILURE)
            if (!files.has(p)) {
              if (!isCreat) return fail(reqId)
              files.set(p, { data: Buffer.alloc(0), mode: 0o100644, mtimeSec: Math.floor(Date.now() / 1000) })
            } else if (isWrite && isTrunc) {
              const prev = files.get(p)!
              files.set(p, { data: Buffer.alloc(0), mode: prev.mode, mtimeSec: Math.floor(Date.now() / 1000) })
            }
            const id = Buffer.from(`f${nextH++}`)
            openHandles.set(id.toString(), { kind: 'file', path: p })
            sftp.handle(reqId, id)
          })

          sftp.on('READ', (reqId, handle, offset, length) => {
            const entry = openHandles.get(handle.toString())
            if (!entry) return fail(reqId, STATUS_CODE.FAILURE)
            const f = files.get(entry.path)
            if (!f || offset >= f.data.length) return sftp.status(reqId, STATUS_CODE.EOF)
            const chunk = f.data.subarray(offset, Math.min(f.data.length, offset + length))
            sftp.data(reqId, chunk)
          })

          sftp.on('WRITE', (reqId, handle, offset, data) => {
            const entry = openHandles.get(handle.toString())
            if (!entry) return fail(reqId, STATUS_CODE.FAILURE)
            const f = files.get(entry.path)
            if (!f) return fail(reqId)
            const needed = offset + data.length
            const next = needed > f.data.length ? Buffer.concat([f.data, Buffer.alloc(needed - f.data.length)]) : Buffer.from(f.data)
            data.copy(next, offset)
            f.data = next
            f.mtimeSec = Math.floor(Date.now() / 1000)
            ok(reqId)
          })

          sftp.on('CLOSE', (reqId, handle) => {
            openHandles.delete(handle.toString())
            ok(reqId)
          })

          sftp.on('MKDIR', (reqId, path) => {
            const p = normalize(path)
            // mkdir(2) fails with EEXIST, which OpenSSH reports as a generic failure
            if (dirs.has(p) || files.has(p)) return fail(reqId, STATUS_CODE.FAILURE)
            dirs.add(p)
            ok(reqId)
          })

          sftp.on('RMDIR', (reqId, path) => {
            dirs.delete(normalize(path))
            ok(reqId)
          })

          sftp.on('REMOVE', (reqId, path) => {
            files.delete(normalize(path))
            ok(reqId)
          })

          sftp.on('RENAME', (reqId, oldPath, newPath) => {
            const o = normalize(oldPath)
            const n = normalize(newPath)
            const f = files.get(o)
            if (!f) return fail(reqId)
            if (lockedNames.has(n)) return fail(reqId, lockedNames.get(n))
            if (Buffer.byteLength(n.slice(n.lastIndexOf('/') + 1)) > 255) return fail(reqId, STATUS_CODE.FAILURE)
            // SFTP v3 (draft-02 6.5) and OpenSSH: renaming onto an existing name is an error
            if (files.has(n) || dirs.has(n)) return fail(reqId, STATUS_CODE.FAILURE)
            files.set(n, f)
            files.delete(o)
            ok(reqId)
          })

          sftp.on('SETSTAT', (reqId, path, attrs) => {
            const f = files.get(normalize(path))
            if (f && typeof attrs.mode === 'number') f.mode = attrs.mode
            ok(reqId)
          })
        })
      })
    })
  })

  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()))
  const addr = server.address() as { port: number }
  return {
    port: addr.port,
    password,
    files,
    dirs,
    lockedNames,
    close: () => new Promise<void>((res) => server.close(() => res()))
  }
}

async function waitUntil(fn: () => Promise<boolean>, timeoutMs = 6000): Promise<void> {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for E2E condition')
    await new Promise((r) => setTimeout(r, 25))
  }
}

test('E2E: full SFTP lifecycle, errors, capabilities, Finder chunked upload, diff/bak, preview & events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-commander-e2e-'))
  const sftpSrv = await startTestSftpServer()

  try {
    const worker = await mountWorker(workerMod, {
      host: mockHost({
        results: {
          'workspace.readContext': {
            workspaceId: 'ws-1',
            branch: 'main',
            displayName: 'Demo Workspace',
            terminals: []
          },
          'workspace.list': {
            workspaces: [
              { id: 'ws-1', kind: 'folder', name: 'Demo Workspace', path: dir, branch: 'main', hostId: 'local' }
            ],
            truncated: false
          },
          'statusBar.update': { ok: true },
          'notifications.show': { delivered: true }
        }
      })
    })

    // 1. Error handling before connection & input validation
    await assert.rejects(() => worker.request('fs.list', { side: 'remote', path: '/root' }))
    await assert.rejects(() => worker.request('fs.mkdir', { side: 'local', parentPath: dir, name: '../escape' }))
    await assert.rejects(() => worker.request('fs.createFile', { side: 'local', parentPath: dir, name: 'a/b.txt' }))
    await assert.rejects(() => worker.request('fs.rename', { side: 'local', oldPath: join(dir, 'missing'), newName: '..' }))
    await assert.rejects(() => worker.request('fs.delete', { side: 'local', paths: [homedir()] }))
    await assert.rejects(() => worker.request('fs.chmod', { side: 'local', path: dir, mode: '999' }))
    await assert.rejects(() => worker.request('fs.extract', { side: 'local', archivePath: join(dir, 'x.unknown'), destinationDir: dir }))
    await assert.rejects(() => worker.request('fs.uploadChunkWrite', { uploadId: 'bad-id', offset: 0, dataBase64: 'AA==' }))
    await assert.rejects(() => worker.request('connection.connect', { hostId: 'non-existent-host' }))

    // 2. Save a real SSH2 password host & connect over SFTP v3
    const saved = await worker.request('hosts.save', {
      name: 'E2E Localhost SFTP',
      hostname: '127.0.0.1',
      port: sftpSrv.port,
      username: 'tester',
      authMethod: 'password',
      password: sftpSrv.password,
      defaultRemotePath: '/root'
    })
    assert.ok(saved.host.hasSecret)

    const conn = await worker.request('connection.connect', { hostId: saved.host.id })
    assert.equal(conn.connection.connected, true)
    assert.equal(conn.connection.transportMode, 'ssh2-sftp')
    assert.equal(conn.remotePath, '/root')
    assert.ok(conn.entries.some((e) => e.name === 'hello.txt'))
    assert.ok(conn.entries.some((e) => e.name === 'icon.png' && e.isImage))

    // 3. Remote CRUD + QuickEditor over real SFTP
    await worker.request('fs.mkdir', { side: 'remote', parentPath: '/root', name: 'e2e-dir' })
    const created = await worker.request('fs.createFile', {
      side: 'remote',
      parentPath: '/root/e2e-dir',
      name: 'notes.md',
      content: '# Title'
    })
    const remoteDoc = await worker.request('editor.read', { side: 'remote', path: created.createdPath })
    assert.equal(remoteDoc.content, '# Title')
    await worker.request('editor.write', { side: 'remote', path: created.createdPath, content: '# Updated' })
    assert.equal(sftpSrv.files.get('/root/e2e-dir/notes.md')?.data.toString('utf8'), '# Updated')

    await worker.request('fs.chmod', { side: 'remote', path: created.createdPath, mode: '600' })
    assert.equal((sftpSrv.files.get('/root/e2e-dir/notes.md')!.mode & 0o777), 0o600)

    const renamed = await worker.request('fs.rename', { side: 'remote', oldPath: created.createdPath, newName: 'readme.md' })
    assert.equal(renamed.newPath, '/root/e2e-dir/readme.md')

    // 4. Remote Image Preview over real SFTP
    const remoteImg = await worker.request('preview.readImage', { side: 'remote', path: '/root/icon.png' })
    assert.equal(remoteImg.side, 'remote')
    assert.equal(remoteImg.mimeType, 'image/png')
    assert.ok(remoteImg.dataUrl.startsWith('data:image/png;base64,'))

    // 5. Conflict Detection + Visual Diff + .bak Backup on real SFTP download
    await writeFile(join(dir, 'hello.txt'), 'local-existing-v0\nline-2\n')
    const conflicts = await worker.request('transfers.checkConflicts', {
      direction: 'download',
      items: [{ sourcePath: '/root/hello.txt', targetDir: dir, isDirectory: false, name: 'hello.txt', size: 23 }]
    })
    assert.equal(conflicts.conflicts.length, 1)
    assert.equal(conflicts.conflicts[0].suggestedName, 'hello (1).txt')

    const diff = await worker.request('transfers.diffConflict', {
      direction: 'download',
      sourcePath: '/root/hello.txt',
      targetPath: join(dir, 'hello.txt')
    })
    assert.equal(diff.binary, false)
    assert.equal(diff.added, 1)
    assert.equal(diff.removed, 1)

    await worker.request('transfers.enqueue', {
      direction: 'download',
      items: [
        {
          sourcePath: '/root/hello.txt',
          targetDir: dir,
          isDirectory: false,
          name: 'hello.txt',
          backupBeforeOverwrite: true,
          size: 23
        }
      ]
    })
    await waitUntil(async () => (await worker.request('transfers.list')).snapshot.completedCount >= 1)
    assert.equal(await readFile(join(dir, 'hello.txt'), 'utf8'), 'remote-hello-v1\nline-2\n')
    assert.equal(await readFile(join(dir, 'hello.txt.bak'), 'utf8'), 'local-existing-v0\nline-2\n')

    // 6. Finder chunked upload over real SFTP (with .bak on overwrite)
    const initUp = await worker.request('fs.uploadChunkInit', {
      targetDir: '/root',
      name: 'hello.txt',
      backupBeforeOverwrite: true
    })
    await worker.request('fs.uploadChunkWrite', {
      uploadId: initUp.uploadId,
      offset: 0,
      dataBase64: Buffer.from('finder-uploaded-content').toString('base64')
    })
    await worker.request('fs.uploadChunkFinish', { uploadId: initUp.uploadId })
    assert.equal(sftpSrv.files.get('/root/hello.txt')?.data.toString('utf8'), 'finder-uploaded-content')
    assert.equal(sftpSrv.files.get('/root/hello.txt.bak')?.data.toString('utf8'), 'remote-hello-v1\nline-2\n')

    // 7. Remote delete recursive
    const delRes = await worker.request('fs.delete', { side: 'remote', paths: ['/root/e2e-dir'] })
    assert.equal(delRes.deletedCount, 1)
    assert.equal(sftpSrv.files.has('/root/e2e-dir/readme.md'), false)

    // 8. Commands & workspace.changed event
    const statusOut = await worker.command('sftp.status')
    assert.ok(typeof statusOut === 'string' && statusOut.includes('E2E Localhost SFTP'))
    assert.ok(worker.posts.some((p) => p.event === 'quickHub.toggle'))

    await worker.emit('workspace.changed', {
      context: { workspaceId: 'ws-1', branch: 'main', displayName: 'Demo Workspace', terminals: [] }
    })
    assert.ok(worker.posts.some((p) => p.event === 'workspace.follow'))

    // 9. Disconnect & delete host (cleans binding + secret)
    await worker.request('connection.disconnect', {})
    await worker.request('hosts.delete', { hostId: saved.host.id })

    // 10. Least-privilege check: zero capability refusals!
    assert.deepEqual(worker.refusals, [])

    await worker.deactivate()
  } finally {
    await sftpSrv.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('E2E: multi-host live hostStates + Remote A <-> Remote B streaming transfer, diff & .bak', async () => {
  const srvA = await startTestSftpServer()
  const srvB = await startTestSftpServer()
  srvA.files.set('/root/deploy.yml', {
    data: Buffer.from('version: 2\nservice: alpha\n'),
    mode: 0o100644,
    mtimeSec: Math.floor(Date.now() / 1000)
  })
  srvB.files.set('/root/deploy.yml', {
    data: Buffer.from('version: 1\nservice: beta\n'),
    mode: 0o100644,
    mtimeSec: Math.floor(Date.now() / 1000)
  })

  try {
    const worker = await mountWorker(workerMod, {
      host: mockHost({
        results: {
          'statusBar.update': { ok: true },
          'notifications.show': { delivered: true }
        }
      })
    })

    // Save two independent SSH2 hosts (Alpha & Beta)
    const savedA = await worker.request('hosts.save', {
      name: 'Alpha Box',
      hostname: '127.0.0.1',
      port: srvA.port,
      username: 'tester',
      authMethod: 'password',
      password: srvA.password,
      defaultRemotePath: '/root'
    })
    const savedB = await worker.request('hosts.save', {
      name: 'Beta Box',
      hostname: '127.0.0.1',
      port: srvB.port,
      username: 'tester',
      authMethod: 'password',
      password: srvB.password,
      defaultRemotePath: '/root'
    })

    // Connect both simultaneously and verify real per-host live states
    const connA = await worker.request('connection.connect', { hostId: savedA.host.id })
    assert.equal(connA.hostState.state, 'connected')
    assert.equal(connA.hostStates[savedA.host.id]?.state, 'connected')
    assert.equal(connA.hostStates[savedB.host.id]?.state, undefined)

    const connB = await worker.request('connection.connect', { hostId: savedB.host.id })
    assert.equal(connB.hostStates[savedA.host.id]?.state, 'connected')
    assert.equal(connB.hostStates[savedB.host.id]?.state, 'connected')

    // Conflict check + Diff directly between Remote A and Remote B!
    const conflicts = await worker.request('transfers.checkConflicts', {
      direction: 'remote-to-remote',
      sourceSide: 'remote',
      sourceHostId: savedA.host.id,
      targetSide: 'remote',
      targetHostId: savedB.host.id,
      items: [
        {
          sourcePath: '/root/deploy.yml',
          targetDir: '/root',
          isDirectory: false,
          name: 'deploy.yml',
          size: 26
        }
      ]
    })
    assert.equal(conflicts.conflicts.length, 1)

    const diff = await worker.request('transfers.diffConflict', {
      direction: 'remote-to-remote',
      sourceSide: 'remote',
      sourceHostId: savedA.host.id,
      targetSide: 'remote',
      targetHostId: savedB.host.id,
      sourcePath: '/root/deploy.yml',
      targetPath: '/root/deploy.yml'
    })
    assert.equal(diff.binary, false)
    assert.ok(diff.added >= 1 && diff.removed >= 1)

    // Transfer Remote A -> Remote B with .bak backup
    await worker.request('transfers.enqueue', {
      direction: 'remote-to-remote',
      sourceSide: 'remote',
      sourceHostId: savedA.host.id,
      targetSide: 'remote',
      targetHostId: savedB.host.id,
      items: [
        {
          sourcePath: '/root/deploy.yml',
          targetDir: '/root',
          isDirectory: false,
          name: 'deploy.yml',
          backupBeforeOverwrite: true,
          size: 26
        }
      ]
    })
    await waitUntil(async () => (await worker.request('transfers.list')).snapshot.completedCount >= 1)
    assert.equal(srvB.files.get('/root/deploy.yml')?.data.toString('utf8'), 'version: 2\nservice: alpha\n')
    assert.equal(srvB.files.get('/root/deploy.yml.bak')?.data.toString('utf8'), 'version: 1\nservice: beta\n')

    // Disconnecting ONLY Alpha keeps Beta connected!
    const discA = await worker.request('connection.disconnect', { hostId: savedA.host.id })
    assert.equal(discA.hostStates[savedA.host.id]?.state, 'disconnected')
    assert.equal(discA.hostStates[savedB.host.id]?.state, 'connected')

    await worker.request('connection.disconnect', {})
    assert.equal(worker.refusals.length, 0)
    await worker.deactivate()
  } finally {
    await srvA.close()
    await srvB.close()
  }
})

test('E2E: pipelined upload & download of >1MB binary over real SFTP v3 preserves byte integrity', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-commander-e2e-pipe-'))
  const srv = await startTestSftpServer()
  try {
    const size = 1500 * 1024 // 1.5 MB (> 512 KB pipeline threshold)
    const srcBuf = Buffer.alloc(size)
    for (let i = 0; i < size; i += 1024) {
      srcBuf[i] = (i >> 10) & 0xff
      srcBuf[i + 512] = 0xa5
    }
    const localSrc = join(dir, 'archive.zip')
    const downloadDir = join(dir, 'out')
    await writeFile(localSrc, srcBuf)

    const worker = await mountWorker(workerMod, {
      host: mockHost({
        results: { 'statusBar.update': { ok: true }, 'notifications.show': { delivered: true } }
      })
    })
    const saved = await worker.request('hosts.save', {
      name: 'Pipeline Server',
      hostname: '127.0.0.1',
      port: srv.port,
      username: 'tester',
      authMethod: 'password',
      password: srv.password,
      defaultRemotePath: '/root'
    })
    await worker.request('connection.connect', { hostId: saved.host.id })

    await worker.request('transfers.enqueue', {
      hostId: saved.host.id,
      direction: 'upload',
      items: [{ sourcePath: localSrc, targetDir: '/root', isDirectory: false, name: 'archive.zip', size }]
    })
    await waitUntil(async () => (await worker.request('transfers.list')).snapshot.completedCount >= 1)
    assert.ok(srv.files.get('/root/archive.zip')?.data.equals(srcBuf))

    await worker.request('transfers.enqueue', {
      hostId: saved.host.id,
      direction: 'download',
      items: [{ sourcePath: '/root/archive.zip', targetDir: downloadDir, isDirectory: false, name: 'archive.zip', size }]
    })
    await waitUntil(async () => (await worker.request('transfers.list')).snapshot.completedCount >= 2)
    const downloaded = await readFile(join(downloadDir, 'archive.zip'))
    assert.ok(downloaded.equals(srcBuf))

    // Move round trip, including an empty directory, through the actual worker and SFTP v3.
    const tree = join(dir, 'tree')
    await mkdir(join(tree, 'empty'), { recursive: true })
    await writeFile(join(tree, 'item'), 'move me')
    const move = async (direction: 'upload' | 'download', sourcePath: string, targetDir: string) => {
      await worker.request('transfers.enqueue', {
        hostId: saved.host.id, direction,
        items: [{ sourcePath, targetDir, isDirectory: true, name: 'tree', move: true }]
      })
      await waitUntil(async () => {
        const snap = (await worker.request('transfers.list')).snapshot
        const row = snap.items.find(i => i.sourcePath === sourcePath)
        if (row?.error) throw new Error(row.error)
        return row?.status === 'completed'
      })
    }
    await move('upload', tree, '/root')
    assert.ok(!(await readdir(dir)).includes('tree'))
    assert.equal(srv.files.get('/root/tree/item')?.data.toString(), 'move me')
    assert.ok(srv.dirs.has('/root/tree/empty'))
    await move('download', '/root/tree', dir)
    assert.equal(await readFile(join(tree, 'item'), 'utf8'), 'move me')
    assert.deepEqual(await readdir(join(tree, 'empty')), [])
    assert.ok(!srv.files.has('/root/tree/item') && !srv.dirs.has('/root/tree'))

    await worker.request('connection.disconnect', {})
    assert.equal(worker.refusals.length, 0)
    await worker.deactivate()
  } finally {
    await srv.close()
    await rm(dir, { recursive: true, force: true })
  }
})

const memFile = (text: string): MemFile => ({
  data: Buffer.from(text),
  mode: 0o100644,
  mtimeSec: Math.floor(Date.now() / 1000)
})

/** Backup stamps (as the worker writes them) for a window of seconds around now. */
function backupStampsAroundNow(beforeSec = 2, afterSec = 20): string[] {
  const now = Date.now()
  const stamps: string[] = []
  for (let s = -beforeSec; s <= afterSec; s++) {
    stamps.push(new Date(now + s * 1000).toISOString().replace(/[:.]/g, '-').slice(0, 19))
  }
  return stamps
}

type TestWorker = Awaited<ReturnType<typeof mountWorker>>

/** Mounts a worker and always disconnects and deactivates it, so a failing assertion cannot hang the server close. */
async function withTestWorker(fn: (worker: TestWorker) => Promise<void>): Promise<void> {
  const worker = await mountWorker(workerMod, {
    host: mockHost({
      results: { 'statusBar.update': { ok: true }, 'notifications.show': { delivered: true } }
    })
  })
  try {
    await fn(worker)
    assert.equal(worker.refusals.length, 0)
  } finally {
    await worker.request('connection.disconnect', {}).catch(() => undefined)
    await worker.deactivate().catch(() => undefined)
  }
}

test('E2E: rename, new file and new folder never overwrite existing entries (local + remote)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-commander-e2e-noclobber-'))
  const srv = await startTestSftpServer()
  try {
    await withTestWorker(async (worker) => {
      // Local
      await writeFile(join(dir, 'a.conf'), 'local-A')
      await writeFile(join(dir, 'b.conf'), 'local-B')
      await mkdir(join(dir, 'sub'))
      await assert.rejects(
        () => worker.request('fs.rename', { side: 'local', oldPath: join(dir, 'a.conf'), newName: 'b.conf' }),
        /already exists/
      )
      assert.equal(await readFile(join(dir, 'a.conf'), 'utf8'), 'local-A')
      assert.equal(await readFile(join(dir, 'b.conf'), 'utf8'), 'local-B')
      await assert.rejects(
        () => worker.request('fs.rename', { side: 'local', oldPath: join(dir, 'a.conf'), newName: 'sub' }),
        /already exists/
      )
      await assert.rejects(
        () => worker.request('fs.createFile', { side: 'local', parentPath: dir, name: 'b.conf', content: '' }),
        /already exists/
      )
      assert.equal(await readFile(join(dir, 'b.conf'), 'utf8'), 'local-B')
      await assert.rejects(
        () => worker.request('fs.mkdir', { side: 'local', parentPath: dir, name: 'sub' }),
        /already exists/
      )
      await assert.rejects(
        () => worker.request('fs.mkdir', { side: 'local', parentPath: dir, name: 'b.conf' }),
        /already exists/
      )
      assert.equal(await readFile(join(dir, 'b.conf'), 'utf8'), 'local-B')
      // Renaming to a free name and creating new entries still works
      const localRenamed = await worker.request('fs.rename', { side: 'local', oldPath: join(dir, 'a.conf'), newName: 'c.conf' })
      assert.equal(localRenamed.newPath, join(dir, 'c.conf'))
      assert.equal(await readFile(join(dir, 'c.conf'), 'utf8'), 'local-A')
      await worker.request('fs.createFile', { side: 'local', parentPath: dir, name: 'new.txt', content: 'fresh' })
      assert.equal(await readFile(join(dir, 'new.txt'), 'utf8'), 'fresh')
      await worker.request('fs.mkdir', { side: 'local', parentPath: dir, name: 'newdir' })
      assert.deepEqual(await readdir(join(dir, 'newdir')), [])

      // Remote
      srv.files.set('/root/a.conf', memFile('remote-A'))
      srv.files.set('/root/b.conf', memFile('remote-B'))
      const saved = await worker.request('hosts.save', {
        name: 'No Clobber Server',
        hostname: '127.0.0.1',
        port: srv.port,
        username: 'tester',
        authMethod: 'password',
        password: srv.password,
        defaultRemotePath: '/root'
    })
    await worker.request('connection.connect', { hostId: saved.host.id })
    const hostId = saved.host.id

    await assert.rejects(
      () => worker.request('fs.rename', { side: 'remote', hostId, oldPath: '/root/a.conf', newName: 'b.conf' }),
      /already exists/
    )
    assert.equal(srv.files.get('/root/a.conf')?.data.toString('utf8'), 'remote-A')
    assert.equal(srv.files.get('/root/b.conf')?.data.toString('utf8'), 'remote-B')
    // A rename that fails for another reason (missing source) must not touch the target
    await assert.rejects(() =>
      worker.request('fs.rename', { side: 'remote', hostId, oldPath: '/root/missing.conf', newName: 'b.conf' })
    )
    assert.equal(srv.files.get('/root/b.conf')?.data.toString('utf8'), 'remote-B')
    await assert.rejects(
      () => worker.request('fs.createFile', { side: 'remote', hostId, parentPath: '/root', name: 'b.conf', content: '' }),
      /already exists/
    )
    assert.equal(srv.files.get('/root/b.conf')?.data.toString('utf8'), 'remote-B')
    await assert.rejects(
      () => worker.request('fs.mkdir', { side: 'remote', hostId, parentPath: '/root', name: 'sub' }),
      /already exists/
    )
    const remoteRenamed = await worker.request('fs.rename', { side: 'remote', hostId, oldPath: '/root/a.conf', newName: 'c.conf' })
    assert.equal(remoteRenamed.newPath, '/root/c.conf')
    assert.equal(srv.files.get('/root/c.conf')?.data.toString('utf8'), 'remote-A')
    assert.equal(srv.files.has('/root/a.conf'), false)
    const createdRemote = await worker.request('fs.createFile', {
      side: 'remote',
      hostId,
      parentPath: '/root',
      name: 'new.txt',
      content: 'fresh'
    })
    assert.equal(createdRemote.createdPath, '/root/new.txt')
    assert.equal(srv.files.get('/root/new.txt')?.data.toString('utf8'), 'fresh')

    })
  } finally {
    await srv.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('E2E: backups never replace an existing backup, and a confirmed overwrite still replaces the target', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-commander-e2e-bak-'))
  const srv = await startTestSftpServer()
  const stamps = backupStampsAroundNow()
  try {
    await withTestWorker(async (worker) => {
      const saved = await worker.request('hosts.save', {
        name: 'Backup Server',
        hostname: '127.0.0.1',
        port: srv.port,
        username: 'tester',
        authMethod: 'password',
        password: srv.password,
        defaultRemotePath: '/root'
    })
    await worker.request('connection.connect', { hostId: saved.host.id })
    const hostId = saved.host.id
    let completed = 0
    const waitForNextCompletion = async () => {
      completed++
      await waitUntil(async () => (await worker.request('transfers.list')).snapshot.completedCount >= completed)
    }

    /** Checks that every earlier backup survived and exactly one new backup holds the replaced content. */
    const assertBackups = (all: Map<string, string>, target: string, replaced: string, earlier: Map<string, string>) => {
      for (const [name, content] of earlier) {
        assert.equal(all.get(name), content, `existing backup ${name} must be kept`)
      }
      const added = [...all.keys()].filter((n) => n.startsWith(`${target}.`) && n.endsWith('.bak') && !earlier.has(n))
      assert.equal(added.length, 1, `exactly one new backup expected, got ${added.join(', ')}`)
      assert.equal(all.get(added[0]), replaced)
    }
    const earlierBackups = (target: string, tag: string) => {
      const m = new Map<string, string>([[`${target}.bak`, `${tag}-plain-bak`]])
      for (const s of stamps) m.set(`${target}.${s}.bak`, `${tag}-${s}`)
      return m
    }

    // 1. Download onto an existing local file, with backup (TransferManager, local side)
    srv.files.set('/root/cfg.txt', memFile('remote-new'))
    await writeFile(join(dir, 'cfg.txt'), 'local-current')
    const localEarlier = earlierBackups(join(dir, 'cfg.txt'), 'local')
    for (const [p, c] of localEarlier) await writeFile(p, c)
    await worker.request('transfers.enqueue', {
      hostId,
      direction: 'download',
      items: [{ sourcePath: '/root/cfg.txt', targetDir: dir, isDirectory: false, name: 'cfg.txt', backupBeforeOverwrite: true, size: 10 }]
    })
    await waitForNextCompletion()
    assert.equal(await readFile(join(dir, 'cfg.txt'), 'utf8'), 'remote-new')
    const localAll = new Map<string, string>()
    for (const n of await readdir(dir)) localAll.set(join(dir, n), await readFile(join(dir, n), 'utf8'))
    assertBackups(localAll, join(dir, 'cfg.txt'), 'local-current', localEarlier)

    const remoteAll = () => new Map([...srv.files].map(([p, f]) => [p, f.data.toString('utf8')]))

    // 2. Upload onto an existing remote file, with backup (TransferManager, remote side)
    await writeFile(join(dir, 'up.txt'), 'local-new')
    srv.files.set('/root/up.txt', memFile('remote-current'))
    const upEarlier = earlierBackups('/root/up.txt', 'up')
    for (const [p, c] of upEarlier) srv.files.set(p, memFile(c))
    await worker.request('transfers.enqueue', {
      hostId,
      direction: 'upload',
      items: [{ sourcePath: join(dir, 'up.txt'), targetDir: '/root', isDirectory: false, name: 'up.txt', backupBeforeOverwrite: true, size: 9 }]
    })
    await waitForNextCompletion()
    assert.equal(srv.files.get('/root/up.txt')?.data.toString('utf8'), 'local-new')
    assertBackups(remoteAll(), '/root/up.txt', 'remote-current', upEarlier)

    // 3. Finder chunked upload onto an existing remote file, with backup
    srv.files.set('/root/fin.txt', memFile('fin-current'))
    const finEarlier = earlierBackups('/root/fin.txt', 'fin')
    for (const [p, c] of finEarlier) srv.files.set(p, memFile(c))
    const up = await worker.request('fs.uploadChunkInit', { targetDir: '/root', name: 'fin.txt', backupBeforeOverwrite: true })
    await worker.request('fs.uploadChunkWrite', { uploadId: up.uploadId, offset: 0, dataBase64: Buffer.from('fin-new').toString('base64') })
    await worker.request('fs.uploadChunkFinish', { uploadId: up.uploadId })
    assert.equal(srv.files.get('/root/fin.txt')?.data.toString('utf8'), 'fin-new')
    assertBackups(remoteAll(), '/root/fin.txt', 'fin-current', finEarlier)

    // 4. Confirmed overwrite without backup still replaces the existing target
    await writeFile(join(dir, 'plain.txt'), 'plain-new')
    srv.files.set('/root/plain.txt', memFile('plain-old'))
    await worker.request('transfers.enqueue', {
      hostId,
      direction: 'upload',
      items: [{ sourcePath: join(dir, 'plain.txt'), targetDir: '/root', isDirectory: false, name: 'plain.txt', allowOverwrite: true, size: 9 }]
    })
    await waitForNextCompletion()
    assert.equal(srv.files.get('/root/plain.txt')?.data.toString('utf8'), 'plain-new')
    assert.equal([...srv.files.keys()].some((p) => p.startsWith('/root/plain.txt.')), false)

    srv.files.set('/root/chunk.txt', memFile('chunk-old'))
    const up2 = await worker.request('fs.uploadChunkInit', { targetDir: '/root', name: 'chunk.txt', allowOverwrite: true })
    await worker.request('fs.uploadChunkWrite', { uploadId: up2.uploadId, offset: 0, dataBase64: Buffer.from('chunk-new').toString('base64') })
    await worker.request('fs.uploadChunkFinish', { uploadId: up2.uploadId })
    assert.equal(srv.files.get('/root/chunk.txt')?.data.toString('utf8'), 'chunk-new')
    assert.equal([...srv.files.keys()].some((p) => p.startsWith('/root/chunk.txt.')), false)

    })
  } finally {
    await srv.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('E2E: finalizing an upload deletes the existing target only when it really blocks the rename', async () => {
  const srv = await startTestSftpServer()
  srv.files.set('/root/target.txt', memFile('keep-me'))
  try {
    await withTestWorker(async (worker) => {
      const saved = await worker.request('hosts.save', {
        name: 'Finalize Server',
        hostname: '127.0.0.1',
        port: srv.port,
        username: 'tester',
        authMethod: 'password',
        password: srv.password,
        defaultRemotePath: '/root'
    })
    await worker.request('connection.connect', { hostId: saved.host.id })

    // The temporary .part vanishes before the final rename: that failure must not delete the target
    const up = await worker.request('fs.uploadChunkInit', { targetDir: '/root', name: 'target.txt', allowOverwrite: true })
    await worker.request('fs.uploadChunkWrite', { uploadId: up.uploadId, offset: 0, dataBase64: Buffer.from('incoming').toString('base64') })
    const part = [...srv.files.keys()].filter((p) => p.startsWith('/root/target.txt.') && p.endsWith('.orca-sftp.part'))
    assert.equal(part.length, 1)
    srv.files.delete(part[0])
    await assert.rejects(() => worker.request('fs.uploadChunkFinish', { uploadId: up.uploadId }))
    assert.equal(srv.files.get('/root/target.txt')?.data.toString('utf8'), 'keep-me')

    // The name for the file set aside stays within what file systems take
    const long = `${'n'.repeat(236)}.gz`
    srv.files.set(`/root/${long}`, memFile('old'))
    const replaced = await worker.request('fs.uploadChunkInit', { targetDir: '/root', name: long, allowOverwrite: true })
    await worker.request('fs.uploadChunkWrite', { uploadId: replaced.uploadId, offset: 0, dataBase64: Buffer.from('new').toString('base64') })
    await worker.request('fs.uploadChunkFinish', { uploadId: replaced.uploadId })
    assert.equal(srv.files.get(`/root/${long}`)?.data.toString('utf8'), 'new')

    // The rename onto the name is refused for another reason than the existing file, both times
    for (const [status, message] of [[STATUS_CODE.PERMISSION_DENIED, /denied/i], [STATUS_CODE.FAILURE, /previous file is now at/]] as const) {
      srv.files.set('/root/locked.txt', memFile('keep-me'))
      srv.lockedNames.set('/root/locked.txt', status)
      const locked = await worker.request('fs.uploadChunkInit', { targetDir: '/root', name: 'locked.txt', allowOverwrite: true })
      await assert.rejects(() => worker.request('fs.uploadChunkFinish', { uploadId: locked.uploadId }), message)
      const left = [...srv.files].filter(([p]) => p.startsWith('/root/locked.txt'))
      assert.deepEqual(left.map(([, f]) => f.data.toString('utf8')), ['keep-me'], 'the target is not lost, no part file stays')
    }
    })
  } finally {
    await srv.close()
  }
})

test('E2E: a chunked upload without approved overwrite never replaces a file that appeared at its target', async () => {
  const srv = await startTestSftpServer()
  try {
    await withTestWorker(async (worker) => {
      const saved = await worker.request('hosts.save', {
        name: 'No Overwrite Server',
        hostname: '127.0.0.1',
        port: srv.port,
        username: 'tester',
        authMethod: 'password',
        password: srv.password,
        defaultRemotePath: '/root'
      })
      await worker.request('connection.connect', { hostId: saved.host.id })
      const upload = async (name: string, content: string, opts: { allowOverwrite?: boolean } = {}) => {
        const up = await worker.request('fs.uploadChunkInit', { targetDir: '/root', name, ...opts })
        await worker.request('fs.uploadChunkWrite', { uploadId: up.uploadId, offset: 0, dataBase64: Buffer.from(content).toString('base64') })
        // The target appears while the upload runs (another client, or while a retried upload was cancelled)
        if (!srv.files.has(`/root/${name}`)) srv.files.set(`/root/${name}`, memFile('appeared-meanwhile'))
        return worker.request('fs.uploadChunkFinish', { uploadId: up.uploadId })
      }

      // No approval: refused, the target is kept and the part file is gone
      await assert.rejects(() => upload('race.txt', 'incoming'))
      assert.equal(srv.files.get('/root/race.txt')?.data.toString('utf8'), 'appeared-meanwhile')
      assert.equal([...srv.files.keys()].some((p) => p.startsWith('/root/race.txt.')), false, 'no backup or leftover')

      // Approved overwrite replaces it
      srv.files.delete('/root/race.txt')
      await upload('race.txt', 'approved', { allowOverwrite: true })
      assert.equal(srv.files.get('/root/race.txt')?.data.toString('utf8'), 'approved')

      // Approved backup-before-overwrite keeps the file that appeared as .bak
      srv.files.delete('/root/race.txt')
      const up = await worker.request('fs.uploadChunkInit', { targetDir: '/root', name: 'race.txt', backupBeforeOverwrite: true })
      await worker.request('fs.uploadChunkWrite', { uploadId: up.uploadId, offset: 0, dataBase64: Buffer.from('with-bak').toString('base64') })
      srv.files.set('/root/race.txt', memFile('appeared-meanwhile'))
      await worker.request('fs.uploadChunkFinish', { uploadId: up.uploadId })
      assert.equal(srv.files.get('/root/race.txt')?.data.toString('utf8'), 'with-bak')
      assert.equal(srv.files.get('/root/race.txt.bak')?.data.toString('utf8'), 'appeared-meanwhile')

      // Nothing at the target: the upload is published as before
      await worker.request('fs.uploadChunkInit', { targetDir: '/root', name: 'fresh.txt' }).then(async (fresh) => {
        await worker.request('fs.uploadChunkWrite', { uploadId: fresh.uploadId, offset: 0, dataBase64: Buffer.from('fresh').toString('base64') })
        await worker.request('fs.uploadChunkFinish', { uploadId: fresh.uploadId })
      })
      assert.equal(srv.files.get('/root/fresh.txt')?.data.toString('utf8'), 'fresh')
    })
  } finally {
    await srv.close()
  }
})
