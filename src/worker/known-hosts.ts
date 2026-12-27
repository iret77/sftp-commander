import { execFile } from 'node:child_process'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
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
 *   (as above) and leaves the host new otherwise, which `yes` refuses; another key there (`ROQUIET`
 *   fails quietly) or no entry leaves the host new.
 * - `CheckHostIP yes` (#8): the key is also looked up under the peer's IP address (`ip`, or
 *   `[ip]:port` for another port); see `prepareHostKeyCheck` and `hostKeyDecision`.
 *
 * References are to openssh-portable V_10_6_P2 (same logic in V_9_6_P1) unless stated otherwise.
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

/**
 * `CheckHostIP yes`: the presented key looked up under the peer's IP address. `name` is what
 * OpenSSH looks up and records (`ip`, or `[ip]:port` for another port).
 */
export interface IpVerdict {
  name: string
  status: 'match' | 'revoked' | 'changed' | 'unknown'
}

/** The lookup under the host name; `ip` is set only while `CheckHostIP` is in effect. */
export type HostKeyVerdict =
  | {
      status: 'match'
      line: number
      /** Found by the port-less retry (see the header comment): OpenSSH records nothing then. */
      withoutPort?: true
      ip?: IpVerdict
    }
  | { status: 'revoked'; line: number; ip?: IpVerdict }
  | { status: 'changed'; line: number; ip?: IpVerdict }
  | {
      status: 'unknown'
      /** The key is `@revoked` under the plain host name (port fallback, see the header comment). */
      revokedWithoutPort?: { line: number }
      /**
       * The key matches under the plain host name, but the plain IP address (`ip`) lists another key: the
       * port-less retry succeeds only under `StrictHostKeyChecking no` (sshconnect.c 1429–1456 in the retry).
       */
      ipChangedWithoutPort?: { line: number; ip: string }
      ip?: IpVerdict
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

export type HostKeyRefusal = 'unknown' | 'unknownNoUserFile' | 'changed' | 'revoked' | 'ipChanged'

/**
 * `record`: add the key under the host name; `recordIp` (only with `CheckHostIP`): add it under the
 * IP address too, or only there when `record` is false.
 */
export type HostKeyDecision =
  | { accept: true; record: boolean; recordIp?: true }
  | { accept: false; reason: HostKeyRefusal }

/**
 * Applies the effective `StrictHostKeyChecking` policy to a verdict (see the header comment), like
 * sshconnect.c check_host_key. `canRecord` is false when there is no user known_hosts file
 * (`UserKnownHostsFile none`, which makes the check `readonly`, 1092–1094).
 *
 * With `CheckHostIP` (`verdict.ip` set):
 * - host known and matching, IP not listed: the IP is added, under every policy (1153–1165);
 * - new host, IP not listed: recorded as `host,ip` (1259–1279);
 * - host not `changed`, IP listed with another key: refused unless the policy is `no` (1429–1456).
 *   OpenSSH has already added a new host's key at that point (it records first and checks the IP
 *   afterwards); the plugin records nothing for a refused connection.
 * - host `changed` or `@revoked`: as without CheckHostIP (the IP only changes the warning text).
 */
export function hostKeyDecision(
  verdict: HostKeyVerdict,
  policy: HostKeyPolicy,
  passwordAuth: boolean,
  canRecord = true
): HostKeyDecision {
  // The IP address lists another key while the host key itself is not `changed` (1429–1456).
  const ipRefuses = verdict.ip?.status === 'changed' && policy !== 'no'
  switch (verdict.status) {
    case 'match': {
      if (ipRefuses) return { accept: false, reason: 'ipChanged' }
      // A key found by the port-less retry leaves the outer check at HOST_NEW: nothing is added.
      const addIp = !verdict.withoutPort && verdict.ip?.status === 'unknown' && canRecord
      return addIp ? { accept: true, record: false, recordIp: true } : { accept: true, record: false }
    }
    case 'unknown':
      // OpenSSH's port-less retry runs with the same StrictHostKeyChecking; only `no` gets past a
      // revoked key there, with password authentication disabled, or a plain IP listed with
      // another key (1429–1456 in the retry); nothing is recorded then (1181–1193).
      if (verdict.ipChangedWithoutPort && policy === 'no') return { accept: true, record: false }
      if (verdict.revokedWithoutPort && policy === 'no') {
        return passwordAuth ? { accept: false, reason: 'revoked' } : { accept: true, record: false }
      }
      // Where the retry's failure ends the connection (a new host is refused), name the conflict it
      // found, as OpenSSH's messages do: a match under another identity must not override it (#16).
      if (policy === 'yes' || !canRecord) {
        if (verdict.revokedWithoutPort) return { accept: false, reason: 'revoked' }
        if (verdict.ipChangedWithoutPort) return { accept: false, reason: 'ipChanged' }
      }
      if (!canRecord) return { accept: false, reason: 'unknownNoUserFile' }
      if (policy === 'yes') return { accept: false, reason: 'unknown' }
      if (ipRefuses) return { accept: false, reason: 'ipChanged' }
      return verdict.ip?.status === 'unknown' ? { accept: true, record: true, recordIp: true } : { accept: true, record: true }
    default:
      if (policy === 'no' && !passwordAuth) return { accept: true, record: false }
      return { accept: false, reason: verdict.status }
  }
}

/**
 * Known key types of several identities in the order to prefer them: types known under more
 * identities first, so a server that still has the recorded key presents one every pin accepts.
 * Types known under as many identities keep the order of `algorithms` (the client's
 * HostKeyAlgorithms), like OpenSSH's order_hostkeyalgs (sshconnect2.c 161–196), not the order of
 * the known_hosts lines: a stale RSA pin listed before a valid Ed25519 one must not win.
 */
export function preferredKeyTypes(
  perIdentity: ReadonlyArray<readonly string[]>,
  algorithms: readonly string[] = []
): string[] {
  const all: string[] = []
  for (const types of perIdentity) for (const type of types) if (!all.includes(type)) all.push(type)
  const count = (type: string) => perIdentity.filter((types) => types.includes(type)).length
  const rank = (type: string) => {
    const at = algorithms.findIndex((algo) => algorithmKeyType(algo) === type)
    return at < 0 ? algorithms.length : at
  }
  return all
    .map((type, index) => ({ type, index, n: count(type), rank: rank(type) }))
    .sort((a, b) => b.n - a.n || a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.type)
}

/** The key type a host key algorithm negotiates (`rsa-sha2-*` use `ssh-rsa` keys). */
function algorithmKeyType(algo: string): string {
  return algo === 'rsa-sha2-512' || algo === 'rsa-sha2-256' ? 'ssh-rsa' : algo
}

export type CombinedHostKeyDecision =
  | { accept: true; record: boolean[]; recordIp?: boolean[] }
  | { accept: false; reason: HostKeyRefusal; index: number }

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
  const conflict = decisions.findIndex(
    (d) => !d.accept && (d.reason === 'changed' || d.reason === 'revoked' || d.reason === 'ipChanged')
  )
  if (conflict >= 0) {
    const d = decisions[conflict] as Extract<HostKeyDecision, { accept: false }>
    return { accept: false, reason: d.reason, index: conflict }
  }
  // Under `no` without a password a key that is changed or revoked under one identity is let in,
  // as OpenSSH does for a single check (continue_unsafe), but it is untrusted: it must not be
  // recorded under the other identity either (#11).
  const untrusted = checks.some(
    (c) => c.verdict.status === 'changed' || c.verdict.status === 'revoked' || (c.verdict.status === 'unknown' && c.verdict.revokedWithoutPort)
  )
  const record = decisions.map((d) => !untrusted && d.accept && d.record)
  const recordIp = decisions.map((d) => !untrusted && d.accept && d.recordIp === true)
  const accepted = (): CombinedHostKeyDecision =>
    recordIp.some(Boolean) ? { accept: true, record, recordIp } : { accept: true, record }
  if (checks.some((c) => c.verdict.status === 'match')) return accepted()
  const refused = decisions.findIndex((d) => !d.accept)
  if (refused >= 0) {
    const d = decisions[refused] as Extract<HostKeyDecision, { accept: false }>
    return { accept: false, reason: d.reason, index: refused }
  }
  return accepted()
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
   * without `HostKeyAlias` also under the plain host when `name` is not listed, like OpenSSH. With
   * `checkHostIp` and the peer's address, also under that address (see `prepareHostKeyCheck`).
   */
  verify(keyBlob: Buffer, peerAddress?: string): HostKeyVerdict
  /** Records the key for this host in `path` (name hashed when `hashNames` was requested). */
  record(keyBlob: Buffer): Promise<void>
  /**
   * The known_hosts lines a decision adds, one entry per line: the host name, the IP name, or both.
   * Like OpenSSH, an unhashed host and IP share one `host,ip` line and hashed names get one line
   * each (sshconnect.c 1259–1279).
   */
  plannedWrites(record: boolean, ipName: string | undefined): KnownHostsWrite[]
}

/** One known_hosts line to add. */
export interface KnownHostsWrite {
  path: string
  /** Names on the line (more than one only unhashed). */
  names: string[]
  hash: boolean
}

/**
 * Appends the planned lines, skipping a name already added to the same file by an earlier line
 * (#11: two identities that resolve to the same name and file, e.g. one hashed and one not, must
 * not produce two entries). Failures are ignored, like OpenSSH ("Failed to add the host to the
 * list of known hosts") does for a first connection.
 */
export async function writeKnownHosts(writes: readonly KnownHostsWrite[], keyBlob: Buffer): Promise<void> {
  const done = new Set<string>()
  for (const write of writes) {
    const names = write.names.filter((name) => !done.has(`${write.path}\n${name}`))
    if (!names.length) continue
    for (const name of names) done.add(`${write.path}\n${name}`)
    try {
      if (write.hash) for (const name of names) await appendKnownHost(write.path, name, keyBlob, true)
      else await appendKnownHost(write.path, names.join(','), keyBlob, false)
    } catch {
      // See above: a key that cannot be recorded does not block the connection.
    }
  }
}

/**
 * sshconnect.c sockaddr_is_local (V_10_6_P2 630–642, used by check_host_key): an IPv4 address in
 * 127.0.0.0/8 or the IPv6 loopback address.
 */
function isLoopbackAddress(address: string): boolean {
  const v4 = address.startsWith('::ffff:') && address.includes('.') ? address.slice(7) : address
  if (/^\d+\.\d+\.\d+\.\d+$/.test(v4)) return v4.split('.')[0] === '127'
  return address === '::1' || /^(0{1,4}:){7}0{0,3}1$/.test(address)
}

/** The numeric address as OpenSSH prints it (an IPv4 peer of a dual-stack socket without `::ffff:`). */
function numericAddress(address: string): string {
  return (address.startsWith('::ffff:') && address.includes('.') ? address.slice(7) : address).toLowerCase()
}

/**
 * Whether only the plain host, not `[host]:port`, is pinned: OpenSSH's port-less retry (see the
 * header comment) then decides. `@cert-authority` lines count as pins here. A line for `[host]:port`
 * itself rules it out, unless it is a CA or a revocation that covers the plain host as well.
 */
export async function pinnedWithoutPortOnly(host: string, port: number, files: KnownHostsFiles): Promise<boolean> {
  const name = knownHostsName(host, port)
  const plain = knownHostsName(host)
  if (name === plain) return false
  let pinned = false
  for (const file of [...files.user, ...files.global]) {
    const text = await readKnownHosts(file).catch(() => '')
    const authorities = text.split(/\r?\n/).flatMap((l) => /^\s*@cert-authority\s+(.*)$/.exec(l)?.[1] ?? [])
    const pins = parseKnownHosts(text)
    for (const entry of [...pins, ...parseKnownHosts(authorities.join('\n'))]) {
      const isPin = pins.includes(entry) && entry.marker !== 'revoked'
      const coversPlain = hostMatches(plain, entry.hosts)
      if (hostMatches(name, entry.hosts) && (isPin || !coversPlain)) return false
      if (coversPlain && entry.marker !== 'revoked') pinned = true
    }
  }
  return pinned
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
  options: {
    hashNames?: boolean
    hostKeyAlias?: string
    /** `CheckHostIP yes` for this identity. */
    checkHostIp?: boolean
    /**
     * The endpoint the plugin actually connects to, when the key is looked up under another name
     * (an alias's HostName and Port): CheckHostIP compares and names the IP with these, as OpenSSH
     * does for the connection it makes. Defaults to `host` and `port`.
     */
    connectHost?: string
    connectPort?: number
  } = {}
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
  const connectHost = (options.connectHost ?? host).toLowerCase()
  const connectPort = options.connectPort ?? port
  const ipStatus = (ipName: string, keyBlob: Buffer): IpVerdict['status'] => checkHostKey(entries, ipName, keyBlob).status
  return {
    name,
    path: recordPath,
    serverHostKeyAlgorithms: orderHostKeyAlgorithms(knownKeyTypes(entries, name), availableAlgorithms),
    knownKeyTypes: knownKeyTypes(entries, name),
    verify(keyBlob, peerAddress) {
      // CheckHostIP is turned off for a loopback peer and when the host name already is the IP
      // name (sshconnect.c 1040–1045; the ProxyCommand case does not arise: the plugin's ssh2
      // connection never uses one). The IP name carries the port like the host name (1036–1037,
      // put_host_port in 679).
      const ip = peerAddress === undefined ? undefined : numericAddress(peerAddress)
      let checkIp = options.checkHostIp === true && ip !== undefined && !isLoopbackAddress(ip)
      const ipName = ip === undefined ? '' : knownHostsName(ip, connectPort)
      if (checkIp && connectHost === ipName) checkIp = false
      const withIp = <V extends HostKeyVerdict>(v: V): V =>
        checkIp ? { ...v, ip: { name: ipName, status: ipStatus(ipName, keyBlob) } } : v
      const verdict = checkHostKey(entries, name, keyBlob)
      if (verdict.status !== 'unknown' || nameWithoutPort === name) return withIp(verdict)
      // The port-less retry (1181–1193) is a nested check_host_key with port 0: its IP name has no
      // port, and when the host name equals that plain IP it turns CheckHostIP off for the outer
      // check too (options.check_host_ip is global).
      const plainIp = ip ?? ''
      if (checkIp && connectHost === plainIp) checkIp = false
      const withoutPort = checkHostKey(entries, nameWithoutPort, keyBlob)
      if (withoutPort.status === 'match') {
        if (checkIp && ipStatus(plainIp, keyBlob) === 'changed') {
          return withIp({ status: 'unknown', ipChangedWithoutPort: { line: withoutPort.line, ip: plainIp } })
        }
        return withIp({ status: 'match', line: withoutPort.line, withoutPort: true })
      }
      if (withoutPort.status === 'revoked') return withIp({ status: 'unknown', revokedWithoutPort: { line: withoutPort.line } })
      return withIp(verdict)
    },
    plannedWrites(record, ipName) {
      if (!recordPath) return []
      const names = [...(record ? [name] : []), ...(ipName !== undefined ? [ipName] : [])]
      if (!names.length) return []
      const hash = options.hashNames === true
      return hash ? names.map((n) => ({ path: recordPath, names: [n], hash })) : [{ path: recordPath, names, hash }]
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

const KRL_MAGIC = Buffer.from('SSHKRL\n\0')

/** `ssh-keygen -Q` exits 0 only for a key that the binary revocation list does not revoke. */
async function isRevokedByKrl(file: string, keyBlob: Buffer): Promise<boolean> {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-commander-key-'))
  try {
    const keyFile = join(dir, 'key.pub')
    const type = keyBlob.toString('latin1', 4, 4 + keyBlob.readUInt32BE(0))
    await writeFile(keyFile, `${type} ${keyBlob.toString('base64')}\n`)
    return await new Promise((resolve, reject) => {
      execFile('ssh-keygen', ['-Q', '-f', file, keyFile], { timeout: 10_000 }, (err) => {
        if (!err) resolve(false)
        else if (err.code === 1) resolve(true)
        else reject(err)
      })
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * The first `RevokedHostKeys` file that forbids the key: a list of public keys, one per line, or a
 * binary revocation list. Like OpenSSH, a file that cannot be read or checked forbids every key.
 */
export async function firstRevocation(
  files: readonly string[],
  keyBlob: Buffer
): Promise<{ file: string; revoked: boolean } | null> {
  for (const file of files) {
    try {
      const content = await readFile(file)
      const revoked = content.subarray(0, KRL_MAGIC.length).equals(KRL_MAGIC)
        ? await isRevokedByKrl(file, keyBlob)
        : content
            .toString('utf8')
            .split(/\r?\n/)
            .some((line) => {
              const [type, key] = line.trim().split(/\s+/)
              return Boolean(key) && !type.startsWith('#') && Buffer.from(key, 'base64').equals(keyBlob)
            })
      if (revoked) return { file, revoked: true }
    } catch {
      return { file, revoked: false }
    }
  }
  return null
}
