import { spawnSync } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { buildCompressCommand } from '../src/worker/archive-commands.ts'
import { renameLocalNoOverwrite, type RenameNoOverwriteHooks } from '../src/worker/local-fs.ts'
import { isAlreadyExists, moveAsideAsBackup } from '../src/worker/no-overwrite.ts'

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'sftpc-race-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function expectAlreadyExists(promise: Promise<unknown>, what: string): Promise<void> {
  try {
    await promise
  } catch (err) {
    assert.ok(isAlreadyExists(err), `${what}: expected AlreadyExistsError, got ${String(err)}`)
    return
  }
  assert.fail(`${what}: the rename succeeded over an entry that appeared before it`)
}

// ---- Local rename: a competitor claims the target name after the source was inspected ----

for (const variant of [
  { label: 'hard link', hooks: {} },
  { label: 'placeholder (no hard links)', hooks: { noHardLinks: true } }
] as Array<{ label: string; hooks: RenameNoOverwriteHooks }>) {
  test(`local rename (${variant.label}) refuses a file that appears at the target before the rename`, async () => {
    await withTempDir(async (dir) => {
      const from = join(dir, 'a.txt')
      const to = join(dir, 'b.txt')
      await writeFile(from, 'mine')
      await expectAlreadyExists(
        renameLocalNoOverwrite(from, to, { ...variant.hooks, beforeClaim: () => writeFile(to, 'competitor') }),
        variant.label
      )
      assert.equal(await readFile(to, 'utf8'), 'competitor', 'the competing file is kept')
      assert.equal(await readFile(from, 'utf8'), 'mine', 'the source is untouched')
      assert.deepEqual((await readdir(dir)).sort(), ['a.txt', 'b.txt'], 'no placeholder or extra name is left')
    })
  })

  test(`local rename (${variant.label}) moves a file and keeps its inode`, async () => {
    await withTempDir(async (dir) => {
      const from = join(dir, 'a.txt')
      const to = join(dir, 'b.txt')
      await writeFile(from, 'mine')
      await chmod(from, 0o640)
      const before = await lstat(from)
      await renameLocalNoOverwrite(from, to, variant.hooks)
      const after = await lstat(to)
      assert.equal(after.ino, before.ino, 'the same file, not a copy')
      assert.equal(after.nlink, 1, 'no second name is left')
      assert.equal(after.mode & 0o777, 0o640)
      assert.deepEqual(await readdir(dir), ['b.txt'])
    })
  })
}

test('local rename of a folder refuses an empty folder that appears at the target', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'src')
    const to = join(dir, 'dst')
    await mkdir(from)
    await writeFile(join(from, 'f.txt'), 'x')
    await expectAlreadyExists(renameLocalNoOverwrite(from, to, { beforeClaim: () => mkdir(to) }), 'empty folder')
    assert.deepEqual(await readdir(to), [], 'the competing folder is kept')
    assert.equal(await readFile(join(from, 'f.txt'), 'utf8'), 'x', 'the source folder is untouched')
  })
})

test('local rename of a folder refuses a file that appears at the target', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'src')
    const to = join(dir, 'dst')
    await mkdir(from)
    await expectAlreadyExists(
      renameLocalNoOverwrite(from, to, { beforeClaim: () => writeFile(to, 'competitor') }),
      'file at folder target'
    )
    assert.equal(await readFile(to, 'utf8'), 'competitor')
    assert.ok((await lstat(from)).isDirectory())
  })
})

test('local rename moves a folder with its content and leaves no placeholder', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'src')
    const to = join(dir, 'dst')
    await mkdir(from)
    await writeFile(join(from, 'f.txt'), 'x')
    await renameLocalNoOverwrite(from, to)
    assert.equal(await readFile(join(to, 'f.txt'), 'utf8'), 'x')
    assert.deepEqual(await readdir(dir), ['dst'])
  })
})

test('local rename moves a symlink as a symlink, not its target', async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, 'target.txt'), 't')
    await symlink('target.txt', join(dir, 'link'))
    await renameLocalNoOverwrite(join(dir, 'link'), join(dir, 'moved'))
    assert.ok((await lstat(join(dir, 'moved'))).isSymbolicLink())
    assert.deepEqual((await readdir(dir)).sort(), ['moved', 'target.txt'])
  })
})

// ---- Backup-name selection: a competitor takes the free backup name after the existence check ----

test('backup never replaces a backup name that is taken after the check', async () => {
  await withTempDir(async (dir) => {
    const target = join(dir, 'cfg.txt')
    await writeFile(target, 'current')
    let raced = false
    const backup = await moveAsideAsBackup(
      {
        exists: async (path) => (await lstat(path).catch(() => null)) !== null,
        renameNoOverwrite: (oldPath, newPath) =>
          renameLocalNoOverwrite(oldPath, newPath, {
            beforeClaim: async () => {
              if (raced) return
              raced = true
              await writeFile(newPath, 'competitor')
            }
          })
      },
      target,
      'cfg.txt',
      new Date('2026-01-02T03:04:05Z')
    )
    assert.equal(await readFile(`${target}.bak`, 'utf8'), 'competitor', 'the competing .bak is kept')
    assert.equal(backup, `${target}.2026-01-02T03-04-05.bak`, 'the backup takes the next free name')
    assert.equal(await readFile(backup as string, 'utf8'), 'current')
  })
})

// ---- Remote/local compress: the target appears between the last check and the final move ----

/** Absolute path of busybox, or '' when it is not installed (the busybox variants are then skipped). */
const BUSYBOX = spawnSync('/bin/sh', ['-c', 'command -v busybox'], { encoding: 'utf8' }).stdout.trim()

/**
 * Runs a compress command with `ln` and `mv` wrapped in shell functions: before the real tool runs,
 * the wrapper lets a competitor act on the target (create a file or a folder, or fail `ln` as on a
 * file system without hard links). Functions, not PATH wrappers, because busybox sh runs its own
 * applets without a PATH lookup. `userland` 'busybox' runs busybox sh with only busybox applets.
 */
async function runCompressRace(
  root: string,
  userland: 'host' | 'busybox',
  competitor: { ln?: string; mv?: string }
): Promise<{ status: number | null; stderr: string; work: string }> {
  const work = join(root, 'work')
  await mkdir(work)
  await writeFile(join(work, 'data.txt'), 'payload')
  let pathEnv = process.env.PATH ?? '/usr/bin:/bin'
  let shell = ['/bin/sh']
  if (userland === 'busybox') {
    const applets = join(root, 'applets')
    await mkdir(applets)
    const install = spawnSync(BUSYBOX, ['--install', '-s', applets])
    assert.equal(install.status, 0, 'busybox --install')
    pathEnv = applets
    shell = [BUSYBOX, 'sh']
  }
  const wrappers = (['ln', 'mv'] as const)
    .filter((tool) => competitor[tool] !== undefined)
    .map((tool) => `${tool}() { ${competitor[tool]}; command ${tool} "$@"; }`)
  const plan = buildCompressCommand(work, ['data.txt'], 'out', 'tar.gz')
  const result = spawnSync(shell[0], [...shell.slice(1), '-c', [...wrappers, plan.command].join('\n')], {
    env: { PATH: pathEnv, OUT: join(work, 'out.tar.gz'), LC_ALL: 'C' },
    encoding: 'utf8'
  })
  return { status: result.status, stderr: result.stderr, work }
}

for (const userland of ['host', 'busybox'] as const) {
  if (userland === 'busybox' && !BUSYBOX) continue

  test(`compress (${userland}) keeps a file that appears at the archive name right before the move`, async () => {
    await withTempDir(async (root) => {
      const create = '[ -e "$OUT" ] || printf competitor > "$OUT"'
      const { status, stderr, work } = await runCompressRace(root, userland, { ln: create, mv: create })
      assert.equal(status, 1, `the command reports the conflict (stderr: ${stderr})`)
      assert.ok(stderr.includes('already exists'), `stderr names the conflict: ${stderr}`)
      assert.equal(await readFile(join(work, 'out.tar.gz'), 'utf8'), 'competitor', 'the competing file is kept')
      assert.deepEqual((await readdir(work)).sort(), ['data.txt', 'out.tar.gz'], 'the temp archive is removed')
    })
  })

  test(`compress (${userland}) does not move the archive into a folder that appears at its name`, async () => {
    await withTempDir(async (root) => {
      const createDir = '[ -e "$OUT" ] || mkdir "$OUT"'
      const { status, stderr, work } = await runCompressRace(root, userland, { ln: createDir, mv: createDir })
      assert.equal(status, 1, `the command reports the conflict (stderr: ${stderr})`)
      assert.deepEqual(await readdir(join(work, 'out.tar.gz')), [], 'nothing is left inside the competing folder')
      assert.deepEqual((await readdir(work)).sort(), ['data.txt', 'out.tar.gz'], 'the temp archive is removed')
    })
  })

  test(`compress (${userland}) without hard links claims the name with a placeholder and finishes`, async () => {
    await withTempDir(async (root) => {
      const { status, stderr, work } = await runCompressRace(root, userland, { ln: 'return 1' })
      assert.equal(status, 0, `compress succeeds (stderr: ${stderr})`)
      const listing = spawnSync('tar', ['-tzf', join(work, 'out.tar.gz')], { encoding: 'utf8' })
      assert.equal(listing.stdout.trim(), 'data.txt', 'the placeholder was replaced by the real archive')
      assert.deepEqual((await readdir(work)).sort(), ['data.txt', 'out.tar.gz'])
    })
  })

  test(`compress (${userland}) without hard links keeps a file that took the name before the placeholder`, async () => {
    await withTempDir(async (root) => {
      const { status, stderr, work } = await runCompressRace(root, userland, {
        ln: 'printf competitor > "$OUT"; return 1'
      })
      assert.equal(status, 1, `the command reports the conflict (stderr: ${stderr})`)
      assert.ok(stderr.includes('already exists'), `stderr names the conflict: ${stderr}`)
      assert.equal(await readFile(join(work, 'out.tar.gz'), 'utf8'), 'competitor')
    })
  })
}
