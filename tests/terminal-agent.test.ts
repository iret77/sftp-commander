import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { after } from 'node:test'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import '../src/protocol.ts'
import '../src/terminal-agent-protocol.ts'
import type { HandoffJobState } from '../src/terminal-agent-protocol.ts'
import { composeTailPrompt, HANDOFF_DIR_PREFIX, readTailLines, TAIL_READ_CAP } from '../src/worker/terminal-agent.ts'
import * as workerMod from '../dist/worker.mjs'
import { type FakeSsh, installFakeSsh } from './fake-ssh.ts'

// A fake `ssh` first on PATH and HOME in a temp dir: the real ssh, ~/.ssh and real hosts are never
// used. No real terminal or agent is started: terminal.create and agent.launch go to mockHost.
const fake: FakeSsh = await installFakeSsh()
const scratch = await mkdtemp(join(tmpdir(), 'sftp-commander-terminal-agent-'))
const home = join(scratch, 'home')
await mkdir(home)
const savedEnv = { HOME: process.env.HOME, PATH: process.env.PATH, FAKE_SSH_DIR: process.env.FAKE_SSH_DIR }
process.env.HOME = home
delete process.env.SSH_AUTH_SOCK
delete process.env.ORCA_CLI_COMMAND
Object.assign(process.env, fake.env)
after(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  await fake.cleanup()
  await rm(scratch, { recursive: true, force: true })
})

/** A folder name that runs commands if any shell on the way evaluates it unquoted. */
const HOSTILE = `it's "x" $(touch PWNED1) \`touch PWNED2\`; touch PWNED3 & y\\z`

const FOCUSED = {
  workspaceId: 'ws-1',
  branch: 'main',
  displayName: 'Umzug',
  terminals: []
}

function workspaceRow(id: string, path: string, hostId: string | null = 'local') {
  return { id, kind: 'worktree', name: id === 'ws-1' ? 'Umzug' : id, path, branch: 'main', hostId }
}

function mount(results: Record<string, unknown> = {}) {
  return mountWorker(workerMod, {
    host: mockHost({
      results: {
        'statusBar.update': { ok: true },
        'notifications.show': { delivered: true },
        'workspace.readContext': FOCUSED,
        'workspace.list': { workspaces: [workspaceRow('ws-1', join(scratch, 'workspace'))], truncated: false },
        'terminal.create': { terminalId: 'term-1' },
        'agents.list': { agents: [] },
        'agent.launch': { terminalId: 'agent-term-1' },
        ...results
      }
    })
  })
}

function run(file: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd: options.cwd, env: options.env ?? process.env }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${err.message}\n${stderr}`))
      else resolve(stdout)
    })
  })
}

async function assertNothingInjected(dir: string): Promise<void> {
  for (const name of await readdir(dir)) assert.ok(!name.startsWith('PWNED'), `command injection created ${name}`)
}

/**
 * Runs the terminal command of a remote pane as the terminal's shell would, with a recording
 * `ssh` on PATH, then runs ssh's remote command as sshd would (`$SHELL -c`), with a login shell
 * that prints its folder. Returns ssh's argv and that folder.
 */
async function runRemoteCommand(command: string): Promise<{ argv: string[]; cwd: string }> {
  const dir = await mkdtemp(join(scratch, 'run-'))
  const bin = join(dir, 'bin')
  await mkdir(bin)
  const rec = join(dir, 'argv')
  await writeFile(join(bin, 'ssh'), `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a"; done > "$REC"\n`)
  await chmod(join(bin, 'ssh'), 0o755)
  const loginShell = join(bin, 'login-shell')
  await writeFile(loginShell, '#!/bin/sh\npwd\n')
  await chmod(loginShell, 0o755)
  await run('/bin/sh', ['-c', command], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, REC: rec } })
  const argv = (await readFile(rec, 'utf8')).split('\0').slice(0, -1)
  const remote = argv[argv.length - 1]
  const cwd = (await run('/bin/sh', ['-c', remote], { cwd: dir, env: { ...process.env, SHELL: loginShell } })).trim()
  await assertNothingInjected(dir)
  return { argv: ['ssh', ...argv], cwd }
}

function interactive(argv: string[]): void {
  assert.ok(!argv.includes('-T'), 'no -T: the session needs a terminal')
  assert.ok(!argv.some((a) => /^BatchMode=/i.test(a)), 'no BatchMode: ssh may ask for a password or host key')
  assert.ok(argv.includes('-t'), '-t requests a terminal')
}

async function waitJob(worker: Awaited<ReturnType<typeof mount>>, jobId: string): Promise<HandoffJobState> {
  for (let i = 0; i < 200; i++) {
    const state = await worker.request('agent.handoffStatus', { jobId })
    if (state.status !== 'running') return state
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('handoff job did not end')
}

// ---------------------------------------------------------------- Open terminal here

test('local pane: the terminal opens in the folder (a file: its folder) and hostile names run nothing', async () => {
  const dir = join(scratch, HOSTILE)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'app.log'), 'x\n')
  const worker = await mount()
  try {
    for (const [path, isDirectory] of [
      [join(dir, 'app.log'), false],
      [dir, true]
    ] as const) {
      const res = await worker.request('terminal.openHere', { side: 'local', path, isDirectory })
      assert.equal(res.terminalId, 'term-1')
      assert.equal(res.workspaceName, 'Umzug')
      const call = worker.host.callsOf('terminal.create').at(-1) as { workspaceId: string; command: string }
      assert.equal(call.workspaceId, 'ws-1', 'opens in the focused workspace')
      const cwd = (await run('/bin/sh', ['-c', `${call.command} && pwd`], { cwd: scratch })).trim()
      assert.equal(cwd, dir)
      await assertNothingInjected(scratch)
    }
    // A newline would end the command typed into the terminal: refused, nothing is opened.
    await assert.rejects(
      () => worker.request('terminal.openHere', { side: 'local', path: join(scratch, 'a\nb'), isDirectory: true }),
      /control characters/
    )
    assert.equal(worker.host.callsOf('terminal.create').length, 2)
    assert.deepEqual(worker.refusals, [], 'every host call is covered by a declared capability')
  } finally {
    await worker.deactivate()
  }
})

test('no focused workspace: a clear notice and no terminal', async () => {
  const worker = await mount({ 'workspace.readContext': null })
  try {
    await assert.rejects(
      () => worker.request('terminal.openHere', { side: 'local', path: scratch, isDirectory: true }),
      /No workspace is focused in Orca/
    )
    assert.equal(worker.host.callsOf('terminal.create').length, 0)
    const info = await worker.request('agent.handoffInfo', { side: 'local', path: await tempFile('none.txt', 'a\n') })
    assert.equal(info.focusedWorkspaceId, null)
  } finally {
    await worker.deactivate()
  }
})

test('a workspace on another host gets no terminal with this computer\'s folder or SSH settings', async () => {
  const worker = await mount({
    'workspace.list': { workspaces: [workspaceRow('ws-1', '/srv/ws', 'ssh:dev')], truncated: false }
  })
  try {
    await assert.rejects(
      () => worker.request('terminal.openHere', { side: 'local', path: scratch, isDirectory: true }),
      /runs on another host/
    )
    assert.equal(worker.host.callsOf('terminal.create').length, 0)
  } finally {
    await worker.deactivate()
  }
})

test('remote pane, OpenSSH alias: ssh -t through the alias into the folder, hostile names run nothing', async () => {
  const folder = join(scratch, `remote ${HOSTILE}`)
  await mkdir(folder, { recursive: true })
  await fake.setConfig('alias-box', ['user deploy', 'hostname 10.9.8.7', 'port 22', 'stricthostkeychecking ask'])
  const worker = await mount()
  try {
    const saved = await worker.request('hosts.save', {
      name: 'Alias box',
      hostname: 'alias-box',
      username: 'deploy',
      authMethod: 'openssh',
      sshAlias: 'alias-box'
    })
    await worker.request('terminal.openHere', {
      side: 'remote',
      hostId: saved.host.id,
      path: `${folder}/error.log`,
      isDirectory: false
    })
    const call = worker.host.callsOf('terminal.create').at(-1) as { command: string; title: string }
    const { argv, cwd } = await runRemoteCommand(call.command)
    interactive(argv)
    assert.equal(argv.at(-2), 'alias-box', 'the target is the alias, so ~/.ssh/config applies')
    assert.equal(cwd, folder)
    assert.ok(call.title.startsWith('Alias box: '))
  } finally {
    await worker.deactivate()
    await fake.clearConfig('alias-box')
  }
})

test('remote pane, Orca VPN address: through the alias with HostName set to the live VPN IP (#7)', async () => {
  const orcaDir = await mkdtemp(join(scratch, 'fake-orca-'))
  const orcaCli = join(orcaDir, 'orca')
  await writeFile(
    join(orcaDir, 'hosts.json'),
    JSON.stringify({ ok: true, result: { hosts: [{ kind: 'environment', name: 'vpn-box', id: 'env-1', connected: true }] } })
  )
  await writeFile(
    join(orcaDir, 'envs.json'),
    JSON.stringify({
      ok: true,
      result: { environments: [{ id: 'env-1', name: 'vpn-box', endpoints: [{ id: 'w', kind: 'websocket', endpoint: 'ws://100.64.1.2:6768' }] }] }
    })
  )
  await writeFile(
    orcaCli,
    `#!/bin/sh\ncase "$1 $2" in\n  "host list") cat "${orcaDir}/hosts.json" ;;\n  "environment list") cat "${orcaDir}/envs.json" ;;\n  *) exit 1 ;;\nesac\n`
  )
  await chmod(orcaCli, 0o755)
  await mkdir(join(home, '.ssh'), { recursive: true, mode: 0o700 })
  await writeFile(join(home, '.ssh', 'config'), 'Host vpn-box\n  HostName vpn-box.example.ts.net\n')
  await fake.setConfig('vpn-box', ['user bob', 'hostname vpn-box.example.ts.net', 'port 22', 'stricthostkeychecking true'])
  process.env.ORCA_CLI_COMMAND = orcaCli
  const folder = join(scratch, 'vpn folder')
  await mkdir(folder, { recursive: true })
  const worker = await mount()
  try {
    await worker.request('terminal.openHere', { side: 'remote', hostId: 'orca-env:env-1', path: folder, isDirectory: true })
    const call = worker.host.callsOf('terminal.create').at(-1) as { command: string }
    const { argv, cwd } = await runRemoteCommand(call.command)
    interactive(argv)
    assert.equal(argv.at(-2), 'vpn-box', 'reached through the alias, so its host key settings apply')
    assert.ok(argv.includes('HostName=100.64.1.2'), `the live VPN IP comes first: ${argv.join(' ')}`)
    assert.ok(argv.includes('ProxyJump=none'))
    assert.ok(argv.includes('StrictHostKeyChecking=yes'), 'the alias\'s strict checking is kept')
    assert.equal(cwd, folder)
  } finally {
    await worker.deactivate()
    delete process.env.ORCA_CLI_COMMAND
    await rm(join(home, '.ssh'), { recursive: true, force: true })
    await fake.clearConfig('vpn-box')
  }
})

test('remote pane, ssh2-only (password) host: plain ssh to the same target, which asks for the password', async () => {
  const folder = join(scratch, `pw ${HOSTILE}`)
  await mkdir(folder, { recursive: true })
  const worker = await mount()
  try {
    const saved = await worker.request('hosts.save', {
      name: 'Password box',
      hostname: '192.0.2.7',
      port: 2222,
      username: 'alice',
      authMethod: 'password',
      password: 'not-used'
    })
    await worker.request('terminal.openHere', { side: 'remote', hostId: saved.host.id, path: folder, isDirectory: true })
    const call = worker.host.callsOf('terminal.create').at(-1) as { command: string }
    assert.ok(!call.command.includes('not-used'), 'the password never reaches the terminal')
    const { argv, cwd } = await runRemoteCommand(call.command)
    interactive(argv)
    assert.equal(argv.at(-2), 'alice@192.0.2.7')
    assert.equal(argv[argv.indexOf('-p') + 1], '2222')
    assert.equal(cwd, folder)
  } finally {
    await worker.deactivate()
  }
})

// ---------------------------------------------------------------- Hand to an agent

async function tempFile(name: string, content: string | Buffer): Promise<string> {
  const dir = await mkdtemp(join(scratch, 'src-'))
  const path = join(dir, name)
  await writeFile(path, content)
  return path
}

test('tail reading never reads more than the last 200 KB of a file', async () => {
  const size = 5_000_000
  const reads: { position: number; length: number }[] = []
  const reader = {
    size,
    async read(buffer: Buffer, length: number, position: number) {
      reads.push({ position, length })
      const n = Math.min(length, size - position)
      for (let i = 0; i < n; i++) buffer[i] = (position + i) % 100 === 99 ? 10 : 97
      return n
    },
    close: async () => undefined
  }
  const lines = await readTailLines(reader)
  const total = reads.reduce((s, r) => s + r.length, 0)
  assert.ok(total <= TAIL_READ_CAP, `read ${total} bytes`)
  assert.ok(reads.every((r) => r.position >= size - TAIL_READ_CAP), 'nothing before the last 200 KB')
  assert.ok(lines.length > 1000 && lines.every((l) => l === 'a'.repeat(99)))
})

test('the prompt holds the task and as many last lines as fit in Orca\'s 4096 characters', () => {
  const lines = Array.from({ length: 3000 }, (_, i) => `line ${String(i + 1).padStart(5, '0')} some log text`)
  const prompt = composeTailPrompt('Find the cause.', lines, '/var/log/app.log', 'dev')
  assert.ok(prompt.length <= 4096, `${prompt.length} characters`)
  assert.ok(prompt.startsWith('Find the cause.\n\n'))
  assert.ok(prompt.includes('line 03000 some log text\n```'), 'ends with the last line')
  assert.ok(!prompt.includes('line 00001 '), 'old lines that do not fit are left out')
  const shown = lines.filter((l) => prompt.includes(l))
  assert.deepEqual(shown, lines.slice(lines.length - shown.length), 'the newest lines, without gaps')
  assert.ok(prompt.includes(`(${shown.length})`), 'the header names how many lines follow')
  assert.ok(shown.length > 50)
  // One line longer than the limit: its end is given.
  const long = composeTailPrompt('Task', ['x'.repeat(10_000) + 'END'], '/f', 'h')
  assert.ok(long.length <= 4096 && long.includes('END'))
  assert.throws(() => composeTailPrompt('t'.repeat(5000), lines, '/f', 'h'), /4096/)
})

test('agent handoff, last lines: agent.launch in the chosen workspace with the task and the file\'s end', async () => {
  const lines = Array.from({ length: 20_000 }, (_, i) => `GET /api/${i} 502`)
  const path = await tempFile('error.log', `${lines.join('\n')}\n`)
  const worker = await mount()
  try {
    const info = await worker.request('agent.handoffInfo', { side: 'local', path })
    assert.equal(info.focusedWorkspaceId, 'ws-1')
    assert.equal(info.defaultAgent, 'claude')
    assert.equal(info.promptLimit, 4096)
    assert.ok(info.agents.some((a) => a.id === 'codex'))
    const { jobId } = await worker.request('agent.handoffStart', {
      side: 'local',
      path,
      agent: 'codex',
      workspaceId: 'ws-1',
      prompt: 'Find the cause of the 502 errors.',
      content: 'tail'
    })
    const state = await waitJob(worker, jobId)
    assert.equal(state.status, 'done', state.message)
    assert.equal(state.terminalId, 'agent-term-1')
    const launch = worker.host.callsOf('agent.launch')[0] as { workspaceId: string; agent: string; prompt: string }
    assert.equal(launch.workspaceId, 'ws-1')
    assert.equal(launch.agent, 'codex')
    assert.ok(launch.prompt.startsWith('Find the cause of the 502 errors.'))
    assert.ok(launch.prompt.includes(`${lines.at(-1)}\n\`\`\``))
    assert.ok(!launch.prompt.includes('GET /api/0 502'))
    assert.ok(launch.prompt.length <= 4096)
    // The agent used is the default next time.
    assert.equal(worker.host.data().storage['sftp.lastAgent.v1'], 'codex')
    const again = await worker.request('agent.handoffInfo', { side: 'local', path })
    assert.equal(again.defaultAgent, 'codex')
    assert.equal(again.defaultReason, 'last')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('agent handoff: an agent running in the focused workspace is the default', async () => {
  const path = await tempFile('a.txt', 'a\n')
  const worker = await mount({
    'agents.list': {
      agents: [{ terminalId: 't', title: null, agent: 'gemini', state: 'working', stateStartedAt: 1 }]
    }
  })
  try {
    const info = await worker.request('agent.handoffInfo', { side: 'local', path })
    assert.equal(info.defaultAgent, 'gemini')
    assert.equal(info.defaultReason, 'running')
  } finally {
    await worker.deactivate()
  }
})

test('agent handoff, host and path only: the prompt names them and nothing of the file', async () => {
  const path = await tempFile('secret.env', 'TOKEN=abc\n')
  const worker = await mount()
  try {
    const { jobId } = await worker.request('agent.handoffStart', {
      side: 'local',
      path,
      agent: 'claude',
      workspaceId: 'ws-1',
      prompt: 'Check this file.',
      content: 'path'
    })
    assert.equal((await waitJob(worker, jobId)).status, 'done')
    const launch = worker.host.callsOf('agent.launch')[0] as { prompt: string }
    assert.equal(launch.prompt, `Check this file.\n\nFile: ${path} on this computer.`)
  } finally {
    await worker.deactivate()
  }
})

test('agent handoff, local copy: a private folder outside every workspace, removed when the plugin stops', async () => {
  const content = Buffer.alloc(3 * 1024 * 1024 + 17, 'q')
  const path = await tempFile('big.log', content)
  const workspacePath = join(path, '..')
  const worker = await mount({
    'workspace.list': { workspaces: [workspaceRow('ws-1', workspacePath)], truncated: false }
  })
  let copyPath = ''
  try {
    const { jobId } = await worker.request('agent.handoffStart', {
      side: 'local',
      path,
      agent: 'claude',
      workspaceId: 'ws-1',
      prompt: 'Analyse it.',
      content: 'copy'
    })
    const state = await waitJob(worker, jobId)
    assert.equal(state.status, 'done', state.message)
    copyPath = state.copyPath ?? ''
    assert.ok(copyPath, 'the copy path is reported')
    const rel = relative(tmpdir(), copyPath)
    assert.ok(!rel.startsWith('..') && rel.split('/')[0].startsWith(HANDOFF_DIR_PREFIX), `in the temp folder: ${copyPath}`)
    assert.ok(relative(workspacePath, copyPath).startsWith('..'), 'outside the workspace')
    assert.equal((await stat(join(copyPath, '..'))).mode & 0o777, 0o700, 'private folder')
    assert.equal((await stat(copyPath)).mode & 0o777, 0o600)
    assert.ok((await readFile(copyPath)).equals(content), 'the whole file')
    const launch = worker.host.callsOf('agent.launch')[0] as { prompt: string }
    assert.ok(launch.prompt.startsWith('Analyse it.\n\n'))
    assert.ok(launch.prompt.includes(copyPath), 'the prompt names the copy')
  } finally {
    await worker.deactivate()
  }
  // Removed when the plugin stops.
  await assert.rejects(() => stat(join(copyPath, '..')), /ENOENT/)
})

test('agent handoff, cancelled: no agent starts and the partial copy is removed', async () => {
  const path = await tempFile('big2.log', Buffer.alloc(8 * 1024 * 1024, 'z'))
  const before = new Set((await readdir(tmpdir())).filter((n) => n.startsWith(HANDOFF_DIR_PREFIX)))
  const worker = await mount()
  try {
    const { jobId } = await worker.request('agent.handoffStart', {
      side: 'local',
      path,
      agent: 'claude',
      workspaceId: 'ws-1',
      prompt: 'x',
      content: 'copy'
    })
    assert.deepEqual(await worker.request('agent.handoffCancel', { jobId }), { found: true })
    assert.equal((await waitJob(worker, jobId)).status, 'cancelled')
    assert.equal(worker.host.callsOf('agent.launch').length, 0)
    const left = (await readdir(tmpdir())).filter((n) => n.startsWith(HANDOFF_DIR_PREFIX) && !before.has(n))
    assert.deepEqual(left, [])
  } finally {
    await worker.deactivate()
  }
})

test('agent handoff: copies older than 24 hours are removed at start, newer ones stay', async () => {
  const old = await mkdtemp(join(tmpdir(), HANDOFF_DIR_PREFIX))
  const fresh = await mkdtemp(join(tmpdir(), HANDOFF_DIR_PREFIX))
  try {
    await writeFile(join(old, 'f.log'), 'x')
    const past = new Date(Date.now() - 25 * 60 * 60 * 1000)
    await utimes(old, past, past)
    const worker = await mount()
    try {
      for (let i = 0; i < 100; i++) {
        if (!(await stat(old).catch(() => null))) break
        await new Promise((r) => setTimeout(r, 20))
      }
      await assert.rejects(() => stat(old), /ENOENT/)
      assert.ok((await stat(fresh)).isDirectory())
    } finally {
      await worker.deactivate()
    }
  } finally {
    await rm(old, { recursive: true, force: true })
    await rm(fresh, { recursive: true, force: true })
  }
})
