import './helpers/isolated-home.ts'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import '../src/protocol.ts'
import { AgentGuide, guideHash, localGuideFs, SHIPPED_GUIDE_HASHES } from '../src/worker/agent-guide.ts'
import * as workerMod from '../dist/worker.mjs'
import { startExecSshServer } from './helpers/exec-ssh-server.ts'
import { type Worker } from './helpers/worker.ts'

const GUIDE = await readFile(new URL('../skills/sftp-commander-link/SKILL.md', import.meta.url), 'utf8')
/** The guide as version 0.10.0 shipped it. */
const OLD_GUIDE = await readFile(new URL('./fixtures/agent-guide-0.10.0.md', import.meta.url), 'utf8')

const guideIn = (home: string, agent: string) => join(home, agent, 'skills', 'sftp-commander-link', 'SKILL.md')

async function put(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, text)
}

async function eventually(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await new Promise((done) => setTimeout(done, 20))
  }
  assert.fail('did not happen in time')
}

/** Runs with a fresh home folder, on this computer or on a host reached over SFTP. */
async function withHome(
  kind: 'local' | 'remote',
  fn: (ctx: {
    home: string
    hostId: string | null
    worker: Worker
    restart: () => Promise<Worker>
  }) => Promise<void>
): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'sftp-commander-guide-'))
  const previousHome = process.env.HOME
  const srv = kind === 'remote' ? await startExecSshServer({ writableHome: home }) : null
  if (!srv) process.env.HOME = home
  const storage: Record<string, never> = {}
  const host = mockHost({
    storage,
    results: {
      'workspace.readContext': null,
      'workspace.list': { workspaces: [], truncated: false },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  let worker: Worker | null = null
  let hostId: string | null = null
  const start = async () => {
    await worker?.deactivate()
    worker = await mountWorker(workerMod, { host })
    await worker.request('app.bootstrap', { locale: 'en' })
    if (srv) {
      if (hostId === null) {
        const saved = await worker.request('hosts.save', {
          name: 'Guide host',
          hostname: '127.0.0.1',
          port: srv.port,
          username: 'tester',
          authMethod: 'password',
          password: srv.password
        })
        hostId = saved.host.id
      }
      const unopened = await worker.request('agentGuide.status', { hostId })
      assert.equal(unopened.state, 'unknown')
      await worker.request('connection.connect', { hostId })
    }
    return worker
  }
  try {
    const first = await start()
    await fn({ home, hostId, worker: first, restart: start })
  } finally {
    await (worker as Worker | null)?.deactivate()
    await srv?.close()
    process.env.HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
}

test('the hash of the shipped guide is on the list that recognizes installed copies', () => {
  assert.equal(SHIPPED_GUIDE_HASHES.at(-1), guideHash(GUIDE))
  assert.ok(SHIPPED_GUIDE_HASHES.includes(guideHash(OLD_GUIDE)))
  assert.equal(guideHash(GUIDE.replace(/\n/g, '\r\n')), guideHash(GUIDE))
})

for (const kind of ['local', 'remote'] as const) {
  test(`${kind}: installs for the agents that are there, and removes what it wrote`, () =>
    withHome(kind, async ({ home, hostId, worker }) => {
      await mkdir(join(home, '.claude'))
      assert.deepEqual(await worker.request('agentGuide.status', { hostId }), { state: 'missing', removable: false, kept: [] })
      assert.ok(!existsSync(join(home, '.agents')), 'looking writes nothing')

      assert.deepEqual(await worker.request('agentGuide.install', { hostId }), { state: 'installed', removable: true, kept: [] })
      assert.equal(await readFile(guideIn(home, '.agents'), 'utf8'), GUIDE)
      assert.equal(await readFile(guideIn(home, '.claude'), 'utf8'), GUIDE)
      assert.ok(!existsSync(join(home, '.cursor')), 'no folder for an agent that is not there')

      // An agent added later is offered, not written to unasked.
      await mkdir(join(home, '.cursor'))
      assert.equal((await worker.request('agentGuide.status', { hostId })).state, 'incomplete')

      await writeFile(join(dirname(guideIn(home, '.claude')), 'notes.txt'), 'mine')
      assert.deepEqual(await worker.request('agentGuide.remove', { hostId }), { state: 'missing', removable: false, kept: [] })
      assert.ok(!existsSync(dirname(guideIn(home, '.agents'))))
      assert.ok(!existsSync(guideIn(home, '.claude')))
      assert.equal(await readFile(join(dirname(guideIn(home, '.claude')), 'notes.txt'), 'utf8'), 'mine')
    }))

  test(`${kind}: a changed guide is neither overwritten nor removed`, () =>
    withHome(kind, async ({ home, hostId, worker }) => {
      const mine = guideIn(home, '.claude')
      await put(mine, `${GUIDE}\nMy own line.\n`)
      const installed = await worker.request('agentGuide.install', { hostId })
      assert.deepEqual(installed, { state: 'installed', removable: true, kept: [mine] })
      assert.deepEqual(await worker.request('agentGuide.remove', { hostId }), { state: 'missing', removable: false, kept: [mine] })
      assert.equal(await readFile(mine, 'utf8'), `${GUIDE}\nMy own line.\n`)
    }))

  test(`${kind}: a guide from an older version is updated only where the user had set it up`, () =>
    withHome(kind, async ({ home, hostId, restart }) => {
      const file = guideIn(home, '.agents')
      await put(file, OLD_GUIDE)
      const again = await restart()
      assert.equal((await again.request('agentGuide.status', { hostId })).state, 'incomplete')
      await new Promise((done) => setTimeout(done, 100))
      assert.equal(await readFile(file, 'utf8'), OLD_GUIDE)

      assert.equal((await again.request('agentGuide.install', { hostId })).state, 'installed')
      assert.equal(await readFile(file, 'utf8'), GUIDE)
    }))
}

test('after a plugin update, unchanged copies follow and nothing new is written', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sftp-commander-guide-'))
  const previousHome = process.env.HOME
  process.env.HOME = home
  const file = guideIn(home, '.agents')
  const changed = guideIn(home, '.claude')
  await put(file, OLD_GUIDE)
  await put(changed, `${OLD_GUIDE}mine`)
  await mkdir(join(home, '.cursor'))
  const host = mockHost({ storage: { 'sftp.agentGuide.v1': { local: guideHash(OLD_GUIDE) } } })
  const worker = await mountWorker(workerMod, { host })
  try {
    await eventually(async () => (await readFile(file, 'utf8')) === GUIDE)
    assert.equal(await readFile(changed, 'utf8'), `${OLD_GUIDE}mine`)
    assert.ok(!existsSync(guideIn(home, '.cursor')))
  } finally {
    await worker.deactivate()
    process.env.HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
})

test('linked skills: a link between agents goes with the guide, a link elsewhere stays', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sftp-commander-guide-'))
  const fs = { ...localGuideFs, home: async () => home }
  const guide = new AgentGuide(GUIDE)
  try {
    // As `npx skills add` leaves it: one copy, linked from Claude Code's folder.
    await put(guideIn(home, '.agents'), GUIDE)
    await mkdir(join(home, '.claude', 'skills'), { recursive: true })
    const link = dirname(guideIn(home, '.claude'))
    await symlink(dirname(guideIn(home, '.agents')), link)
    // The user's own repository, linked for Cursor; its text is an older guide.
    const repo = join(home, 'repo')
    await put(join(repo, 'SKILL.md'), OLD_GUIDE)
    await mkdir(join(home, '.cursor', 'skills'), { recursive: true })
    await symlink(repo, dirname(guideIn(home, '.cursor')))

    const status = { state: 'installed', removable: true, kept: [guideIn(home, '.cursor')] }
    assert.deepEqual(await guide.status(fs), status)
    assert.deepEqual(await guide.install(fs), status)
    await guide.remove(fs)
    await assert.rejects(lstat(link), /ENOENT/)
    assert.ok(!existsSync(guideIn(home, '.agents')))
    assert.equal(await readFile(join(repo, 'SKILL.md'), 'utf8'), OLD_GUIDE)
    assert.ok((await lstat(dirname(guideIn(home, '.cursor')))).isSymbolicLink())
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('agents whose skill folders are one and the same get one guide', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sftp-commander-guide-'))
  const fs = { ...localGuideFs, home: async () => home }
  const guide = new AgentGuide(GUIDE)
  try {
    await mkdir(join(home, '.agents', 'skills'), { recursive: true })
    await mkdir(join(home, '.claude'))
    await symlink(join(home, '.agents', 'skills'), join(home, '.claude', 'skills'))
    assert.equal((await guide.install(fs)).state, 'installed')
    assert.deepEqual(await guide.remove(fs), { state: 'missing', removable: false, kept: [] })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
