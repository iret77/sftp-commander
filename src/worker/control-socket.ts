import { randomBytes } from 'node:crypto'
import { chmod, link, lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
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
/** A connection with more requests than this waiting for their turn is closed. */
const MAX_WAITING_REQUESTS = 32
const IDLE_TIMEOUT_MS = 120_000
const PROBE_TIMEOUT_MS = 1000
const LOCK_FILE_NAME = '.lock'
const LOCK_RETRY_MS = 50
const LOCK_TIMEOUT_MS = 5000

/** `ownFolder`: the socket's folder is the plugin's own; false for one the user chose. */
export type ControlSocketLocation =
  | { enabled: true; path: string; ownFolder: boolean }
  | { enabled: false; reason: string }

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
    return { enabled: true, path: explicit, ownFolder: false }
  }
  if (platform === 'win32') return { enabled: false, reason: 'Unix domain sockets are not used on Windows' }
  if (env.ORCA_PLUGIN_TEST_ROOT) return { enabled: false, reason: `plugin tests run without ${SOCKET_ENV}` }
  const runtimeDir = env.XDG_RUNTIME_DIR
  if (runtimeDir && isAbsolute(runtimeDir)) {
    return { enabled: true, path: join(runtimeDir, SOCKET_DIR_NAME, SOCKET_FILE_NAME), ownFolder: true }
  }
  return { enabled: true, path: join(home, '.config', SOCKET_DIR_NAME, SOCKET_FILE_NAME), ownFolder: true }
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

/**
 * Creates the socket's folder (0700) or checks an existing one: a real folder of this user, private.
 * Only the plugin's own folder is made private; the permissions of any other one are the user's.
 */
async function ensurePrivateDir(dir: string, ownFolder: boolean): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  let st = await lstat(dir)
  if (!st.isDirectory()) throw new ControlSocketError('unsafe', `${dir} is not a folder`)
  const uid = currentUid()
  if (uid !== null && st.uid !== uid) {
    throw new ControlSocketError('unsafe', `${dir} belongs to another user (uid ${st.uid})`)
  }
  if ((st.mode & 0o077) !== 0) {
    if (!ownFolder) {
      const mode = (st.mode & 0o777).toString(8)
      throw new ControlSocketError('unsafe', `other users can access ${dir} (mode ${mode}); it must have mode 700`)
    }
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
 * Checks that a new socket may take `path`: nothing there, or a stale socket of this user. Refuses
 * a live socket (another worker serves it) and anything that is not a socket.
 */
async function checkSocketPath(path: string): Promise<void> {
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
}

function listenAt(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => {
      server.off('error', reject)
      resolve()
    })
  })
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Runs `task` while no other worker starts a socket in `dir`. The lock is itself a socket, which only one
 * process can bind; one left by a crash is recognised because nobody listens on it any more.
 */
async function withStartLock<T>(dir: string, task: () => Promise<T>): Promise<T> {
  const lockPath = join(dir, LOCK_FILE_NAME)
  const lock = createServer((socket) => socket.destroy())
  const giveUpAt = Date.now() + LOCK_TIMEOUT_MS
  /** The abandoned lock seen by the previous attempt: between bind and listen a new one looks the same. */
  let abandoned: string | null = null
  for (;;) {
    try {
      await listenAt(lock, lockPath)
      break
    } catch (err) {
      if (errnoCode(err) !== 'EADDRINUSE') throw err
    }
    const st = await lstat(lockPath).catch(() => null)
    if (st && !st.isSocket()) throw new ControlSocketError('unsafe', `${lockPath} exists and is not a socket`)
    const id = st && !(await probeLive(lockPath)) ? `${st.dev}:${st.ino}` : null
    if (id && id === abandoned) {
      await unlink(lockPath).catch(() => undefined)
      abandoned = null
      continue
    }
    abandoned = id
    if (Date.now() > giveUpAt) throw new ControlSocketError('busy', `another worker is starting in ${dir}`)
    await pause(LOCK_RETRY_MS)
  }
  try {
    return await task()
  } finally {
    // Also removes the lock's file
    await new Promise<void>((resolve) => lock.close(() => resolve()))
  }
}

/** Gives the socket at `ownPath` the name `path`, which `checkSocketPath` found free or stale. */
export async function publishSocket(ownPath: string, path: string, linkFile: typeof link = link): Promise<void> {
  const stale = await lstat(path).catch(() => null)
  if (stale?.isSocket()) await unlink(path)
  try {
    // Unlike a rename, a link never replaces what took the name meanwhile
    await linkFile(ownPath, path)
  } catch (err) {
    const taken = new ControlSocketError('unsafe', `${path} was created by something else meanwhile`)
    if (errnoCode(err) === 'EEXIST') throw taken
    // No hard links to sockets here: claim the name with an empty file, which fails when it is taken
    const claim = await open(path, 'wx').catch((cause: unknown) => {
      throw errnoCode(cause) === 'EEXIST' ? taken : cause
    })
    await claim.close()
    try {
      await rename(ownPath, path)
    } catch (cause) {
      await unlink(path).catch(() => undefined)
      throw cause
    }
    return
  }
  await unlink(ownPath).catch(() => undefined)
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
  let waiting = 0
  // Set once the client is gone or refused: nothing of it that still waits runs.
  let ended = false
  socket.on('close', () => {
    ended = true
  })
  // One request at a time per connection, so answers come in the order of the requests.
  let chain: Promise<void> = Promise.resolve()
  const send = (message: Record<string, unknown>) => {
    if (!socket.destroyed && socket.writable) socket.write(`${JSON.stringify(message)}\n`)
  }
  const refuse = (message: string) => {
    ended = true
    buffered = ''
    send({ id: null, ok: false, error: { code: 'invalid_request', message } })
    socket.end()
  }
  const handleLine = async (line: string) => {
    waiting--
    if (ended) return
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
    if (ended) return
    buffered += chunk
    let newline = buffered.indexOf('\n')
    while (newline >= 0) {
      const line = buffered.slice(0, newline).trim()
      buffered = buffered.slice(newline + 1)
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) return refuse('request line too long')
      if (line) {
        if (waiting >= MAX_WAITING_REQUESTS) return refuse('too many requests waiting')
        waiting++
        chain = chain.then(() => handleLine(line))
      }
      newline = buffered.indexOf('\n')
    }
    if (Buffer.byteLength(buffered) > MAX_LINE_BYTES) refuse('request line too long')
  })
}

/**
 * Starts the control socket at `location`. Throws a `ControlSocketError` when the folder is not
 * private or another worker serves the socket already.
 */
export async function startControlServer(
  location: { path: string; ownFolder: boolean },
  handlers: Record<string, ControlHandler>
): Promise<ControlServer> {
  const { path } = location
  await ensurePrivateDir(dirname(path), location.ownFolder)
  return withStartLock(dirname(path), () => openControlServer(path, handlers))
}

async function openControlServer(path: string, handlers: Record<string, ControlHandler>): Promise<ControlServer> {
  await checkSocketPath(path)
  const connections = new Set<Socket>()
  const server: Server = createServer((socket) => {
    connections.add(socket)
    socket.on('close', () => connections.delete(socket))
    serveConnection(socket, handlers)
  })
  // Listen under a name of its own: closing a server unlinks the name it listened on, which so is never
  // the socket of another worker.
  const ownPath = join(dirname(path), `.${randomBytes(3).toString('hex')}`)
  await listenAt(server, ownPath)
  server.on('error', () => undefined)
  let identity: { dev: number; ino: number }
  try {
    // The folder already keeps others out; the socket itself is user-only as well.
    await chmod(ownPath, 0o600)
    const st = await lstat(ownPath)
    await publishSocket(ownPath, path)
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
        // Remove the file only while it is still the one this server created. The server still listens,
        // so no other worker takes the file for a stale one and replaces it in between.
        const st = await lstat(path).catch(() => null)
        if (st && st.isSocket() && st.dev === identity.dev && st.ino === identity.ino) {
          await unlink(path).catch(() => undefined)
        }
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
          for (const socket of connections) socket.destroy()
        })
      })()
      return closed
    }
  }
}
