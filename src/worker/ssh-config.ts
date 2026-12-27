import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { shellQuotePosix } from '../shared/file-utils.ts'

/**
 * The user's effective OpenSSH client configuration for a target, as printed by `ssh -G`.
 *
 * `ssh -G` evaluates ~/.ssh/config, /etc/ssh/ssh_config, Host/Match blocks and the command-line
 * options exactly like a real connection would, prints the result and exits without connecting.
 */

/** OpenSSH `StrictHostKeyChecking` values; `ssh -G` prints yes as `true` and no/off as `false`. */
export type StrictHostKeyChecking = 'yes' | 'accept-new' | 'no' | 'ask'

/** Host key policy the plugin applies; `ask` is never effective because the plugin cannot prompt. */
export type HostKeyPolicy = Exclude<StrictHostKeyChecking, 'ask'>

export interface EffectiveSshConfig {
  user?: string
  /** `HostName` after evaluation (OpenSSH prints it in lower case). */
  hostname?: string
  port?: number
  strictHostKeyChecking?: StrictHostKeyChecking
  /**
   * `UserKnownHostsFile` entries in order; the first one is where OpenSSH records new keys.
   * Empty for `UserKnownHostsFile none` (keys are looked up in the global files only and nothing is
   * recorded); undefined when `ssh -G` did not print the option (the plugin's default file applies).
   */
  userKnownHostsFiles: string[] | undefined
  /** `GlobalKnownHostsFile` entries; empty for `none`; undefined when `ssh -G` did not print it. */
  globalKnownHostsFiles: string[] | undefined
  /** `HashKnownHosts`: record new known_hosts names hashed. */
  hashKnownHosts: boolean
  /**
   * `HostKeyAlias`: the name host keys are looked up and recorded under instead of the host
   * (without a port suffix). `ssh -G` prints it in lower case, as OpenSSH uses it.
   */
  hostKeyAlias: string | undefined
  /**
   * `UpdateHostKeys` as `ssh -G` prints it: `true`, `false` or `ask` (readconf.c fmt_intarg uses
   * multistate_yesnoask, V_10_6_P2 1001–1008 and 3603–3604; the option parser reads them back).
   * Undefined when not printed.
   */
  updateHostKeys: string | undefined
  /** `CheckHostIP` (printed as yes/no, readconf.c 3767; OpenSSH's default is no, 2909–2910). */
  checkHostIp: boolean
  /**
   * `RevokedHostKeys` files, already tilde- and percent-expanded (ssh.c 1485–1492); empty for
   * `none`; undefined when not printed. OpenSSH 9.x prints one file, 10.x a list.
   */
  revokedHostKeys: string[] | undefined
  /** `KnownHostsCommand` as configured (expanded only when it runs); undefined when not printed. */
  knownHostsCommand: string | undefined
}

export function parseStrictHostKeyChecking(value: string | undefined): StrictHostKeyChecking | undefined {
  switch (value?.trim().toLowerCase()) {
    case 'true':
    case 'yes':
      return 'yes'
    case 'false':
    case 'no':
    case 'off':
      return 'no'
    case 'ask':
      return 'ask'
    case 'accept-new':
      return 'accept-new'
    default:
      return undefined
  }
}

function expandTilde(path: string): string {
  if (path === '~') return homedir()
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}

/**
 * `ssh -G` prints a file list space-separated without quotes (readconf.c dump_cfg_strarray_oneline,
 * V_10_6_P2 3688–3698, unchanged since 9.x), so a path containing a space is not delimited and no
 * output of OpenSSH keeps the boundaries. The files on disk tell them: from each word on, the longest
 * run of words that names an existing file is one entry (relative paths count from the working
 * directory, which `ssh` shares). So a file that holds pins or revocations is found under its real
 * name. A further word that does not start a path (`/`, `~`, `./` or `../`) continues the previous one, also
 * one that exists: `/keys/known hosts` is one missing file even next to files `/keys/known` and `hosts`.
 */
function fileList(value: string | undefined, exists: (path: string) => boolean): string[] {
  if (!value) return []
  const words = value.split(' ')
  const files: string[] = []
  let open = false
  for (let i = 0; i < words.length; ) {
    if (open && !/^(?:[/~]|\.\.?\/)/.test(words[i])) {
      files[files.length - 1] += ` ${words[i++]}`
      continue
    }
    let end = words.length
    while (end > i && !(words[i] && exists(expandTilde(words.slice(i, end).join(' '))))) end--
    if (end > i) {
      files.push(words.slice(i, end).join(' '))
      open = true
      i = end
      continue
    }
    if (words[i]) {
      files.push(words[i])
      open = true
    }
    i++
  }
  return files
    .map((f) => f.trimEnd())
    .filter((f) => f.toLowerCase() !== 'none')
    .map(expandTilde)
}

/** Parses `ssh -G` output (`keyword value` per line, keywords in lower case). */
export function parseSshG(output: string, exists: (path: string) => boolean = existsSync): EffectiveSshConfig {
  const values = new Map<string, string>()
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const space = line.search(/\s/)
    const key = (space === -1 ? line : line.slice(0, space)).toLowerCase()
    const value = space === -1 ? '' : line.slice(space + 1).trim()
    // Single-valued options are printed once; keep the first occurrence like OpenSSH does.
    if (!values.has(key)) values.set(key, value)
  }
  return {
    user: values.get('user') || undefined,
    hostname: values.get('hostname') || undefined,
    port: Number(values.get('port')) > 0 ? Number(values.get('port')) : undefined,
    strictHostKeyChecking: parseStrictHostKeyChecking(values.get('stricthostkeychecking')),
    userKnownHostsFiles: values.has('userknownhostsfile') ? fileList(values.get('userknownhostsfile'), exists) : undefined,
    globalKnownHostsFiles: values.has('globalknownhostsfile') ? fileList(values.get('globalknownhostsfile'), exists) : undefined,
    hashKnownHosts: values.get('hashknownhosts')?.toLowerCase() === 'yes',
    // Printed only when set. OpenSSH lower-cases it (ssh.c) and has no "none" value for it.
    hostKeyAlias: values.get('hostkeyalias')?.toLowerCase() || undefined,
    // OpenSSH turns its default on only for the default known_hosts files, so it must be passed on
    // when the files are passed explicitly.
    updateHostKeys: values.get('updatehostkeys')?.toLowerCase() || undefined,
    checkHostIp: values.get('checkhostip')?.toLowerCase() === 'yes',
    revokedHostKeys: values.has('revokedhostkeys') ? fileList(values.get('revokedhostkeys'), exists) : undefined,
    knownHostsCommand: values.get('knownhostscommand') || undefined
  }
}

/**
 * One argument of an OpenSSH option value (`-o Keyword=value`), as readconf.c reads it back with
 * argv_split (misc.c V_10_6_P2 2143–2209): in double quotes, with `\` and `"` escaped, so spaces,
 * quotes and `#` survive. `percent` doubles `%` for options OpenSSH percent-expands again after
 * reading them (UserKnownHostsFile and RevokedHostKeys, ssh.c 1485–1545; HostName, 1197–1198):
 * their values from `ssh -G` are already expanded. A literal `${` cannot be escaped (OpenSSH's
 * dollar expansion has no escape), so such a path still breaks.
 */
export function opensshOptionArg(value: string, percent = false): string {
  const literal = percent ? value.replace(/%/g, '%%') : value
  // Plain words need no quotes (kept readable, e.g. `HostName=192.0.2.7`).
  if (/^[\w.,:/@+[\]~-]+$/.test(literal)) return literal
  return `"${literal.replace(/["\\]/g, '\\$&')}"`
}

/** A file list option value: each file one quoted argument, `none` for an empty list. */
export function opensshFileList(files: readonly string[], percent = false): string {
  return files.length ? files.map((f) => opensshOptionArg(f, percent)).join(' ') : 'none'
}

/**
 * A word for a POSIX shell command line, quoted only when needed. Brackets are a glob, which zsh
 * refuses when no file matches, and a leading `=` names a command there.
 */
export function shellWord(word: string): string {
  return /^[\w@%+:,./-][\w@%+=:,./-]*$/.test(word) ? word : shellQuotePosix(word)
}

const SSH_G_TIMEOUT_MS = 5_000
const cache = new Map<string, Promise<EffectiveSshConfig | null>>()

/**
 * Runs `ssh -G <args> <target>` once per distinct argument list until clearSshConfigCache (called
 * at the start of every connection attempt).
 * Resolves to `null` when `ssh` is not installed or cannot evaluate the configuration; callers
 * then keep the plugin's defaults. So does a target ssh would read as an option.
 */
export function resolveSshConfig(args: readonly string[], target: string): Promise<EffectiveSshConfig | null> {
  if (target.startsWith('-')) return Promise.resolve(null)
  const key = JSON.stringify([...args, target])
  let pending = cache.get(key)
  if (!pending) {
    pending = new Promise((resolve) => {
      execFile(
        'ssh',
        ['-G', ...args, target],
        { timeout: SSH_G_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
        (err, stdout) => resolve(err ? null : parseSshG(stdout))
      )
    })
    cache.set(key, pending)
  }
  return pending
}

/** Forgets every `ssh -G` result, so the next calls read the configuration as it is now. */
export function clearSshConfigCache(): void {
  cache.clear()
}

/** The local account name, which OpenSSH uses when no `User` is configured. */
export function localUserName(): string | undefined {
  try {
    const name = userInfo().username
    if (name) return name
  } catch {
    // No passwd entry for the current uid: fall back to the environment.
  }
  return process.env.USER || process.env.USERNAME || undefined
}

/**
 * The host key policy the plugin applies for one connection target:
 * - `yes` from the target's own setting, or from the host's primary entry (its ~/.ssh/config
 *   alias), wins: a direct-IP or VPN fallback must not weaken a host the user marked strict.
 * - `ask` (OpenSSH's default) and an unknown setting (no `ssh`) become `accept-new`, the plugin's
 *   behaviour for unknown hosts, because a background plugin cannot ask.
 * - `accept-new` and `no` are kept as configured.
 */
export function effectiveHostKeyPolicy(
  own: StrictHostKeyChecking | undefined,
  primary?: StrictHostKeyChecking | undefined
): HostKeyPolicy {
  if (own === 'yes' || primary === 'yes') return 'yes'
  if (own === 'accept-new' || own === 'no') return own
  return 'accept-new'
}

const POLICY_RANK: Record<HostKeyPolicy, number> = { no: 0, 'accept-new': 1, yes: 2 }

/** The stricter of two settings, each read as effectiveHostKeyPolicy does (`ask` is `accept-new`). */
export function stricterHostKeyPolicy(
  a: StrictHostKeyChecking | undefined,
  b: StrictHostKeyChecking | undefined
): HostKeyPolicy {
  const pa = effectiveHostKeyPolicy(a)
  const pb = effectiveHostKeyPolicy(b)
  return POLICY_RANK[pa] >= POLICY_RANK[pb] ? pa : pb
}
