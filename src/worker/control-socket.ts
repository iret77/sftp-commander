import { chmod, lstat, mkdir, unlink } from 'node:fs/promises'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { dirname, isAbsolute, join } from 'node:path'

/**
 * The local control channel agents on this computer use to drive SFTP Commander (see
 * scripts/sftp-commander-ctl.mjs): newline-delimited JSON over a Unix domain socket that only this
 * user can reach (the socket is 0600 inside a 0700 folder the user owns). There is no TCP listener.
 *
 * Request:  {"id": 1, "method": "panes.navigate", "params": {...}}
 * Answer:   {"id": 1, "ok": true, "result": {...}}
 *           {"id": 1, "ok": false, "error": {"code": "not_found", "message": "...", ...}}
 */

export const SOCKET_ENV = 'SFTP_COMMANDER_SOCKET'
const SOCKET_DIR_NAME = 'sftp-commander'
const SOCKET_FILE_NAME = 'control.sock'
/** A request line longer than this closes the connection. */
const MAX_LINE_BYTES = 64 * 1024
const IDLE_TIMEOUT_MS = 120_000
const PROBE_TIMEOUT_MS = 1000

export type ControlSocketLocation = { enabled: true; path: string } | { enabled: false; reason: string }

/**
 * Where the control socket lives: `$SFTP_COMMANDER_SOCKET` when set (`off` turns it off), else
 * `$XDG_RUNTIME_DIR/sftp-commander/control.sock`, else `~/.config/sftp-commander/control.sock`.
 * The CLI helper resolves it the same way. Under `orca plugin test` (which sets
 * `ORCA_PLUGIN_TEST_ROOT`) only an explicit `$SFTP_COMMANDER_SOCKET` opens one, so no test run
 * ever creates a socket in the user's real folders.
 */
export function resolveControlSocket(
  env: Record<string, string | undefined>,
  home: string,
  platform: string = process.platform
): ControlSocketLocation {
  const explicit = env[SOCKET_ENV]
  if (explicit !== undefined && explicit !== '') {
    if (explicit === 'off') return { enabled: false, reason: `${SOCKET_ENV}=off` }
    if (!isAbsolute(explicit)) return { enabled: false, reason: `${SOCKET_ENV} must be an absolute path` }
    return { enabled: true, path: explicit }
  }
  if (platform === 'win32') return { enabled: false, reason: 'Unix domain sockets are not used on Windows' }
  if (env.ORCA_PLUGIN_TEST_ROOT) return { enabled: false, reason: `plugin tests run without ${SOCKET_ENV}` }
  const runtimeDir = env.XDG_RUNTIME_DIR
  if (runtimeDir && isAbsolute(runtimeDir)) {
    return { enabled: true, path: join(runtimeDir, SOCKET_DIR_NAME, SOCKET_FILE_NAME) }
  }
  return { enabled: true, path: join(home, '.config', SOCKET_DIR_NAME, SOCKET_FILE_NAME) }
}

export class ControlSocketError extends Error {
  constructor(
    readonly reason: 'busy' | 'unsafe',
    message: string
  ) {
    super(message)
    this.name = 'ControlSocketError'
  }
}

function errnoCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null
}

/** Creates the socket's folder (0700) or checks an existing one: a real folder of this user, private. */
async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  let st = await lstat(dir)
  if (!st.isDirectory()) throw new ControlSocketError('unsafe', `${dir} is not a folder`)
  const uid = currentUid()
  if (uid !== null && st.uid !== uid) {
    throw new ControlSocketError('unsafe', `${dir} belongs to another user (uid ${st.uid})`)
  }
  if ((st.mode & 0o077) !== 0) {
    await chmod(dir, 0o700)
    st = await lstat(dir)
    if ((st.mode & 0o077) !== 0) throw new ControlSocketError('unsafe', `${dir} cannot be made private`)
  }
}

/** True when something accepts connections on the socket at `path`. */
function probeLive(path: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path)
    const done = (live: boolean | Error) => {
      clearTimeout(timer)
      socket.destroy()
      if (live instanceof Error) reject(live)
      else resolve(live)
    }
    const timer = setTimeout(() => done(true), PROBE_TIMEOUT_MS)
    socket.once('connect', () => done(true))
    socket.once('error', (err) => {
      const code = errnoCode(err)
      // Nobody listens: a socket file left behind by a worker that crashed or was killed.
      if (code === 'ECONNREFUSED' || code === 'ENOENT') done(false)
      else done(err)
    })
  })
}

/**
 * Makes `path` free for a new socket: nothing there, or a stale socket of this user, which is
 * removed. A live socket (another worker serves it) or anything that is not a socket stays.
 */
async function claimSocketPath(path: string): Promise<void> {
  let st
  try {
    st = await lstat(path)
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return
    throw err
  }
  if (!st.isSocket()) throw new ControlSocketError('unsafe', `${path} exists and is not a socket; leaving it alone`)
  const uid = currentUid()
  if (uid !== null && st.uid !== uid) {
    throw new ControlSocketError('unsafe', `${path} belongs to another user (uid ${st.uid})`)
  }
  if (await probeLive(path)) {
    throw new ControlSocketError('busy', `another SFTP Commander worker already serves ${path}`)
  }
  await unlink(path).catch((err: unknown) => {
    if (errnoCode(err) !== 'ENOENT') throw err
  })
}

export type ControlHandler = (params: unknown) => Promise<unknown>

export interface ControlServer {
  readonly path: string
  /** Stops listening, ends open connections and removes the socket file (only if it is still ours). */
  close(): Promise<void>
}

/** An error as the wire reports it: `reason` (if the error has one) is the code. */
export function wireError(err: unknown): Record<string, unknown> {
  const value = (err ?? {}) as { reason?: unknown; message?: unknown; details?: unknown }
  const code = typeof value.reason === 'string' ? value.reason : 'internal_error'
  const message = typeof value.message === 'string' ? value.message : String(err)
  const details = value.details && typeof value.details === 'object' ? (value.details as Record<string, unknown>) : {}
  return { ...details, code, message }
}

function serveConnection(socket: Socket, handlers: Record<string, ControlHandler>): void {
  socket.setEncoding('utf8')
  socket.setTimeout(IDLE_TIMEOUT_MS, () => socket.end())
  socket.on('error', () => undefined)
  let buffered = ''
  // One request at a time per connection, so answers come in the order of the requests.
  let chain: Promise<void> = Promise.resolve()
  const send = (message: Record<string, unknown>) => {
    if (!socket.destroyed && socket.writable) socket.write(`${JSON.stringify(message)}\n`)
  }
  const handleLine = async (line: string) => {
    let request: { id?: unknown; method?: unknown; params?: unknown }
    try {
      request = JSON.parse(line)
    } catch {
      send({ id: null, ok: false, error: { code: 'invalid_request', message: 'the request is not JSON' } })
      return
    }
    const id = typeof request?.id === 'string' || typeof request?.id === 'number' ? request.id : null
    if (!request || typeof request !== 'object' || typeof request.method !== 'string') {
      send({ id, ok: false, error: { code: 'invalid_request', message: 'expected {"id", "method", "params"}' } })
      return
    }
    const handler = Object.prototype.hasOwnProperty.call(handlers, request.method) ? handlers[request.method] : null
    if (!handler) {
      send({
        id,
        ok: false,
        error: {
          code: 'unknown_method',
          message: `unknown method "${request.method}"; methods: ${Object.keys(handlers).join(', ')}`
        }
      })
      return
    }
    try {
      const result = await handler(request.params ?? {})
      send({ id, ok: true, result: result === undefined ? null : result })
    } catch (err) {
      send({ id, ok: false, error: wireError(err) })
    }
  }
  socket.on('data', (chunk: string) => {
    buffered += chunk
    let newline = buffered.indexOf('\n')
    while (newline >= 0) {
      const line = buffered.slice(0, newline).trim()
      buffered = buffered.slice(newline + 1)
      if (line) chain = chain.then(() => handleLine(line))
      newline = buffered.indexOf('\n')
    }
    if (Buffer.byteLength(buffered) > MAX_LINE_BYTES) {
      buffered = ''
      send({ id: null, ok: false, error: { code: 'invalid_request', message: 'request line too long' } })
      socket.end()
    }
  })
}

/**
 * Starts the control socket at `path`. Throws a `ControlSocketError` when the folder is not
 * private or another worker serves the socket already.
 */
export async function startControlServer(
  path: string,
  handlers: Record<string, ControlHandler>
): Promise<ControlServer> {
  await ensurePrivateDir(dirname(path))
  await claimSocketPath(path)
  const connections = new Set<Socket>()
  const server: Server = createServer((socket) => {
    connections.add(socket)
    socket.on('close', () => connections.delete(socket))
    serveConnection(socket, handlers)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => {
      server.off('error', reject)
      resolve()
    })
  })
  server.on('error', () => undefined)
  let identity: { dev: number; ino: number }
  try {
    // The folder already keeps others out; the socket itself is user-only as well.
    await chmod(path, 0o600)
    const st = await lstat(path)
    identity = { dev: st.dev, ino: st.ino }
  } catch (err) {
    server.close()
    throw err
  }

  let closed: Promise<void> | null = null
  return {
    path,
    close() {
      closed ??= (async () => {
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
          for (const socket of connections) socket.destroy()
        })
        // Remove the file only while it is still the one this server created.
        const st = await lstat(path).catch(() => null)
        if (st && st.isSocket() && st.dev === identity.dev && st.ino === identity.ino) {
          await unlink(path).catch(() => undefined)
        }
      })()
      return closed
    }
  }
}
