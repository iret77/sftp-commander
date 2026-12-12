import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { HostKeyPolicy } from './ssh-config.ts'

/**
 * Host key verification against the user's OpenSSH known_hosts files, for the pure-JS ssh2 path.
 *
 * The verdict (`checkHostKey`) is turned into a decision by `hostKeyDecision`, which mirrors
 * OpenSSH's `StrictHostKeyChecking` (see ssh_config(5) and sshconnect.c):
 * - key listed for the host                       -> accept
 * - host not listed: `yes` -> reject; `accept-new`/`no` -> accept and record the key. Without a
 *   user file (`UserKnownHostsFile none`) OpenSSH treats the check as read-only and refuses an
 *   unknown host under every policy (sshconnect.c check_host_key: `num_user_hostfiles == 0` makes
 *   it `readonly`, and `HOST_NEW` with `readonly` goes to `fail`).
 * - known host with another key, or key `@revoked`: `yes`/`accept-new` -> reject;
 *   `no` -> OpenSSH continues but disables password and keyboard-interactive authentication, so
 *   the plugin accepts only when it does not authenticate with a password, and records nothing.
 * - non-default port without `HostKeyAlias`, `[host]:port` not listed: OpenSSH checks the key again
 *   under the plain `host` before treating the host as new (sshconnect.c check_host_key, `HOST_NEW`:
 *   "checking without port identifier", a read-only `ROQUIET` call with `clobber_port`). A key listed
 *   there is accepted and nothing is recorded; a key `@revoked` there is accepted only under `no`
 *   (as above); another key there (`ROQUIET` fails quietly) or no entry leaves the host new.
 */

const DEFAULT_SSH_PORT = 22

export interface KnownHostEntry {
  /** 1-based line number in the file. */
  line: number
  marker: 'revoked' | null
  /** Comma-separated host patterns, or a single `|1|salt|hash` entry. */
  hosts: string
  keyType: string
  /** Base64 of the SSH wire-format public key blob. */
  keyBase64: string
}

export type HostKeyVerdict =
  | { status: 'match'; line: number }
  | { status: 'revoked'; line: number }
  | { status: 'changed'; line: number }
  | {
      status: 'unknown'
      /** The key is `@revoked` under the plain host name (port fallback, see the header comment). */
      revokedWithoutPort?: { line: number }
    }

/** Thrown when a host key is rejected; callers must not fall back to another transport. */
export class HostKeyVerificationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HostKeyVerificationError'
  }
}

export function defaultKnownHostsPath(): string {
  return join(homedir(), '.ssh', 'known_hosts')
}

/**
 * The name OpenSSH looks up and records: `host`, or `[host]:port` for a non-default port. A
 * `HostKeyAlias` replaces both, without a port suffix (sshconnect.c get_hostfile_hostname_ipaddr).
 */
export function knownHostsName(host: string, port: number = DEFAULT_SSH_PORT, hostKeyAlias?: string): string {
  if (hostKeyAlias) return hostKeyAlias.toLowerCase()
  const h = host.toLowerCase()
  return port && port !== DEFAULT_SSH_PORT ? `[${h}]:${port}` : h
}

/** Key type from an SSH wire-format public key blob (`string keytype` prefix). */
export function sshKeyType(blob: Buffer): string | null {
  if (blob.length < 4) return null
  const len = blob.readUInt32BE(0)
  if (len <= 0 || len > 64 || 4 + len > blob.length) return null
  return blob.subarray(4, 4 + len).toString('latin1')
}

export function parseKnownHosts(text: string): KnownHostEntry[] {
  const entries: KnownHostEntry[] = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const fields = trimmed.split(/\s+/)
    let marker: KnownHostEntry['marker'] = null
    if (fields[0].startsWith('@')) {
      const m = fields.shift()
      if (m === '@revoked') marker = 'revoked'
      // `@cert-authority` (and unknown markers) do not vouch for a plain host key.
      else continue
    }
    if (fields.length < 3) continue
    const [hosts, keyType, keyBase64] = fields
    entries.push({ line: i + 1, marker, hosts, keyType, keyBase64 })
  }
  return entries
}

/** OpenSSH `match_pattern`: `*` and `?` wildcards, whole-string match. */
function matchPattern(name: string, pattern: string): boolean {
  let regex = '^'
  for (const ch of pattern) {
    if (ch === '*') regex += '.*'
    else if (ch === '?') regex += '.'
    else regex += ch.replace(/[\\^$.|+()[\]{}]/g, '\\$&')
  }
  return new RegExp(`${regex}$`, 's').test(name)
}

/**
 * OpenSSH's hashed known_hosts name (`HashKnownHosts yes`): `|1|base64(salt)|base64(HMAC-SHA1(salt, name))`
 * with a fresh 20-byte salt; `name` is what `knownHostsName` returns (`[host]:port` for other ports).
 */
export function hashKnownHostName(name: string, salt: Buffer = randomBytes(20)): string {
  const hash = createHmac('sha1', salt).update(name).digest()
  return `|1|${salt.toString('base64')}|${hash.toString('base64')}`
}

function matchHashedHost(name: string, entry: string): boolean {
  // |1|base64(salt)|base64(HMAC-SHA1(salt, name))
  const parts = entry.split('|')
  if (parts.length !== 4 || parts[0] !== '' || parts[1] !== '1') return false
  const salt = Buffer.from(parts[2], 'base64')
  const expected = Buffer.from(parts[3], 'base64')
  if (salt.length === 0 || expected.length !== 20) return false
  const actual = createHmac('sha1', salt).update(name).digest()
  return timingSafeEqual(actual, expected)
}

/** OpenSSH `match_hostname`: comma list, `!` negation wins, case-insensitive. */
export function hostMatches(name: string, hosts: string): boolean {
  if (hosts.startsWith('|')) return matchHashedHost(name, hosts)
  const lower = name.toLowerCase()
  let positive = false
  for (const raw of hosts.split(',')) {
    const negated = raw.startsWith('!')
    const pattern = (negated ? raw.slice(1) : raw).toLowerCase()
    if (!pattern) continue
    if (matchPattern(lower, pattern)) {
      if (negated) return false
      positive = true
    }
  }
  return positive
}

export function checkHostKey(entries: KnownHostEntry[], name: string, keyBlob: Buffer): HostKeyVerdict {
  const keyBase64 = keyBlob.toString('base64')
  let firstKnown: KnownHostEntry | null = null
  let match: KnownHostEntry | null = null
  for (const entry of entries) {
    if (!hostMatches(name, entry.hosts)) continue
    if (entry.marker === 'revoked') {
      if (entry.keyBase64 === keyBase64) return { status: 'revoked', line: entry.line }
      continue
    }
    if (!firstKnown) firstKnown = entry
    if (!match && entry.keyBase64 === keyBase64) match = entry
  }
  if (match) return { status: 'match', line: match.line }
  if (firstKnown) return { status: 'changed', line: firstKnown.line }
  return { status: 'unknown' }
}

/** Key types recorded (not revoked) for a host, in file order, without duplicates. */
export function knownKeyTypes(entries: KnownHostEntry[], name: string): string[] {
  const types: string[] = []
  for (const entry of entries) {
    if (entry.marker === 'revoked' || types.includes(entry.keyType)) continue
    if (hostMatches(name, entry.hosts)) types.push(entry.keyType)
  }
  return types
}

/**
 * Orders the client's host key algorithms so that algorithms for already-known key types come
 * first (as OpenSSH does), so a server that still has its recorded key presents that one.
 */
export function orderHostKeyAlgorithms(knownTypes: string[], available: readonly string[]): string[] {
  const preferred: string[] = []
  for (const type of knownTypes) {
    const algos = type === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'] : [type]
    for (const algo of algos) {
      if (available.includes(algo) && !preferred.includes(algo)) preferred.push(algo)
    }
  }
  return [...preferred, ...available.filter((algo) => !preferred.includes(algo))]
}

async function readKnownHosts(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw err
  }
}

/**
 * Appends `name keytype base64` to known_hosts, creating `~/.ssh` (0700) and the file (0600).
 * With `hashName` the name is written hashed, like OpenSSH with `HashKnownHosts yes`.
 */
export async function appendKnownHost(path: string, name: string, keyBlob: Buffer, hashName = false): Promise<void> {
  const keyType = sshKeyType(keyBlob)
  if (!keyType) throw new Error('Invalid SSH host key blob')
  // The umask can only clear bits, so new files never end up more permissive than this.
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const existing = await readKnownHosts(path)
  const prefix = existing && !existing.endsWith('\n') ? '\n' : ''
  const recordedName = hashName ? hashKnownHostName(name) : name
  await appendFile(path, `${prefix}${recordedName} ${keyType} ${keyBlob.toString('base64')}\n`, { mode: 0o600 })
}

export type HostKeyDecision =
  | { accept: true; record: boolean }
  | { accept: false; reason: 'unknown' | 'unknownNoUserFile' | 'changed' | 'revoked' }

/**
 * Applies the effective `StrictHostKeyChecking` policy to a verdict (see the header comment).
 * `canRecord` is false when there is no user known_hosts file (`UserKnownHostsFile none`).
 */
export function hostKeyDecision(
  verdict: HostKeyVerdict,
  policy: HostKeyPolicy,
  passwordAuth: boolean,
  canRecord = true
): HostKeyDecision {
  switch (verdict.status) {
    case 'match':
      return { accept: true, record: false }
    case 'unknown':
      // OpenSSH's port-less retry runs with the same StrictHostKeyChecking; only `no` gets past a
      // revoked key there, with password authentication disabled.
      if (verdict.revokedWithoutPort && policy === 'no') {
        return passwordAuth ? { accept: false, reason: 'revoked' } : { accept: true, record: false }
      }
      if (!canRecord) return { accept: false, reason: 'unknownNoUserFile' }
      return policy === 'yes' ? { accept: false, reason: 'unknown' } : { accept: true, record: true }
    default:
      if (policy === 'no' && !passwordAuth) return { accept: true, record: false }
      return { accept: false, reason: verdict.status }
  }
}

/**
 * Known key types of several identities in the order to prefer them: types known under more
 * identities first, so a server that still has the recorded key presents one every pin accepts.
 */
export function preferredKeyTypes(perIdentity: ReadonlyArray<readonly string[]>): string[] {
  const all: string[] = []
  for (const types of perIdentity) for (const type of types) if (!all.includes(type)) all.push(type)
  const count = (type: string) => perIdentity.filter((types) => types.includes(type)).length
  return all
    .map((type, index) => ({ type, index, n: count(type) }))
    .sort((a, b) => b.n - a.n || a.index - b.index)
    .map((entry) => entry.type)
}

export type CombinedHostKeyDecision =
  | { accept: true; record: boolean[] }
  | { accept: false; reason: 'unknown' | 'unknownNoUserFile' | 'changed' | 'revoked'; index: number }

/**
 * The decision for a host checked under several identities: a ~/.ssh/config alias's (its files and
 * the name `ssh <alias>` uses) and that of the address the plugin actually connects to.
 * - A changed or revoked key under any identity refuses the host (every pin is honoured).
 * - Otherwise a key known under at least one identity is accepted; it is recorded under the others
 *   only where a single check would record it (never under `yes`).
 * - A key known under none must pass every identity's own check (e.g. `UserKnownHostsFile none` for
 *   the alias refuses it even if the address could record it).
 * `index` names the identity whose check refused.
 */
export function combinedHostKeyDecision(
  checks: ReadonlyArray<{ verdict: HostKeyVerdict; canRecord: boolean }>,
  policy: HostKeyPolicy,
  passwordAuth: boolean
): CombinedHostKeyDecision {
  const decisions = checks.map((c) => hostKeyDecision(c.verdict, policy, passwordAuth, c.canRecord))
  const conflict = decisions.findIndex((d) => !d.accept && (d.reason === 'changed' || d.reason === 'revoked'))
  if (conflict >= 0) {
    const d = decisions[conflict] as Extract<HostKeyDecision, { accept: false }>
    return { accept: false, reason: d.reason, index: conflict }
  }
  const record = decisions.map((d) => d.accept && d.record)
  if (checks.some((c) => c.verdict.status === 'match')) return { accept: true, record }
  const refused = decisions.findIndex((d) => !d.accept)
  if (refused >= 0) {
    const d = decisions[refused] as Extract<HostKeyDecision, { accept: false }>
    return { accept: false, reason: d.reason, index: refused }
  }
  return { accept: true, record }
}

export interface HostKeyCheck {
  /** Name as looked up in known_hosts (`host`, `[host]:port`, or the `HostKeyAlias`). */
  name: string
  /** File new keys are recorded in (the first `UserKnownHostsFile`); null without a user file. */
  path: string | null
  /** Host key algorithms to offer, known key types first. */
  serverHostKeyAlgorithms: string[]
  /** Key types listed for `name` (not revoked), in file order. */
  knownKeyTypes: string[]
  /**
   * Checks the presented key against all known_hosts files under `name`, and for a non-default port
   * without `HostKeyAlias` also under the plain host when `name` is not listed, like OpenSSH.
   */
  verify(keyBlob: Buffer): HostKeyVerdict
  /** Records the key for this host in `path` (name hashed when `hashNames` was requested). */
  record(keyBlob: Buffer): Promise<void>
}

/** The known_hosts files of one connection, as `ssh -G` reports them. */
export interface KnownHostsFiles {
  /** `UserKnownHostsFile` entries; new keys go to the first. Empty for `none`: nothing is recorded. */
  user: readonly string[]
  /** `GlobalKnownHostsFile` entries, only looked up. */
  global: readonly string[]
}

/**
 * Reads the known_hosts files for a connection: a single user file (the default), or the user and
 * global files from `ssh -G`. Keys are looked up in the user files, then the global ones; new keys
 * go to the first user file, like OpenSSH. With `hostKeyAlias` the key is looked up and recorded
 * under the alias instead of `host`/`[host]:port`.
 */
export async function prepareHostKeyCheck(
  host: string,
  port: number,
  availableAlgorithms: readonly string[],
  files: string | KnownHostsFiles = defaultKnownHostsPath(),
  options: { hashNames?: boolean; hostKeyAlias?: string } = {}
): Promise<HostKeyCheck> {
  const userFiles = typeof files === 'string' ? [files] : [...files.user]
  const paths = typeof files === 'string' ? userFiles : [...userFiles, ...files.global]
  const recordPath = userFiles.length ? userFiles[0] : null
  const name = knownHostsName(host, port, options.hostKeyAlias)
  // OpenSSH retries without the port only for a non-default port and no HostKeyAlias.
  const nameWithoutPort = knownHostsName(host, DEFAULT_SSH_PORT, options.hostKeyAlias)
  const entries: KnownHostEntry[] = []
  for (const file of paths) {
    let text = ''
    try {
      text = await readKnownHosts(file)
    } catch (err) {
      // An unreadable additional file (e.g. a global one without permission) only lacks entries,
      // as in OpenSSH; the file new keys are written to must be readable.
      if (file === recordPath) throw err
    }
    entries.push(...parseKnownHosts(text))
  }
  return {
    name,
    path: recordPath,
    serverHostKeyAlgorithms: orderHostKeyAlgorithms(knownKeyTypes(entries, name), availableAlgorithms),
    knownKeyTypes: knownKeyTypes(entries, name),
    verify(keyBlob) {
      const verdict = checkHostKey(entries, name, keyBlob)
      if (verdict.status !== 'unknown' || nameWithoutPort === name) return verdict
      const withoutPort = checkHostKey(entries, nameWithoutPort, keyBlob)
      if (withoutPort.status === 'match') return withoutPort
      if (withoutPort.status === 'revoked') return { status: 'unknown', revokedWithoutPort: { line: withoutPort.line } }
      return verdict
    },
    async record(keyBlob) {
      if (!recordPath) return
      try {
        await appendKnownHost(recordPath, name, keyBlob, options.hashNames === true)
      } catch {
        // Like OpenSSH ("Failed to add the host to the list of known hosts"), a key that
        // cannot be recorded does not block a first connection.
      }
    }
  }
}
