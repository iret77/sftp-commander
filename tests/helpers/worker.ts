import { assert, mockHost, mountWorker } from 'orca/testing'
import '../../src/protocol.ts'
import * as workerMod from '../../dist/worker.mjs'
import { startExecSshServer } from './exec-ssh-server.ts'

export type Worker = Awaited<ReturnType<typeof mountWorker>>

export async function newWorker(): Promise<Worker> {
  const worker = await mountWorker(workerMod, {
    host: mockHost({
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true },
        'notifications.show': { delivered: true }
      }
    })
  })
  await worker.request('app.bootstrap', { locale: 'en' })
  return worker
}

/** Connects the worker to an in-process SSH server whose exec runs real processes. */
export async function withRemote(
  setsid: boolean,
  home: string,
  fn: (worker: Worker, remote: { side: 'remote'; hostId: string }) => Promise<void>,
  options: { writable?: boolean; failFileClose?: () => boolean } = {}
): Promise<void> {
  const srv = await startExecSshServer({
    setsid,
    failFileClose: options.failFileClose,
    ...(options.writable ? { writableHome: home } : {})
  })
  const worker = await newWorker()
  try {
    const saved = await worker.request('hosts.save', {
      name: 'Cancel exec test',
      hostname: '127.0.0.1',
      port: srv.port,
      username: 'tester',
      authMethod: 'password',
      password: srv.password,
      // a small folder: the test server lists a whole folder in one SFTP packet
      defaultRemotePath: home
    })
    const conn = await worker.request('connection.connect', { hostId: saved.host.id })
    assert.equal(conn.connection.transportMode, 'ssh2-sftp')
    await fn(worker, { side: 'remote', hostId: saved.host.id })
  } finally {
    await worker.deactivate()
    await srv.close()
  }
}
