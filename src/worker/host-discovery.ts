import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { t } from '../shared/i18n/index.ts'
import type { HostProfile, SaveHostInput } from '../shared/types.ts'
import { type OrcaWorkspaceRow, parseWorktreeId } from '../shared/workspace-follow.ts'

const execFileAsync = promisify(execFile)

export interface ParsedSshConfigHost {
  alias: string
  hostname?: string
  port?: number
  user?: string
  identityFile?: string
}

export interface OrcaHostListItem {
  kind: 'local' | 'ssh' | 'environment'
  name: string
  id: string
  selector?: string
  connected?: boolean
  connectionStatus?: string
}

export interface OrcaEnvironmentItem {
  id: string
  name: string
  connectionDependency?: string
  endpoints?: { id: string; kind: string; endpoint: string }[]
  orcadDeployment?: {
    sshTargetId?: string
    localPort?: number
    remotePort?: number
  }
}

export interface StoredHostBinding {
  id: string
  name: string
  hostname: string
  port?: number
  username: string
  authMethod: 'openssh' | 'agent' | 'key' | 'password'
  sshAlias?: string
  identityFile?: string
  orcaEnvironmentId?: string
  defaultRemotePath?: string
  hasSecret?: boolean
}

/** Parses standard ~/.ssh/config Host blocks, ignoring wildcards and comments. */
export function parseSshConfig(content: string): ParsedSshConfigHost[] {
  const results: ParsedSshConfigHost[] = []
  let currentHosts: ParsedSshConfigHost[] = []

  const lines = content.split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue

    const match = line.match(/^([A-Za-z0-9_-]+)(?:\s*=\s*|\s+)(.+)$/)
    if (!match) continue

    const key = match[1].toLowerCase()
    const rawValue = match[2].trim()

    if (key === 'host') {
      const patterns = rawValue
        .split(/\s+/)
        .map((p) => p.replace(/^["']|["']$/g, ''))
        .filter((p) => p && !p.includes('*') && !p.includes('?') && !p.startsWith('!'))

      currentHosts = patterns.map((alias) => {
        const existing = results.find((r) => r.alias === alias)
        if (existing) return existing
        const entry: ParsedSshConfigHost = { alias }
        results.push(entry)
        return entry
      })
      continue
    }

    if (key === 'match') {
      currentHosts = []
      continue
    }

    if (!currentHosts.length) continue
    const value = rawValue.replace(/^["']|["']$/g, '')

    for (const h of currentHosts) {
      if (key === 'hostname' && !h.hostname) h.hostname = value
      else if (key === 'user' && !h.user) h.user = value
      else if (key === 'port' && !h.port) {
        const parsed = Number.parseInt(value, 10)
        if (Number.isFinite(parsed) && parsed > 0 && parsed <= 65535) h.port = parsed
      } else if (key === 'identityfile' && !h.identityFile) {
        h.identityFile = value.startsWith('~/') ? join(homedir(), value.slice(2)) : value
      }
    }
  }

  return results
}

export function extractHostFromEndpoint(endpoint?: string): string | undefined {
  if (!endpoint) return undefined
  try {
    const parsed = new URL(endpoint)
    if (parsed.hostname && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      return parsed.hostname
    }
  } catch {
    // Ignore malformed endpoint URLs
  }
  return undefined
}

function normalizeName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function parseOrcaStatus(item?: OrcaHostListItem): 'connected' | 'connecting' | 'disconnected' {
  if (!item) return 'disconnected'
  const raw = (item.connectionStatus || '').toLowerCase()
  if (raw === 'connecting' || raw === 'reconnecting' || raw === 'starting' || raw === 'initializing') {
    return 'connecting'
  }
  if (item.connected === true || raw === 'connected') return 'connected'
  return 'disconnected'
}

/** On Linux Orca installs its command as `orca-ide`; an `orca` there may be the GNOME screen reader. */
export function orcaCliCandidates(platform: NodeJS.Platform = process.platform): string[] {
  const names =
    platform === 'linux' ? ['orca-ide', 'orca'] : ['/Applications/Orca.app/Contents/Resources/bin/orca', 'orca']
  return [process.env.ORCA_CLI_COMMAND, ...names].filter((name): name is string => Boolean(name))
}

/** Orca's command ended or was stopped without an answer: what it was asked for may have happened. */
export class OrcaCommandUnansweredError extends Error {}

/**
 * Runs an Orca command that changes something, exactly once: the next candidate is tried only when
 * the one before does not exist, never after a failure or a timeout, which may have had its effect.
 * Rejects with Orca's own message, or with OrcaCommandUnansweredError.
 */
export async function runOrcaCliAction<T>(args: string[], candidates = orcaCliCandidates()): Promise<T> {
  for (const bin of candidates) {
    let stdout: string
    try {
      stdout = (await execFileAsync(bin, [...args, '--json'], { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 })).stdout
    } catch (err) {
      const failed = err as { code?: unknown; killed?: boolean; stdout?: string }
      if (failed.code === 'ENOENT') continue
      // Never the error's own text: it repeats the whole command line, prompt included.
      if (failed.killed || !failed.stdout) {
        throw new OrcaCommandUnansweredError(t('worker.error.orcaCommand', { detail: String(failed.code ?? 'timeout') }))
      }
      stdout = failed.stdout
    }
    type Answer = { ok?: boolean; result?: T; error?: { message?: string } }
    let parsed: Answer | undefined
    try {
      parsed = JSON.parse(stdout) as Answer
    } catch {
      // Not an answer of this command; reported below
    }
    if (parsed?.ok && parsed.result) return parsed.result
    const refusal = parsed?.error?.message
    if (refusal) throw new Error(t('worker.error.orcaCommand', { detail: refusal }))
    throw new OrcaCommandUnansweredError(t('worker.error.orcaCommand', { detail: 'no answer' }))
  }
  throw new Error(t('worker.error.orcaCommandMissing'))
}

export async function runOrcaCliJson<T>(args: string[]): Promise<T | null> {
  for (const bin of orcaCliCandidates()) {
    try {
      const { stdout } = await execFileAsync(bin, [...args, '--json'], {
        timeout: 4000,
        maxBuffer: 2 * 1024 * 1024
      })
      const parsed = JSON.parse(stdout) as { ok?: boolean; result?: T }
      if (parsed && parsed.ok && parsed.result) return parsed.result
    } catch {
      // Try next candidate
    }
  }
  return null
}

/**
 * The workspace with this plain worktree id on one of the paired Orca servers. The project id in it
 * is unique to its server; should two servers still list the same id, none is taken.
 */
export async function findPairedWorkspace(
  workspaceId: string,
  hosts: readonly HostProfile[],
  run: typeof runOrcaCliJson = runOrcaCliJson
): Promise<OrcaWorkspaceRow | null> {
  if (!parseWorktreeId(workspaceId)) return null
  type Shown = { worktree?: { id: string; path: string; displayName?: string; branch?: string } }
  const found = await Promise.all(
    hosts.map(async (host): Promise<OrcaWorkspaceRow | null> => {
      const environmentId = host.kind === 'orca-env' ? host.orcaEnvironmentId : undefined
      if (!environmentId) return null
      const shown = await run<Shown>([
        'worktree', 'show', '--worktree', `id:${workspaceId}`, '--environment', environmentId
      ])
      const row = shown?.worktree
      if (row?.id !== workspaceId) return null
      return {
        id: row.id,
        name: row.displayName ?? '',
        path: row.path,
        branch: row.branch || null,
        hostId: `runtime:${environmentId}`
      }
    })
  )
  const rows = found.filter((row) => row !== null)
  return rows.length === 1 ? rows[0] : null
}

export async function readLocalSshConfig(): Promise<ParsedSshConfigHost[]> {
  try {
    const raw = await readFile(join(homedir(), '.ssh', 'config'), 'utf8')
    return parseSshConfig(raw)
  } catch {
    return []
  }
}

/**
 * The username a saved binding contributes. The host dialog has no username field in OpenSSH
 * mode (the alias defines the user), yet older versions stored a hidden default of `root` there,
 * which must not turn into login attempts as root.
 */
function bindingUsername(binding: StoredHostBinding | undefined): string | undefined {
  if (!binding || binding.authMethod === 'openssh') return undefined
  return binding.username || undefined
}

export function mergeDiscoveredHosts(params: {
  orcaHosts: OrcaHostListItem[]
  orcaEnvs: OrcaEnvironmentItem[]
  sshConfigHosts: ParsedSshConfigHost[]
  savedBindings: StoredHostBinding[]
}): HostProfile[] {
  const { orcaHosts, orcaEnvs, sshConfigHosts, savedBindings } = params
  const profiles: HostProfile[] = []
  const usedSshAliases = new Set<string>()
  const sshById = new Map<string, OrcaHostListItem>()

  for (const h of orcaHosts) {
    if (h.kind === 'ssh') sshById.set(h.id, h)
  }

  const findSshConfigMatch = (aliasOrName?: string, ip?: string): ParsedSshConfigHost | undefined => {
    if (aliasOrName) {
      const exact = sshConfigHosts.find((c) => c.alias === aliasOrName)
      if (exact) return exact
      const norm = normalizeName(aliasOrName)
      const fuzzy = sshConfigHosts.find((c) => normalizeName(c.alias) === norm)
      if (fuzzy) return fuzzy
    }
    if (ip) {
      const byIp = sshConfigHosts.find((c) => c.hostname === ip)
      if (byIp) return byIp
    }
    return undefined
  }

  // 1. Orca SSH Hosts (kind === 'ssh')
  for (const h of orcaHosts) {
    if (h.kind !== 'ssh') continue
    if (h.name.toLowerCase() === 'github.com') continue // Skip git-only host alias by default
    const cfg = findSshConfigMatch(h.name)
    const binding = savedBindings.find((b) => b.id === `orca-ssh:${h.id}`)
    usedSshAliases.add(h.name)
    if (cfg) usedSshAliases.add(cfg.alias)

    const orcaStatus = parseOrcaStatus(h)
    profiles.push({
      id: `orca-ssh:${h.id}`,
      name: h.name,
      kind: 'orca-ssh',
      sourceLabel:
        orcaStatus === 'connected'
          ? t('worker.hosts.orcaSshConnected')
          : orcaStatus === 'connecting'
            ? t('worker.hosts.orcaSshConnecting')
            : 'Orca SSH',
      connected: orcaStatus === 'connected',
      orcaStatus,
      sshAlias: binding?.sshAlias || cfg?.alias || h.name,
      hostname: binding?.hostname || cfg?.hostname || h.name,
      port: binding?.port || cfg?.port || 22,
      username: bindingUsername(binding) || cfg?.user,
      identityFile: binding?.identityFile || cfg?.identityFile,
      authMethod: binding?.authMethod || 'openssh',
      orcaSshTargetId: h.id,
      defaultRemotePath: binding?.defaultRemotePath,
      hasSecret: binding?.hasSecret
    })
  }

  // 2. Orca Remote Servers (kind === 'environment')
  const envMap = new Map<string, OrcaEnvironmentItem>()
  for (const env of orcaEnvs) envMap.set(env.id, env)

  for (const h of orcaHosts) {
    if (h.kind !== 'environment') continue
    const env = envMap.get(h.id)
    const binding = savedBindings.find((b) => b.orcaEnvironmentId === h.id || b.id === `orca-env:${h.id}`)

    // Case 2A: Managed via ssh-tunnel -> auto-link to Orca SSH host!
    const linkedSshTargetId = env?.orcadDeployment?.sshTargetId
    const linkedSsh = linkedSshTargetId ? sshById.get(linkedSshTargetId) : undefined

    // Case 2B: Paired over VPN / WebSocket (e.g. ws://100.x.y.z:6768)
    const endpointUrl = env?.endpoints?.[0]?.endpoint
    const vpnHost = extractHostFromEndpoint(endpointUrl)

    const cfgMatch = linkedSsh
      ? findSshConfigMatch(linkedSsh.name)
      : findSshConfigMatch(h.name, vpnHost)

    if (cfgMatch) usedSshAliases.add(cfgMatch.alias)

    const resolvedAlias = binding?.sshAlias || linkedSsh?.name || cfgMatch?.alias
    // Prefer live VPN IP from Orca's connected endpoint over potentially stale MagicDNS hostnames in ~/.ssh/config
    const resolvedHostname = binding?.hostname || vpnHost || cfgMatch?.hostname
    const resolvedUsername = bindingUsername(binding) || cfgMatch?.user
    const hasUsableTransport = Boolean(binding || resolvedAlias || vpnHost)

    const envOrcaStatus: 'connected' | 'connecting' | 'disconnected' = linkedSsh
      ? parseOrcaStatus(linkedSsh)
      : h.connectionStatus || typeof h.connected === 'boolean'
        ? parseOrcaStatus(h)
        : vpnHost && hasUsableTransport
          ? 'connected'
          : 'disconnected'

    profiles.push({
      id: `orca-env:${h.id}`,
      name: h.name,
      kind: 'orca-env',
      sourceLabel: linkedSsh
        ? t('worker.hosts.orcaRemoteTunnel')
        : vpnHost
          ? t('worker.hosts.orcaRemoteVpn', { host: vpnHost })
          : t('worker.hosts.orcaRemote'),
      connected: envOrcaStatus === 'connected',
      orcaStatus: envOrcaStatus,
      sshAlias: resolvedAlias,
      hostname: resolvedHostname,
      port: binding?.port || cfgMatch?.port || 22,
      username: resolvedUsername,
      identityFile: binding?.identityFile || cfgMatch?.identityFile,
      authMethod: binding?.authMethod || (resolvedAlias ? 'openssh' : 'agent'),
      orcaEnvironmentId: h.id,
      orcaSshTargetId: linkedSshTargetId,
      orcaEndpoint: endpointUrl,
      orcaVpnHost: vpnHost,
      needsSshBinding: !hasUsableTransport,
      defaultRemotePath: binding?.defaultRemotePath,
      hasSecret: binding?.hasSecret
    })
  }

  // 3. Remaining ~/.ssh/config hosts not already covered by Orca
  for (const cfg of sshConfigHosts) {
    if (usedSshAliases.has(cfg.alias)) continue
    if (cfg.alias.toLowerCase() === 'github.com') continue
    profiles.push({
      id: `ssh-config:${cfg.alias}`,
      name: cfg.alias,
      kind: 'ssh-config',
      sourceLabel: cfg.hostname
        ? t('worker.hosts.sshConfigWithHost', { host: cfg.hostname })
        : t('worker.hosts.sshConfig'),
      sshAlias: cfg.alias,
      hostname: cfg.hostname || cfg.alias,
      port: cfg.port || 22,
      username: cfg.user,
      identityFile: cfg.identityFile,
      authMethod: 'openssh'
    })
  }

  // 4. Manual saved profiles (not bound to an existing Orca host/env)
  for (const b of savedBindings) {
    if (b.id.startsWith('orca-ssh:') || b.id.startsWith('orca-env:')) continue
    profiles.push({
      id: b.id,
      name: b.name,
      kind: 'manual',
      sourceLabel: bindingUsername(b)
        ? t('worker.hosts.manual', { user: b.username, host: b.hostname })
        : t('worker.hosts.manualNoUser', { host: b.hostname }),
      sshAlias: b.sshAlias,
      hostname: b.hostname,
      port: b.port || 22,
      username: bindingUsername(b),
      identityFile: b.identityFile,
      authMethod: b.authMethod,
      defaultRemotePath: b.defaultRemotePath,
      hasSecret: b.hasSecret
    })
  }

  // Sort: Connected Orca SSH & Orca Remote first, then other Orca, then SSH Config, then Manual
  const rank = (p: HostProfile): number => {
    if (p.kind === 'orca-ssh' && p.connected) return 0
    if (p.kind === 'orca-env' && !p.needsSshBinding) return 1
    if (p.kind === 'orca-env') return 2
    if (p.kind === 'orca-ssh') return 3
    if (p.kind === 'manual') return 4
    return 5
  }

  return profiles.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
}

export async function discoverAllHosts(savedBindings: StoredHostBinding[]): Promise<HostProfile[]> {
  const [hostRes, envRes, sshConfigHosts] = await Promise.all([
    runOrcaCliJson<{ hosts?: OrcaHostListItem[] }>(['host', 'list']),
    runOrcaCliJson<{ environments?: OrcaEnvironmentItem[] }>(['environment', 'list']),
    readLocalSshConfig()
  ])

  return mergeDiscoveredHosts({
    orcaHosts: hostRes?.hosts ?? [],
    orcaEnvs: envRes?.environments ?? [],
    sshConfigHosts,
    savedBindings
  })
}

export function buildStoredBindingFromInput(input: SaveHostInput, hasSecret: boolean): StoredHostBinding {
  const id =
    input.id ||
    (input.orcaEnvironmentId
      ? `orca-env:${input.orcaEnvironmentId}`
      : `manual:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`)

  return {
    id,
    name: input.name.trim() || input.hostname.trim(),
    hostname: input.hostname.trim(),
    port: input.port && input.port > 0 ? input.port : 22,
    username: input.username.trim(),
    authMethod: input.authMethod,
    sshAlias: input.sshAlias?.trim() || undefined,
    identityFile: input.identityFile?.trim() || undefined,
    orcaEnvironmentId: input.orcaEnvironmentId,
    defaultRemotePath: input.defaultRemotePath?.trim() || undefined,
    hasSecret
  }
}
