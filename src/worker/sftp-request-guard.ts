/** SFTP methods that send a request and answer through their last argument, a callback. */
const SFTP_REQUEST_METHODS = [
  'realpath',
  'opendir',
  'readdir',
  'stat',
  'lstat',
  'mkdir',
  'rmdir',
  'unlink',
  'rename',
  'chmod',
  'open',
  'read',
  'write',
  'close'
] as const

/**
 * Request methods that are wrapped only when the SFTP object has them, so that the guarded object
 * offers exactly the methods of the raw one: `setstat`, `fsetstat`, and the OpenSSH protocol extensions
 * posix-rename and fsync.
 */
const SFTP_OPTIONAL_REQUEST_METHODS = ['setstat', 'fsetstat', 'ext_openssh_rename', 'ext_openssh_fsync'] as const

/**
 * ssh2's SFTP always has the extension methods and throws synchronously when the server did not
 * advertise the extension. That throw is how callers detect "unsupported" and fall back, so it
 * passes through unchanged instead of becoming a request error.
 */
const SFTP_EXTENSION_METHODS: ReadonlySet<string> = new Set(['ext_openssh_rename', 'ext_openssh_fsync'])

interface SftpEvents {
  on(event: string, listener: (...args: unknown[]) => void): unknown
  once(event: string, listener: (...args: unknown[]) => void): unknown
  end(): void
}

export interface SftpRequestGuardSession {
  /** True once the session is closed: new requests then fail at once with `closedError()`. */
  isClosed(): boolean
  closedError(): Error
  /** Rejecters of the requests that have been sent and not answered yet; closing calls them all. */
  pendingRequests: Set<(err: Error) => void>
}

/**
 * Wraps every request method of an SFTP object so that the session can reject its pending requests
 * when it closes and later requests fail at once, instead of leaving callers waiting forever.
 */
export function guardSftpRequests<T extends SftpEvents>(raw: T, session: SftpRequestGuardSession): T {
  const guarded: Record<string, unknown> = {
    on: raw.on.bind(raw),
    once: raw.once.bind(raw),
    end: raw.end.bind(raw)
  }
  const rawMethods = raw as unknown as Record<string, unknown>
  const present = SFTP_OPTIONAL_REQUEST_METHODS.filter((name) => typeof rawMethods[name] === 'function')
  for (const name of [...SFTP_REQUEST_METHODS, ...present]) {
    const original = rawMethods[name] as (...args: unknown[]) => void
    const rethrowSync = SFTP_EXTENSION_METHODS.has(name)
    guarded[name] = (...args: unknown[]) => {
      const callback = args[args.length - 1] as (err?: Error, ...rest: unknown[]) => void
      if (session.isClosed()) {
        const err = session.closedError()
        process.nextTick(() => callback(err))
        return
      }
      let settled = false
      const reject = (err: Error) => {
        if (settled) return
        settled = true
        session.pendingRequests.delete(reject)
        callback(err)
      }
      session.pendingRequests.add(reject)
      args[args.length - 1] = (...result: unknown[]) => {
        if (settled) return
        settled = true
        session.pendingRequests.delete(reject)
        callback(...(result as [Error | undefined, ...unknown[]]))
      }
      try {
        original.apply(raw, args)
      } catch (err) {
        if (rethrowSync) {
          // Nothing was sent: forget the request without answering it and let the caller see the throw.
          settled = true
          session.pendingRequests.delete(reject)
          throw err
        }
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    }
  }
  return guarded as unknown as T
}
