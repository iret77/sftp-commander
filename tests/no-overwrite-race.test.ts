import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { assert, test } from 'orca/testing'
import { buildCompressCommand, buildExtractCommand } from '../src/worker/archive-commands.ts'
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

const HARD_LINK = { label: 'hard link', hooks: {} as RenameNoOverwriteHooks }
const NO_HARD_LINKS = { label: 'no hard links', hooks: { noHardLinks: true } as RenameNoOverwriteHooks }

for (const variant of [HARD_LINK]) {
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

}

for (const variant of [HARD_LINK, NO_HARD_LINKS]) {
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

for (const variant of [HARD_LINK]) {
  test(`local rename (${variant.label}) never deletes a version an editor saves at the source meanwhile`, async () => {
    await withTempDir(async (dir) => {
      const from = join(dir, 'a.txt')
      const to = join(dir, 'b.txt')
      await writeFile(from, 'v1')
      // An editor's atomic save: write a new file, rename it over the source name
      const atomicSave = async () => {
        await writeFile(join(dir, 'a.txt.swp'), 'v2')
        await rename(join(dir, 'a.txt.swp'), from)
      }
      await renameLocalNoOverwrite(from, to, { ...variant.hooks, beforeRelease: atomicSave })
      assert.equal(await readFile(to, 'utf8'), 'v1', 'the renamed file arrives under the new name')
      assert.equal(await readFile(from, 'utf8'), 'v2', 'the version saved meanwhile is kept')
      assert.deepEqual((await readdir(dir)).sort(), ['a.txt', 'b.txt'])
    })
  })

  test(`local rename (${variant.label}) keeps everything when the target is taken and the source is recreated`, async () => {
    await withTempDir(async (dir) => {
      const from = join(dir, 'a.txt')
      const to = join(dir, 'b.txt')
      await writeFile(from, 'v1')
      let error: unknown
      await renameLocalNoOverwrite(from, to, {
        ...variant.hooks,
        beforeClaim: async () => {
          await writeFile(to, 'competitor')
          await writeFile(from, 'v2')
        }
      }).catch((err) => {
        error = err
      })
      assert.ok(error instanceof Error && !isAlreadyExists(error), `a specific error is reported: ${String(error)}`)
      assert.equal(await readFile(to, 'utf8'), 'competitor')
      assert.equal(await readFile(from, 'utf8'), 'v2')
      const kept = (await readdir(dir)).filter((name) => name !== 'a.txt' && name !== 'b.txt')
      assert.equal(kept.length, 1, `the renamed file is kept under one temp name: ${kept.join(', ')}`)
      assert.equal(await readFile(join(dir, kept[0]), 'utf8'), 'v1')
      assert.ok((error as Error).message.includes(kept[0]), 'the error names where the file was kept')
    })
  })
}

test('local rename (hard link) handles a long name whose staging variant would exceed 255 bytes', async () => {
  await withTempDir(async (dir) => {
    // 83 x "€" (3 bytes each) + ".t" = 251 bytes, valid on a 255-byte name limit
    const from = join(dir, `${'€'.repeat(83)}.t`)
    const to = join(dir, `${'€'.repeat(83)}.u`)
    await writeFile(from, 'long')
    await renameLocalNoOverwrite(from, to)
    assert.equal(await readFile(to, 'utf8'), 'long')
    assert.deepEqual(await readdir(dir), [`${'€'.repeat(83)}.u`], 'no staging name is left')
  })
})

test('local rename without hard links behaves like 0.5.1: source stays in place, a free name is renamed to', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'a.txt')
    const to = join(dir, 'b.txt')
    await writeFile(from, 'mine')
    const before = await lstat(from)
    let seen: string[] = []
    await renameLocalNoOverwrite(from, to, {
      noHardLinks: true,
      beforeClaim: async () => {
        seen = (await readdir(dir)).sort()
      }
    })
    assert.deepEqual(seen, ['a.txt'], 'nothing is moved away or published before the rename')
    assert.equal((await lstat(to)).ino, before.ino)
    assert.deepEqual(await readdir(dir), ['b.txt'])
  })
})

test('local rename without hard links behaves like 0.5.1: an existing target is refused untouched', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'a.txt')
    const to = join(dir, 'b.txt')
    await writeFile(from, 'mine')
    await writeFile(to, 'theirs')
    let seen: string[] = []
    await expectAlreadyExists(
      renameLocalNoOverwrite(from, to, {
        noHardLinks: true,
        beforeClaim: async () => {
          seen = (await readdir(dir)).sort()
        }
      }),
      'no hard links'
    )
    assert.deepEqual(seen, ['a.txt', 'b.txt'], 'the source is never moved away from its name')
    assert.equal(await readFile(from, 'utf8'), 'mine')
    assert.equal(await readFile(to, 'utf8'), 'theirs')
    assert.deepEqual((await readdir(dir)).sort(), ['a.txt', 'b.txt'])
  })
})

test('local rename of a source that cannot be hard-linked (protected_hardlinks) falls back to a plain rename', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'a.txt')
    const to = join(dir, 'b.txt')
    await writeFile(from, 'mine')
    const sourceIno = (await lstat(from)).ino
    // Only links of the real source fail, as for another user's read-only file under protected_hardlinks=1
    const linkUnlessSource = async (existing: string, created: string) => {
      if ((await lstat(existing)).ino === sourceIno) {
        throw Object.assign(new Error(`EPERM: operation not permitted, link '${existing}'`), { code: 'EPERM' })
      }
      await link(existing, created)
    }
    await renameLocalNoOverwrite(from, to, { link: linkUnlessSource })
    assert.equal(await readFile(to, 'utf8'), 'mine')
    assert.equal((await lstat(to)).ino, sourceIno)
    assert.deepEqual(await readdir(dir), ['b.txt'], 'nothing is left behind')
  })
})

test('local rename never deletes the staged file when the staging rename reports an error after moving it', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'a.txt')
    const to = join(dir, 'b.txt')
    await writeFile(from, 'mine')
    // A lost NFS reply: the rename happened on the server, the client sees ENOENT on its retry
    const renameThenFail = async (oldPath: string, newPath: string) => {
      await rename(oldPath, newPath)
      if (basename(newPath).startsWith('.sftpc-')) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, rename '${oldPath}'`), { code: 'ENOENT' })
      }
    }
    let error: unknown
    await renameLocalNoOverwrite(from, to, { rename: renameThenFail }).catch((err) => {
      error = err
    })
    const left = (await readdir(dir)).filter((name) => name.startsWith('.sftpc-'))
    assert.equal(left.length, 1, `the staged file is kept: ${(await readdir(dir)).join(', ')}`)
    assert.equal(await readFile(join(dir, left[0]), 'utf8'), 'mine', 'it still holds the file')
    assert.ok(error instanceof Error, 'the failure is reported')
    assert.ok((error as Error).message.includes(join(dir, left[0])), `the error names the full staging path: ${error}`)
  })
})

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
  const plan = buildCompressCommand(work, ['data.txt'], 'out', 'tar.gz')
  return { ...runRace(root, userland, competitor, plan.command, join(work, 'out.tar.gz')), work }
}

/** Runs `command` with the `ln`/`mv` competitor wrappers; `$OUT` names the contested path. */
function runRace(
  root: string,
  userland: 'host' | 'busybox',
  competitor: { ln?: string; mv?: string },
  command: string,
  out: string
): { status: number | null; stderr: string } {
  let pathEnv = process.env.PATH ?? '/usr/bin:/bin'
  let shell = ['/bin/sh']
  if (userland === 'busybox') {
    const applets = join(root, 'applets')
    mkdirSync(applets, { recursive: true })
    const install = spawnSync(BUSYBOX, ['--install', '-s', applets])
    assert.equal(install.status, 0, 'busybox --install')
    pathEnv = applets
    shell = [BUSYBOX, 'sh']
  }
  const wrappers = (['ln', 'mv'] as const)
    .filter((tool) => competitor[tool] !== undefined)
    .map((tool) => `${tool}() { ${competitor[tool]}; command ${tool} "$@"; }`)
  const result = spawnSync(shell[0], [...shell.slice(1), '-c', [...wrappers, command].join('\n')], {
    env: { PATH: pathEnv, OUT: out, LC_ALL: 'C' },
    encoding: 'utf8'
  })
  return { status: result.status, stderr: result.stderr }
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

// ---- Extract of a single .gz in "keep existing" mode: the file appears while gzip runs ----

async function runGzKeepRace(
  root: string,
  userland: 'host' | 'busybox',
  competitor: { ln?: string; mv?: string }
): Promise<{ status: number | null; stderr: string; work: string }> {
  const work = join(root, 'work')
  await mkdir(work)
  const archive = join(work, 'data.txt.gz')
  spawnSync('/bin/sh', ['-c', 'printf extracted | gzip -c > "$1"', 'sh', archive])
  const plan = buildExtractCommand(archive, work, false, { mode: 'keep' })
  return { ...runRace(root, userland, competitor, plan.command, join(work, 'data.txt')), work }
}

for (const userland of ['host', 'busybox'] as const) {
  if (userland === 'busybox' && !BUSYBOX) continue

  test(`extract .gz keep (${userland}) keeps a file that appears while gzip runs and reports it`, async () => {
    await withTempDir(async (root) => {
      const create = '[ -e "$OUT" ] || printf competitor > "$OUT"'
      const { status, stderr, work } = await runGzKeepRace(root, userland, { ln: create, mv: create })
      assert.equal(status, 1, `the lost race is reported, not silent (stderr: ${stderr})`)
      assert.ok(stderr.includes('already exists'), `stderr names the kept file: ${stderr}`)
      assert.equal(await readFile(join(work, 'data.txt'), 'utf8'), 'competitor', 'the existing file is kept')
      assert.deepEqual((await readdir(work)).sort(), ['data.txt', 'data.txt.gz'], 'the archive stays, no temp left')
    })
  })

  test(`extract .gz keep (${userland}) without hard links still writes the file`, async () => {
    await withTempDir(async (root) => {
      const { status, stderr, work } = await runGzKeepRace(root, userland, { ln: 'return 1' })
      assert.equal(status, 0, `extract succeeds (stderr: ${stderr})`)
      assert.equal(await readFile(join(work, 'data.txt'), 'utf8'), 'extracted')
      assert.deepEqual((await readdir(work)).sort(), ['data.txt', 'data.txt.gz'])
    })
  })
}
