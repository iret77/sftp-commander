import './helpers/isolated-home.ts'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import '../src/protocol.ts'
import * as workerMod from '../dist/worker.mjs'
import { runOrcaCliAction } from '../src/worker/host-discovery.ts'

// A workspace that only a paired Orca server lists: `workspace.list` does not have it, and Orca's
// plugin API refuses it. The stand-in `orca` knows the server and logs what it is asked to do.
const ID = 'repo-1::/srv/work'
const dir = await mkdtemp(join(tmpdir(), 'sftp-commander-paired-'))
const cli = join(dir, 'orca')
const log = join(dir, 'log')
const answers: Record<string, unknown> = {
  'host list': { hosts: [{ kind: 'environment', name: 'staging', id: 'env-1', connected: true }] },
  'environment list': {
    environments: [{ id: 'env-1', name: 'staging', endpoints: [{ id: 'w', kind: 'websocket', endpoint: 'ws://192.0.2.7:6768' }] }]
  },
  'worktree show': { worktree: { id: ID, path: '/srv/work', displayName: 'Work', branch: 'refs/heads/main' } },
  'terminal create': { terminal: { handle: 'term-9' } },
  'agent launch': { outcome: { kind: 'terminal', handle: 'term-10' } }
}
await writeFile(
  cli,
  `#!${process.execPath}
const args = process.argv.slice(2), key = args.slice(0, 2).join(' ')
if (/create|launch/.test(key)) require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n')
const result = ${JSON.stringify(answers)}[key]
console.log(JSON.stringify(result ? { ok: true, result } : { ok: false, error: { message: 'no such command' } }))
process.exit(result ? 0 : 1)
`
)
await chmod(cli, 0o755)
process.env.ORCA_CLI_COMMAND = cli
after(() => rm(dir, { recursive: true, force: true }))

const calls = async (): Promise<string[][]> =>
  (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[])
const option = (args: string[], name: string) =>
  args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1) ?? args[args.indexOf(name) + 1]

async function mount(listed: object[] = []) {
  await rm(log, { force: true })
  const worker = await mountWorker(workerMod, {
    host: mockHost({
      results: {
        'workspace.readContext': { workspaceId: ID, branch: 'main', displayName: 'Work', terminals: [] },
        'workspace.list': { workspaces: listed, truncated: false },
        'agents.list': { agents: [] },
        'statusBar.update': { ok: true },
        'notifications.show': { delivered: true },
        'terminal.create': { terminalId: 'wrong' },
        'agent.launch': { terminalId: 'wrong' }
      }
    })
  })
  await worker.request('app.bootstrap', { locale: 'en' })
  return worker
}

test('the focused workspace is found on its paired server', async () => {
  const worker = await mount()
  try {
    const { target } = await worker.request('workspace.follow.current')
    assert.equal(target?.kind, 'remote')
    assert.equal(target?.hostId, 'orca-env:env-1')
    assert.equal(target?.path, '/srv/work')
  } finally {
    await worker.deactivate()
  }
})

test('a local workspace in the same folder, for which Orca names no project, is not taken for the paired one', async () => {
  const worker = await mount([
    { id: 'identity:local-1', kind: 'worktree', name: 'Work', path: '/srv/work', branch: 'main', hostId: 'local' }
  ])
  try {
    assert.equal((await worker.request('workspace.follow.current')).target?.hostId, 'orca-env:env-1')
    const res = await worker.request('terminal.openHere', {
      side: 'remote', hostId: 'orca-env:env-1', path: '/srv/work', isDirectory: true
    })
    assert.equal(res.terminalId, 'term-9')
  } finally {
    await worker.deactivate()
  }
})

test('"Open terminal here" opens the terminal on the paired server, and none for a local folder', async () => {
  const worker = await mount()
  try {
    const res = await worker.request('terminal.openHere', {
      side: 'remote', hostId: 'orca-env:env-1', path: "/srv/it's", isDirectory: true
    })
    assert.equal(res.terminalId, 'term-9')
    const [args, ...more] = await calls()
    assert.equal(more.length, 0)
    assert.deepEqual(args.slice(0, 2), ['terminal', 'create'])
    assert.equal(option(args, '--environment'), 'env-1')
    assert.equal(option(args, '--worktree'), `id:${ID}`)
    assert.match(option(args, '--command'), /^cd '\/srv\/it.+ && exec "\$SHELL" -l$/)
    await assert.rejects(worker.request('terminal.openHere', { side: 'local', path: dir, isDirectory: true }), /another host/)
    assert.equal((await calls()).length, 1)
  } finally {
    await worker.deactivate()
  }
})

test('a handoff starts the agent on the paired server and refuses a local copy for it', async () => {
  const worker = await mount()
  const file = join(dir, 'app.log')
  await writeFile(file, 'boom\n')
  const handoff = async (content: 'path' | 'copy') => {
    const { jobId } = await worker.request('agent.handoffStart', {
      side: 'local', path: file, workspaceId: ID, agent: 'claude', prompt: '--look', content
    })
    for (;;) {
      const state = await worker.request('agent.handoffStatus', { jobId })
      if (state.status !== 'running') return state
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  try {
    const { info } = await worker.request('agent.handoffInfo', { side: 'local', path: file })
    assert.ok(info)
    assert.deepEqual(info.workspaces.map((w) => [w.id, w.local]), [[ID, false]])
    assert.equal(info.workspaces[0].host?.id, 'orca-env:env-1', 'agent links are offered for the server the agent runs on')
    const done = await handoff('path')
    assert.equal(done.status, 'done')
    assert.equal(done.terminalId, 'term-10')
    const [args] = await calls()
    assert.equal(option(args, '--agent'), 'claude')
    assert.match(option(args, '--prompt'), /^--look[\s\S]*app\.log/)
    assert.ok(args.some((a) => a.startsWith('--prompt=--look')), 'Orca must not read the prompt as an option')
    assert.equal((await handoff('copy')).status, 'error')
    assert.equal((await calls()).length, 1)
  } finally {
    await worker.deactivate()
  }
})

test('a file on the paired server itself is named to the agent there, its lines are not passed on', async () => {
  const worker = await mount()
  try {
    const { jobId } = await worker.request('agent.handoffStart', {
      side: 'remote', hostId: 'orca-env:env-1', path: '/srv/app.log', workspaceId: ID, agent: 'claude', prompt: 'Look', content: 'tail'
    })
    let state = await worker.request('agent.handoffStatus', { jobId })
    while (state.status === 'running') {
      await new Promise((resolve) => setTimeout(resolve, 20))
      state = await worker.request('agent.handoffStatus', { jobId })
    }
    // The file cannot be read from here at all: only the agent on the server needs it.
    assert.equal(state.status, 'done')
    const [args] = await calls()
    assert.match(option(args, '--prompt'), /^Look\n\nRead the last lines[\s\S]*"\/srv\/app\.log"$/)
  } finally {
    await worker.deactivate()
  }
})

test('a changing Orca command runs once: only a missing binary moves on to the next', async () => {
  await rm(log, { force: true })
  const failing = join(dir, 'failing')
  await writeFile(failing, `#!/bin/sh\necho x >> "${log}.fail"\nexit 1\n`)
  await chmod(failing, 0o755)
  await assert.rejects(runOrcaCliAction(['terminal', 'create', '--command', 'secret'], [failing, cli]), (err) => err instanceof Error && !err.message.includes('secret'))
  assert.deepEqual(await calls(), [])
  assert.equal(await readFile(`${log}.fail`, 'utf8'), 'x\n')
  assert.deepEqual(await runOrcaCliAction(['terminal', 'create'], [join(dir, 'none'), cli]), { terminal: { handle: 'term-9' } })
  await assert.rejects(runOrcaCliAction(['nope', 'nope'], [cli]), /no such command/)
})
