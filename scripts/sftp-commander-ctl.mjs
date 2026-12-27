#!/usr/bin/env node
// SFTP Commander control helper for agents on this computer: lists hosts, reads the panes and
// points one or both panes at a host and folder, through the plugin's private control socket
// (newline-delimited JSON over a Unix domain socket; see src/worker/control-socket.ts).
// No dependencies: plain Node.js 18+.
import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const USAGE = `Usage: sftp-commander-ctl <command> [options]

Commands:
  hosts                      List the hosts SFTP Commander knows, with their exact ids
  get                        Show where the left and right panes are
  set                        Point one or both panes at a folder
      --left <path>          Folder for the left pane
      --left-host <host>     "local" or a host id from "hosts" (default: the pane's current host)
      --right <path>         Folder for the right pane
      --right-host <host>    "local" or a host id from "hosts" (default: the pane's current host)
      --open                 Also show the panel (orca plugin open <publisher>.sftp-commander)
      --plugin-key <key>     Plugin key for --open (default: $SFTP_COMMANDER_PLUGIN_KEY, else the
                             one installed plugin whose id is sftp-commander in "orca plugin list")

Options:
  --json                     Print machine-readable JSON
  --socket <path>            Control socket (default: $SFTP_COMMANDER_SOCKET, else
                             $XDG_RUNTIME_DIR/sftp-commander/control.sock, else
                             ~/.config/sftp-commander/control.sock)
  --timeout <seconds>        How long to wait for an answer (default 60)
  --help                     Show this help

A relative path with --*-host local is taken from the current folder; "~" is this user's home.
Remote paths are absolute or relative to the remote home. A folder that does not exist is
refused; the panes never fall back to a home folder.

Exit codes: 0 done, 1 refused (see the error code), 2 usage, 3 control socket not reachable.`

const NO_SOCKET_HINT =
  'Start Orca Desktop on this computer with SFTP Commander enabled. Agents on another host cannot ' +
  'reach this socket: they give the user a chat link instead (skills/sftp-commander-link/SKILL.md).'

/** Same resolution as the worker (resolveControlSocket in src/worker/control-socket.ts). */
export function resolveSocketPath(env = process.env, home = homedir(), platform = process.platform) {
  const explicit = env.SFTP_COMMANDER_SOCKET
  if (explicit !== undefined && explicit !== '') {
    if (explicit === 'off') return { enabled: false, reason: 'SFTP_COMMANDER_SOCKET=off' }
    if (!isAbsolute(explicit)) return { enabled: false, reason: 'SFTP_COMMANDER_SOCKET must be an absolute path' }
    return { enabled: true, path: explicit }
  }
  if (platform === 'win32') return { enabled: false, reason: 'Unix domain sockets are not used on Windows' }
  const runtimeDir = env.XDG_RUNTIME_DIR
  if (runtimeDir && isAbsolute(runtimeDir)) {
    return { enabled: true, path: join(runtimeDir, 'sftp-commander', 'control.sock') }
  }
  return { enabled: true, path: join(home, '.config', 'sftp-commander', 'control.sock') }
}

class CtlError extends Error {
  constructor(exitCode, error) {
    super(error.message)
    this.exitCode = exitCode
    this.error = error
  }
}

function parseArgs(argv) {
  const opts = { command: null, json: false, open: false, timeoutMs: 60_000 }
  const takesValue = new Set([
    '--left',
    '--left-host',
    '--right',
    '--right-host',
    '--socket',
    '--timeout',
    '--plugin-key'
  ])
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--json') opts.json = true
    else if (arg === '--open') opts.open = true
    else if (takesValue.has(arg)) {
      const value = argv[++i]
      if (value === undefined) throw usage(`${arg} needs a value`)
      opts[arg.slice(2)] = value
    } else if (arg.startsWith('--') && arg.includes('=') && takesValue.has(arg.slice(0, arg.indexOf('=')))) {
      opts[arg.slice(2, arg.indexOf('='))] = arg.slice(arg.indexOf('=') + 1)
    } else if (!arg.startsWith('-') && opts.command === null) opts.command = arg
    else throw usage(`unknown argument: ${arg}`)
  }
  if (opts.timeout !== undefined) {
    const seconds = Number(opts.timeout)
    if (!Number.isFinite(seconds) || seconds <= 0) throw usage('--timeout must be a positive number of seconds')
    opts.timeoutMs = Math.round(seconds * 1000)
  }
  return opts
}

function usage(message) {
  return new CtlError(2, { code: 'usage', message })
}

/** A local path as the worker wants it: absolute. Only for an explicit `local` host. */
function localPath(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return resolve(process.cwd(), path)
}

function paneTarget(opts, pane) {
  const path = opts[pane]
  const host = opts[`${pane}-host`]
  if (path === undefined) {
    if (host !== undefined) throw usage(`--${pane}-host needs --${pane} <path>`)
    return undefined
  }
  if (!path) throw usage(`--${pane} needs a path`)
  if (host === undefined) return { path }
  if (!host) throw usage(`--${pane}-host needs "local" or a host id`)
  return { host, path: host === 'local' ? localPath(path) : path }
}

function request(socketPath, method, params, timeoutMs) {
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection(socketPath)
    let buffered = ''
    let settled = false
    const finish = (fn) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      fn()
    }
    const timer = setTimeout(
      () =>
        finish(() =>
          reject(new CtlError(1, { code: 'timeout', message: `no answer from SFTP Commander within ${timeoutMs / 1000} s` }))
        ),
      timeoutMs
    )
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(`${JSON.stringify({ id: 1, method, params })}\n`))
    socket.on('data', (chunk) => {
      buffered += chunk
      const newline = buffered.indexOf('\n')
      if (newline < 0) return
      const line = buffered.slice(0, newline)
      finish(() => {
        let answer
        try {
          answer = JSON.parse(line)
        } catch {
          reject(new CtlError(1, { code: 'invalid_response', message: 'SFTP Commander answered with invalid JSON' }))
          return
        }
        if (answer.ok) resolvePromise(answer.result)
        else reject(new CtlError(1, answer.error ?? { code: 'error', message: 'request failed' }))
      })
    })
    socket.on('error', (err) =>
      finish(() =>
        reject(
          new CtlError(3, {
            code: 'no_control_socket',
            message: `SFTP Commander's control socket is not reachable at ${socketPath} (${err.code ?? err.message}). ${NO_SOCKET_HINT}`,
            socket: socketPath
          })
        )
      )
    )
    socket.on('close', () =>
      finish(() =>
        reject(new CtlError(1, { code: 'connection_closed', message: 'SFTP Commander closed the connection without an answer' }))
      )
    )
  })
}

const PLUGIN_ID = 'sftp-commander'

/** On Linux Orca installs its command as `orca-ide`; an `orca` there may be the GNOME screen reader. */
const ORCA_COMMANDS = process.env.ORCA_CLI_COMMAND
  ? [process.env.ORCA_CLI_COMMAND]
  : process.platform === 'linux'
    ? ['orca-ide', 'orca']
    : ['orca']

function runOrca(args, [orcaCli, ...others] = ORCA_COMMANDS) {
  return new Promise((resolvePromise) => {
    execFile(orcaCli, args, { timeout: 15_000, env: process.env }, (err, stdout, stderr) => {
      if (err?.code === 'ENOENT' && others.length) return resolvePromise(runOrca(args, others))
      let json = null
      try {
        json = JSON.parse(stdout)
      } catch {
        // not JSON
      }
      const detail = json?.error?.message ?? (err ? (stderr || '').trim() || err.message : null)
      resolvePromise({ ok: !err && json?.ok !== false, json, error: detail, command: `${orcaCli} ${args.join(' ')}` })
    })
  })
}

/** Every `pluginKey` string anywhere in `orca plugin list --json`. */
function pluginKeys(value, out = new Set()) {
  if (Array.isArray(value)) for (const item of value) pluginKeys(item, out)
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === 'pluginKey' && typeof item === 'string') out.add(item)
      else pluginKeys(item, out)
    }
  }
  return out
}

/**
 * The plugin's key, `<publisher>.sftp-commander`: Orca names the publisher after where the plugin
 * comes from (the repository owner, or `local` for a folder), so it is looked up, never guessed.
 */
async function findPluginKey(explicit) {
  if (explicit) return { key: explicit }
  const list = await runOrca(['plugin', 'list', '--json'])
  if (!list.ok) return { error: `"${list.command}" failed: ${list.error}` }
  const matches = [...pluginKeys(list.json)].filter((key) => key.split('.')[1] === PLUGIN_ID)
  if (matches.length === 1) return { key: matches[0] }
  if (!matches.length) return { error: `no plugin with the id ${PLUGIN_ID} in "${list.command}"` }
  return { error: `several plugins with the id ${PLUGIN_ID} (${matches.join(', ')}); pass --plugin-key` }
}

/** Shows the panel through the Orca CLI; reports instead of failing when Orca cannot. */
async function openPanel(explicitKey) {
  const hint = 'Orca Desktop must be running on this computer (a headless orca serve cannot show panels).'
  const found = await findPluginKey(explicitKey)
  if (!found.key) return { opened: false, error: `could not open the panel: ${found.error}. ${hint}` }
  const res = await runOrca(['plugin', 'open', found.key, '--json'])
  if (res.ok) return { opened: true, pluginKey: found.key }
  return { opened: false, pluginKey: found.key, error: `could not open the panel with "${res.command}": ${res.error}. ${hint}` }
}

function describeEndpoint(pane) {
  if (!pane.host) return '(no host)'
  return pane.host === 'local' ? 'local' : pane.host
}

function printHuman(command, result) {
  if (command === 'hosts') {
    if (!result.hosts.length) {
      console.log('No hosts.')
      return
    }
    for (const h of result.hosts) {
      const flags = [h.state, h.needsSshBinding ? 'needs SSH details' : null].filter(Boolean).join(', ')
      console.log(`${h.id}\t${h.name}\t${h.kind}\t${flags}`)
    }
    return
  }
  if (command === 'get') {
    console.log(`revision ${result.revision}`)
    for (const pane of ['left', 'right']) {
      const p = result[pane]
      console.log(`${pane}\t${describeEndpoint(p)}\t${p.path ?? '(no folder yet)'}`)
    }
    return
  }
  console.log(`revision ${result.revision}`)
  for (const pane of ['left', 'right']) {
    if (result[pane]) console.log(`${pane}\t${result[pane].host}\t${result[pane].path}`)
  }
  if (result.panel && !result.panel.opened) console.error(`warning: ${result.panel.error}`)
}

export async function main(argv = process.argv.slice(2)) {
  let opts = { json: argv.includes('--json') }
  try {
    opts = parseArgs(argv)
    if (opts.help || !opts.command) {
      if (opts.help) {
        console.log(USAGE)
        return 0
      }
      throw usage('give a command: hosts, get or set')
    }
    let method
    let params = {}
    if (opts.command === 'hosts') method = 'hosts.list'
    else if (opts.command === 'get') method = 'panes.get'
    else if (opts.command === 'set') {
      method = 'panes.navigate'
      const left = paneTarget(opts, 'left')
      const right = paneTarget(opts, 'right')
      if (!left && !right) throw usage('set needs --left <path>, --right <path> or both')
      params = { ...(left ? { left } : {}), ...(right ? { right } : {}), ...(opts.open ? { openPanel: true } : {}) }
    } else throw usage(`unknown command: ${opts.command}`)
    if (opts.open && opts.command !== 'set') throw usage('--open only goes with set')

    let socketPath = opts.socket
    if (socketPath !== undefined && !isAbsolute(socketPath)) socketPath = resolve(process.cwd(), socketPath)
    if (socketPath === undefined) {
      const location = resolveSocketPath()
      if (!location.enabled) {
        throw new CtlError(3, { code: 'no_control_socket', message: `no control socket: ${location.reason}. ${NO_SOCKET_HINT}` })
      }
      socketPath = location.path
    }

    const result = await request(socketPath, method, params, opts.timeoutMs)
    if (opts.command === 'set' && opts.open) {
      result.panel = await openPanel(opts['plugin-key'] || process.env.SFTP_COMMANDER_PLUGIN_KEY)
    }
    if (opts.json) console.log(JSON.stringify(result, null, 2))
    else printHuman(opts.command, result)
    return 0
  } catch (err) {
    const failure = err instanceof CtlError ? err : new CtlError(1, { code: 'error', message: String(err?.message ?? err) })
    if (failure.exitCode === 2 && !opts.json) {
      console.error(`sftp-commander-ctl: ${failure.message}\n\n${USAGE}`)
    } else if (opts.json) {
      console.log(JSON.stringify({ ok: false, error: failure.error }, null, 2))
    } else {
      console.error(`sftp-commander-ctl: ${failure.error.code}: ${failure.message}`)
    }
    return failure.exitCode
  }
}

// Run as a program (not when a test imports it).
function invokedAsProgram() {
  if (!process.argv[1]) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch {
    return false
  }
}
if (invokedAsProgram()) {
  process.exitCode = await main()
}
