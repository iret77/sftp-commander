import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { assert, test } from 'orca/testing'
import { buildCompressCommand, buildExtractCommand } from '../src/worker/archive-commands.ts'
import { t } from '../src/shared/i18n/index.ts'
import {
  hasNoReplaceRename,
  mvNoReplace,
  renameLocalNoOverwrite,
  type RenameNoOverwriteHooks
} from '../src/worker/local-fs.ts'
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

/** GNU mv with renameat2(RENAME_NOREPLACE) is available (the no-hard-link race tests need it). */
const NO_REPLACE = await hasNoReplaceRename()
const testWithNoReplace: typeof test = NO_REPLACE ? test : async () => undefined

/**
 * Hooks that let `competitor` act on `to` right at the file system operation that claims it: the
 * `link()` to the new name, or the no-replace rename of the fallback path. A check-then-rename has
 * already checked by then, so it would replace what the competitor created.
 */
function competitorAtClaim(
  variant: typeof HARD_LINK,
  to: string,
  competitor: () => Promise<unknown>
): RenameNoOverwriteHooks {
  if (variant.hooks.noHardLinks) {
    return {
      ...variant.hooks,
      renameNoReplace: async (oldPath, newPath) => {
        await competitor()
        return mvNoReplace(oldPath, newPath)
      }
    }
  }
  return {
    ...variant.hooks,
    link: async (existing, created) => {
      if (created === to) await competitor()
      await link(existing, created)
    }
  }
}

for (const variant of NO_REPLACE ? [HARD_LINK, NO_HARD_LINKS] : [HARD_LINK]) {
  test(`local rename (${variant.label}) refuses a file that appears at the target right at the rename`, async () => {
    await withTempDir(async (dir) => {
      const from = join(dir, 'a.txt')
      const to = join(dir, 'b.txt')
      await writeFile(from, 'mine')
      await expectAlreadyExists(
        renameLocalNoOverwrite(from, to, competitorAtClaim(variant, to, () => writeFile(to, 'competitor'))),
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
      await renameLocalNoOverwrite(
        from,
        to,
        competitorAtClaim(variant, to, async () => {
          await writeFile(to, 'competitor')
          await writeFile(from, 'v2')
        })
      ).catch((err) => {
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

testWithNoReplace('local rename of a folder refuses an empty folder that appears at the target right at the rename', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'src')
    const to = join(dir, 'dst')
    await mkdir(from)
    await writeFile(join(from, 'f.txt'), 'x')
    await expectAlreadyExists(
      renameLocalNoOverwrite(from, to, competitorAtClaim(NO_HARD_LINKS, to, () => mkdir(to))),
      'empty folder'
    )
    assert.deepEqual(await readdir(to), [], 'the competing folder is kept')
    assert.equal(await readFile(join(from, 'f.txt'), 'utf8'), 'x', 'the source folder is untouched')
  })
})

testWithNoReplace('local rename of a folder refuses a file that appears at the target right at the rename', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'src')
    const to = join(dir, 'dst')
    await mkdir(from)
    await expectAlreadyExists(
      renameLocalNoOverwrite(from, to, competitorAtClaim(NO_HARD_LINKS, to, () => writeFile(to, 'competitor'))),
      'file at folder target'
    )
    assert.equal(await readFile(to, 'utf8'), 'competitor')
    assert.ok((await lstat(from)).isDirectory())
  })
})

// The hooks above replace the helper; these two run the path production takes, so a regression to a plain
// rename there is caught: the competitor acts inside the `mv` that production finds on PATH.
testWithNoReplace('local rename of a folder in production uses the no-replace rename', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'src')
    const to = join(dir, 'dst')
    await mkdir(from)
    await mkdir(join(dir, 'bin'))
    const realMv = spawnSync('/bin/sh', ['-c', 'command -v mv'], { encoding: 'utf8' }).stdout.trim()
    await writeFile(join(dir, 'bin', 'mv'), `#!/bin/sh\nmkdir '${to}'\nexec '${realMv}' "$@"\n`)
    await chmod(join(dir, 'bin', 'mv'), 0o755)
    const path = process.env.PATH
    process.env.PATH = `${join(dir, 'bin')}:${path}`
    try {
      await expectAlreadyExists(renameLocalNoOverwrite(from, to), 'empty folder')
    } finally {
      process.env.PATH = path
    }
    assert.ok((await lstat(from)).isDirectory(), 'the source folder is untouched')
    assert.ok((await lstat(to)).isDirectory(), 'the competing folder is kept')
  })
})

testWithNoReplace('local rename of a file without hard links in production uses the no-replace rename', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'a.txt')
    const to = join(dir, 'b.txt')
    await writeFile(from, 'mine')
    await mkdir(join(dir, 'bin'))
    const realMv = spawnSync('/bin/sh', ['-c', 'command -v mv'], { encoding: 'utf8' }).stdout.trim()
    await writeFile(join(dir, 'bin', 'mv'), `#!/bin/sh\nprintf competitor > '${to}'\nexec '${realMv}' "$@"\n`)
    await chmod(join(dir, 'bin', 'mv'), 0o755)
    const path = process.env.PATH
    process.env.PATH = `${join(dir, 'bin')}:${path}`
    try {
      await expectAlreadyExists(renameLocalNoOverwrite(from, to, { noHardLinks: true }), 'file')
    } finally {
      process.env.PATH = path
    }
    assert.equal(await readFile(from, 'utf8'), 'mine')
    assert.equal(await readFile(to, 'utf8'), 'competitor')
  })
})

test('local rename of a folder without a no-replace rename claims the name, so nobody can create it meanwhile', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'src')
    const to = join(dir, 'dst')
    await mkdir(from)
    await writeFile(join(from, 'f.txt'), 'x')
    let refused = ''
    await renameLocalNoOverwrite(from, to, {
      renameNoReplace: null,
      beforePlainRename: () => mkdir(to).catch((err) => void (refused = err.code))
    })
    assert.equal(refused, 'EEXIST', 'a competing mkdir is refused instead of having its folder replaced')
    assert.equal(await readFile(join(to, 'f.txt'), 'utf8'), 'x')

    // Someone writes into the claimed folder: it is kept, and so is the source
    await rename(to, from)
    await expectAlreadyExists(
      renameLocalNoOverwrite(from, to, {
        renameNoReplace: null,
        beforePlainRename: () => writeFile(join(to, 'theirs.txt'), 'theirs')
      }),
      'claimed folder'
    )
    assert.deepEqual(await readdir(to), ['theirs.txt'])
    assert.deepEqual(await readdir(from), ['f.txt'])

    // A rename that fails for another reason leaves no claim behind
    await rm(to, { recursive: true })
    await assert.rejects(
      renameLocalNoOverwrite(from, to, { renameNoReplace: null, beforePlainRename: async () => failWith('EIO', 'rename') }),
      /EIO/
    )
    assert.deepEqual((await readdir(dir)).sort(), ['src'])
  })
})

test('local rename of a folder on Windows makes no claim, which the rename could not replace', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'src')
    const to = join(dir, 'dst')
    await mkdir(from)
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    let atRename: string[] = []
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    try {
      await renameLocalNoOverwrite(from, to, {
        renameNoReplace: null,
        beforePlainRename: async () => void (atRename = await readdir(dir))
      })
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
    assert.deepEqual(atRename, ['src'])
    assert.deepEqual(await readdir(dir), ['dst'])
  })
})

testWithNoReplace('local rename keeps the source inode in use, so no new file can pass for the renamed one', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'a.txt')
    const to = join(dir, 'b.txt')
    await writeFile(from, 'mine')
    const { ino } = await lstat(from)
    const reused: number[] = []
    await expectAlreadyExists(
      renameLocalNoOverwrite(from, to, {
        noHardLinks: true,
        renameNoReplace: async () => {
          await rm(from)
          // ext4 gives a freed inode number to the next file at once
          for (let i = 0; i < 20; i++) {
            await writeFile(join(dir, `n${i}`), 'new')
            if ((await lstat(join(dir, `n${i}`))).ino === ino) reused.push(i)
          }
          await rename(join(dir, 'n0'), to)
          return { code: 0, stderr: '' }
        }
      }),
      'a new file at the target'
    )
    assert.deepEqual(reused, [])
  })
})

/** Turns `fn` into a failure of the given errno code. */
function failWith(code: string, what: string): never {
  throw Object.assign(new Error(`${code}: simulated, ${what}`), { code })
}

test('local rename reports a staging reservation it cannot remove, with its full path and both errors', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'a.txt')
    const to = join(dir, 'b.txt')
    await writeFile(from, 'mine')
    let error: unknown
    try {
      await renameLocalNoOverwrite(from, to, {
        // The staging rename fails without moving anything, and the folder no longer lets us delete
        rename: async () => {
          await chmod(dir, 0o555)
          failWith('EIO', 'rename')
        }
      }).catch((err) => {
        error = err
      })
    } finally {
      await chmod(dir, 0o755)
    }
    const left = (await readdir(dir)).filter((name) => name.startsWith('.sftpc-'))
    assert.equal(left.length, 1, 'the reservation is left (it could not be deleted)')
    assert.ok(error instanceof Error, 'the failure is reported')
    assert.ok((error as Error).message.includes(join(dir, left[0])), `the error names it with its full path: ${error}`)
    const cause = (error as Error).cause
    assert.ok(cause instanceof AggregateError && cause.errors.length === 2, `both errors are kept: ${String(cause)}`)
    assert.equal(await readFile(from, 'utf8'), 'mine', 'the source is untouched')
  })
})

test('local rename that can neither publish nor restore says so, keeps both errors and the file', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'a.txt')
    const to = join(dir, 'b.txt')
    await writeFile(from, 'mine')
    let error: unknown
    await renameLocalNoOverwrite(from, to, {
      link: async (existing, created) => {
        if (created === to || created === from) failWith('ENOSPC', `link to ${basename(created)}`)
        await link(existing, created)
      }
    }).catch((err) => {
      error = err
    })
    const kept = (await readdir(dir)).filter((name) => name.startsWith('.sftpc-'))
    assert.equal(kept.length, 1, 'the file is kept under its staging name')
    assert.equal(await readFile(join(dir, kept[0]), 'utf8'), 'mine')
    assert.equal(
      (error as Error).message,
      t('worker.error.renameNotRestored', { name: 'b.txt', source: 'a.txt', kept: join(dir, kept[0]) }),
      'the message does not claim that the names were taken'
    )
    const cause = (error as Error).cause
    assert.ok(cause instanceof AggregateError && cause.errors.length === 2, `both errors are kept: ${String(cause)}`)
  })
})

test('local rename refused by a taken name says so when its temporary name cannot be removed', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'a.txt')
    const to = join(dir, 'b.txt')
    await writeFile(from, 'mine')
    let error: unknown
    try {
      await renameLocalNoOverwrite(from, to, {
        link: async (existing, created) => {
          if (created === to) await writeFile(to, 'competitor')
          await link(existing, created)
          if (created === from) await chmod(dir, 0o555)
        }
      }).catch((err) => {
        error = err
      })
    } finally {
      await chmod(dir, 0o755)
    }
    const staged = (await readdir(dir)).filter((name) => name.startsWith('.sftpc-'))
    assert.equal(staged.length, 1)
    assert.equal(
      (error as Error).message,
      t('worker.error.renameRefusedLeftStaged', { source: 'a.txt', path: join(dir, staged[0]) }),
      'the message says the file was not renamed and names the temporary name'
    )
    const cause = (error as Error).cause
    assert.ok(cause instanceof AggregateError && cause.errors.length === 2, `both errors are kept: ${String(cause)}`)
    assert.ok(isAlreadyExists(cause.errors[0]), 'the first error is the taken name')
    assert.equal(await readFile(from, 'utf8'), 'mine', 'the file is back under its old name')
    assert.equal(await readFile(to, 'utf8'), 'competitor', 'the competing file is kept')
  })
})

test('local rename that succeeded says so when its temporary name cannot be removed', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'a.txt')
    const to = join(dir, 'b.txt')
    await writeFile(from, 'mine')
    let error: unknown
    try {
      await renameLocalNoOverwrite(from, to, {
        link: async (existing, created) => {
          await link(existing, created)
          if (created === to) await chmod(dir, 0o555)
        }
      }).catch((err) => {
        error = err
      })
    } finally {
      await chmod(dir, 0o755)
    }
    const staged = (await readdir(dir)).filter((name) => name.startsWith('.sftpc-'))
    assert.equal(staged.length, 1)
    assert.equal(
      (error as Error).message,
      t('worker.error.renameDoneLeftStaged', { name: 'b.txt', path: join(dir, staged[0]) })
    )
    assert.equal(await readFile(to, 'utf8'), 'mine', 'the file is renamed')
  })
})

test('local rename without hard links reports a failed no-replace rename in the user\'s language', async () => {
  await withTempDir(async (dir) => {
    const from = join(dir, 'a.txt')
    await writeFile(from, 'mine')
    let error: unknown
    await renameLocalNoOverwrite(from, join(dir, 'b.txt'), {
      noHardLinks: true,
      renameNoReplace: async () => ({ code: 3, stderr: '' })
    }).catch((err) => {
      error = err
    })
    assert.equal(
      (error as Error)?.message,
      t('worker.error.renameFailed', { name: 'a.txt', reason: t('worker.error.toolExited', { tool: 'mv', code: '3' }) })
    )
    assert.deepEqual(await readdir(dir), ['a.txt'], 'nothing was moved')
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

/** Shell code per wrapped tool; runs before the real tool (`$1`... are the tool's arguments). */
type Competitor = { link?: string; ln?: string; mv?: string; readlink?: string; mvHelp?: string }

/** A file system without hard links: `link` and `ln` without `-s` fail, symlinks still work. */
const NO_HARD_LINKS_SH: Competitor = { link: 'return 1', ln: '[ "$1" = -s ] || return 1' }

/**
 * Runs a compress command with `link`, `ln` and `mv` wrapped in shell functions: before the real tool
 * runs, the wrapper lets a competitor act on the target (create a file or a folder, or fail as on a
 * file system without hard links). Functions, not PATH wrappers, because busybox sh runs its own
 * applets without a PATH lookup. `userland` 'busybox' runs busybox sh with only busybox applets.
 */
async function runCompressRace(
  root: string,
  userland: 'host' | 'busybox',
  competitor: Competitor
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
  competitor: Competitor,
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
  // The competitor never acts on a `--help` feature probe.
  const wrappers = (['link', 'ln', 'mv', 'readlink'] as const)
    .filter((tool) => competitor[tool] !== undefined)
    .map((tool) => `${tool}() { if [ "$1" != --help ]; then ${competitor[tool]}; ${tool === 'mv' && competitor.mvHelp ? `else ${competitor.mvHelp}; ` : ''}fi; command ${tool} "$@"; }`)
  // A timeout, so a job that blocks (e.g. on a FIFO) fails the test instead of hanging the suite.
  const result = spawnSync(shell[0], [...shell.slice(1), '-c', [...wrappers, command].join('\n')], {
    env: { PATH: pathEnv, OUT: out, LC_ALL: 'C' },
    encoding: 'utf8',
    timeout: 15_000
  })
  return { status: result.status, stderr: result.stderr + (result.error ? ` [${result.error.message}]` : '') }
}

for (const userland of ['host', 'busybox'] as const) {
  if (userland === 'busybox' && !BUSYBOX) continue

  test(`compress (${userland}) keeps a file that appears at the archive name right before the move`, async () => {
    await withTempDir(async (root) => {
      const create = '[ -e "$OUT" ] || printf competitor > "$OUT"'
      const { status, stderr, work } = await runCompressRace(root, userland, { link: create, ln: create, mv: create })
      assert.equal(status, 1, `the command reports the conflict (stderr: ${stderr})`)
      assert.ok(stderr.includes('already exists'), `stderr names the conflict: ${stderr}`)
      assert.equal(await readFile(join(work, 'out.tar.gz'), 'utf8'), 'competitor', 'the competing file is kept')
      assert.deepEqual((await readdir(work)).sort(), ['data.txt', 'out.tar.gz'], 'the temp archive is removed')
    })
  })

  test(`compress (${userland}) does not move the archive into a folder that appears at its name`, async () => {
    await withTempDir(async (root) => {
      const createDir = '[ -e "$OUT" ] || mkdir "$OUT"'
      const { status, stderr, work } = await runCompressRace(root, userland, {
        link: createDir,
        ln: createDir,
        mv: createDir
      })
      assert.equal(status, 1, `the command reports the conflict (stderr: ${stderr})`)
      assert.deepEqual(await readdir(join(work, 'out.tar.gz')), [], 'nothing is left inside the competing folder')
      assert.deepEqual((await readdir(work)).sort(), ['data.txt', 'out.tar.gz'], 'the temp archive is removed')
    })
  })

  test(`compress (${userland}) without hard links claims the name with a placeholder and finishes`, async () => {
    await withTempDir(async (root) => {
      const { status, stderr, work } = await runCompressRace(root, userland, NO_HARD_LINKS_SH)
      assert.equal(status, 0, `compress succeeds (stderr: ${stderr})`)
      const listing = spawnSync('tar', ['-tzf', join(work, 'out.tar.gz')], { encoding: 'utf8' })
      assert.equal(listing.stdout.trim(), 'data.txt', 'the placeholder was replaced by the real archive')
      assert.deepEqual((await readdir(work)).sort(), ['data.txt', 'out.tar.gz'])
    })
  })

  test(`compress (${userland}) without hard links keeps a file that took the name before the placeholder`, async () => {
    await withTempDir(async (root) => {
      const { status, stderr, work } = await runCompressRace(root, userland, {
        link: 'printf competitor > "$OUT"; return 1',
        ln: '[ "$1" = -s ] || { printf competitor > "$OUT"; return 1; }'
      })
      assert.equal(status, 1, `the command reports the conflict (stderr: ${stderr})`)
      assert.ok(stderr.includes('already exists'), `stderr names the conflict: ${stderr}`)
      assert.equal(await readFile(join(work, 'out.tar.gz'), 'utf8'), 'competitor')
    })
  })
}

/** The competitor acts only on the symlink claim (`ln -s`); hard links stay unavailable. */
const AT_CLAIM = (action: string): Competitor => ({
  link: 'return 1',
  ln: `if [ "$1" = -s ]; then ${action}; else return 1; fi`
})

for (const userland of ['host', 'busybox'] as const) {
  if (userland === 'busybox' && !BUSYBOX) continue

  test(`compress (${userland}) without hard links keeps a file that appears after the existence check`, async () => {
    await withTempDir(async (root) => {
      const { status, stderr, work } = await runCompressRace(root, userland, AT_CLAIM('printf competitor > "$OUT"'))
      assert.equal(status, 1, `the command reports the conflict (stderr: ${stderr})`)
      assert.ok(stderr.includes('already exists'), `stderr names the conflict: ${stderr}`)
      assert.equal(await readFile(join(work, 'out.tar.gz'), 'utf8'), 'competitor', 'the competing file is kept')
      assert.deepEqual((await readdir(work)).sort(), ['data.txt', 'out.tar.gz'], 'the temp archive is removed')
    })
  })

  test(`compress (${userland}) without hard links neither hangs on nor replaces a FIFO that appears after the check`, async () => {
    await withTempDir(async (root) => {
      const { status, stderr, work } = await runCompressRace(root, userland, AT_CLAIM('mkfifo "$OUT"'))
      assert.equal(status, 1, `the command ends and reports the conflict (stderr: ${stderr})`)
      assert.ok(stderr.includes('already exists'), `stderr names the conflict: ${stderr}`)
      assert.ok((await lstat(join(work, 'out.tar.gz'))).isFIFO(), 'the FIFO is kept')
      assert.deepEqual((await readdir(work)).sort(), ['data.txt', 'out.tar.gz'], 'the temp archive is removed')
    })
  })

  test(`compress (${userland}) without hard links never moves the archive into a folder that replaced the claim`, async () => {
    await withTempDir(async (root) => {
      const { status, stderr, work } = await runCompressRace(root, userland, {
        ...NO_HARD_LINKS_SH,
        mv: 'rm -f "$OUT"; mkdir "$OUT"'
      })
      assert.equal(status, 1, `the command reports the conflict (stderr: ${stderr})`)
      assert.ok(stderr.includes('is a folder'), `stderr names the folder: ${stderr}`)
      assert.deepEqual(await readdir(join(work, 'out.tar.gz')), [], 'nothing is moved into the folder')
      assert.deepEqual((await readdir(work)).sort(), ['data.txt', 'out.tar.gz'], 'the temp archive is removed')
    })
  })

  test(`compress (${userland}) without hard links leaves nothing under the name when the move is interrupted`, async () => {
    await withTempDir(async (root) => {
      const { status, stderr, work } = await runCompressRace(root, userland, {
        ...NO_HARD_LINKS_SH,
        mv: 'kill -TERM $$'
      })
      assert.notEqual(status, 0, `the interrupted command fails (stderr: ${stderr})`)
      assert.deepEqual(await readdir(work), ['data.txt'], 'neither the claim nor the temp archive is left')
    })
  })

  test(`compress (${userland}) without hard links reports a failed move and removes only its own claim`, async () => {
    await withTempDir(async (root) => {
      const { status, stderr, work } = await runCompressRace(root, userland, {
        ...NO_HARD_LINKS_SH,
        mv: 'echo "mv: simulated I/O error" >&2; return 1'
      })
      assert.equal(status, 1, `the failure is reported (stderr: ${stderr})`)
      assert.ok(stderr.includes('simulated I/O error'), `the mv error is shown: ${stderr}`)
      assert.deepEqual(await readdir(work), ['data.txt'], 'neither the claim nor the temp archive is left')
    })
  })

  test(`compress (${userland}) without symlinks either keeps a file that appears right before the move`, async () => {
    await withTempDir(async (root) => {
      const { status, stderr, work } = await runCompressRace(root, userland, {
        link: 'return 1',
        ln: 'return 1',
        mv: 'rm -f "$OUT"; printf competitor > "$OUT"'
      })
      assert.equal(status, 1, `the command reports the conflict (stderr: ${stderr})`)
      assert.ok(stderr.includes('already exists'), `stderr names the conflict: ${stderr}`)
      assert.equal(await readFile(join(work, 'out.tar.gz'), 'utf8'), 'competitor', 'the competing file is kept')
      assert.deepEqual((await readdir(work)).sort(), ['data.txt', 'out.tar.gz'], 'the temp archive is removed')
    })
  })

  test(`compress (${userland}) leaves no link in a folder that takes the name and is moved away`, async () => {
    await withTempDir(async (root) => {
      // The folder appears right before the hard link and is moved away right after it
      const moveAway = (tool: string) =>
        `if [ "$1" != -s ] && [ ! -e "$OUT.moved" ]; then mkdir "$OUT"; command ${tool} "$@"; r=$?; command mv "$OUT" "$OUT.moved"; return $r; fi`
      const { status, stderr, work } = await runCompressRace(root, userland, {
        link: moveAway('link'),
        ln: moveAway('ln')
      })
      assert.deepEqual(await readdir(join(work, 'out.tar.gz.moved')), [], 'nothing is left in the moved folder')
      assert.equal(status, 0, `the archive is written under its free name (stderr: ${stderr})`)
      assert.deepEqual((await readdir(work)).sort(), ['data.txt', 'out.tar.gz', 'out.tar.gz.moved'])
    })
  })
}

for (const userland of ['host', 'busybox'] as const) {
  if (userland === 'busybox' && !BUSYBOX) continue

  test(`compress (${userland}) works where readlink does not take "--" and leaves no claim behind`, async () => {
    await withTempDir(async (root) => {
      const { status, stderr, work } = await runCompressRace(root, userland, {
        ...NO_HARD_LINKS_SH,
        readlink: '[ "$1" != -- ] || { echo "readlink: unrecognized option" >&2; return 1; }'
      })
      assert.equal(status, 0, `compress succeeds (stderr: ${stderr})`)
      assert.ok((await lstat(join(work, 'out.tar.gz'))).isFile())
      assert.deepEqual((await readdir(work)).sort(), ['data.txt', 'out.tar.gz'])
    })
  })

  test(`compress (${userland}) with an mv that lacks -T leaves nothing in a folder that replaced the claim`, async () => {
    await withTempDir(async (root) => {
      const { status, stderr, work } = await runCompressRace(root, userland, {
        ...NO_HARD_LINKS_SH,
        // macOS: no -T in the usage text, and a folder at the target takes the file in
        mv: 'if [ "$1" = -T ] || [ "$2" = -T ]; then echo "mv: illegal option -- T" >&2; return 64; fi; rm -f "$OUT"; mkdir "$OUT"',
        mvHelp: 'echo "usage: mv [-f | -i | -n] [-hv] source target"; return 64'
      })
      assert.equal(status, 1, `the command reports the conflict (stderr: ${stderr})`)
      assert.ok(stderr.includes('is a folder'), `stderr names the folder: ${stderr}`)
      assert.deepEqual(await readdir(join(work, 'out.tar.gz')), [], 'nothing is left in the folder')
      assert.deepEqual((await readdir(work)).sort(), ['data.txt', 'out.tar.gz'], 'the temp archive is removed')
    })
  })

  test(`compress (${userland}) never links into a folder that takes the name (ln -T)`, async () => {
    await withTempDir(async (root) => {
      // The folder appears right before the link and is moved away right after it, so a link inside it
      // would stay there unnoticed
      const moveAway =
        'if [ ! -e "$OUT.moved" ]; then mkdir "$OUT"; command ln "$@"; r=$?; command mv "$OUT" "$OUT.moved"; return $r; fi'
      const { stderr, work } = await runCompressRace(root, userland, { link: 'return 1', ln: `if [ "$1" != -s ]; then return 1; fi; ${moveAway}` })
      assert.deepEqual(await readdir(join(work, 'out.tar.gz.moved')), [], `nothing is left in the folder (stderr: ${stderr})`)
    })
  })

  test(`compress (${userland}) keeps an entry that replaces the claim while the job cleans up`, async () => {
    await withTempDir(async (root) => {
      // The move fails; the competitor replaces the claim after the trap has looked at it: the second
      // time readlink answers "still ours", the entry is swapped right behind it
      const { status, work } = await runCompressRace(root, userland, {
        ...NO_HARD_LINKS_SH,
        mv: 'return 1',
        readlink:
          'n=$(cat "$OUT.n" 2>/dev/null); echo "x$n" > "$OUT.n"; if [ "$n" = xx ]; then command readlink "$@"; command rm -f "$OUT"; printf competitor > "$OUT"; return 0; fi'
      })
      assert.notEqual(status, 0)
      assert.equal(await readFile(join(work, 'out.tar.gz'), 'utf8'), 'competitor', 'the competing file is kept')
      assert.deepEqual((await readdir(work)).sort(), ['data.txt', 'out.tar.gz', 'out.tar.gz.n'])
    })
  })
}

// ---- Extract of a single .gz in "keep existing" mode: the file appears while gzip runs ----

async function runGzKeepRace(
  root: string,
  userland: 'host' | 'busybox',
  competitor: Competitor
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
      const { status, stderr, work } = await runGzKeepRace(root, userland, { link: create, ln: create, mv: create })
      assert.equal(status, 1, `the lost race is reported, not silent (stderr: ${stderr})`)
      assert.ok(stderr.includes('already exists'), `stderr names the kept file: ${stderr}`)
      assert.equal(await readFile(join(work, 'data.txt'), 'utf8'), 'competitor', 'the existing file is kept')
      assert.deepEqual((await readdir(work)).sort(), ['data.txt', 'data.txt.gz'], 'the archive stays, no temp left')
    })
  })

  test(`extract .gz keep (${userland}) without hard links still writes the file`, async () => {
    await withTempDir(async (root) => {
      const { status, stderr, work } = await runGzKeepRace(root, userland, NO_HARD_LINKS_SH)
      assert.equal(status, 0, `extract succeeds (stderr: ${stderr})`)
      assert.equal(await readFile(join(work, 'data.txt'), 'utf8'), 'extracted')
      assert.deepEqual((await readdir(work)).sort(), ['data.txt', 'data.txt.gz'])
    })
  })

  test(`extract .gz keep (${userland}) without hard links leaves no empty file when the move is interrupted`, async () => {
    await withTempDir(async (root) => {
      const { status, work } = await runGzKeepRace(root, userland, { ...NO_HARD_LINKS_SH, mv: 'kill -TERM $$' })
      assert.notEqual(status, 0, 'the interrupted command fails')
      assert.deepEqual(await readdir(work), ['data.txt.gz'], 'nothing is left under the name, so a later run extracts it')
    })
  })
}
