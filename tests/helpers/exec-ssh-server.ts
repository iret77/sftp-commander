import { spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, lstat, mkdir, open, readdir, realpath, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Server as Ssh2ServerType } from 'ssh2'

const require = createRequire(import.meta.url)
const { Server: Ssh2Server } = require('ssh2') as { Server: typeof Ssh2ServerType }
const { STATUS_CODE } = require('ssh2/lib/protocol/SFTP.js') as { STATUS_CODE: Record<string, number> }

// One key for all servers of a test file: the system may give a later one the port of an earlier one, and
// the shared known_hosts would then rightly report a changed key.
const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'pkcs1', format: 'pem' }
})

/**
 * In-process SSH server whose SFTP subsystem serves the real local file system (read-only subset:
 * stat, list, and reading files; every write is refused)
 * and whose `exec` runs the command in /bin/sh, so the remote archive commands run for real over
 * the ssh2 transport. Like sshd, the channel's data goes to the command's stdin, and the client's
 * EOF, closing the channel or dropping the connection ends that stdin. Listens on 127.0.0.1 only, on a random port, for the duration of the test.
 * With `writableHome`, that folder is where a session starts, paths resolve like under OpenSSH, and
 * files and folders can be written.
 * With `setsid`, the command's shell leads its own process group, as under OpenSSH's sshd.
 */
export async function startExecSshServer(
  options: { setsid?: boolean; writableHome?: string; failFileClose?: () => boolean } = {}
): Promise<{ port: number; password: string; close: () => Promise<void> }> {
  const password = 'archive-test-pass'
  const clients = new Set<{ end: () => void }>()
  const toAttrs = (st: { mode: number; size: number; mtimeMs: number }) => ({
    mode: st.mode,
    size: st.size,
    uid: 0,
    gid: 0,
    atime: Math.floor(st.mtimeMs / 1000),
    mtime: Math.floor(st.mtimeMs / 1000)
  })
  const server = new Ssh2Server({ hostKeys: [privateKey] }, (client) => {
    clients.add(client)
    client.on('close', () => clients.delete(client))
    client.on('error', () => undefined)
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === 'tester' && ctx.password === password) ctx.accept()
      else ctx.reject(['password'])
    })
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept()
        session.on('exec', (acceptExec, _reject, info) => {
          const stream = acceptExec()
          // `setsid`: like sshd, which runs the command's shell in a new session and process group.
          // Closing the channel does not signal the command (like sshd without a tty).
          const child = spawn('/bin/sh', ['-c', info.command], {
            stdio: ['pipe', 'pipe', 'pipe'],
            detached: Boolean(options.setsid)
          })
          child.stdin.on('error', () => undefined)
          const endStdin = () => {
            if (!child.stdin.writableEnded) child.stdin.end()
          }
          stream.on('data', (d: Buffer) => {
            if (!child.stdin.writableEnded) child.stdin.write(d)
          })
          stream.on('end', endStdin)
          stream.on('close', endStdin)
          client.once('close', endStdin)
          child.on('close', () => client.removeListener('close', endStdin))
          // The client may have closed the channel already (a cancelled command): ignore that.
          const safe = (fn: () => void) => {
            try {
              fn()
            } catch {
              // channel closed
            }
          }
          stream.on('error', () => undefined)
          child.stdout.on('data', (d: Buffer) => safe(() => stream.write(d)))
          child.stderr.on('data', (d: Buffer) => safe(() => stream.stderr.write(d)))
          child.on('close', (code) =>
            safe(() => {
              stream.exit(code ?? 1)
              stream.end()
            })
          )
        })
        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp()
          const dirHandles = new Map<string, { path: string; done: boolean }>()
          let nextH = 1
          const statReply = (reqId: number, p: string, useLstat: boolean) => {
            ;(useLstat ? lstat(p) : stat(p)).then(
              (st) => sftp.attrs(reqId, toAttrs(st)),
              () => sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE)
            )
          }
          sftp.on('REALPATH', (reqId, p) => {
            const path = !p || p === '.' ? (options.writableHome ?? tmpdir()) : p
            const reply = (path: string) =>
              sftp.name(reqId, [{ filename: path, longname: path, attrs: toAttrs({ mode: 0o040755, size: 0, mtimeMs: 0 }) }])
            if (!options.writableHome) reply(path)
            else realpath(path).then(reply, () => sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE))
          })
          if (options.writableHome) {
            const answer = (reqId: number, done: Promise<unknown>) =>
              void done.then(
                () => sftp.status(reqId, STATUS_CODE.OK),
                (err: NodeJS.ErrnoException) =>
                  sftp.status(
                    reqId,
                    err.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : err.code === 'EACCES' ? STATUS_CODE.PERMISSION_DENIED : STATUS_CODE.FAILURE
                  )
              )
            sftp.on('MKDIR', (reqId, p) => answer(reqId, mkdir(p)))
            sftp.on('RMDIR', (reqId, p) => answer(reqId, rmdir(p)))
            sftp.on('REMOVE', (reqId, p) => answer(reqId, unlink(p)))
            sftp.on('RENAME', (reqId, from, to) => answer(reqId, rename(from, to)))
            sftp.on('SETSTAT', (reqId) => sftp.status(reqId, STATUS_CODE.OK))
            sftp.on('FSETSTAT', (reqId, handle, attrs) => {
              const fd = fileHandles.get(handle.toString())
              if (!fd) return sftp.status(reqId, STATUS_CODE.FAILURE)
              const { atime, mtime } = attrs as { atime?: number; mtime?: number }
              answer(reqId, atime !== undefined && mtime !== undefined ? fd.utimes(atime, mtime) : Promise.resolve())
            })
            sftp.on('FSTAT', (reqId, handle) => {
              const fd = fileHandles.get(handle.toString())
              if (!fd) return sftp.status(reqId, STATUS_CODE.FAILURE)
              fd.stat().then((st) => sftp.attrs(reqId, toAttrs(st)), () => sftp.status(reqId, STATUS_CODE.FAILURE))
            })
            sftp.on('WRITE', (reqId, handle, offset, data) => {
              const fd = fileHandles.get(handle.toString())
              answer(reqId, fd ? fd.write(data, 0, data.length, offset) : Promise.reject(new Error('no handle')))
            })
          }
          sftp.on('STAT', (reqId, p) => statReply(reqId, p, false))
          sftp.on('LSTAT', (reqId, p) => statReply(reqId, p, true))
          sftp.on('OPENDIR', (reqId, p) => {
            stat(p).then(
              async (st) => {
                if (!st.isDirectory()) return sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE)
                // Like OpenSSH, which opens the folder here: one that cannot be read is refused now.
                const readable = await access(p, constants.R_OK).then(() => true, () => false)
                if (!readable) return sftp.status(reqId, STATUS_CODE.PERMISSION_DENIED)
                const id = `d${nextH++}`
                dirHandles.set(id, { path: p, done: false })
                sftp.handle(reqId, Buffer.from(id))
              },
              () => sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE)
            )
          })
          sftp.on('READDIR', (reqId, handle) => {
            const entry = dirHandles.get(handle.toString())
            if (!entry || entry.done) return sftp.status(reqId, STATUS_CODE.EOF)
            entry.done = true
            void readdir(entry.path).then(async (names) => {
              const items = []
              for (const name of names) {
                try {
                  items.push({ filename: name, longname: name, attrs: toAttrs(await lstat(join(entry.path, name))) })
                } catch {
                  // vanished meanwhile
                }
              }
              if (!items.length) return sftp.status(reqId, STATUS_CODE.EOF)
              sftp.name(reqId, items)
            })
          })
          const fileHandles = new Map<string, Awaited<ReturnType<typeof open>>>()
          sftp.on('OPEN', (reqId, p, flags) => {
            // Read-only: any write, create or truncate flag is refused like a read-only mount would.
            const exclusive = (flags & 0x20) !== 0
            if (flags !== 0x01 && !options.writableHome) return sftp.status(reqId, STATUS_CODE.PERMISSION_DENIED)
            // Write without create reopens an existing file
            open(p, flags === 0x01 ? 'r' : flags === 0x02 ? 'r+' : exclusive ? 'wx' : 'w').then(
              (fd) => {
                const id = `f${nextH++}`
                fileHandles.set(id, fd)
                sftp.handle(reqId, Buffer.from(id))
              },
              () => sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE)
            )
          })
          sftp.on('READ', (reqId, handle, offset, length) => {
            const fd = fileHandles.get(handle.toString())
            if (!fd) return sftp.status(reqId, STATUS_CODE.FAILURE)
            const buf = Buffer.alloc(length)
            fd.read(buf, 0, length, offset).then(
              ({ bytesRead }) =>
                bytesRead > 0 ? sftp.data(reqId, buf.subarray(0, bytesRead)) : sftp.status(reqId, STATUS_CODE.EOF),
              () => sftp.status(reqId, STATUS_CODE.FAILURE)
            )
          })
          sftp.on('CLOSE', (reqId, handle) => {
            dirHandles.delete(handle.toString())
            const fd = fileHandles.get(handle.toString())
            fileHandles.delete(handle.toString())
            const failed = Boolean(fd && options.failFileClose?.())
            void (fd ? fd.close() : Promise.resolve()).finally(() =>
              sftp.status(reqId, failed ? STATUS_CODE.FAILURE : STATUS_CODE.OK)
            )
          })
        })
      })
    })
  })
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()))
  const { port } = server.address() as { port: number }
  return {
    port,
    password,
    close: () =>
      new Promise<void>((res) => {
        for (const c of clients) c.end()
        server.close(() => res())
      })
  }
}

/**
 * Stands in for the ssh client: runs the last argument like sshd does (`sh -c` in a new session)
 * and relays its stdin and output. Like a real ssh client, being killed does not stop the remote
 * command; it only ends the command's stdin.
 */
export async function writeFakeSsh(dir: string): Promise<string> {
  const fakeSsh = join(dir, 'fake-ssh.mjs')
  await writeFile(
    fakeSsh,
    [
      `#!${process.execPath}`,
      `import { spawn } from 'node:child_process'`,
      `const cmd = process.argv[process.argv.length - 1]`,
      `const child = spawn('/bin/sh', ['-c', cmd], { detached: true, stdio: ['pipe', 'pipe', 'pipe'] })`,
      `child.stdin.on('error', () => undefined)`,
      `process.stdin.pipe(child.stdin)`,
      `child.stdout.pipe(process.stdout)`,
      `child.stderr.pipe(process.stderr)`,
      `child.on('close', (code) => process.exit(code ?? 255))`,
      `process.on('SIGTERM', () => process.exit(255))`
    ].join('\n')
  )
  await chmod(fakeSsh, 0o755)
  return fakeSsh
}
