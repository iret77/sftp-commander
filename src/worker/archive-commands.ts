import { randomBytes } from 'node:crypto'
import {
  detectArchiveType,
  posixBasename,
  posixDirname,
  posixJoin,
  shellQuotePosix,
  stripArchiveExtension
} from '../shared/file-utils.ts'
import { t } from '../shared/i18n/index.ts'
import type { ArchiveFormat, ArchiveType, ExtractCheckResult, ExtractMode } from '../shared/types.ts'
import type { ClaimPath } from './running-command.ts'

export interface ArchiveCommandPlan {
  command: string
  outputPath: string
  format: ArchiveFormat
  /** Temp files the command may leave behind when it is killed (removed on cancel). */
  tempPaths: string[]
  /** Names the command may leave claimed when it is killed (removed on cancel while still its own). */
  claims: ClaimPath[]
}

export interface ExtractCommandPlan {
  command: string
  destinationDir: string
  archiveType: ArchiveType
  /** Temp files the command may leave behind when it is killed (removed on cancel). */
  tempPaths: string[]
  /** Names the command may leave claimed when it is killed (removed on cancel while still its own). */
  claims: ClaimPath[]
}

export interface ExtractCheckPlan {
  command: string
  nonce: string
  archiveType: ArchiveType
  targetDir: string
}

/** Archive entries the conflict check looks at before it reports "and more". */
export const EXTRACT_CHECK_MAX_ENTRIES = 100_000
/** Conflicting paths returned by name (the total is still counted). */
export const EXTRACT_CHECK_MAX_LISTED = 200
const MAX_NAME_SUGGESTIONS = 999

/**
 * Shell snippet that prints a (translated) message to stderr. The message is single-quote escaped
 * and printed through `printf '%s\n'`, so quotes, `$`, backslashes or `%` in a translation are
 * printed literally and can never end the string or inject a command.
 */
function stderrLine(message: string): string {
  return `printf '%s\\n' ${shellQuotePosix(message)} >&2`
}

/** Random token for temp file names and output markers (hex only, safe inside shell code and regexes). */
function newNonce(): string {
  return randomBytes(8).toString('hex')
}

/** Removes the temp file on any exit, also when the command is interrupted or the session drops. */
function cleanupTrap(varName: string): string {
  return [
    `trap 'rm -f -- "$${varName}"' EXIT`,
    `trap 'exit 129' HUP`,
    `trap 'exit 130' INT`,
    `trap 'exit 143' TERM`
  ].join('\n')
}

function validateSingleName(name: string): boolean {
  return Boolean(name) && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0')
}

/**
 * Resolves the final archive file name (adds the extension) and validates it. Refuses a name
 * that equals one of the items being compressed: the archive would replace its own input.
 */
export function resolveArchiveName(
  cwd: string,
  names: string[],
  archiveName: string,
  format: ArchiveFormat
): { finalName: string; outputPath: string } {
  if (!names.length) {
    throw new Error(t('worker.archive.noItems'))
  }
  for (const name of names) {
    if (!validateSingleName(name)) {
      throw new Error(t('worker.archive.invalidItemName', { name }))
    }
  }
  const cleanName = archiveName.trim().replace(/^\/+/, '')
  if (!validateSingleName(cleanName)) {
    throw new Error(t('worker.archive.invalidArchiveName'))
  }

  const finalName =
    format === 'zip'
      ? cleanName.toLowerCase().endsWith('.zip')
        ? cleanName
        : `${cleanName}.zip`
      : cleanName.toLowerCase().endsWith('.tar.gz') || cleanName.toLowerCase().endsWith('.tgz')
        ? cleanName
        : `${cleanName}.tar.gz`

  if (names.includes(finalName)) {
    throw new Error(t('worker.archive.outputIsInput', { name: finalName }))
  }
  return { finalName, outputPath: posixJoin(cwd, finalName) }
}

/** Splits "name.tar.gz" into ["name", ".tar.gz"] for archive suffixes, else at the last dot. */
function splitArchiveName(name: string): [string, string] {
  const lower = name.toLowerCase()
  for (const suffix of ['.tar.gz', '.tar.bz2', '.tar.xz', '.tgz', '.zip']) {
    if (lower.endsWith(suffix) && lower.length > suffix.length) {
      return [name.slice(0, name.length - suffix.length), name.slice(name.length - suffix.length)]
    }
  }
  const dot = name.lastIndexOf('.')
  return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
}

/** Returns the first of "name-2.zip", "name-3.zip", ... for which `exists` is false. */
export async function suggestFreeArchiveName(
  finalName: string,
  exists: (name: string) => Promise<boolean>
): Promise<string | null> {
  const [stem, ext] = splitArchiveName(finalName)
  for (let i = 2; i <= MAX_NAME_SUGGESTIONS; i++) {
    const candidate = `${stem}-${i}${ext}`
    if (!(await exists(candidate))) return candidate
  }
  return null
}

/**
 * Shell code that moves the finished "$sftpb_tmp" to "$sftpb_out" (same folder) without replacing an
 * entry another process created there meanwhile; a lost race keeps that entry and exits 1 with the
 * usual "already exists" message, so it is never silent. Every step publishes to the exact name, never
 * into a folder that appears there, and never opens what is at the name (dash and BusyBox ash open an
 * existing FIFO for writing even under `set -C`, which would hang the job). Works with GNU coreutils,
 * BusyBox and BSD userlands; `tempBaseName` is the temp file's own name, `outPath` the full path of
 * "$sftpb_out" (for messages), `nonce` the job's random token.
 * 1. `link` (link(2) without the directory or symlink handling of `ln`) creates a hard link and fails
 *    atomically when the name is taken. Where no `link` utility exists, `ln -n` is used, with `-T` where
 *    ln has it (GNU, BusyBox) so it never links into a folder; elsewhere a link that landed inside a
 *    folder at the name is removed again.
 * 2. Without hard links (some FUSE or network mounts), the name is claimed with a dangling symlink whose
 *    target names this job (inside a folder that does not exist, so nothing can be created through it);
 *    creating it is atomic. The temp file then replaces that claim with
 *    `mv -f -T` where mv has `-T` (GNU, BusyBox), so it never moves into a folder. Remaining window: a
 *    process that deletes the claim and creates its own entry before the `mv` has that entry replaced.
 *    Where mv has no `-T` (macOS), a folder there receives the archive, which is then removed from it.
 * 3. Without symlinks either, `mv -n` does the move; GNU mv uses renameat2(RENAME_NOREPLACE) for it where
 *    the file system supports that (coreutils >= 8.30). Others (BusyBox) look first and then rename: an
 *    entry created between those two system calls is replaced; no shell tool offers more there.
 * The claim is tracked: the EXIT trap removes it while it is still this job's symlink, so an
 * interrupted or failed move never leaves anything under the final name; when the job is killed
 * before its trap runs, cancel does the same (the plan's `claims`). The trap moves the claim to a
 * private name before it looks and deletes, so an entry that replaces it at that moment is put back.
 * `readlink` gets no `--` (small BusyBox builds do not take it): "$sftpb_out" starts with "/" or "./".
 */
/** Target of the symlink that claims a final name for the job with this nonce (see moveIntoPlaceNoClobber). */
function claimTarget(nonce: string): string {
  return `.sftpc-claim-${nonce}/sftpc-claim-${nonce}`
}

function moveIntoPlaceNoClobber(finalName: string, tempBaseName: string, outPath: string, nonce: string): string {
  const existsTest = `{ [ -e "$sftpb_out" ] || [ -L "$sftpb_out" ]; }`
  const isFolder = `{ [ -d "$sftpb_out" ] && [ ! -L "$sftpb_out" ]; }`
  const existsLine = stderrLine(t('worker.archive.targetExists', { name: finalName }))
  const folderLine = stderrLine(t('worker.archive.targetIsFolder', { name: finalName }))
  const claimBase = `sftpc-claim-${nonce}`
  const keptLine = stderrLine(
    t('worker.archive.keptInFolder', { name: finalName, path: posixJoin(outPath, tempBaseName) })
  )
  // Finds -T in the usage text: an option line (GNU, BusyBox ln) or "[-finT]" (BusyBox mv)
  const optionT = (tool: string): string => `LC_ALL=C ${tool} --help 2>&1 | grep -e '[[:space:]]-T' -e 'T]' >/dev/null 2>&1`
  return [
    `sftpb_ph=; sftpb_T=; sftpb_lT=`,
    `sftpb_own() { [ -n "$sftpb_ph" ] && [ -L "$1" ] && [ "$(readlink "$1" 2>/dev/null)" = "$sftpb_ph" ]; }`,
    `sftpb_drop() {`,
    `  sftpb_own "$sftpb_out" || return 0`,
    `  sftpb_aside="\${sftpb_out%/*}"/.${claimBase}`,
    `  command mv -f $sftpb_T -- "$sftpb_out" "$sftpb_aside" 2>/dev/null || return 0`,
    `  if sftpb_own "$sftpb_aside"; then rm -f -- "$sftpb_aside"`,
    `  else command mv -n $sftpb_T -- "$sftpb_aside" "$sftpb_out" 2>/dev/null; fi`,
    `}`,
    `trap 'rm -f -- "$sftpb_tmp"; sftpb_drop' EXIT`,
    `if ${optionT('ln')}; then sftpb_lT=-T; fi`,
    `sftpb_ln=`,
    `if command -v link >/dev/null 2>&1; then`,
    `  if link "$sftpb_tmp" "$sftpb_out" 2>/dev/null; then sftpb_ln=1; fi`,
    `elif ln -n $sftpb_lT -- "$sftpb_tmp" "$sftpb_out" 2>/dev/null; then`,
    `  if [ "$sftpb_out" -ef "$sftpb_tmp" ]; then sftpb_ln=1`,
    `  else rm -f -- "$sftpb_out"/${shellQuotePosix(tempBaseName)}; ${folderLine}; exit 1`,
    `  fi`,
    `fi`,
    `if [ -n "$sftpb_ln" ]; then`,
    `  rm -f -- "$sftpb_tmp"`,
    `elif ${existsTest}; then`,
    `  if ${isFolder}; then ${folderLine}; else ${existsLine}; fi; exit 1`,
    `else`,
    `  if ${optionT('mv')}; then sftpb_T=-T; fi`,
    `  sftpb_ph=${claimTarget(nonce)}`,
    `  if command -v readlink >/dev/null 2>&1 && ln -s $sftpb_lT "$sftpb_ph" "$sftpb_out" 2>/dev/null; then`,
    `    if ! sftpb_own "$sftpb_out"; then`,
    // ln put the claim into a folder that took the name meanwhile: remove that link of ours again
    `      if sftpb_own "$sftpb_out"/${claimBase}; then rm -f -- "$sftpb_out"/${claimBase}; fi`,
    `      if ${isFolder}; then ${folderLine}; else ${existsLine}; fi; exit 1`,
    `    fi`,
    `    mv -f $sftpb_T -- "$sftpb_tmp" "$sftpb_out"`,
    `  elif ${existsTest}; then`,
    `    sftpb_ph=`,
    `    if ${isFolder}; then ${folderLine}; else ${existsLine}; fi; exit 1`,
    `  else`,
    `    sftpb_ph=`,
    `    mv -n $sftpb_T -- "$sftpb_tmp" "$sftpb_out" 2>/dev/null`,
    `  fi`,
    `  if [ -e "$sftpb_tmp" ] || [ -L "$sftpb_tmp" ]; then`,
    `    if ${isFolder}; then ${folderLine}; elif ${existsTest} && ! sftpb_own "$sftpb_out"; then ${existsLine}; fi`,
    `    exit 1`,
    `  fi`,
    `  if ${isFolder}; then`,
    `    if rm -f -- "$sftpb_out"/${shellQuotePosix(tempBaseName)}; then ${folderLine}; else ${keptLine}; fi; exit 1`,
    `  fi`,
    `  sftpb_ph=`,
    `fi`
  ].join('\n')
}

/**
 * Builds a POSIX shell command to compress one or more relative names inside `cwd`.
 * Every path argument is strictly single-quote escaped to prevent command injection.
 *
 * The archive is written to a new hidden temp file next to the target and moved into place only
 * when the archiver succeeded, so a failed run never leaves a partial archive under the final name
 * and never damages an existing one. Without `replace`, an existing target is never touched; with
 * `replace`, it is replaced by a fresh archive (zip would otherwise add to the old one).
 */
export function buildCompressCommand(
  cwd: string,
  names: string[],
  archiveName: string,
  format: ArchiveFormat,
  options: { replace?: boolean; nonce?: string } = {}
): ArchiveCommandPlan {
  const { finalName, outputPath } = resolveArchiveName(cwd, names, archiveName, format)
  const nonce = options.nonce || newNonce()
  // zip appends ".zip" to an output name without it, so the temp name keeps the real extension.
  const tempName = `.${finalName.slice(0, 100)}.${nonce}.tmp${format === 'zip' ? '.zip' : '.tar.gz'}`
  const quotedItems = names.map((n) => shellQuotePosix(n)).join(' ')
  const tool = format === 'zip' ? 'zip' : 'tar'
  const archiveCmd =
    format === 'zip'
      ? `zip -r -q "$sftpb_tmp" -- ${quotedItems}`
      : `tar -czf "$sftpb_tmp" -- ${quotedItems}`
  const existsTest = `{ [ -e "$sftpb_out" ] || [ -L "$sftpb_out" ]; }`

  const command = [
    `cd ${shellQuotePosix(cwd)} || exit 1`,
    `command -v ${tool} >/dev/null 2>&1 || { ${stderrLine(t('worker.archive.toolMissingOnServer', { tool }))}; exit 127; }`,
    // "./" keeps a name that starts with "-" from being read as an option (`link` has no "--")
    `sftpb_out=${shellQuotePosix(`./${finalName}`)}`,
    `sftpb_tmp=${shellQuotePosix(tempName)}`,
    `if [ -d "$sftpb_out" ]; then ${stderrLine(t('worker.archive.targetIsFolder', { name: finalName }))}; exit 1; fi`,
    options.replace
      ? ':'
      : `if ${existsTest}; then ${stderrLine(t('worker.archive.targetExists', { name: finalName }))}; exit 1; fi`,
    `if [ -e "$sftpb_tmp" ] || [ -L "$sftpb_tmp" ]; then exit 1; fi`,
    cleanupTrap('sftpb_tmp'),
    archiveCmd + ' || exit $?',
    options.replace
      ? `mv -f -- "$sftpb_tmp" "$sftpb_out"`
      : moveIntoPlaceNoClobber(finalName, tempName, outputPath, nonce)
  ].join('\n')
  const claims = options.replace ? [] : [{ path: outputPath, target: claimTarget(nonce) }]
  return { command, outputPath, format, tempPaths: [posixJoin(cwd, tempName)], claims }
}

function resolveExtractTarget(
  archivePath: string,
  destinationDir: string | undefined,
  createSubfolder: boolean,
  subfolderName?: string
): { filename: string; archiveType: ArchiveType; baseDir: string; targetDir: string } {
  const filename = posixBasename(archivePath)
  const archiveType = detectArchiveType(filename)
  if (!archiveType) {
    throw new Error(t('worker.archive.unsupportedExtension', { name: filename }))
  }
  const baseDir = destinationDir || posixDirname(archivePath)
  let folder = stripArchiveExtension(filename)
  if (subfolderName !== undefined) {
    const clean = subfolderName.trim()
    if (!validateSingleName(clean)) {
      throw new Error(t('worker.archive.invalidFolderName', { name: subfolderName }))
    }
    folder = clean
  }
  const targetDir = createSubfolder ? posixJoin(baseDir, folder) : baseDir
  return { filename, archiveType, baseDir, targetDir }
}

/**
 * Python fallback for "keep existing" when unzip is missing: extracts every member except those
 * whose target already exists as a file. The target path is computed like zipfile itself does it
 * (empty, "." and ".." components dropped); a file is only ever created, never opened for replacing.
 */
const PY_ZIP_EXTRACT_KEEP = [
  'import os, shutil, sys, zipfile',
  'z = zipfile.ZipFile(sys.argv[1])',
  'for m in z.infolist():',
  "    a = os.sep.join(x for x in m.filename.split('/') if x not in ('', '.', '..'))",
  '    p = os.path.join(sys.argv[2], a)',
  '    if not a or (os.path.lexists(p) and not os.path.isdir(p)):',
  '        continue',
  '    if m.is_dir():',
  '        os.makedirs(p, exist_ok=True)',
  '        continue',
  '    os.makedirs(os.path.dirname(p), exist_ok=True)',
  '    with z.open(m) as src:',
  '        try:',
  "            dst = open(p, 'xb')",
  '        except FileExistsError:',
  '            continue',
  '        with dst:',
  '            shutil.copyfileobj(src, dst)'
].join('\n')

const PY_ZIP_LIST = ['import sys, zipfile', 'for n in zipfile.ZipFile(sys.argv[1]).namelist():', '    print(n)'].join(
  '\n'
)

/**
 * Builds a POSIX shell command to extract an archive into `destinationDir` (or a new subfolder).
 *
 * `mode` decides what happens to files that already exist in the target: 'keep' (default) leaves
 * them untouched and extracts the rest, 'overwrite' replaces them. A single `.gz` file is
 * decompressed into a temp file and moved into place only on success, so a failing gzip never
 * truncates an existing file.
 */
export function buildExtractCommand(
  archivePath: string,
  destinationDir?: string,
  createSubfolder = false,
  options: { mode?: ExtractMode; subfolderName?: string; nonce?: string } = {}
): ExtractCommandPlan {
  const { filename, archiveType, targetDir } = resolveExtractTarget(
    archivePath,
    destinationDir,
    createSubfolder,
    options.subfolderName
  )
  const keep = (options.mode ?? 'keep') === 'keep'

  const quotedArchive = shellQuotePosix(archivePath)
  const quotedTarget = shellQuotePosix(targetDir)
  const sevenZipFlags = keep ? '-aos -y' : '-y'

  const nonce = options.nonce || newNonce()
  const tempPaths: string[] = []
  const claims: ClaimPath[] = []

  const tarExtract = (flags: string): string => {
    const plain = `tar ${flags} ${quotedArchive} -C ${quotedTarget}`
    if (!keep) return plain
    const keptNote = stderrLine(t('worker.archive.keptWithErrors'))
    const listFile = posixJoin(targetDir, `.${stripArchiveExtension(filename).slice(0, 100)}.${nonce}.list`)
    tempPaths.push(listFile)
    return [
      // GNU tar: -k reports every existing file as an error; --skip-old-files skips silently.
      `if tar --version 2>/dev/null | grep 'GNU tar' >/dev/null 2>&1; then`,
      `  tar --skip-old-files ${flags} ${quotedArchive} -C ${quotedTarget}`,
      `elif { tar --version; tar --help; } 2>&1 | grep -i busybox >/dev/null 2>&1; then`,
      // busybox tar: -k keeps existing files but exits with "File exists", and -X/--exclude are
      // optional build features. So extract only the entries that do not exist yet, named as
      // positional members (glob characters escaped, as busybox matches them with fnmatch).
      // A new folder is named once; its contents come with it. -k stays as a safety net.
      // The names come from the archive: "--" ends option parsing before them, as busybox tar
      // (getopt_long, which permutes) would otherwise read a member like "--to-command=..." as an option.
      `  sftpb_list=${shellQuotePosix(listFile)}`,
      `  (set -C; : > "$sftpb_list") || exit 1`,
      cleanupTrap('sftpb_list').replace(/^/gm, '  '),
      `  if tar ${flags.replace('x', 't')} ${quotedArchive} > "$sftpb_list" 2>/dev/null; then`,
      `    sftpb_t=${quotedTarget}; sftpb_d=`,
      `    while IFS= read -r p || [ -n "$p" ]; do`,
      `      q=$p`,
      `      while :; do case "$q" in /*) q=\${q#/} ;; */) q=\${q%/} ;; *) break ;; esac; done`,
      `      case "/$q/" in */../*) continue ;; esac`,
      `      [ -n "$q" ] || continue`,
      `      if [ -n "$sftpb_d" ]; then case "$q" in "$sftpb_d"/*) continue ;; esac; fi`,
      `      if [ -e "$sftpb_t/$q" ] || [ -L "$sftpb_t/$q" ]; then continue; fi`,
      `      case "$p" in */) sftpb_d=$q ;; esac`,
      `      printf '%s\\n' "$p"`,
      `    done < "$sftpb_list" | sed 's/[][*?\\\\]/\\\\&/g' | tr '\\n' '\\000' | xargs -0 -r tar -k ${flags} ${quotedArchive} -C ${quotedTarget} -- || { ${keptNote}; exit 1; }`,
      `  else`,
      // The archive could not be listed: plain -k, and say that existing files were kept.
      `    tar -k ${flags} ${quotedArchive} -C ${quotedTarget} || { ${keptNote}; exit 1; }`,
      `  fi`,
      `else`,
      // bsdtar (macOS) and others: -k keeps existing files silently.
      `  tar -k ${flags} ${quotedArchive} -C ${quotedTarget}`,
      `fi`
    ].join('\n')
  }

  let extractCmd: string
  switch (archiveType) {
    case 'zip':
      extractCmd = keep
        ? `(command -v unzip >/dev/null 2>&1 && unzip -n -q ${quotedArchive} -d ${quotedTarget}) || (command -v python3 >/dev/null 2>&1 && python3 -c ${shellQuotePosix(PY_ZIP_EXTRACT_KEEP)} ${quotedArchive} ${quotedTarget}) || { ${stderrLine(t('worker.archive.toolNotFound', { tool: 'unzip' }))}; exit 127; }`
        : `(command -v unzip >/dev/null 2>&1 && unzip -o -q ${quotedArchive} -d ${quotedTarget}) || (command -v python3 >/dev/null 2>&1 && python3 -m zipfile -e ${quotedArchive} ${quotedTarget}) || { ${stderrLine(t('worker.archive.toolNotFound', { tool: 'unzip' }))}; exit 127; }`
      break
    case 'tar.gz':
    case 'tgz':
      extractCmd = tarExtract('-xzf')
      break
    case 'tar':
      extractCmd = tarExtract('-xf')
      break
    case 'tar.bz2':
      extractCmd = tarExtract('-xjf')
      break
    case 'tar.xz':
      extractCmd = tarExtract('-xJf')
      break
    case 'gz': {
      const outName = stripArchiveExtension(filename)
      const outFile = posixJoin(targetDir, outName)
      const tempName = `.${outName.slice(0, 100)}.${nonce}.part`
      const tempFile = posixJoin(targetDir, tempName)
      tempPaths.push(tempFile)
      if (keep) claims.push({ path: outFile, target: claimTarget(nonce) })
      extractCmd = [
        // "./" keeps a relative path that starts with "-" from being read as an option
        `sftpb_out=${shellQuotePosix(outFile.startsWith('/') ? outFile : `./${outFile}`)}`,
        `sftpb_tmp=${shellQuotePosix(tempFile)}`,
        `if [ -d "$sftpb_out" ]; then ${stderrLine(t('worker.archive.targetIsFolder', { name: outName }))}; exit 1; fi`,
        keep ? `if [ -e "$sftpb_out" ] || [ -L "$sftpb_out" ]; then exit 0; fi` : ':',
        // noclobber: create the temp file only if it does not exist, so cleanup never removes a foreign file
        `(set -C; : > "$sftpb_tmp") || exit 1`,
        cleanupTrap('sftpb_tmp'),
        `gzip -dc ${quotedArchive} > "$sftpb_tmp" || exit $?`,
        // keep: a file that appeared during gzip is kept and reported (the archive still holds the data)
        keep ? moveIntoPlaceNoClobber(outName, tempName, outFile, nonce) : `mv -f -- "$sftpb_tmp" "$sftpb_out"`
      ].join('\n')
      break
    }
    case '7z':
      extractCmd = `(command -v 7z >/dev/null 2>&1 || { ${stderrLine(t('worker.archive.toolMissing', { tool: '7z' }))}; exit 127; }) && 7z x ${sevenZipFlags} ${quotedArchive} -o${quotedTarget}`
      break
    case 'rar':
      extractCmd = `(command -v unrar >/dev/null 2>&1 && unrar x ${keep ? '-o-' : '-o+'} ${quotedArchive} ${quotedTarget}/) || (command -v 7z >/dev/null 2>&1 && 7z x ${sevenZipFlags} ${quotedArchive} -o${quotedTarget}) || { ${stderrLine(t('worker.archive.toolsMissing', { tool: 'unrar', alt: '7z' }))}; exit 127; }`
      break
  }

  const command = `mkdir -p ${quotedTarget} || exit $?\n${extractCmd}`
  return { command, destinationDir: targetDir, archiveType, tempPaths, claims }
}

/**
 * Shell code that prints the archive's entry paths, one per line. Prints `<nonce> NOTOOL` when no
 * listing tool is installed and `<nonce> RC <status>` with the lister's exit status.
 */
function listEntriesScript(archiveType: ArchiveType, quotedArchive: string, filename: string, nonce: string): string {
  const noTool = `printf '%s NOTOOL\\n' ${nonce}`
  const rc = `printf '\\n%s RC %s\\n' ${nonce} "$?"`
  // `7z l -slt` prints one "Path = " line per entry after the "----------" separator
  // (the block before it describes the archive itself).
  const sevenZipList = `{ 7z l -slt ${quotedArchive}; ${rc}; } | sed -n -e '/^${nonce} RC /p' -e '/^----------$/,$ s/^Path = //p'`
  const tarList = (flags: string) =>
    `if command -v tar >/dev/null 2>&1; then tar ${flags} ${quotedArchive}; ${rc}; else ${noTool}; fi`
  switch (archiveType) {
    case 'zip':
      return `if command -v unzip >/dev/null 2>&1; then unzip -Z1 ${quotedArchive}; ${rc}; elif command -v python3 >/dev/null 2>&1; then python3 -c ${shellQuotePosix(PY_ZIP_LIST)} ${quotedArchive}; ${rc}; else ${noTool}; fi`
    case 'tar.gz':
    case 'tgz':
      return tarList('-tzf')
    case 'tar':
      return tarList('-tf')
    case 'tar.bz2':
      return tarList('-tjf')
    case 'tar.xz':
      return tarList('-tJf')
    case 'gz':
      return `printf '%s\\n' ${shellQuotePosix(stripArchiveExtension(filename))}; ${rc}`
    case '7z':
      return `if command -v 7z >/dev/null 2>&1; then ${sevenZipList}; else ${noTool}; fi`
    case 'rar':
      return `if command -v unrar >/dev/null 2>&1; then unrar lb ${quotedArchive}; ${rc}; elif command -v 7z >/dev/null 2>&1; then ${sevenZipList}; else ${noTool}; fi`
  }
}

/**
 * Builds a read-only POSIX shell command that lists the archive's entries and reports which of
 * them already exist as files (or symlinks, or anything that is not a folder) in the extraction
 * target. Entry names are untrusted data: they are only ever expanded inside double quotes, never
 * evaluated. Leading "/" is stripped (every extractor does the same); entries with ".." are counted
 * as unsafe and not checked. It also suggests a folder name that does not exist yet.
 *
 * Output (parsed by `parseExtractCheckOutput`): `C <path>` per conflict (at most
 * EXTRACT_CHECK_MAX_LISTED), `<nonce> SUB <name>`, and a final
 * `<nonce> END <entries> <conflicts> <unsafe> <rc> <truncated> <notool>`.
 */
export function buildExtractCheckCommand(
  archivePath: string,
  destinationDir?: string,
  createSubfolder = false,
  options: { nonce?: string; maxEntries?: number } = {}
): ExtractCheckPlan {
  const { filename, archiveType, baseDir, targetDir } = resolveExtractTarget(
    archivePath,
    destinationDir,
    createSubfolder
  )
  const nonce = options.nonce || newNonce()
  const quotedArchive = shellQuotePosix(archivePath)
  const max = Math.max(1, Math.floor(options.maxEntries ?? EXTRACT_CHECK_MAX_ENTRIES))

  const command = [
    `sftpb_t=${shellQuotePosix(targetDir)}`,
    `sftpb_b=${shellQuotePosix(baseDir)}`,
    `sftpb_s=${shellQuotePosix(stripArchiveExtension(filename))}`,
    // A folder name that does not exist yet: "name", "name-2", "name-3", ...
    `sftpb_n=$sftpb_s; sftpb_i=2`,
    `while { [ -e "$sftpb_b/$sftpb_n" ] || [ -L "$sftpb_b/$sftpb_n" ]; } && [ "$sftpb_i" -le ${MAX_NAME_SUGGESTIONS} ]; do sftpb_n="$sftpb_s-$sftpb_i"; sftpb_i=$((sftpb_i + 1)); done`,
    `if [ ! -e "$sftpb_b/$sftpb_n" ] && [ ! -L "$sftpb_b/$sftpb_n" ]; then printf '%s SUB %s\\n' ${nonce} "$sftpb_n"; fi`,
    // Nothing can conflict in a folder that does not exist yet.
    `if [ ! -d "$sftpb_t" ]; then printf '%s END 0 0 0 0 0 0\\n' ${nonce}; exit 0; fi`,
    `{ ${listEntriesScript(archiveType, quotedArchive, filename, nonce)}; } </dev/null 2>/dev/null | head -n ${max + 3} | {`,
    `  e=0; c=0; u=0; rc=; tr=0; nt=0`,
    `  while IFS= read -r p || [ -n "$p" ]; do`,
    `    case "$p" in`,
    `      '${nonce} NOTOOL') nt=1; continue ;;`,
    `      '${nonce} RC '*) r=\${p#'${nonce} RC '}; if [ "\${rc:-0}" = 0 ]; then rc=$r; fi; continue ;;`,
    `      '') continue ;;`,
    `    esac`,
    `    if [ "$e" -ge ${max} ]; then tr=1; break; fi`,
    `    e=$((e + 1))`,
    `    q=$p`,
    `    while :; do case "$q" in /*) q=\${q#/} ;; */) q=\${q%/} ;; *) break ;; esac; done`,
    `    case "/$q/" in */../*) u=$((u + 1)); continue ;; esac`,
    `    [ -n "$q" ] || continue`,
    `    if { [ -e "$sftpb_t/$q" ] || [ -L "$sftpb_t/$q" ]; } && [ ! -d "$sftpb_t/$q" ]; then`,
    `      c=$((c + 1))`,
    `      if [ "$c" -le ${EXTRACT_CHECK_MAX_LISTED} ]; then printf 'C %s\\n' "$q"; fi`,
    `    fi`,
    `  done`,
    `  printf '%s END %s %s %s %s %s %s\\n' ${nonce} "$e" "$c" "$u" "\${rc:-x}" "$tr" "$nt"`,
    `}`
  ].join('\n')
  return { command, nonce, archiveType, targetDir }
}

/** Parses the output of `buildExtractCheckCommand`. */
export function parseExtractCheckOutput(stdout: string, plan: ExtractCheckPlan): ExtractCheckResult {
  const conflicts: string[] = []
  let suggestedSubfolder: string | null = null
  let end: string[] | null = null
  const marker = `${plan.nonce} `
  for (const line of stdout.split('\n')) {
    if (line.startsWith('C ')) {
      if (conflicts.length < EXTRACT_CHECK_MAX_LISTED) conflicts.push(line.slice(2))
    } else if (line.startsWith(`${marker}SUB `)) {
      suggestedSubfolder = line.slice(marker.length + 4) || null
    } else if (line.startsWith(`${marker}END `)) {
      end = line.slice(marker.length + 4).split(' ')
    }
  }
  const result: ExtractCheckResult = {
    archiveType: plan.archiveType,
    targetDir: plan.targetDir,
    checked: false,
    entriesChecked: 0,
    conflicts,
    conflictCount: conflicts.length,
    truncated: false,
    unsafeCount: 0,
    suggestedSubfolder
  }
  if (!end || end.length < 6) {
    result.uncheckedReason = 'listFailed'
    return result
  }
  const [entries, conflictCount, unsafe, rc, truncated, noTool] = end
  result.entriesChecked = Number(entries) || 0
  result.conflictCount = Math.max(Number(conflictCount) || 0, conflicts.length)
  result.unsafeCount = Number(unsafe) || 0
  result.truncated = truncated === '1'
  if (noTool === '1') {
    result.uncheckedReason = 'toolMissing'
    return result
  }
  // Without a status line the listing was cut off by the entry cap (truncated) - that is fine.
  // A non-zero status means the archive could not be read completely.
  if (!result.truncated && rc !== '0') {
    result.uncheckedReason = 'listFailed'
    return result
  }
  result.checked = true
  return result
}
