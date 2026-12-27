import './helpers/isolated-home.ts'
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, rmdir, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, mock } from 'node:test'
import { assert, test } from 'orca/testing'
import type { HostProfile } from '../src/shared/types.ts'
import type { HandoffInfo, HandoffJobState, HandoffStartInput } from '../src/terminal-agent-protocol.ts'
import { deactivateTerminalAgent, HANDOFF_DIR_PREFIX, registerTerminalAgent, type TerminalAgentDeps } from '../src/worker/terminal-agent.ts'
import type { RemoteTransport } from '../src/worker/transport-types.ts'

// The handlers with stand-ins for Orca, its command line and the SFTP connections, so a test decides
// when a connection opens and how fast it reads. No agent and no terminal is started.
const scratch = await realpath(await mkdtemp(join(tmpdir(), 'sftp-commander-agent-handoff-')))
after(() => rm(scratch, { recursive: true, force: true }))

const PAIRED_ID = 'repo-1::/work'
const profile = (id: string, extra: Partial<HostProfile> = {}): HostProfile => ({
  id,
  name: id,
  kind: id.startsWith('orca-env:') ? 'orca-env' : 'orca-ssh',
  sourceLabel: '',
  authMethod: 'openssh',
  ...extra
})
const HOSTS = [
  profile('orca-ssh:t-1', { orcaSshTargetId: 't-1' }),
  profile('orca-env:e-1', { orcaSshTargetId: 't-1', orcaEnvironmentId: 'e-1', name: 'staging' }),
  profile('orca-ssh:t-2', { orcaSshTargetId: 't-2' }),
  profile('orca-env:e-2', { orcaEnvironmentId: 'e-2' }),
  profile('orca-env:e-3', { orcaEnvironmentId: 'e-3' })
]

/** A stand-in `orca` that knows the workspace at `path` on the server e-1 and records what it is asked to start. */
async function fakeOrca(path: string, launchFails = false, launchAnswers = true): Promise<() => Promise<string[][]>> {
  const dir = await mkdtemp(join(scratch, 'orca-'))
  const log = join(dir, 'log')
  const cli = join(dir, 'orca')
  await writeFile(
    cli,
    `#!${process.execPath}
const args = process.argv.slice(2), key = args.slice(0, 2).join(' ')
if (key === 'agent launch') require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n')
if (key === 'agent launch' && !${launchAnswers}) process.exit(1)
const result = { 'worktree show': args.includes('e-1') && { worktree: { id: ${JSON.stringify(PAIRED_ID)}, path: ${JSON.stringify(path)}, displayName: 'Work' } },
  'agent launch': !${launchFails} && { outcome: { handle: 'term-1' } } }[key]
console.log(JSON.stringify(result ? { ok: true, result } : { ok: false, error: { message: 'refused' } }))
`
  )
  await chmod(cli, 0o755)
  process.env.ORCA_CLI_COMMAND = cli
  return async () =>
    (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[])
}

/** An SFTP connection to a server whose home folder is `home`, on the real file system. */
function sftp(home: string, overrides: Partial<RemoteTransport> = {}): RemoteTransport {
  const handles: FileHandle[] = []
  const at = (handle: Buffer) => handles[handle.readUInt8(0)]
  return {
    isAlive: true,
    realpath: (p: string) => realpath(p === '.' ? home : p),
    stat: async (p: string) => {
      const st = await stat(p)
      return { size: st.size, mtimeMs: st.mtimeMs, mode: st.mode, isDirectory: st.isDirectory(), isSymlink: false }
    },
    lstat: async (p: string) => {
      const st = await lstat(p).catch(() => null)
      return st && { size: st.size, mtimeMs: st.mtimeMs, mode: st.mode, isDirectory: st.isDirectory(), isSymlink: st.isSymbolicLink() }
    },
    listDir: async (p: string) => ({
      path: p,
      entries: await Promise.all(
        (await readdir(p)).map(async (name) => {
          const st = await lstat(join(p, name))
          return { name, isDirectory: st.isDirectory(), isSymlink: st.isSymbolicLink(), mtimeMs: st.mtimeMs }
        })
      )
    }),
    mkdirRecursive: async (p: string) => void (await mkdir(p, { recursive: true })),
    mkdir: async (parent: string, name: string) => {
      await mkdir(join(parent, name), 0o755)
      return join(parent, name)
    },
    chmod: (p: string, mode: string) => chmod(p, Number.parseInt(mode, 8)),
    openHandle: async (p: string, flags: number) => Buffer.from([handles.push(await open(p, flags & 0x20 ? 'wx' : 'r', 0o644)) - 1]),
    readChunk: async (h: Buffer, b: Buffer, offset: number, length: number, position: number) =>
      (await at(h).read(b, offset, length, position)).bytesRead,
    writeChunk: async (h: Buffer, b: Buffer, offset: number, length: number, position: number) =>
      void (await at(h).write(b, offset, length, position)),
    closeHandle: (h: Buffer) => at(h).close(),
    unlink,
    rmdir,
    ...overrides
  } as unknown as RemoteTransport
}

interface Setup {
  workspaces?: Array<{ id: string; path: string; hostId: string }>
  truncated?: boolean
  focused?: string
  connect?: (hostId: string) => Promise<RemoteTransport>
}

function register({ workspaces = [], truncated = false, focused = 'ws-1', connect }: Setup) {
  const handlers = new Map<string, (input: unknown) => unknown>()
  const calls: Array<{ method: string; input: Record<string, string> }> = []
  const results: Record<string, unknown> = {
    'workspace.readContext': { workspaceId: focused, displayName: 'Work', branch: 'main' },
    'workspace.list': { workspaces: workspaces.map((w) => ({ name: w.id, branch: null, ...w })), truncated },
    'agents.list': { agents: [] },
    'agent.launch': { terminalId: 'term-local' },
    'terminal.create': { terminalId: 'term-local' }
  }
  const deps = {
    orca: {
      host: {
        has: () => true,
        call: async (method: string, input: Record<string, string>) => {
          calls.push({ method, input })
          return results[method]
        }
      },
      storage: { get: async () => null, set: async () => undefined }
    },
    handle: (name: string, fn: (input: unknown) => unknown) => void handlers.set(name, fn),
    getHosts: async () => HOSTS,
    getHostProfile: async (id: string) => HOSTS.find((h) => h.id === id),
    liveTransport: () => null,
    terminalSshRoute: async () => ({ target: 'unused', extraArgs: [] }),
    resolveTransport: connect ?? (async () => Promise.reject(new Error('not connected')))
  }
  registerTerminalAgent(deps as unknown as TerminalAgentDeps)
  const request = async <T>(name: string, input: unknown): Promise<T> => (await handlers.get(name)?.(input)) as T
  const start = async (input: Partial<HandoffStartInput>) =>
    (await request<{ jobId: string }>('agent.handoffStart', { side: 'local', agent: 'claude', workspaceId: 'ws-1', prompt: 'Look', ...input })).jobId
  const state = (jobId: string) => request<HandoffJobState>('agent.handoffStatus', { jobId })
  const until = async (jobId: string, done: (s: HandoffJobState) => boolean): Promise<HandoffJobState> => {
    for (let i = 0; i < 500; i++) {
      const s = await state(jobId)
      if (done(s)) return s
      await new Promise((r) => setTimeout(r, 10))
    }
    throw new Error('the job did not get there')
  }
  const run = async (input: Partial<HandoffStartInput>) => until(await start(input), (s) => s.status !== 'running')
  const launches = () => calls.filter((c) => c.method === 'agent.launch' || c.method === 'terminal.create')
  return { request, start, until, run, launches }
}

const tempCopies = async () => (await readdir(tmpdir())).filter((n) => n.startsWith(HANDOFF_DIR_PREFIX)).sort()

test('a local copy that is cancelled after its first bytes starts no agent and leaves nothing', async () => {
  const file = join(scratch, 'big.log')
  await writeFile(file, Buffer.alloc(1024 * 1024, 'z'))
  const before = await tempCopies()
  let release: () => void = () => undefined
  const held = new Promise<void>((r) => (release = r))
  const remote = sftp(scratch)
  const read = remote.readChunk.bind(remote)
  // The first piece arrives, the second only after the cancel.
  remote.readChunk = async (h, b, offset, length, position) => {
    if (position > 0) await held
    return read(h, b, offset, length, position)
  }
  const { request, start, until, launches } = register({ connect: async () => remote })
  try {
    const jobId = await start({ side: 'remote', hostId: 'orca-ssh:t-2', path: file, content: 'copy' })
    await until(jobId, (s) => s.bytesDone > 0)
    assert.equal((await tempCopies()).length, before.length + 1, 'the copy has begun')
    assert.deepEqual(await request('agent.handoffCancel', { jobId }), { found: true })
    release()
    assert.equal((await until(jobId, (s) => s.status !== 'running')).status, 'cancelled')
    assert.deepEqual(launches(), [])
    assert.deepEqual(await tempCopies(), before)
  } finally {
    await deactivateTerminalAgent()
  }
})

test('a slow connection does not run into the panel\'s request limit: the dialog asks again, or gives up', async () => {
  const file = join(scratch, 'slow.log')
  await writeFile(file, 'x\n')
  let connected: (t: RemoteTransport) => void = () => undefined
  let connects = 0
  const { request } = register({
    connect: () => {
      connects++
      return new Promise((r) => (connected = r))
    }
  })
  type Answer = { jobId: string; info: HandoffInfo | null }
  const input = { side: 'remote', hostId: 'orca-ssh:t-2', path: file }
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
  }
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const first = request<Answer>('agent.handoffInfo', input)
    await settle()
    mock.timers.tick(25_000)
    await settle()
    const answer = await Promise.race([first, null])
    assert.ok(answer, 'answered within 25 s')
    const { jobId, info } = answer
    assert.equal(info, null, 'still connecting')
    const second = request<Answer>('agent.handoffInfo', { ...input, jobId })
    connected(sftp(scratch))
    assert.equal((await second).info?.size, 2)
    assert.equal(connects, 1, 'one connection for both requests')

    const abandoned = request<Answer>('agent.handoffInfo', input)
    await settle()
    mock.timers.tick(25_000)
    const again = await abandoned
    assert.deepEqual(await request('agent.handoffCancel', { jobId: again.jobId }), { found: true })
    await assert.rejects(request('agent.handoffInfo', { ...input, jobId: again.jobId }), /no longer known/)
  } finally {
    mock.timers.reset()
    await deactivateTerminalAgent()
  }
})

test('last lines for an agent on a paired server travel in a private file there, never in the orca command line (#45)', async () => {
  const home = await mkdtemp(join(scratch, 'home-'))
  const work = join(home, 'work')
  await mkdir(work)
  const launched = await fakeOrca(work)
  const file = join(scratch, 'secret.log')
  await writeFile(file, 'old\nSECRET=1\n')
  const base = join(home, '.cache', 'sftp-commander')
  // Left behind by an earlier run, and one that another client may still need.
  const [stale, recent] = ['a', 'b'].map((c) => join(base, `handoff-${c.repeat(32)}`))
  for (const dir of [stale, recent]) {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'excerpt.txt'), 'x')
  }
  await utimes(stale, new Date(0), new Date(0))
  const asked: string[] = []
  // What anybody else could see while the content is written.
  let modesAtWrite: number[] = []
  const remote = sftp(home)
  const write = remote.writeChunk.bind(remote)
  remote.writeChunk = async (...args) => {
    const dir = (await readdir(base)).find((n) => n !== `handoff-${'b'.repeat(32)}`) ?? ''
    modesAtWrite = [(await stat(join(base, dir))).mode & 0o777, (await stat(join(base, dir, 'excerpt.txt'))).mode & 0o777]
    return write(...args)
  }
  const { run } = register({
    connect: async (id) => {
      asked.push(id)
      return remote
    }
  })
  let excerpt = ''
  try {
    const state = await run({ path: file, workspaceId: PAIRED_ID, content: 'tail' })
    assert.equal(state.status, 'done', state.message)
    assert.deepEqual(asked, ['orca-env:e-1'])
    const [args] = await launched()
    assert.ok(!args.join('\n').includes('SECRET'), args.join('\n'))
    excerpt = /are in "([^"]+)"/.exec(args.join('\n'))?.[1] ?? ''
    assert.match(excerpt, new RegExp(`^${base}/handoff-[0-9a-f]{32}/`))
    assert.equal(await readFile(excerpt, 'utf8'), 'old\nSECRET=1\n')
    assert.deepEqual(modesAtWrite, [0o700, 0o600])
    await assert.rejects(stat(stale), /ENOENT/)
    await stat(recent)
  } finally {
    await deactivateTerminalAgent()
  }
  // Removed when the plugin stops.
  await assert.rejects(stat(join(excerpt, '..')), /ENOENT/)
})

test('without a safe place on the paired server the last lines are not handed over at all (#45)', async () => {
  const home = await mkdtemp(join(scratch, 'home-'))
  const work = join(home, 'work')
  await mkdir(work)
  const file = join(scratch, 'secret2.log')
  await writeFile(file, 'SECRET=2\n')
  const cases: Array<{ why: string; workspace?: string; connect?: Setup['connect'] }> = [
    { why: 'no connection' },
    { why: 'another machine: the workspace is not there', workspace: join(home, 'elsewhere'), connect: async () => sftp(home) },
    { why: 'the workspace is the home folder', workspace: home, connect: async () => sftp(home) },
    { why: 'the server ignores the mode', connect: async () => sftp(home, { chmod: async () => undefined }) },
    { why: 'the write fails', connect: async () => sftp(home, { writeChunk: async () => Promise.reject(new Error('disk full')) }) }
  ]
  for (const { why, workspace = work, connect } of cases) {
    const launched = await fakeOrca(workspace)
    const { run } = register({ connect })
    const state = await run({ path: file, workspaceId: PAIRED_ID, content: 'tail' })
    assert.equal(state.status, 'error', why)
    assert.match(state.message ?? '', /private file on staging/, why)
    assert.deepEqual(await launched(), [], why)
    assert.deepEqual(await readdir(join(home, '.cache', 'sftp-commander')).catch(() => []), [], why)
    await deactivateTerminalAgent()
  }
  // An agent that does not start leaves no excerpt either.
  const launched = await fakeOrca(work, true)
  const { run } = register({ connect: async () => sftp(home) })
  assert.equal((await run({ path: file, workspaceId: PAIRED_ID, content: 'tail' })).status, 'error')
  assert.equal((await launched()).length, 1)
  assert.deepEqual(await readdir(join(home, '.cache', 'sftp-commander')), [])
  // Without Orca's answer the agent may be starting: it finds the excerpt its task names.
  const asked = await fakeOrca(work, false, false)
  assert.equal((await run({ path: file, workspaceId: PAIRED_ID, content: 'tail' })).status, 'error')
  const [dir] = await readdir(join(home, '.cache', 'sftp-commander'))
  assert.ok(dir && (await asked())[0].join('\n').includes(dir))
  await deactivateTerminalAgent()
})

test('a local copy is refused when it would lie in a workspace, also through a symbolic link, or when that is not known', async () => {
  const file = join(scratch, 'copy.log')
  await writeFile(file, 'x\n')
  const workspace = await mkdtemp(join(scratch, 'ws-'))
  await mkdir(join(workspace, '..tmp'))
  const link = join(scratch, 'tmp-link')
  await symlink(join(workspace, '..tmp'), link)
  const workspaces = [{ id: 'ws-1', path: workspace, hostId: 'local' }]
  const saved = process.env.TMPDIR
  try {
    const refused = async (setup: Setup, message: RegExp) => {
      const { run, launches } = register(setup)
      const state = await run({ path: file, content: 'copy' })
      assert.equal(state.status, 'error')
      assert.match(state.message ?? '', message)
      assert.deepEqual(launches(), [])
      await deactivateTerminalAgent()
    }
    await refused({ workspaces, truncated: true }, /did not list all workspaces/)
    for (const dir of [join(workspace, '..tmp'), link]) {
      process.env.TMPDIR = dir
      await refused({ workspaces }, /inside a workspace/)
      assert.deepEqual(await readdir(dir), [])
    }
  } finally {
    if (saved === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = saved
  }
})

test('the two profiles of one server count as one host for terminals and last lines', async () => {
  const launched = await fakeOrca('/work')
  try {
    const focusedOn = (hostId: string) => register({ workspaces: [{ id: 'ws-1', path: '/srv', hostId }] })
    for (const [workspaceHost, shown] of [
      ['ssh:t-1', 'orca-env:e-1'],
      ['runtime:e-1', 'orca-ssh:t-1']
    ]) {
      const { request, launches } = focusedOn(workspaceHost)
      await request('terminal.openHere', { side: 'remote', hostId: shown, path: '/srv/app', isDirectory: true })
      assert.match(launches()[0].input.command, /^cd '\/srv\/app' &&/, `${shown} in a workspace on ${workspaceHost}`)
    }
    // Two servers without a link are two hosts.
    for (const [workspaceHost, shown] of [
      ['ssh:t-1', 'orca-ssh:t-2'],
      ['runtime:e-2', 'orca-env:e-3']
    ]) {
      const { request } = focusedOn(workspaceHost)
      await assert.rejects(request('terminal.openHere', { side: 'remote', hostId: shown, path: '/srv', isDirectory: true }), /another host/)
    }
    // The agent on the server reads the file itself; nothing connects to it from here.
    const { run } = register({})
    const state = await run({ side: 'remote', hostId: 'orca-ssh:t-1', path: '/srv/a.log', workspaceId: PAIRED_ID, content: 'tail' })
    assert.equal(state.status, 'done', state.message)
    assert.match((await launched())[0].join('\n'), /Read the last lines[\s\S]*"\/srv\/a\.log"/)
  } finally {
    await deactivateTerminalAgent()
  }
})
