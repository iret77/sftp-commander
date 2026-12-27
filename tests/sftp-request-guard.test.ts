import { assert, test } from 'orca/testing'
import { guardSftpRequests, type SftpRequestGuardSession } from '../src/worker/sftp-request-guard.ts'

type Callback = (err?: Error, ...rest: unknown[]) => void

/** The message ssh2 throws when the server did not advertise an OpenSSH extension. */
const UNSUPPORTED = 'Server does not support this extended request'

/**
 * A stand-in for ssh2's SFTP object. Requests are answered only by `answerAll()`; with
 * `extensions: false` the extension methods throw synchronously like ssh2's do.
 */
function fakeSftp(opts: { optional: boolean; extensions: boolean }) {
  const pending: Array<() => void> = []
  const calls: string[] = []
  const request = (name: string) => (...args: unknown[]) => {
    calls.push(name)
    const cb = args[args.length - 1] as Callback
    pending.push(() => cb(undefined))
  }
  const extension = (name: string) => (...args: unknown[]) => {
    if (!opts.extensions) throw new Error(UNSUPPORTED)
    request(name)(...args)
  }
  const raw: Record<string, unknown> = {
    on: () => raw,
    once: () => raw,
    end: () => undefined,
    stat: request('stat'),
    rename: request('rename')
  }
  if (opts.optional) {
    raw.setstat = request('setstat')
    raw.fsetstat = request('fsetstat')
    raw.ext_openssh_rename = extension('ext_openssh_rename')
    raw.ext_openssh_fsync = extension('ext_openssh_fsync')
  }
  return {
    raw: raw as { on: () => unknown; once: () => unknown; end: () => void },
    calls,
    answerAll: () => pending.splice(0).forEach((answer) => answer())
  }
}

function session(): SftpRequestGuardSession & { close: () => void } {
  let closed = false
  const s = {
    isClosed: () => closed,
    closedError: () => new Error('closed'),
    pendingRequests: new Set<(err: Error) => void>(),
    close: () => {
      closed = true
      for (const reject of [...s.pendingRequests]) reject(s.closedError())
    }
  }
  return s
}

function call(guarded: unknown, name: string, ...args: unknown[]): Promise<Error | undefined> {
  return new Promise((res) => (guarded as Record<string, (...a: unknown[]) => void>)[name](...args, res))
}

// Bug: the guard wrapped a fixed list of methods, so setstat and the OpenSSH extensions vanished from
// the guarded object: setstat failed with "not a function" and posix-rename silently fell back.
test('the request guard keeps setstat and the OpenSSH extensions the SFTP object has', async () => {
  const sftp = fakeSftp({ optional: true, extensions: true })
  const guarded = guardSftpRequests(sftp.raw, session()) as unknown as Record<string, unknown>
  for (const name of ['setstat', 'fsetstat', 'ext_openssh_rename', 'ext_openssh_fsync']) {
    assert.equal(typeof guarded[name], 'function', `${name} is missing from the guarded object`)
  }

  const results = [
    call(guarded, 'setstat', '/a', { mode: 0o600 }),
    call(guarded, 'ext_openssh_rename', '/a', '/b'),
    call(guarded, 'ext_openssh_fsync', Buffer.from('h'))
  ]
  sftp.answerAll()
  assert.deepEqual(await Promise.all(results), [undefined, undefined, undefined])
  assert.deepEqual(sftp.calls, ['setstat', 'ext_openssh_rename', 'ext_openssh_fsync'])
})

test('the request guard adds no optional methods the SFTP object lacks', () => {
  const guarded = guardSftpRequests(fakeSftp({ optional: false, extensions: false }).raw, session()) as unknown as Record<
    string,
    unknown
  >
  for (const name of ['setstat', 'fsetstat', 'ext_openssh_rename', 'ext_openssh_fsync']) {
    assert.equal(guarded[name], undefined, `${name} should stay absent`)
  }
})

// Callers detect a server without posix-rename/fsync by the synchronous throw and fall back.
test('a synchronous "not supported" throw of an OpenSSH extension reaches the caller unchanged', async () => {
  const s = session()
  const guarded = guardSftpRequests(fakeSftp({ optional: true, extensions: false }).raw, s) as unknown as Record<
    string,
    (...args: unknown[]) => void
  >
  for (const [name, args] of [
    ['ext_openssh_rename', ['/a', '/b']],
    ['ext_openssh_fsync', [Buffer.from('h')]]
  ] as const) {
    let answered = false
    assert.throws(
      () => guarded[name](...args, () => (answered = true)),
      (err: unknown) => err instanceof Error && err.message === UNSUPPORTED
    )
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(answered, false, `${name} must not also answer through its callback`)
  }
  assert.equal(s.pendingRequests.size, 0)
})

test('setstat and the extensions are guarded: closing the session fails them instead of leaving them waiting', async () => {
  const s = session()
  const guarded = guardSftpRequests(fakeSftp({ optional: true, extensions: true }).raw, s)
  const pending = [
    call(guarded, 'setstat', '/a', { mode: 0o600 }),
    call(guarded, 'ext_openssh_rename', '/a', '/b'),
    call(guarded, 'ext_openssh_fsync', Buffer.from('h'))
  ]
  s.close()
  for (const err of await Promise.all(pending)) assert.equal(err?.message, 'closed')
  assert.equal((await call(guarded, 'setstat', '/a', { mode: 0o600 }))?.message, 'closed')
})
