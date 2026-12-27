import { type ChildProcessWithoutNullStreams, execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { connect as netConnect, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Client as Ssh2Client, type ConnectConfig, type ServerHostKeyAlgorithm, type SFTPWrapper } from 'ssh2'
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore internal ssh2 SFTP protocol module (pure JS)
import { SFTP as SftpProtocol } from 'ssh2/lib/protocol/SFTP.js'
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore internal ssh2 constants (pure JS): the host key algorithms ssh2 offers by default
import { DEFAULT_SERVER_HOST_KEY } from 'ssh2/lib/protocol/constants.js'
import {
  detectArchiveType,
  formatModeRwx,
  isEditableTextFile,
  isLogFilename,
  isMarkdownFile,
  isPreviewableImage,
  isSafeEntryName,
  posixBasename,
  posixDirname,
  posixJoin,
  shellQuotePosix
} from '../shared/file-utils.ts'
import { t } from '../shared/i18n/index.ts'
import type {
  ArchiveFormat,
  CompressCheckResult,
  EditorFilePayload,
  ExtractCheckResult,
  ExtractMode,
  FileEntry,
  HostProfile,
  SearchResultEntry
} from '../shared/types.ts'
import {
  buildCompressCommand,
  buildExtractCheckCommand,
  buildExtractCommand,
  parseExtractCheckOutput,
  resolveArchiveName,
  suggestFreeArchiveName
} from './archive-commands.ts'
import {
  collectLinesWithBudget,
  type ExecChannel,
  type ExecOpener,
  openSshExecOpener,
  type RemoteCommandOptions,
  startRemoteCommand
} from './remote-exec.ts'
import { privateSibling } from './endpoint-fs.ts'
import { commandTask, type RunningCommand, type RunningTask } from './running-command.ts'
import { decodeEditorText } from './editor-text.ts'
import { AlreadyExistsError } from './no-overwrite.ts'
import {
  combinedHostKeyDecision,
  firstRevocation,
  HostKeyVerificationError,
  type KnownHostsFiles,
  knownHostsName,
  orderHostKeyAlgorithms,
  pinnedWithoutPortOnly,
  preferredKeyTypes,
  prepareHostKeyCheck,
  writeKnownHosts
} from './known-hosts.ts'
import {
  clearSshConfigCache,
  type EffectiveSshConfig,
  effectiveHostKeyPolicy,
  type HostKeyPolicy,
  localUserName,
  opensshFileList,
  opensshOptionArg,
  resolveSshConfig,
  shellWord,
  stricterHostKeyPolicy,
  type StrictHostKeyChecking
} from './ssh-config.ts'
import { type RemoteStat, type RemoteTransport, SFTP_OPEN_FLAGS, type TailHandle } from './transport-types.ts'
import { guardSftpRequests } from './sftp-request-guard.ts'

export { type RemoteStat, type RemoteTransport, SFTP_OPEN_FLAGS }

/** Time budget of a remote subfolder search (below Orca's 30 s panel request timeout). */
const SEARCH_BUDGET_MS = 15_000

/** Error message of a remote command that failed without writing to stderr. */
function remoteFailure(code: number | null): string {
  return code === null ? t('worker.ssh.commandFailed') : t('worker.ssh.commandExitCode', { code })
}

const S_IFMT = 0o170000
const S_IFDIR = 0o040000
const S_IFLNK = 0o120000
/** SFTP v3 FXF_WRITE | FXF_CREAT | FXF_EXCL: create a new file, failing if the name exists. */
const OPEN_WRITE_CREATE_EXCL = 0x00000002 | 0x00000008 | 0x00000020
/** SFTP v3 SSH_FX_NO_SUCH_FILE, which ssh2 puts in an error's `code`. */
const SFTP_NO_SUCH_FILE = 2

interface SftpAttrs {
  size: number
  mtime: number
  mode: number
  uid?: number
  gid?: number
}
/** SSH_FX_NO_SUCH_FILE (SFTP v3 status code) */
const SFTP_STATUS_NO_SUCH_FILE = 2

function isDirMode(mode: number): boolean {
  return (mode & S_IFMT) === S_IFDIR
}

function isLinkMode(mode: number): boolean {
  return (mode & S_IFMT) === S_IFLNK
}

function expandHome(p: string): string {
  return p.startsWith('~/') ? join(homedir(), p.slice(2)) : p
}

interface SftpLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown
  once(event: string, listener: (...args: unknown[]) => void): unknown
  realpath(path: string, cb: (err: Error | undefined, absPath: string) => void): void
  opendir(path: string, cb: (err: Error | undefined, handle: Buffer) => void): void
  readdir(path: string, cb: (err: Error | undefined, list: Array<{ filename: string; longname?: string; attrs: { size: number; mtime: number; mode: number; uid?: number } }>) => void): void
  stat(path: string, cb: (err: Error | undefined, stats: SftpAttrs) => void): void
  lstat(path: string, cb: (err: Error | undefined, stats: SftpAttrs) => void): void
  setstat(path: string, attrs: { mode?: number; uid?: number; gid?: number }, cb: (err?: Error) => void): void
  fsetstat(handle: Buffer, attrs: { atime: number; mtime: number }, cb: (err?: Error) => void): void
  mkdir(path: string, cb: (err?: Error) => void): void
  rmdir(path: string, cb: (err?: Error) => void): void
  unlink(path: string, cb: (err?: Error) => void): void
  rename(srcPath: string, destPath: string, cb: (err?: Error) => void): void
  /** posix-rename@openssh.com; throws synchronously when the server does not offer the extension */
  ext_openssh_rename?(srcPath: string, destPath: string, cb: (err?: Error) => void): void
  chmod(path: string, mode: number | string, cb: (err?: Error) => void): void
  open(path: string, flags: number | string, cb: (err: Error | undefined, handle: Buffer) => void): void
  open(
    path: string,
    flags: number | string,
    attrs: { mode?: number },
    cb: (err: Error | undefined, handle: Buffer) => void
  ): void
  /** posix-rename@openssh.com; throws synchronously when the server does not offer it. */
  ext_openssh_rename?(srcPath: string, destPath: string, cb: (err?: Error) => void): void
  /** fsync@openssh.com; throws synchronously when the server does not offer it. */
  ext_openssh_fsync?(handle: Buffer, cb: (err?: Error) => void): void
  read(handle: Buffer, buf: Buffer, offset: number, length: number, position: number, cb: (err: Error | undefined, bytesRead: number) => void): void
  write(handle: Buffer, buf: Buffer, offset: number, length: number, position: number, cb: (err?: Error) => void): void
  close(handle: Buffer, cb: (err?: Error) => void): void
  end(): void
}

export interface OpenSshTarget {
  target: string
  extraArgs: string[]
  /**
   * The options that reach this candidate's endpoint with its host key settings, for the command
   * that records a key in a terminal (#11); without them the target and its `-p` are used.
   */
  enrollArgs?: string[]
}

/**
 * Thrown when the user's `StrictHostKeyChecking yes`, or `UserKnownHostsFile none` (no file to
 * record a new key in), refuses a host that is not in known_hosts.
 * Another candidate (e.g. the ~/.ssh/config alias instead of a VPN IP) may still be known, so the
 * caller tries the remaining candidates but reports this error if none of them connects.
 */
export class UnknownHostKeyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnknownHostKeyError'
  }
}

/**
 * The `ssh` command a user runs once in a terminal to check and record the host key. With
 * `StrictHostKeyChecking yes` a plain `ssh <host>` refuses unknown hosts as well, so the command
 * asks for this one connection; OpenSSH then shows the fingerprint and records the key on "yes".
 */
function terminalSshCommand(target: string, port?: number, enrollArgs: string[] = []): string {
  const args = [...enrollArgs, ...(port && port !== 22 ? ['-p', String(port)] : []), '--', target]
  return ['ssh', '-o', 'StrictHostKeyChecking=ask', ...args].map(shellWord).join(' ')
}

function makeBaseOpenSshArgs(timeoutSec = 10): string[] {
  // No StrictHostKeyChecking here: command-line options override ~/.ssh/config, so the setting
  // is only added after reading the user's effective one (see applyHostKeyPolicy).
  return [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${timeoutSec}`,
    '-o',
    'ServerAliveInterval=20',
    '-o',
    'ServerAliveCountMax=3'
  ]
}

function buildDirectOpenSshTarget(
  host: string,
  username: string | undefined,
  port: number | undefined,
  identityFile: string | undefined,
  timeoutSec = 10
): OpenSshTarget {
  const extraArgs = makeBaseOpenSshArgs(timeoutSec)
  if (port && port !== 22) {
    extraArgs.push('-p', String(port))
  }
  if (identityFile) {
    extraArgs.push('-i', expandHome(identityFile))
  }
  const target = username ? `${username}@${host}` : host
  return { target, extraArgs }
}

/**
 * The one SSH identity used for every connection attempt to a host, so the plugin never guesses
 * account names (unsolicited logins as `root` or other users can trip fail2ban or alerts).
 */
interface SshIdentity {
  /** The profile's username, else the user OpenSSH would log in as for the host. */
  user: string | undefined
  /** `StrictHostKeyChecking` of the host's primary entry (its alias, else its hostname). */
  primaryStrict: StrictHostKeyChecking | undefined
  /**
   * `ssh -G` of the primary entry, or null when it could not be evaluated. A `Host` block in
   * ~/.ssh/config applies only to the name it matches, so the alias's host key settings (known_hosts
   * files, HostKeyAlias, HashKnownHosts, the name keys are known under) must be carried to its
   * direct and VPN addresses explicitly.
   */
  primary: EffectiveSshConfig | null
}

async function resolveSshIdentity(profile: HostProfile): Promise<SshIdentity> {
  let primary
  if (profile.sshAlias) {
    // The alias is how the user defined the host in ~/.ssh/config (User, Port, Match, ...).
    primary = await resolveSshConfig(makeBaseOpenSshArgs(), profile.sshAlias)
  } else {
    const host = profile.hostname || profile.orcaVpnHost || profile.name
    const args = profile.port && profile.port !== 22 ? ['-p', String(profile.port)] : []
    if (profile.username) args.push('-l', profile.username)
    primary = await resolveSshConfig(args, host)
  }
  return {
    // `ssh -G` already falls back to the local account name; without ssh, do the same.
    user: profile.username || primary?.user || localUserName(),
    primaryStrict: primary?.strictHostKeyChecking,
    primary
  }
}

/**
 * The name OpenSSH looks a host key up under when it connects through the alias: its HostKeyAlias,
 * else its HostName and Port (`[host]:port` for another port). Null when `ssh -G` gave no HostName.
 */
function aliasKeyIdentity(primary: EffectiveSshConfig | null): { host: string; port: number } | null {
  if (!primary?.hostname) return null
  return { host: primary.hostname, port: primary.port ?? 22 }
}

/**
 * The known_hosts files `ssh -G` named. Without its output the plugin's default file applies.
 * `UserKnownHostsFile none` is an empty user list: keys are then checked against the global files only
 * and nothing is recorded.
 */
function knownHostsFilesOf(cfg: EffectiveSshConfig | null): KnownHostsFiles | undefined {
  return cfg?.userKnownHostsFiles !== undefined
    ? { user: cfg.userKnownHostsFiles, global: cfg.globalKnownHostsFiles ?? [] }
    : undefined
}

/**
 * A `KnownHostsCommand` with the tokens that would name the redirected endpoint (`%h` host, `%p`
 * port, `%k` the synthesized HostKeyAlias) replaced by what `ssh <alias>` passes.
 */
function aliasKnownHostsCommand(primary: EffectiveSshConfig, sshAlias: string): string | undefined {
  const { knownHostsCommand, hostname, port, hostKeyAlias } = primary
  const values: Record<string, string | undefined> = { h: hostname, p: String(port ?? 22), k: hostKeyAlias ?? sshAlias }
  return knownHostsCommand?.replace(/%(.)/g, (token, name: string) => {
    const value = values[name]
    // ssh allows no quotes, spaces or `$` in a host name; anything else keeps the token.
    return value && /^[\w.:%@+-]+$/.test(value) ? value.replace(/%/g, '%%') : token
  })
}

/**
 * The options that reach an alias's host at `address`:`port` with the alias's host key settings
 * (see buildAliasAddressTarget): through the alias with HostName and the port overridden, no jump
 * host, and the known_hosts files, revocation lists, KnownHostsCommand, HashKnownHosts, CheckHostIP
 * and the name `ssh <alias>` looks the key up under (`plainKeyName`: without its port). Values are
 * encoded for OpenSSH's option parser (#11).
 */
function aliasEndpointArgs(
  primary: EffectiveSshConfig,
  sshAlias: string,
  address: string,
  port: number,
  user: string | undefined,
  plainKeyName = false
): string[] {
  const args = [
    '-o',
    `HostName=${opensshOptionArg(address, true)}`,
    '-o',
    'ProxyJump=none',
    '-o',
    'ProxyCommand=none',
    '-p',
    String(port)
  ]
  if (user) args.push('-l', user)
  if (primary.userKnownHostsFiles !== undefined) {
    args.push('-o', `UserKnownHostsFile=${opensshFileList(primary.userKnownHostsFiles, true)}`)
  }
  if (primary.globalKnownHostsFiles !== undefined) {
    args.push('-o', `GlobalKnownHostsFile=${opensshFileList(primary.globalKnownHostsFiles)}`)
  }
  // Set only in a Match block of the alias, these would be lost once HostName is overridden (#11).
  if (primary.revokedHostKeys !== undefined) {
    args.push('-o', `RevokedHostKeys=${opensshFileList(primary.revokedHostKeys, true)}`)
  }
  // readconf.c parse_command takes the rest of the line verbatim (V_10_6_P2 1541–1550).
  const knownHostsCommand = aliasKnownHostsCommand(primary, sshAlias)
  if (knownHostsCommand) args.push('-o', `KnownHostsCommand=${knownHostsCommand}`)
  args.push('-o', `HashKnownHosts=${primary.hashKnownHosts ? 'yes' : 'no'}`)
  args.push('-o', `CheckHostIP=${primary.checkHostIp ? 'yes' : 'no'}`)
  const keyIdentity = aliasKeyIdentity(primary)
  const hostKeyAlias =
    primary.hostKeyAlias ??
    (keyIdentity && (keyIdentity.host !== address.toLowerCase() || keyIdentity.port !== port)
      ? knownHostsName(keyIdentity.host, plainKeyName ? undefined : keyIdentity.port)
      : undefined)
  if (hostKeyAlias) args.push('-o', `HostKeyAlias=${opensshOptionArg(hostKeyAlias)}`)
  return args
}

/**
 * An OpenSSH target that reaches an alias's host at another address (its live VPN IP, or its
 * HostName without the alias's ProxyJump/ProxyCommand). It connects through the alias, so User,
 * IdentityFile and the like come from it, and overrides only HostName, the port and the host key
 * settings:
 * - known_hosts files, HashKnownHosts and HostKeyAlias are those `ssh -G <alias>` evaluated
 *   (including Match blocks that no longer match once HostName is overridden); without a
 *   HostKeyAlias the key is looked up under the alias's HostName and Port, as `ssh <alias>` does.
 *   OpenSSH's retry without the port does not run with a HostKeyAlias, so where that retry decides
 *   (a new host would be refused, and only the plain host is pinned) the plain host is the name (#16);
 * - StrictHostKeyChecking is the stricter of the alias's and the bare address's own setting;
 * - the port is the profile's, else the address's own (as 0.5.1 connected), not the alias's;
 * - no jump host, forwardings or shared control connection, so the key is checked afresh.
 */
async function buildAliasAddressTarget(
  profile: HostProfile & { sshAlias: string },
  address: string,
  identity: SshIdentity & { primary: EffectiveSshConfig },
  timeoutSec: number
): Promise<OpenSshTarget> {
  const { primary } = identity
  // The bare address's own settings for this port and user, so a Match or Port-specific
  // StrictHostKeyChecking for the profile's port is seen (#11).
  const ownArgs = makeBaseOpenSshArgs(timeoutSec)
  if (profile.port && profile.port !== 22) ownArgs.push('-p', String(profile.port))
  if (identity.user) ownArgs.push('-l', identity.user)
  const own = await resolveSshConfig(ownArgs, address)
  const port = profile.port && profile.port !== 22 ? profile.port : (own?.port ?? 22)
  const policy = stricterHostKeyPolicy(primary.strictHostKeyChecking, own?.strictHostKeyChecking)
  const keyIdentity = aliasKeyIdentity(primary)
  const files = knownHostsFilesOf(primary)
  // A KnownHostsCommand may name the key under `[host]:port`, which cannot be told from here.
  const plainKeyName =
    keyIdentity !== null &&
    files !== undefined &&
    (policy === 'yes' || (policy === 'accept-new' && files.user.length === 0)) &&
    !primary.hostKeyAlias &&
    !primary.knownHostsCommand &&
    (await pinnedWithoutPortOnly(keyIdentity.host, keyIdentity.port, files))
  const extraArgs = [
    ...makeBaseOpenSshArgs(timeoutSec),
    ...aliasEndpointArgs(primary, profile.sshAlias, address, port, identity.user, plainKeyName),
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'ControlPath=none'
  ]
  if (profile.identityFile) extraArgs.push('-i', expandHome(profile.identityFile))
  // Passing UserKnownHostsFile turns OpenSSH's default UpdateHostKeys off; keep the alias's value,
  // so rotated server keys are still learned on this route.
  // After its port-less retry OpenSSH learns none (sshconnect.c, `hostkey_trusted`).
  if (plainKeyName) extraArgs.push('-o', 'UpdateHostKeys=no')
  else if (primary.updateHostKeys) extraArgs.push('-o', `UpdateHostKeys=${primary.updateHostKeys}`)
  extraArgs.push('-o', `StrictHostKeyChecking=${policy}`)
  const enrollArgs = aliasEndpointArgs(primary, profile.sshAlias, address, port, identity.user)
  return { target: profile.sshAlias, extraArgs, enrollArgs }
}

/**
 * Builds ordered OpenSSH targets for a HostProfile:
 * - For Orca Remote Servers with a live VPN IP (`orcaVpnHost`), tries the live VPN IP FIRST
 *   (avoiding stale MagicDNS `.ts.net` entries in ~/.ssh/config), while keeping user/port/identityFile.
 * - Falls back to the ~/.ssh/config alias (which handles ProxyJump / custom Match rules).
 * - Direct targets always log in as the resolved user; no other account names are tried.
 * - A host with an alias reaches its other addresses through the alias (buildAliasAddressTarget),
 *   so the alias's host key settings apply there too.
 */
async function buildOpenSshCandidates(profile: HostProfile, identity: SshIdentity): Promise<OpenSshTarget[]> {
  const candidates: OpenSshTarget[] = []
  const { primary } = identity
  const direct = async (host: string, timeoutSec: number): Promise<OpenSshTarget> =>
    profile.sshAlias && primary
      ? buildAliasAddressTarget({ ...profile, sshAlias: profile.sshAlias }, host, { ...identity, primary }, timeoutSec)
      : buildDirectOpenSshTarget(host, identity.user, profile.port, profile.identityFile, timeoutSec)
  const seen = new Set<string>()
  const pushUnique = (t: OpenSshTarget) => {
    const key = `${t.target}|${t.extraArgs.join(' ')}`
    if (!seen.has(key)) {
      seen.add(key)
      candidates.push(t)
    }
  }

  // 1. Live VPN IP directly from Orca's connected environment endpoint (highest reliability behind VPN)
  if (profile.orcaVpnHost) {
    pushUnique(await direct(profile.orcaVpnHost, 8))
  }

  // 2. ~/.ssh/config alias (supports ProxyJump, ProxyCommand, custom IdentityFile)
  if (profile.sshAlias) {
    pushUnique({ target: profile.sshAlias, extraArgs: makeBaseOpenSshArgs(10) })
  }

  // 3. Explicit hostname fallback (if different from alias/vpnHost; the alias already reaches a
  //    hostname equal to it, with the same user)
  if (profile.hostname && profile.hostname !== profile.orcaVpnHost && profile.hostname !== profile.sshAlias) {
    pushUnique(await direct(profile.hostname, 10))
  }

  return candidates
}

/**
 * The host key policy for one connection target, from its own `StrictHostKeyChecking` and the
 * host's primary entry. A host defined by a ~/.ssh/config alias gets the stricter of the two, so
 * neither the alias nor one of its addresses can weaken the other. A host without an alias follows
 * the target's own setting, and `yes` from its primary entry wins.
 */
function candidateHostKeyPolicy(
  own: StrictHostKeyChecking | undefined,
  profile: HostProfile,
  identity: SshIdentity
): HostKeyPolicy {
  return profile.sshAlias
    ? stricterHostKeyPolicy(identity.primaryStrict, own)
    : effectiveHostKeyPolicy(own, identity.primaryStrict)
}

/**
 * Applies the host key policy (see candidateHostKeyPolicy) to this exact invocation (`ssh -G` with
 * the same options and target). The option is only passed when the policy differs from what ssh
 * would use anyway: `ask` cannot prompt here and becomes `accept-new`.
 */
async function applyHostKeyPolicy(
  candidate: OpenSshTarget,
  profile: HostProfile,
  identity: SshIdentity
): Promise<OpenSshTarget> {
  const own = (await resolveSshConfig(candidate.extraArgs, candidate.target))?.strictHostKeyChecking
  const policy = candidateHostKeyPolicy(own, profile, identity)
  if (policy === own) return candidate
  return { target: candidate.target, extraArgs: [...candidate.extraArgs, '-o', `StrictHostKeyChecking=${policy}`] }
}

/**
 * The OpenSSH route an interactive terminal takes to a host, as the transport reaches it: for
 * OpenSSH hosts its first connection candidate (live VPN IP through the alias with the alias's host
 * key settings, else the alias, else the hostname); for password or passphrase hosts (which the
 * transport opens over ssh2) the address ssh2 tries first, reached the same way, so plain `ssh` can
 * ask for the password. The host key policy is the one the transport applies.
 */
export async function resolveTerminalSshRoute(profile: HostProfile): Promise<OpenSshTarget> {
  clearSshConfigCache()
  const identity = await resolveSshIdentity(profile)
  const useOpenSsh =
    profile.authMethod === 'openssh' ||
    profile.authMethod === 'agent' ||
    (profile.authMethod === 'key' && !profile.hasSecret)
  if (useOpenSsh) {
    const [first] = await buildOpenSshCandidates(profile, identity)
    if (first) return applyHostKeyPolicy(first, profile, identity)
  }
  const address = profile.orcaVpnHost || profile.hostname || profile.sshAlias || profile.name
  const { primary } = identity
  const target =
    profile.sshAlias && primary && address !== profile.sshAlias
      ? await buildAliasAddressTarget({ ...profile, sshAlias: profile.sshAlias }, address, { ...identity, primary }, 10)
      : buildDirectOpenSshTarget(address, identity.user, profile.port, profile.identityFile, 10)
  return applyHostKeyPolicy(target, profile, identity)
}

/**
 * Recognizes OpenSSH's host key verification failures (changed or revoked key, failed check), so
 * the caller can refuse the connection instead of retrying it over ssh2.
 */
function openSshHostKeyError(
  sshTarget: OpenSshTarget,
  stderrText: string
): HostKeyVerificationError | UnknownHostKeyError | null {
  const { target, extraArgs } = sshTarget
  const host = target.includes('@') ? target.slice(target.lastIndexOf('@') + 1) : target
  // CheckHostIP: the host key matches, but the IP address lists another one (sshconnect.c
  // V_10_6_P2 1429–1456). Checked first: OpenSSH also prints "Host key verification failed."
  // afterwards.
  const ipMismatch = /differs from the key for the IP address '([^']*)'/i.exec(stderrText)
  if (ipMismatch && /Exiting, you have requested strict checking/i.test(stderrText)) {
    return new HostKeyVerificationError(t('worker.ssh.hostKeyIpMismatch', { host, ip: ipMismatch[1] }))
  }
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderrText)) {
    return new HostKeyVerificationError(t('worker.ssh.hostKeyChanged', { host }))
  }
  if (/REVOKED HOST KEY DETECTED/i.test(stderrText)) {
    return new HostKeyVerificationError(t('worker.ssh.hostKeyRevoked', { host }))
  }
  if (/No \S+ host key is known for .* and you have requested strict checking/i.test(stderrText)) {
    // An alias reached at another address: the command must reach that address with the alias's
    // host key settings, not the alias's own HostName with this candidate's port (#11).
    const portIdx = extraArgs.indexOf('-p')
    const port = sshTarget.enrollArgs || portIdx < 0 ? undefined : Number(extraArgs[portIdx + 1])
    return new UnknownHostKeyError(
      t('worker.ssh.hostKeyUnknownStrict', { host, command: terminalSshCommand(target, port, sshTarget.enrollArgs) })
    )
  }
  if (/Host key verification failed/i.test(stderrText)) {
    return new HostKeyVerificationError(
      t('worker.ssh.hostKeyVerificationFailed', { host, detail: stderrText.trim() })
    )
  }
  return null
}

/**
 * Opens an SFTP v3 binary channel directly over the local system OpenSSH client.
 * Inherits ~/.ssh/config, ProxyJump, ssh-agent, macOS Keychain, and active VPN routes.
 */
async function createOpenSshSftpSession(sshTarget: OpenSshTarget): Promise<{
  sftp: SftpLike
  openExec: ExecOpener
  destroy: () => void
  onClose: (cb: () => void) => void
}> {
  const { target, extraArgs } = sshTarget
  // ssh would read it as an option; it refuses such a host name itself.
  if (target.startsWith('-')) throw new Error(t('worker.ssh.openFailed', { name: target }))

  return new Promise((resolvePromise, rejectPromise) => {
    const proc: ChildProcessWithoutNullStreams = spawn('ssh', [...extraArgs, target, '-s', 'sftp'], {
      stdio: ['pipe', 'pipe', 'pipe']
    })

    let stderrText = ''
    let settled = false
    const closeListeners: Array<() => void> = []

    const chanInfo = {
      type: 'session',
      incoming: { id: 0, window: 8 * 1024 * 1024, packetSize: 512 * 1024, state: 'open' },
      outgoing: { id: 0, window: 8 * 1024 * 1024, packetSize: 512 * 1024, state: 'open' }
    }

    let sftpInstance: SftpLike & {
      push: (chunk: Buffer | null) => void
      _init: () => void
      _waitWindow?: boolean
      _chunkcb?: () => void
    }

    let pendingWindowBytes = 0
    let drainArmed = false

    const fakeClient = {
      _protocol: {
        _remoteIdentRaw: 'SSH-2.0-OpenSSH_9.0',
        channelData(_id: number, data: Buffer) {
          if (proc.stdin.destroyed || proc.killed) return
          const ok = proc.stdin.write(data)
          if (ok) {
            chanInfo.outgoing.window += data.length
          } else {
            pendingWindowBytes += data.length
            if (!drainArmed) {
              drainArmed = true
              proc.stdin.once('drain', () => {
                drainArmed = false
                if (pendingWindowBytes > 0) {
                  chanInfo.outgoing.window += pendingWindowBytes
                  pendingWindowBytes = 0
                }
                if (sftpInstance._waitWindow) {
                  sftpInstance._waitWindow = false
                  sftpInstance._chunkcb?.()
                }
              })
            }
          }
        },
        channelClose() {
          if (!proc.stdin.destroyed) proc.stdin.end()
          if (!proc.killed) proc.kill()
        }
      }
    }

    sftpInstance = new SftpProtocol(fakeClient, chanInfo, {})

    const fail = (err: Error) => {
      if (settled) return
      settled = true
      try {
        if (!proc.killed) proc.kill()
      } catch {
        // ignore
      }
      rejectPromise(err)
    }

    const timeout = setTimeout(() => {
      fail(new Error(t('worker.ssh.timeout', { target })))
    }, 18_000)

    proc.stderr.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString('utf8')
    })

    // Writing to ssh after it died fails with EPIPE; without a listener that error kills the worker.
    // The EPIPE itself says nothing about why ssh ended: make sure 'close' follows and decide there.
    // Before the session is ready, 'close' reports ssh's stderr (for example a rejected host key);
    // afterwards, the transport rejects its pending requests.
    proc.stdin.on('error', () => {
      if (!proc.killed) proc.kill()
    })

    proc.stdout.on('data', (chunk: Buffer) => {
      try {
        sftpInstance.push(chunk)
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)))
      }
    })

    proc.on('error', (err) => {
      clearTimeout(timeout)
      fail(new Error(t('worker.ssh.spawnFailed', { message: err.message })))
    })

    proc.on('close', (code) => {
      clearTimeout(timeout)
      try {
        sftpInstance.push(null)
      } catch {
        // ignore
      }
      if (!settled) {
        const hostKeyError = openSshHostKeyError(sshTarget, stderrText)
        if (hostKeyError) {
          fail(hostKeyError)
        } else {
          const msg =
            stderrText.trim() || t('worker.ssh.closedWithCode', { code: code ?? t('worker.ssh.unknownCode') })
          fail(new Error(msg))
        }
      }
      for (const cb of closeListeners) cb()
    })

    sftpInstance.once('ready', () => {
      clearTimeout(timeout)
      if (settled) return
      settled = true

      // One `ssh ... -- <command>` process per command; no time limit (see startRemoteCommand).
      const openExec = openSshExecOpener([...extraArgs, target])

      resolvePromise({
        sftp: sftpInstance,
        openExec,
        destroy: () => {
          try {
            sftpInstance.end()
          } catch {
            // ignore
          }
          if (!proc.killed) proc.kill()
        },
        onClose: (cb) => {
          closeListeners.push(cb)
        }
      })
    })

    sftpInstance.on('error', (err: unknown) => {
      clearTimeout(timeout)
      fail(err instanceof Error ? err : new Error(String(err)))
    })

    // Trigger SFTP v3 handshake
    sftpInstance._init()
  })
}

const PASSWORD_PROMPT = /pass(?:word|wort|phrase)|senha|contrase|mot de passe|wachtwoord|пароль/i

/** A keyboard-interactive prompt that asks for the account password (hidden input, password wording). */
function isPasswordPrompt(prompt: { prompt: string; echo?: boolean }): boolean {
  return prompt.echo !== true && PASSWORD_PROMPT.test(prompt.prompt)
}

/** Direct pure-JS ssh2 connection (for manual password / privateKey + passphrase hosts). */
async function createSsh2Session(
  profile: HostProfile,
  secret: string | null | undefined,
  hostOverride: string | undefined,
  identity: SshIdentity
): Promise<{
  sftp: SftpLike
  openExec: ExecOpener
  destroy: () => void
  onClose: (cb: () => void) => void
}> {
  const client = new Ssh2Client()
  const host = hostOverride || profile.orcaVpnHost || profile.hostname || profile.sshAlias || profile.name
  const port = profile.port || 22
  const username = identity.user

  // Host key policy and known_hosts files as OpenSSH would use them for this host, port and user.
  const sshArgs = port !== 22 ? ['-p', String(port)] : []
  if (username) sshArgs.push('-l', username)
  const own = await resolveSshConfig(sshArgs, host)
  const policy = candidateHostKeyPolicy(own?.strictHostKeyChecking, profile, identity)
  const passwordAuth = profile.authMethod === 'password'

  // The identities the key is checked under, most specific first. A host defined by a ~/.ssh/config
  // alias is checked as `ssh <alias>` would check it (the alias's files, HashKnownHosts and
  // HostKeyAlias, else its HostName and Port) AND under the address it is reached at, with that
  // address's own settings, so pins recorded for either are honoured (see combinedHostKeyDecision).
  // Each identity applies its own CheckHostIP to the address the plugin connects to (#8).
  const specs: Array<{
    host: string
    port: number
    files: KnownHostsFiles | undefined
    hash: boolean
    alias?: string
    checkHostIp: boolean
    /** How to record the key in a terminal under this identity's name and files. */
    enroll: string
  }> = []
  const aliasConfig = profile.sshAlias ? identity.primary : null
  const ownEnroll = terminalSshCommand(username ? `${username}@${host}` : host, port)
  if (aliasConfig && profile.sshAlias) {
    const keyIdentity = aliasKeyIdentity(aliasConfig) ?? { host, port }
    specs.push({
      host: keyIdentity.host,
      port: keyIdentity.port,
      files: knownHostsFilesOf(aliasConfig),
      hash: aliasConfig.hashKnownHosts,
      alias: aliasConfig.hostKeyAlias,
      checkHostIp: aliasConfig.checkHostIp,
      // Through the alias, but at the address and port this connection uses, so it also works
      // when only that address is reachable (#11).
      enroll: terminalSshCommand(profile.sshAlias, undefined, aliasEndpointArgs(aliasConfig, profile.sshAlias, host, port, username))
    })
  }
  specs.push({
    host,
    port,
    files: knownHostsFilesOf(own),
    hash: own?.hashKnownHosts === true,
    alias: own?.hostKeyAlias,
    checkHostIp: own?.checkHostIp === true,
    enroll: ownEnroll
  })
  const specKey = ({ enroll: _enroll, ...rest }: (typeof specs)[number]) => JSON.stringify(rest)
  const uniqueSpecs = specs.filter((spec, i) => specs.findIndex((other) => specKey(other) === specKey(spec)) === i)

  // Verify the server's host key against known_hosts before any credentials are sent.
  const hostKeyChecks = await Promise.all(
    uniqueSpecs.map((spec) =>
      prepareHostKeyCheck(spec.host, spec.port, DEFAULT_SERVER_HOST_KEY as string[], spec.files, {
        hashNames: spec.hash,
        hostKeyAlias: spec.alias,
        checkHostIp: spec.checkHostIp,
        connectHost: host,
        connectPort: port
      })
    )
  )
  const revokedKeyFiles = [...new Set([...(aliasConfig?.revokedHostKeys ?? []), ...(own?.revokedHostKeys ?? [])])]
  let hostKeyError: Error | null = null
  // The socket ssh2 runs on, created by the plugin so CheckHostIP sees the peer's address.
  let socket: Socket | undefined

  const config: ConnectConfig = {
    host,
    port,
    username,
    readyTimeout: 15_000,
    keepaliveInterval: 20_000,
    // Offer key types recorded under any identity first (most widely known first), so a server that
    // still has a pinned key presents it, e.g. an RSA key an earlier version recorded for the address.
    algorithms: {
      serverHostKey: orderHostKeyAlgorithms(
        preferredKeyTypes(
          hostKeyChecks.map((check) => check.knownKeyTypes),
          DEFAULT_SERVER_HOST_KEY as string[]
        ),
        DEFAULT_SERVER_HOST_KEY as string[]
      ) as ServerHostKeyAlgorithm[]
    },
    // Returns nothing: ssh2 takes any returned value, also a promise, as the answer.
    hostVerifier: (key: Buffer, verify: (valid: boolean) => void): void => {
      const peerAddress = socket?.remoteAddress
      const verdicts = hostKeyChecks.map((check) => check.verify(key, peerAddress))
      const decision = combinedHostKeyDecision(
        verdicts.map((verdict, i) => ({ verdict, canRecord: hostKeyChecks[i].path !== null })),
        policy,
        passwordAuth
      )
      if (decision.accept) {
        const writes = hostKeyChecks.flatMap((check, i) =>
          check.plannedWrites(decision.record[i], decision.recordIp?.[i] ? verdicts[i].ip?.name : undefined)
        )
        firstRevocation(revokedKeyFiles, key)
          .then(async (refusal) => {
            if (refusal) {
              const values = { host: hostKeyChecks[0].name, file: refusal.file }
              hostKeyError = new HostKeyVerificationError(
                refusal.revoked
                  ? t('worker.ssh.hostKeyRevokedByFile', values)
                  : t('worker.ssh.revocationUnchecked', values)
              )
              return false
            }
            await writeKnownHosts(writes, key)
            return true
          })
          .then(verify, () => verify(false))
        return
      }
      const refusedName = hostKeyChecks[decision.index].name
      if (decision.reason === 'unknownNoUserFile') {
        // A terminal `ssh` would refuse this host too, so the message names the files instead.
        hostKeyError = new UnknownHostKeyError(t('worker.ssh.hostKeyUnknownNoUserFile', { host: refusedName }))
      } else if (decision.reason === 'unknown') {
        hostKeyError = new UnknownHostKeyError(
          t('worker.ssh.hostKeyUnknownStrict', { host: refusedName, command: uniqueSpecs[decision.index].enroll })
        )
      } else if (decision.reason === 'ipChanged') {
        const verdict = verdicts[decision.index]
        const ip = (verdict.status === 'unknown' && verdict.ipChangedWithoutPort?.ip) || verdict.ip?.name
        hostKeyError = new HostKeyVerificationError(t('worker.ssh.hostKeyIpMismatch', { host: refusedName, ip: ip ?? '' }))
      } else {
        hostKeyError = new HostKeyVerificationError(
          decision.reason === 'revoked'
            ? t('worker.ssh.hostKeyRevoked', { host: refusedName })
            : t('worker.ssh.hostKeyChanged', { host: refusedName })
        )
      }
      verify(false)
    }
  }

  if (profile.authMethod === 'password') {
    if (!secret) {
      throw new Error(t('worker.ssh.passwordMissing', { name: profile.name }))
    }
    config.password = secret
    config.tryKeyboard = true
  } else if (profile.authMethod === 'key' && profile.identityFile) {
    config.privateKey = await readFile(expandHome(profile.identityFile))
    if (secret) config.passphrase = secret
  } else {
    if (process.env.SSH_AUTH_SOCK) {
      config.agent = process.env.SSH_AUTH_SOCK
    }
    if (profile.identityFile) {
      try {
        config.privateKey = await readFile(expandHome(profile.identityFile))
        if (secret) config.passphrase = secret
      } catch {
        // Fallback to agent
      }
    }
  }

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    const closeListeners: Array<() => void> = []

    const fail = (err: Error) => {
      if (settled) return
      settled = true
      try {
        client.end()
      } catch {
        // ignore
      }
      rejectPromise(err)
    }

    client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
      // Only a hidden password prompt gets the password; never hand it to OTP or other questions.
      const password = profile.authMethod === 'password' ? secret || '' : ''
      finish(prompts.map((p) => (password && isPasswordPrompt(p) ? password : '')))
    })

    client.on('error', (err) => fail(hostKeyError ?? err))
    client.on('close', () => {
      if (!settled) fail(hostKeyError ?? new Error(t('worker.ssh.closedBeforeReady')))
      for (const cb of closeListeners) cb()
    })

    client.on('ready', () => {
      client.sftp((err, sftp: SFTPWrapper) => {
        if (err) {
          fail(err)
          return
        }
        if (settled) return
        settled = true

        const openExec: ExecOpener = (cmd) =>
          new Promise((res, rej) => {
            client.exec(cmd, (execErr, stream) => {
              if (execErr) {
                rej(execErr)
                return
              }
              const channel: ExecChannel = {
                onStdout: (cb) => {
                  stream.on('data', cb)
                },
                onStderr: (cb) => {
                  stream.stderr.on('data', cb)
                },
                onClose: (cb) => {
                  stream.on('close', (code: number | null) => cb(typeof code === 'number' ? code : null))
                },
                endInput: (text) => {
                  try {
                    // (the channel stays half-open: EOF for the command's stdin, output still read)
                    stream.end(text)
                  } catch {
                    // already closed
                  }
                },
                close: () => {
                  try {
                    stream.close()
                  } catch {
                    // already closed
                  }
                }
              }
              res(channel)
            })
          })

        resolvePromise({
          sftp: sftp as unknown as SftpLike,
          openExec,
          destroy: () => {
            try {
              sftp.end()
            } catch {
              // ignore
            }
            try {
              client.end()
            } catch {
              // ignore
            }
          },
          onClose: (cb) => {
            closeListeners.push(cb)
          }
        })
      })
    })

    // ssh2 waits for a socket that is still connecting and handles its errors (lib/client.js
    // connect: `cfg.sock`); creating it here gives hostVerifier the peer's address for CheckHostIP.
    socket = netConnect({ host, port })
    client.connect({ ...config, sock: socket })
  })
}

export class SshSftpTransport implements RemoteTransport {
  readonly hostId: string
  readonly hostName: string
  readonly mode: 'openssh-sftp' | 'ssh2-sftp'
  /** The OpenSSH target and options this connection was opened with (OpenSSH mode only). */
  readonly openSshRoute: OpenSshTarget | null
  private _alive = true
  private closed = false
  /** Rejecters of the SFTP requests that have been sent and not answered yet. */
  private readonly pendingRequests = new Set<(err: Error) => void>()
  private readonly sftp: SftpLike
  private readonly openExec: ExecOpener
  /** Remote commands that are still running; stopped before the connection is closed. */
  private readonly running = new Set<RunningCommand>()
  private readonly destroyFn: () => void

  private constructor(params: {
    hostId: string
    hostName: string
    mode: 'openssh-sftp' | 'ssh2-sftp'
    openSshRoute?: OpenSshTarget
    sftp: SftpLike
    openExec: ExecOpener
    destroy: () => void
    onClose: (cb: () => void) => void
  }) {
    this.hostId = params.hostId
    this.hostName = params.hostName
    this.mode = params.mode
    this.openSshRoute = params.openSshRoute ?? null
    this.sftp = this.guardRequests(params.sftp)
    this.openExec = params.openExec
    this.destroyFn = params.destroy
    params.onClose(() => this.markClosed())
    params.sftp.once('end', () => this.markClosed())
    params.sftp.once('close', () => this.markClosed())
  }

  /**
   * Once the session is closed, an SFTP request is never answered: OpenSSH mode drops it because
   * ssh's stdin is gone, and after destroy() ssh2 still reports it as sent. Wrap every request so
   * that closing the session rejects all pending ones and later ones fail at once, instead of
   * leaving callers such as transfers (and their queue slots) waiting forever.
   */
  private guardRequests(raw: SftpLike): SftpLike {
    return guardSftpRequests(raw, {
      isClosed: () => this.closed,
      closedError: () => this.closedError(),
      pendingRequests: this.pendingRequests
    })
  }

  private closedError(): Error {
    return new Error(t('worker.ssh.connectionClosed', { name: this.hostName }))
  }

  private markClosed(): void {
    this._alive = false
    if (this.closed) return
    this.closed = true
    const err = this.closedError()
    for (const reject of [...this.pendingRequests]) reject(err)
  }

  get isAlive(): boolean {
    return this._alive
  }

  static async connect(profile: HostProfile, secret?: string | null): Promise<SshSftpTransport> {
    const useOpenSsh =
      profile.authMethod === 'openssh' ||
      profile.authMethod === 'agent' ||
      (profile.authMethod === 'key' && !secret)

    let lastError: Error | null = null
    // A host refused under StrictHostKeyChecking=yes tells the user exactly what to do, so it is
    // reported over later, less specific errors (e.g. the ssh2 fallback timing out).
    let unknownHostError: UnknownHostKeyError | null = null
    const remember = (err: unknown) => {
      // A host key that was refused must never be retried over another transport.
      if (err instanceof HostKeyVerificationError) throw err
      if (err instanceof UnknownHostKeyError) unknownHostError ??= err
      lastError = err instanceof Error ? err : new Error(String(err))
    }

    // Read the user's SSH configuration as it is now: every candidate of this attempt shares one
    // fresh evaluation, and an edit since the last connection is never answered from a stale cache.
    clearSshConfigCache()
    // One login name for every attempt below: never guess other accounts.
    const identity = await resolveSshIdentity(profile)

    if (useOpenSsh) {
      const candidates = await buildOpenSshCandidates(profile, identity)
      for (const candidate of candidates) {
        try {
          const route = await applyHostKeyPolicy(candidate, profile, identity)
          const session = await createOpenSshSftpSession(route)
          return new SshSftpTransport({
            hostId: profile.id,
            hostName: profile.name,
            mode: 'openssh-sftp',
            openSshRoute: route,
            ...session
          })
        } catch (err) {
          remember(err)
        }
      }
    }

    // Fallback (or primary for password / passphrase-protected key): direct pure-JS ssh2
    const ssh2Hosts = [profile.orcaVpnHost, profile.hostname].filter(
      (h, idx, arr): h is string => Boolean(h) && arr.indexOf(h) === idx
    )

    for (const targetHost of ssh2Hosts.length ? ssh2Hosts : [profile.sshAlias || profile.name]) {
      try {
        const session = await createSsh2Session(profile, secret, targetHost, identity)
        return new SshSftpTransport({
          hostId: profile.id,
          hostName: profile.name,
          mode: 'ssh2-sftp',
          ...session
        })
      } catch (err) {
        remember(err)
      }
    }

    if (unknownHostError) throw unknownHostError
    throw lastError || new Error(t('worker.ssh.openFailed', { name: profile.name }))
  }

  realpath(remotePath: string): Promise<string> {
    return new Promise((res, rej) => {
      this.sftp.realpath(remotePath || '.', (err, absPath) => {
        if (err) rej(err)
        else res(absPath)
      })
    })
  }

  stat(remotePath: string): Promise<RemoteStat> {
    return new Promise((res, rej) => {
      this.sftp.stat(remotePath, (err, st) => {
        if (err) {
          rej(err)
          return
        }
        res({
          size: st.size,
          mtimeMs: st.mtime * 1000,
          mode: st.mode,
          isDirectory: isDirMode(st.mode),
          isSymlink: isLinkMode(st.mode)
        })
      })
    })
  }

  async lstat(remotePath: string): Promise<RemoteStat | null> {
    const st = await this.lstatIfExists(remotePath)
    return (
      st && {
        size: st.size,
        mtimeMs: st.mtime * 1000,
        mode: st.mode,
        isDirectory: isDirMode(st.mode),
        isSymlink: isLinkMode(st.mode)
      }
    )
  }

  async checkListable(remotePath: string): Promise<void> {
    const handle = await new Promise<Buffer>((res, rej) => {
      this.sftp.opendir(remotePath, (err, h) => (err ? rej(err) : res(h)))
    })
    await this.closeHandle(handle).catch(() => undefined)
  }

  async listDir(remotePath: string): Promise<{ path: string; entries: FileEntry[] }> {
    const resolved = await this.realpath(remotePath || '.')
    const rawList = await new Promise<
      Array<{ filename: string; longname?: string; attrs: { size: number; mtime: number; mode: number } }>
    >((res, rej) => {
      this.sftp.readdir(resolved, (err, list) => {
        if (err) rej(err)
        else res(list || [])
      })
    })

    const entries: FileEntry[] = []
    for (const item of rawList) {
      // Server-supplied names are untrusted. Skip `.`/`..` and anything that is not a single path
      // segment (`/`, NUL, empty): such a name cannot exist on a sane server, and joining it into a
      // download target would escape the folder the user chose.
      if (!isSafeEntryName(item.filename)) continue
      const fullPath = posixJoin(resolved, item.filename)
      const isSymlink = isLinkMode(item.attrs.mode)
      let isDirectory = isDirMode(item.attrs.mode)
      let size = item.attrs.size
      let mtimeMs = item.attrs.mtime * 1000
      let mode = item.attrs.mode

      if (isSymlink) {
        try {
          const targetStat = await this.stat(fullPath)
          isDirectory = targetStat.isDirectory
          size = targetStat.size
          mtimeMs = targetStat.mtimeMs
          mode = targetStat.mode
        } catch {
          // Broken symlink
        }
      }

      const archiveType = isDirectory ? null : detectArchiveType(item.filename)
      entries.push({
        name: item.filename,
        path: fullPath,
        isDirectory,
        isSymlink,
        size: isDirectory ? 0 : size,
        mtimeMs,
        mode,
        permissions: formatModeRwx(mode),
        isHidden: item.filename.startsWith('.'),
        isArchive: archiveType !== null,
        archiveType,
        isEditableText: !isDirectory && isEditableTextFile(item.filename),
        isImage: !isDirectory && isPreviewableImage(item.filename),
        isLogFile: !isDirectory && isLogFilename(item.filename),
        isMarkdown: !isDirectory && isMarkdownFile(item.filename)
      })
    }

    return { path: resolved, entries }
  }

  async mkdir(parentPath: string, name: string): Promise<string> {
    const clean = name.trim()
    if (!clean || clean.includes('/') || clean === '.' || clean === '..') {
      throw new Error(t('worker.error.invalidFolderName'))
    }
    const target = posixJoin(parentPath, clean)
    try {
      await new Promise<void>((res, rej) => {
        this.sftp.mkdir(target, (err) => (err ? rej(err) : res()))
      })
    } catch (err) {
      // SFTP v3 reports EEXIST only as a generic failure
      if (await this.lstatIfExists(target).catch(() => null)) throw new AlreadyExistsError(target, clean)
      throw err
    }
    return target
  }

  async mkdirRecursive(remotePath: string): Promise<void> {
    const clean = remotePath.replace(/\/+$/, '')
    if (!clean || clean === '/') return
    try {
      const st = await this.stat(clean)
      if (st.isDirectory) return
    } catch {
      // Create parent first
    }
    const parent = posixDirname(clean)
    if (parent && parent !== clean) {
      await this.mkdirRecursive(parent)
    }
    await new Promise<void>((res, rej) => {
      this.sftp.mkdir(clean, (err) => {
        if (!err) {
          res()
          return
        }
        // Check if created concurrently
        this.stat(clean)
          .then((st) => (st.isDirectory ? res() : rej(err)))
          .catch(() => rej(err))
      })
    })
  }

  async createFile(parentPath: string, name: string, content = ''): Promise<string> {
    const clean = name.trim()
    if (!clean || clean.includes('/') || clean === '.' || clean === '..') {
      throw new Error(t('worker.error.invalidFileName'))
    }
    const target = posixJoin(parentPath, clean)
    let handle: Buffer
    try {
      // Exclusive create (CREAT | EXCL): an existing file is never truncated
      handle = await this.openHandle(target, SFTP_OPEN_FLAGS.WRITE_CREATE_EXCL)
    } catch (err) {
      if (await this.lstatIfExists(target).catch(() => null)) throw new AlreadyExistsError(target, clean)
      throw err
    }
    const buf = Buffer.from(content, 'utf8')
    try {
      const chunkSize = 64 * 1024
      for (let offset = 0; offset < buf.length; offset += chunkSize) {
        await this.writeChunk(handle, buf, offset, Math.min(chunkSize, buf.length - offset), offset)
      }
    } catch (err) {
      // The file is our own fresh one: remove the partial result
      await this.closeHandle(handle).catch(() => undefined)
      await this.unlink(target).catch(() => undefined)
      throw err
    }
    await this.closeHandle(handle)
    return target
  }

  async rename(oldPath: string, newName: string): Promise<string> {
    const clean = newName.trim()
    if (!clean || clean.includes('/') || clean === '.' || clean === '..') {
      throw new Error(t('worker.error.invalidNewName'))
    }
    const newPath = posixJoin(posixDirname(oldPath), clean)
    if (newPath === oldPath) return newPath
    await this.renameNoOverwrite(oldPath, newPath)
    return newPath
  }

  /** lstat that resolves null when the server reports "no such file" (other errors propagate). */
  private lstatIfExists(remotePath: string): Promise<SftpAttrs | null> {
    return new Promise((res, rej) => {
      this.sftp.lstat(remotePath, (err, st) => {
        if (!err) res(st)
        else if ((err as Error & { code?: unknown }).code === SFTP_STATUS_NO_SUCH_FILE) res(null)
        else rej(err)
      })
    })
  }

  private plainRename(oldPath: string, newPath: string): Promise<void> {
    return new Promise((res, rej) => {
      this.sftp.rename(oldPath, newPath, (err) => (err ? rej(err) : res()))
    })
  }

  /** Atomic replacing rename via posix-rename@openssh.com; resolves false when the server lacks it. */
  private posixRename(oldPath: string, newPath: string): Promise<boolean> {
    return new Promise((res, rej) => {
      if (typeof this.sftp.ext_openssh_rename !== 'function') {
        res(false)
        return
      }
      try {
        this.sftp.ext_openssh_rename(oldPath, newPath, (err) => (err ? rej(err) : res(true)))
      } catch {
        res(false)
      }
    })
  }

  /**
   * Renames without ever replacing an existing entry (user rename, backups). SFTP v3 servers such as
   * OpenSSH already refuse to rename onto an existing name; the check also covers servers that do not.
   */
  async renameNoOverwrite(oldPath: string, newPath: string): Promise<void> {
    if (await this.lstatIfExists(newPath)) {
      if (!(await this.isCaseOnlyRename(oldPath, newPath))) {
        throw new AlreadyExistsError(newPath, posixBasename(newPath))
      }
      // Case-only rename on a case-insensitive server: the "existing" entry is the source itself.
      // A plain SFTP rename is refused there, so prefer the POSIX rename.
      if (await this.posixRename(oldPath, newPath)) return
    }
    await this.plainRename(oldPath, newPath)
  }

  /** True when newPath differs from oldPath only in letter case and no entry has exactly that name. */
  private async isCaseOnlyRename(oldPath: string, newPath: string): Promise<boolean> {
    if (oldPath === newPath || oldPath.toLowerCase() !== newPath.toLowerCase()) return false
    const { entries } = await this.listDir(posixDirname(newPath))
    const newName = posixBasename(newPath)
    return !entries.some((e) => e.name === newName)
  }

  /**
   * Replacing rename, only for an overwrite the user already confirmed (finalizing a `.part` file).
   * Uses the atomic posix-rename@openssh.com when available. Otherwise a plain SFTP v3 rename fails
   * when the target exists; if the source still exists and the target is an existing non-directory, the
   * target is set aside under another name for that moment and put back when the rename fails again.
   */
  async renameOverwrite(oldPath: string, newPath: string): Promise<void> {
    if (await this.posixRename(oldPath, newPath)) return
    try {
      await this.plainRename(oldPath, newPath)
    } catch (err) {
      // Status 3 (permission denied) is no answer to a taken name
      if ((err as { code?: unknown } | null)?.code === 3) throw err
      const [source, target] = await Promise.all([
        this.lstatIfExists(oldPath).catch(() => null),
        this.lstatIfExists(newPath).catch(() => null)
      ])
      if (!source || !target || isDirMode(target.mode)) throw err
      // Set aside rather than deleted: the failure may have another reason, and the next one fails as well
      const aside = privateSibling(newPath, '.bak')
      await this.plainRename(newPath, aside)
      try {
        await this.plainRename(oldPath, newPath)
      } catch (failure) {
        await this.plainRename(aside, newPath).catch(() => {
          throw new Error(t('worker.error.originalKeptAs', { name: posixBasename(newPath), kept: aside }), { cause: failure })
        })
        throw failure
      }
      await this.unlink(aside).catch(() => undefined)
    }
  }

  async unlink(remotePath: string): Promise<void> {
    await new Promise<void>((res, rej) => {
      this.sftp.unlink(remotePath, (err) => (err ? rej(err) : res()))
    })
  }

  async rmdir(remotePath: string): Promise<void> {
    await new Promise<void>((res, rej) => {
      this.sftp.rmdir(remotePath, (err) => (err ? rej(err) : res()))
    })
  }

  private async deleteSingleRecursive(targetPath: string): Promise<void> {
    const clean = targetPath.replace(/\/+$/, '') || '/'
    if (clean === '/') {
      throw new Error(t('worker.error.deleteRootBlocked'))
    }

    const st = await new Promise<{ mode: number }>((res, rej) => {
      this.sftp.lstat(clean, (err, s) => (err ? rej(err) : res(s)))
    })

    if (!isDirMode(st.mode)) {
      await this.unlink(clean)
      return
    }

    const { entries } = await this.listDir(clean)
    for (const child of entries) {
      if (child.isDirectory && !child.isSymlink) {
        await this.deleteSingleRecursive(child.path)
      } else {
        await this.unlink(child.path)
      }
    }
    await this.rmdir(clean)
  }

  async deletePaths(paths: string[]): Promise<number> {
    let deleted = 0
    for (const p of paths) {
      await this.deleteSingleRecursive(p)
      deleted++
    }
    return deleted
  }

  async chmod(remotePath: string, modeStr: string): Promise<void> {
    if (!/^[0-7]{3,4}$/.test(modeStr.trim())) {
      throw new Error(t('worker.error.invalidMode'))
    }
    const mode = Number.parseInt(modeStr.trim(), 8)
    await new Promise<void>((res, rej) => {
      this.sftp.chmod(remotePath, mode, (err) => (err ? rej(err) : res()))
    })
  }

  openHandle(remotePath: string, flags: number): Promise<Buffer> {
    return new Promise((res, rej) => {
      this.sftp.open(remotePath, flags, (err, handle) => {
        if (err) rej(err)
        else res(handle)
      })
    })
  }

  readChunk(handle: Buffer, buffer: Buffer, offset: number, length: number, position: number): Promise<number> {
    return new Promise((res, rej) => {
      this.sftp.read(handle, buffer, offset, length, position, (err, bytesRead) => {
        if (err) rej(err)
        else res(bytesRead)
      })
    })
  }

  writeChunk(handle: Buffer, buffer: Buffer, offset: number, length: number, position: number): Promise<void> {
    return new Promise((res, rej) => {
      this.sftp.write(handle, buffer, offset, length, position, (err) => {
        if (err) rej(err)
        else res()
      })
    })
  }

  setMtime(handle: Buffer, mtimeMs: number): Promise<void> {
    // SFTP v3 carries unsigned 32-bit seconds
    const seconds = Math.min(0xffffffff, Math.max(0, Math.floor(mtimeMs / 1000)))
    return new Promise((res, rej) => {
      this.sftp.fsetstat(handle, { atime: seconds, mtime: seconds }, (err) => (err ? rej(err) : res()))
    })
  }

  closeHandle(handle: Buffer): Promise<void> {
    return new Promise((res, rej) => {
      this.sftp.close(handle, (err) => (err ? rej(err) : res()))
    })
  }

  async readBytes(remotePath: string, maxBytes: number): Promise<Buffer> {
    const st = await this.stat(remotePath)
    if (st.isDirectory) throw new Error(t('worker.error.pathIsFolder'))
    if (st.size > maxBytes) {
      throw new Error(
        t('worker.error.fileTooLarge', { size: Math.ceil(st.size / 1024), limit: Math.ceil(maxBytes / 1024) })
      )
    }

    const handle = await this.openHandle(remotePath, SFTP_OPEN_FLAGS.READ)
    try {
      const chunks: Buffer[] = []
      const buf = Buffer.allocUnsafe(64 * 1024)
      let pos = 0
      while (true) {
        const read = await this.readChunk(handle, buf, 0, buf.length, pos)
        if (read <= 0) break
        chunks.push(Buffer.from(buf.subarray(0, read)))
        pos += read
      }
      return Buffer.concat(chunks)
    } finally {
      await this.closeHandle(handle).catch(() => undefined)
    }
  }

  async readText(remotePath: string, maxBytes: number, forceText = false): Promise<EditorFilePayload> {
    const st = await this.stat(remotePath)
    if (st.isDirectory) throw new Error(t('worker.error.folderInEditor'))
    if (st.size > maxBytes) {
      throw new Error(
        t('worker.error.fileTooLargeForEditor', {
          size: Math.ceil(st.size / 1024),
          limit: Math.ceil(maxBytes / 1024)
        })
      )
    }

    const full = await this.readBytes(remotePath, maxBytes)
    return {
      side: 'remote',
      hostId: this.hostId,
      path: remotePath,
      name: posixBasename(remotePath),
      ...decodeEditorText(full, forceText),
      size: full.length,
      mtimeMs: st.mtimeMs,
      encoding: 'utf-8'
    }
  }

  async writeText(remotePath: string, content: string): Promise<{ mtimeMs: number; size: number }> {
    const buf = Buffer.from(content, 'utf8')
    await this.replaceFile(remotePath, buf)
    const st = await this.stat(remotePath).catch(() => ({ mtimeMs: Date.now(), size: buf.length }))
    return { mtimeMs: st.mtimeMs, size: buf.length }
  }

  /**
   * Replaces an existing file's content without ever leaving it truncated: writes a temporary file
   * in the same folder (same permission bits and, where possible, owner), then renames it over the
   * original, atomically via posix-rename@openssh.com where offered. A symlink is followed, so the
   * link stays and its target gets the content. Writes in place only where a replacement is
   * impossible without changing the file: a new file, no write access to the folder, or an owner
   * the temporary file cannot take over.
   */
  private async replaceFile(remotePath: string, data: Buffer): Promise<void> {
    let target = remotePath
    let original: SftpAttrs
    try {
      original = await this.rawStat(remotePath, true)
      if (isLinkMode(original.mode)) {
        target = await this.realpath(remotePath)
        original = await this.rawStat(target, false)
      }
    } catch (err) {
      if ((err as { code?: unknown }).code !== SFTP_NO_SUCH_FILE) throw err
      await this.writeInPlace(remotePath, data)
      return
    }

    const mode = original.mode & 0o7777
    const dir = posixDirname(target)
    const base = posixBasename(target)
    const tag = randomBytes(6).toString('hex')
    const tmp = posixJoin(dir, `.${base}.${tag}.sftp-commander.tmp`)

    let handle: Buffer
    try {
      handle = await new Promise<Buffer>((res, rej) => {
        this.sftp.open(tmp, OPEN_WRITE_CREATE_EXCL, { mode }, (err, h) => (err ? rej(err) : res(h)))
      })
    } catch {
      await this.writeInPlace(target, data)
      return
    }

    const discardTmp = () => this.unlink(tmp).catch(() => undefined)
    try {
      await this.writeAll(handle, data)
      await this.fsyncIfSupported(handle)
    } catch (err) {
      await this.closeHandle(handle).catch(() => undefined)
      await discardTmp()
      throw err
    }

    let ownerKept = true
    try {
      await this.closeHandle(handle)
      await this.setstat(tmp, { mode })
      const written = await this.rawStat(tmp, true)
      if (
        typeof original.uid === 'number' &&
        typeof original.gid === 'number' &&
        (written.uid !== original.uid || written.gid !== original.gid)
      ) {
        ownerKept = await this.setstat(tmp, { uid: original.uid, gid: original.gid }).then(
          () => true,
          () => false
        )
      }
    } catch (err) {
      await discardTmp()
      throw err
    }
    if (!ownerKept) {
      await discardTmp()
      await this.writeInPlace(target, data)
      return
    }

    try {
      if (await this.posixRename(tmp, target)) return
    } catch (err) {
      await discardTmp()
      throw err
    }

    // Without posix-rename, an SFTP v3 RENAME may refuse to overwrite. Try it, and otherwise move the
    // original aside first, so one of the two copies exists under its own name at every moment.
    try {
      await this.plainRename(tmp, target)
      return
    } catch {
      // destination exists on a server that does not overwrite
    }
    const backup = posixJoin(dir, `.${base}.${tag}.sftp-commander.bak`)
    try {
      await this.plainRename(target, backup)
    } catch (err) {
      await discardTmp()
      throw err
    }
    try {
      await this.plainRename(tmp, target)
    } catch (err) {
      await this.plainRename(backup, target).catch(() => undefined)
      await discardTmp()
      throw err
    }
    await this.unlink(backup).catch(() => undefined)
  }

  /** Truncates and rewrites the file in place: used only where `replaceFile` cannot replace it. */
  private async writeInPlace(remotePath: string, data: Buffer): Promise<void> {
    const handle = await this.openHandle(remotePath, SFTP_OPEN_FLAGS.WRITE_CREATE_TRUNC)
    try {
      await this.writeAll(handle, data)
    } catch (err) {
      await this.closeHandle(handle).catch(() => undefined)
      throw err
    }
    // A write error the server reports only on CLOSE is a failed save
    await this.closeHandle(handle)
  }

  private async writeAll(handle: Buffer, data: Buffer): Promise<void> {
    const chunkSize = 64 * 1024
    let offset = 0
    while (offset < data.length) {
      const len = Math.min(chunkSize, data.length - offset)
      await this.writeChunk(handle, data, offset, len, offset)
      offset += len
    }
  }

  private rawStat(remotePath: string, noFollow: boolean): Promise<SftpAttrs> {
    return new Promise((res, rej) => {
      const cb = (err: Error | undefined, attrs: SftpAttrs) => (err ? rej(err) : res(attrs))
      if (noFollow) this.sftp.lstat(remotePath, cb)
      else this.sftp.stat(remotePath, cb)
    })
  }

  private setstat(remotePath: string, attrs: { mode?: number; uid?: number; gid?: number }): Promise<void> {
    return new Promise((res, rej) => {
      this.sftp.setstat(remotePath, attrs, (err) => (err ? rej(err) : res()))
    })
  }

  private fsyncIfSupported(handle: Buffer): Promise<void> {
    return new Promise((res, rej) => {
      const ext = this.sftp.ext_openssh_fsync
      if (typeof ext !== 'function') {
        res()
        return
      }
      try {
        ext.call(this.sftp, handle, (err) => (err ? rej(err) : res()))
      } catch {
        res()
      }
    })
  }

  /** Runs a remote command (no time limit) that `destroy()` stops before closing the connection. */
  private run(command: string, options: RemoteCommandOptions = {}): RunningCommand {
    const running = startRemoteCommand(this.openExec, command, options)
    this.running.add(running)
    void running.outcome.finally(() => this.running.delete(running))
    return running
  }

  startCompress(
    cwd: string,
    names: string[],
    archiveName: string,
    format: ArchiveFormat,
    replace = false
  ): { archivePath: string; task: RunningTask<void> } {
    const plan = buildCompressCommand(cwd, names, archiveName, format, { replace })
    const command = this.run(plan.command, {
      maxBuffer: 4 * 1024 * 1024,
      tempPaths: plan.tempPaths,
      claims: plan.claims
    })
    return { archivePath: plan.outputPath, task: commandTask(command, () => undefined, remoteFailure) }
  }

  /** lstat-based, so a dangling symlink also counts as existing. */
  private pathExists(remotePath: string): Promise<boolean> {
    return new Promise((res) => {
      this.sftp.lstat(remotePath, (err) => res(!err))
    })
  }

  async checkCompress(
    cwd: string,
    names: string[],
    archiveName: string,
    format: ArchiveFormat
  ): Promise<CompressCheckResult> {
    const { finalName, outputPath } = resolveArchiveName(cwd, names, archiveName, format)
    const exists = await this.pathExists(outputPath)
    const suggestedName = exists
      ? await suggestFreeArchiveName(finalName, (name) => this.pathExists(posixJoin(cwd, name)))
      : null
    return { archivePath: outputPath, archiveName: finalName, exists, suggestedName }
  }

  startExtract(
    archivePath: string,
    destinationDir: string,
    createSubfolder = false,
    options: { mode?: ExtractMode; subfolderName?: string } = {}
  ): { extractedTo: string; task: RunningTask<void> } {
    const plan = buildExtractCommand(archivePath, destinationDir, createSubfolder, options)
    const command = this.run(plan.command, {
      maxBuffer: 4 * 1024 * 1024,
      tempPaths: plan.tempPaths,
      claims: plan.claims
    })
    return { extractedTo: plan.destinationDir, task: commandTask(command, () => undefined, remoteFailure) }
  }

  startCheckExtract(archivePath: string, destinationDir: string, createSubfolder = false): RunningTask<ExtractCheckResult> {
    const plan = buildExtractCheckCommand(archivePath, destinationDir, createSubfolder)
    const command = this.run(plan.command, { maxBuffer: 8 * 1024 * 1024 })
    return commandTask(command, (stdout) => parseExtractCheckOutput(stdout, plan), remoteFailure)
  }

  /**
   * Remote `find` by name. Like the local search (which stops walking after a few seconds), it is
   * an interactive search with a time budget: after `SEARCH_BUDGET_MS`, or when `signal` aborts
   * (the panel stopped waiting), the remote find is stopped for real and the results found so far
   * are returned as truncated, instead of the panel reporting nothing while find keeps running.
   */
  async searchRecursive(
    rootPath: string,
    query: string,
    maxResults = 100,
    signal?: AbortSignal
  ): Promise<{ results: SearchResultEntry[]; truncated: boolean }> {
    const cleanQuery = query.trim().replace(/[*?[\]]/g, '')
    if (!cleanQuery) return { results: [], truncated: false }
    const root = (await this.realpath(rootPath || '.')).replace(/\/+$/, '') || '/'
    const limit = Math.max(1, Math.min(200, maxResults))
    const pattern = `*${cleanQuery}*`
    // Use find with printf/type detection; ignore permission errors and prune .git/node_modules
    const cmd = [
      `find ${shellQuotePosix(root)} -maxdepth 6`,
      `\\( -name .git -o -name node_modules \\) -prune -o`,
      `-iname ${shellQuotePosix(pattern)} -print 2>/dev/null`,
      `| head -n ${limit + 1}`
    ].join(' ')

    if (signal?.aborted) return { results: [], truncated: false }
    const found = await collectLinesWithBudget(this.run(cmd), SEARCH_BUDGET_MS, signal)
    const lines = found.lines.filter((l) => l !== root)

    const truncated = lines.length > limit || found.cutOff
    const slice = truncated ? lines.slice(0, limit) : lines

    const results: SearchResultEntry[] = []
    for (const fullPath of slice) {
      const name = posixBasename(fullPath)
      // `find` output comes from the server; drop lines that do not end in a usable file name.
      if (!isSafeEntryName(name)) continue
      const rel = fullPath.startsWith(`${root}/`) ? fullPath.slice(root.length + 1) : fullPath
      let isDirectory = false
      try {
        const st = await this.stat(fullPath)
        isDirectory = st.isDirectory
      } catch {
        // ignore
      }
      results.push({
        name,
        path: fullPath,
        relativePath: rel,
        parentDir: posixDirname(fullPath),
        isDirectory,
        isEditableText: !isDirectory && isEditableTextFile(name),
        isImage: !isDirectory && isPreviewableImage(name)
      })
    }
    return { results, truncated }
  }

  startTail(
    remotePath: string,
    lines: number,
    onChunk: (chunk: string) => void,
    onClose: (reason?: string) => void
  ): TailHandle {
    const n = Math.max(10, Math.min(2000, lines))
    const cmd = `tail -n ${n} -F ${shellQuotePosix(remotePath)}`
    // A cancellable remote command like the archive jobs: closing the exec channel alone would
    // leave `tail -F` running on the host forever (sshd sends no SIGHUP without a tty).
    const command = this.run(cmd, { onOutput: (text) => onChunk(text) })
    void command.outcome.then((outcome) =>
      onClose(
        outcome.code
          ? t('worker.tail.streamClosed', { code: outcome.code })
          : outcome.stderr.trim() || undefined
      )
    )
    return { stop: () => command.cancel() }
  }

  /**
   * Closes the connection. Remote commands that are still running (an archive job, a search) are
   * stopped first: closing the connection alone would leave them running on the host.
   */
  destroy(): void {
    // Stop running remote commands first (they use their own exec channels), then reject every
    // pending SFTP request and close the connection.
    this._alive = false
    const running = [...this.running]
    if (!running.length) {
      this.markClosed()
      this.destroyFn()
      return
    }
    void Promise.allSettled(running.map((r) => r.cancel())).finally(() => {
      this.markClosed()
      this.destroyFn()
    })
  }
}
