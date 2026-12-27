import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// node:test's own `test` takes options (skip); orca/testing re-exports it with a narrower type.
import { test as nodeTest } from 'node:test'
import { assert, test } from 'orca/testing'
import {
  buildCompressCommand,
  buildExtractCheckCommand,
  buildExtractCommand,
  type ExtractCheckPlan,
  parseExtractCheckOutput,
  resolveArchiveName
} from '../src/worker/archive-commands.ts'

test('buildCompressCommand builds safe zip command with POSIX escaping', () => {
  const plan = buildCompressCommand('/var/www/app', ['my folder', "a'b;$(whoami)"], 'backup', 'zip', { nonce: 'n1' })
  assert.equal(plan.outputPath, '/var/www/app/backup.zip')
  assert.ok(plan.command.includes("cd '/var/www/app'"))
  assert.ok(plan.command.includes(`zip -r -q "$sftpb_tmp" -- 'my folder' 'a'\\''b;$(whoami)'`))
  assert.ok(plan.command.includes("sftpb_tmp='.backup.zip.n1.tmp.zip'"), 'zip writes a temp file that ends in .zip')
  assert.ok(plan.command.includes('mv -f $sftpb_T -- "$sftpb_tmp" "$sftpb_out"'), 'moves to the exact name (-T)')
})

test('buildCompressCommand supports tar.gz, preserves the extension and refuses to replace without permission', () => {
  const plan = buildCompressCommand('/root', ['logs'], 'logs.tar.gz', 'tar.gz')
  assert.equal(plan.outputPath, '/root/logs.tar.gz')
  assert.ok(plan.command.includes(`tar -czf "$sftpb_tmp" -- 'logs'`))
  assert.ok(plan.command.includes('already exists'), 'without replace, an existing target stops the command')
  const replace = buildCompressCommand('/root', ['logs'], 'logs.tar.gz', 'tar.gz', { replace: true })
  assert.ok(!replace.command.includes('already exists'))
})

test('buildCompressCommand rejects traversal names and an archive that equals one of its inputs', () => {
  assert.throws(() => buildCompressCommand('/root', ['../etc'], 'bad', 'zip'))
  assert.throws(() => buildCompressCommand('/root', ['a/b'], 'bad', 'zip'))
  assert.throws(() => resolveArchiveName('/root', ['x.tar.gz'], 'x.tar.gz', 'tar.gz'), /would replace one of the items/)
  assert.throws(() => resolveArchiveName('/root', ['x.tar.gz'], 'x', 'tar.gz'), /would replace one of the items/)
  assert.throws(() => resolveArchiveName('/root', ['x.zip'], 'x', 'zip'), /would replace one of the items/)
  assert.equal(resolveArchiveName('/root', ['x.tar.gz'], 'x', 'zip').finalName, 'x.zip')
})

test('buildExtractCommand picks the keep/overwrite flag per tool and keeps the subfolder option', () => {
  const zipKeep = buildExtractCommand('/tmp/release.zip', '/tmp', true)
  assert.equal(zipKeep.archiveType, 'zip')
  assert.equal(zipKeep.destinationDir, '/tmp/release')
  assert.ok(zipKeep.command.includes("mkdir -p '/tmp/release'"))
  assert.ok(zipKeep.command.includes("unzip -n -q '/tmp/release.zip' -d '/tmp/release'"), 'keep is the default')
  const zipOver = buildExtractCommand('/tmp/release.zip', '/tmp', true, { mode: 'overwrite' })
  assert.ok(zipOver.command.includes("unzip -o -q '/tmp/release.zip' -d '/tmp/release'"))
  assert.equal(buildExtractCommand('/tmp/release.zip', '/tmp', true, { subfolderName: 'release-2' }).destinationDir, '/tmp/release-2')
  assert.throws(() => buildExtractCommand('/tmp/release.zip', '/tmp', true, { subfolderName: '..' }))

  const tgzOver = buildExtractCommand('/data/site.tar.gz', '/data', false, { mode: 'overwrite' })
  assert.equal(tgzOver.archiveType, 'tar.gz')
  assert.equal(tgzOver.destinationDir, '/data')
  assert.ok(tgzOver.command.includes("tar -xzf '/data/site.tar.gz' -C '/data'"))
  const tgzKeep = buildExtractCommand('/data/site.tar.gz', '/data', false, { mode: 'keep' })
  assert.ok(tgzKeep.command.includes(`tar --skip-old-files -xzf '/data/site.tar.gz' -C '/data'`), 'GNU tar skips silently')
  assert.ok(tgzKeep.command.includes(`xargs -0 -r tar -k -xzf '/data/site.tar.gz' -C '/data'`), 'busybox: only new entries')
  assert.ok(tgzKeep.command.includes(`tar -tzf '/data/site.tar.gz' > "$sftpb_list"`), 'busybox lists with the same compression')
  assert.ok(tgzKeep.command.includes(`  tar -k -xzf '/data/site.tar.gz' -C '/data'\nfi`), 'bsdtar keeps silently with -k')
  assert.ok(buildExtractCommand('/d/a.tar.bz2', '/d', false, { mode: 'keep' }).command.includes('-xjf'))
  assert.ok(buildExtractCommand('/d/a.tar.xz', '/d', false, { mode: 'keep' }).command.includes('-xJf'))

  assert.ok(buildExtractCommand('/d/a.7z', '/d', false, { mode: 'keep' }).command.includes("7z x -aos -y '/d/a.7z' -o'/d'"))
  assert.ok(buildExtractCommand('/d/a.7z', '/d', false, { mode: 'overwrite' }).command.includes("7z x -y '/d/a.7z' -o'/d'"))
  const rarKeep = buildExtractCommand('/d/a.rar', '/d', false, { mode: 'keep' }).command
  assert.ok(rarKeep.includes("unrar x -o- '/d/a.rar' '/d'/") && rarKeep.includes('7z x -aos -y'))
  const rarOver = buildExtractCommand('/d/a.rar', '/d', false, { mode: 'overwrite' }).command
  assert.ok(rarOver.includes("unrar x -o+ '/d/a.rar' '/d'/") && rarOver.includes('7z x -y'))

  const gzPlan = buildExtractCommand('/data/dump.sql.gz', '/data', false, { mode: 'overwrite', nonce: 'n2' })
  assert.equal(gzPlan.archiveType, 'gz')
  assert.ok(!gzPlan.command.includes("> '/data/dump.sql'"), 'never redirect straight into the target')
  assert.ok(gzPlan.command.includes(`gzip -dc '/data/dump.sql.gz' > "$sftpb_tmp"`))
  assert.ok(gzPlan.command.includes("sftpb_tmp='/data/.dump.sql.n2.part'"))
})

/** Runs a check command with /bin/sh, optionally with a different PATH. */
function runCheck(plan: ExtractCheckPlan, path?: string) {
  const stdout = execFileSync('/bin/sh', ['-c', plan.command], {
    encoding: 'utf8',
    env: path ? { ...process.env, PATH: path } : process.env
  })
  return parseExtractCheckOutput(stdout, plan)
}

/** `7z l -slt` output as printed by 7-Zip 23.01 (the block before "----------" describes the archive). */
const SEVEN_ZIP_SLT = `
7-Zip 23.01 (x64) : Copyright (c) 1999-2023 Igor Pavlov : 2023-06-20
 64-bit locale=C.UTF-8 Threads:16 OPEN_MAX:1048576

Scanning the drive for archives:
1 file, 209 bytes (1 KiB)

Listing archive: a.7z

--
Path = a.7z
Type = 7z
Physical Size = 209
Headers Size = 190
Method = LZMA2:12
Solid = +
Blocks = 1

----------
Path = pkg
Size = 0
Packed Size = 0
Modified = 2026-12-03 16:15:50.6996890
Attributes = D drwxrwxr-x
CRC =
Encrypted = -
Method =
Block =

Path = pkg/keep.txt
Size = 9
Packed Size = 19
Modified = 2026-12-03 16:15:50.6996890
Attributes = A -rw-rw-r--
CRC = 68B368E1
Encrypted = -
Method = LZMA2:12
Block = 0

Path = pkg/sub/fresh.txt
Size = 6
Packed Size =
Modified = 2026-12-03 16:15:50.6996890
Attributes = A -rw-rw-r--
CRC = FBC327C2
Encrypted = -
Method = LZMA2:12
Block = 0
`

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'sftp-commander-archive-cmd-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function linkTools(binDir: string, tools: string[]): Promise<void> {
  await mkdir(binDir, { recursive: true })
  for (const tool of tools) {
    const real = execFileSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim()
    await symlink(real, join(binDir, tool))
  }
}

/** Writes an executable stub that prints `output` and exits with `rc`. */
async function writeStub(binDir: string, name: string, output: string, rc = 0): Promise<void> {
  await mkdir(binDir, { recursive: true })
  await writeFile(join(binDir, `${name}.out`), output)
  const script = `#!/bin/sh\ncat '${join(binDir, `${name}.out`)}'\nexit ${rc}\n`
  await writeFile(join(binDir, name), script)
  await chmod(join(binDir, name), 0o755)
}

test('extract check parses 7z -slt and unrar lb listings (header block skipped) and reports failures', async () => {
  await withTempDir(async (dir) => {
    const bin = join(dir, 'bin')
    const work = join(dir, 'work')
    await mkdir(join(work, 'pkg'), { recursive: true })
    await writeFile(join(work, 'a.7z'), 'x') // named in the header block: must not count as an entry
    await writeFile(join(work, 'a.rar'), 'x')
    await writeFile(join(work, 'pkg', 'keep.txt'), 'local')
    // PATH holds only the stubs and the tools the script itself needs, so installed archivers cannot interfere.
    await linkTools(bin, ['head', 'sed', 'cat'])
    const path = bin

    await writeStub(bin, '7z', SEVEN_ZIP_SLT)
    const seven = runCheck(buildExtractCheckCommand(join(work, 'a.7z'), work, false), path)
    assert.equal(seven.checked, true)
    assert.equal(seven.entriesChecked, 3)
    assert.deepEqual(seven.conflicts, ['pkg/keep.txt'])

    // rar without unrar falls back to 7z, as the extraction does
    const rarVia7z = runCheck(buildExtractCheckCommand(join(work, 'a.rar'), work, false), path)
    assert.deepEqual(rarVia7z.conflicts, ['pkg/keep.txt'])

    await writeStub(bin, 'unrar', 'pkg\npkg/keep.txt\npkg/sub/fresh.txt\n')
    const rar = runCheck(buildExtractCheckCommand(join(work, 'a.rar'), work, false), path)
    assert.equal(rar.checked, true)
    assert.equal(rar.entriesChecked, 3)
    assert.deepEqual(rar.conflicts, ['pkg/keep.txt'])

    await writeStub(bin, '7z', SEVEN_ZIP_SLT.split('----------')[0], 2)
    const broken = runCheck(buildExtractCheckCommand(join(work, 'a.7z'), work, false), path)
    assert.equal(broken.checked, false)
    assert.equal(broken.uncheckedReason, 'listFailed')
  })
})

test('extract check: missing tool, unreadable archive, entry cap, conflict cap and a new target folder', async () => {
  await withTempDir(async (dir) => {
    const src = join(dir, 'src')
    const work = join(dir, 'work')
    await mkdir(src, { recursive: true })
    await mkdir(work, { recursive: true })
    const names = Array.from({ length: 205 }, (_, i) => `f${i}.txt`)
    for (const n of names) {
      await writeFile(join(src, n), 'archived')
      await writeFile(join(work, n), 'local')
    }
    execFileSync('tar', ['-cf', join(work, 'many.tar'), ...names], { cwd: src })
    execFileSync('zip', ['-q', join(work, 'many.zip'), ...names], { cwd: src })

    const all = runCheck(buildExtractCheckCommand(join(work, 'many.tar'), work, false))
    assert.equal(all.checked, true)
    assert.equal(all.conflictCount, 205)
    assert.equal(all.conflicts.length, 200, 'names are capped')
    assert.equal(all.truncated, false)

    const capped = runCheck(buildExtractCheckCommand(join(work, 'many.tar'), work, false, { maxEntries: 3 }))
    assert.equal(capped.checked, true)
    assert.equal(capped.truncated, true)
    assert.equal(capped.entriesChecked, 3)
    assert.equal(capped.conflictCount, 3)

    // Only the tools the script itself needs: no unzip, no python3.
    const bin = join(dir, 'minimal-bin')
    await linkTools(bin, ['head', 'sed'])
    const noTool = runCheck(buildExtractCheckCommand(join(work, 'many.zip'), work, false), bin)
    assert.equal(noTool.checked, false)
    assert.equal(noTool.uncheckedReason, 'toolMissing')

    await writeFile(join(work, 'broken.zip'), 'not a zip')
    const broken = runCheck(buildExtractCheckCommand(join(work, 'broken.zip'), work, false))
    assert.equal(broken.checked, false)
    assert.equal(broken.uncheckedReason, 'listFailed')

    const fresh = runCheck(buildExtractCheckCommand(join(work, 'many.zip'), work, true))
    assert.equal(fresh.checked, true)
    assert.equal(fresh.targetDir, join(work, 'many'))
    assert.equal(fresh.conflictCount, 0)
    assert.equal(fresh.suggestedSubfolder, 'many')
  })
})

test('zip without unzip: python3 lists the archive and "keep" leaves existing files alone', async () => {
  await withTempDir(async (dir) => {
    const src = join(dir, 'src')
    const work = join(dir, 'work')
    await mkdir(join(src, 'pkg'), { recursive: true })
    await mkdir(join(work, 'pkg'), { recursive: true })
    await writeFile(join(src, 'pkg', 'keep.txt'), 'archived')
    await writeFile(join(src, 'pkg', 'new.txt'), 'new')
    await writeFile(join(work, 'pkg', 'keep.txt'), 'local')
    execFileSync('zip', ['-q', '-r', join(work, 'a.zip'), 'pkg'], { cwd: src })
    const bin = join(dir, 'bin')
    await linkTools(bin, ['head', 'sed', 'mkdir', 'python3'])
    const env = { ...process.env, PATH: bin }

    const check = runCheck(buildExtractCheckCommand(join(work, 'a.zip'), work, false), bin)
    assert.equal(check.checked, true)
    assert.deepEqual(check.conflicts, ['pkg/keep.txt'])

    execFileSync('/bin/sh', ['-c', buildExtractCommand(join(work, 'a.zip'), work, false, { mode: 'keep' }).command], { env })
    assert.equal(await readFile(join(work, 'pkg', 'keep.txt'), 'utf8'), 'local')
    assert.equal(await readFile(join(work, 'pkg', 'new.txt'), 'utf8'), 'new')

    // A file that appears after the check for it, right before the archived one is written
    await rm(join(work, 'pkg', 'new.txt'))
    const command = buildExtractCommand(join(work, 'a.zip'), work, false, { mode: 'keep' }).command
    const racing = command.replace('import os, shutil', `import os\nseen = os.path.lexists\ndef lexists(p):\n    r = seen(p)\n    if p.endswith("new.txt") and not r: open(p, "w").write("appeared")\n    return r\nos.path.lexists = lexists\nimport os, shutil`)
    assert.notEqual(racing, command)
    execFileSync('/bin/sh', ['-c', racing], { env })
    assert.equal(await readFile(join(work, 'pkg', 'new.txt'), 'utf8'), 'appeared')
    execFileSync('/bin/sh', ['-c', buildExtractCommand(join(work, 'a.zip'), work, false, { mode: 'overwrite' }).command], { env })
    assert.equal(await readFile(join(work, 'pkg', 'keep.txt'), 'utf8'), 'archived')
  })
})

/** The busybox binary, or null when it is not installed (the tests that need it are skipped). */
const BUSYBOX = ((): string | null => {
  try {
    return execFileSync('/bin/sh', ['-c', 'command -v busybox'], { encoding: 'utf8' }).trim() || null
  } catch {
    return null
  }
})()
const needsBusybox = { skip: BUSYBOX ? false : 'busybox is not installed' }

/** Real busybox applets under their own names, as on Alpine. */
async function busyboxBin(dir: string): Promise<string> {
  if (!BUSYBOX) throw new Error('busybox is not installed')
  const bin = join(dir, 'busybox-bin')
  await mkdir(bin)
  for (const applet of ['tar', 'xargs', 'sed', 'tr', 'grep', 'mkdir', 'rm', 'gzip']) {
    await symlink(BUSYBOX, join(bin, applet))
  }
  return bin
}

nodeTest('keep existing with busybox tar: skips existing files silently, literal glob names, honest failure', needsBusybox, async () => {
  await withTempDir(async (dir) => {
    const bin = await busyboxBin(dir)
    const work = join(dir, 'work')
    await mkdir(join(work, 'pkg'), { recursive: true })
    const archive = join(dir, 'a.tar.gz')
    const script = [
      'import io, sys, tarfile',
      "t = tarfile.open(sys.argv[1], 'w:gz')",
      'def add(name, data=None):',
      '    i = tarfile.TarInfo(name)',
      '    if data is None:',
      '        i.type = tarfile.DIRTYPE; i.mode = 0o750; t.addfile(i)',
      '    else:',
      "        i.size = len(data); t.addfile(i, io.BytesIO(data))",
      "add('./pkg/'); add('./pkg/keep.txt', b'archived'); add('./pkg/fresh.txt', b'fresh')",
      "add('./pkg/a*b.txt', b'archived'); add('./pkg/axb.txt', b'axb')",
      "add('newdir/'); add('newdir/x.txt', b'x'); add('newdir/empty/')",
      't.close()'
    ].join('\n')
    execFileSync('python3', ['-I', '-c', script, archive])
    await writeFile(join(work, 'pkg', 'keep.txt'), 'local')
    await writeFile(join(work, 'pkg', 'a*b.txt'), 'local')
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` }
    const run = (archivePath: string) =>
      execFileSync('/bin/sh', ['-c', buildExtractCommand(archivePath, work, false, { mode: 'keep' }).command], {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']
      })

    run(archive) // must exit 0: everything that was asked for worked
    assert.equal(await readFile(join(work, 'pkg', 'keep.txt'), 'utf8'), 'local')
    assert.equal(await readFile(join(work, 'pkg', 'a*b.txt'), 'utf8'), 'local', '"*" in a name is not a wildcard')
    assert.equal(await readFile(join(work, 'pkg', 'axb.txt'), 'utf8'), 'axb')
    assert.equal(await readFile(join(work, 'pkg', 'fresh.txt'), 'utf8'), 'fresh')
    assert.equal(await readFile(join(work, 'newdir', 'x.txt'), 'utf8'), 'x')
    assert.equal(execFileSync('stat', ['-c', '%a', join(work, 'newdir', 'empty')], { encoding: 'utf8' }).trim(), '750')
    run(archive) // everything exists now: nothing to extract, still a success
    assert.equal(await readFile(join(work, 'pkg', 'keep.txt'), 'utf8'), 'local')
    assert.deepEqual((await readdir(work)).filter((n) => n.startsWith('.')), [], 'no temp files left')

    // An unreadable archive fails, and the message says existing files were left alone.
    await writeFile(join(dir, 'broken.tar.gz'), 'not an archive')
    assert.throws(() => run(join(dir, 'broken.tar.gz')), /left unchanged/)
    assert.equal(await readFile(join(work, 'pkg', 'keep.txt'), 'utf8'), 'local')
    assert.deepEqual((await readdir(work)).filter((n) => n.startsWith('.')), [])
  })
})

test('busybox keep-existing ends option parsing before the member names it passes to tar', () => {
  const plan = buildExtractCommand('/data/site.tar.gz', '/data', false, { mode: 'keep' })
  assert.ok(
    plan.command.includes(`| xargs -0 -r tar -k -xzf '/data/site.tar.gz' -C '/data' -- || {`),
    'member names from the archive follow "--", so none of them can be read as a tar option'
  )
})

test('busybox keep-existing branch: only missing members reach "tar -k", after "--", globs escaped (fake busybox tar, runs everywhere)', async () => {
  await withTempDir(async (dir) => {
    // A fake tar that answers like busybox tar, lists a fixed archive and records how it is run
    // to extract; the rest of the pipeline (sed, tr, xargs) is the system's.
    const work = join(dir, 'work')
    await mkdir(join(work, 'pkg'), { recursive: true })
    await writeFile(join(work, 'pkg', 'keep.txt'), 'local')
    const members = ['./pkg/', './pkg/keep.txt', './pkg/new.txt', './pkg/a*b.txt', '--to-command=touch PWNED', 'newdir/', 'newdir/x.txt', '../evil']
    const log = join(dir, 'tar.log')
    const bin = join(dir, 'bin')
    await mkdir(bin)
    const fakeTar = [
      '#!/bin/sh',
      'case "$1" in',
      '  --version) exit 1 ;;',
      "  --help) echo 'BusyBox v1.36.1 (2024-01-01) multi-call binary.'; exit 0 ;;",
      `  -t*) printf '%s\\n' ${members.map((m) => `'${m}'`).join(' ')}; exit 0 ;;`,
      'esac',
      `{ printf 'run'; for a in "$@"; do printf ' [%s]' "$a"; done; echo; } >> '${log}'`
    ].join('\n')
    await writeFile(join(bin, 'tar'), `${fakeTar}\n`)
    await chmod(join(bin, 'tar'), 0o755)

    const archive = join(dir, 'a.tar.gz')
    const plan = buildExtractCommand(archive, work, false, { mode: 'keep' })
    execFileSync('/bin/sh', ['-c', plan.command], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    assert.equal(
      await readFile(log, 'utf8'),
      `run [-k] [-xzf] [${archive}] [-C] [${work}] [--] [./pkg/new.txt] [./pkg/a\\*b.txt] [--to-command=touch PWNED] [newdir/]\n`,
      'one "tar -k" run with only the members that do not exist yet, a new folder once, ".." dropped'
    )
    assert.deepEqual((await readdir(work)).filter((n) => n.startsWith('.')), [], 'the member list is removed')
  })
})

nodeTest('keep existing with busybox tar: a member named like an option is extracted as a file, never run', needsBusybox, async () => {
  await withTempDir(async (dir) => {
    const bin = await busyboxBin(dir)
    // A member whose name is a busybox tar option: with FEATURE_TAR_TO_COMMAND it would pipe every
    // extracted file to `sh -c "touch PWNED"` if tar read it as an option.
    const member = '--to-command=touch PWNED'
    const src = join(dir, 'src')
    await mkdir(src)
    await writeFile(join(src, member), 'payload')
    await writeFile(join(src, 'plain.txt'), 'plain')
    const archive = join(dir, 'evil.tar')
    execFileSync('tar', ['-cf', archive, '--', member, 'plain.txt'], { cwd: src })
    execFileSync('gzip', ['-k', archive])
    for (const path of [archive, `${archive}.gz`]) {
      const work = join(dir, `work-${path.endsWith('.gz') ? 'tgz' : 'tar'}`)
      const cwd = join(dir, `cwd-${path.endsWith('.gz') ? 'tgz' : 'tar'}`)
      await mkdir(work)
      await mkdir(cwd)
      execFileSync('/bin/sh', ['-c', buildExtractCommand(path, work, false, { mode: 'keep' }).command], {
        cwd,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        stdio: ['ignore', 'pipe', 'pipe']
      })
      assert.deepEqual(await readdir(cwd), [], 'nothing ran in the working directory')
      assert.ok(!(await readdir(work)).includes('PWNED'), 'nothing ran in the target directory')
      assert.equal(await readFile(join(work, member), 'utf8'), 'payload', 'the member is extracted as a file')
      assert.equal(await readFile(join(work, 'plain.txt'), 'utf8'), 'plain')
    }
  })
})
