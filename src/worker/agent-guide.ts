import { createHash } from 'node:crypto'
import { mkdir, realpath, rmdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { posixJoin } from '../shared/file-utils.ts'
import type { AgentGuideStatus } from '../shared/types.ts'
import { createFileLocal, getLocalHome, readLocalBytes, writeLocalText } from './local-fs.ts'
import type { RemoteTransport } from './transport-types.ts'

/**
 * Installs the guide for agents (`skills/sftp-commander-link/SKILL.md`) into the skill folders of a
 * computer's agents. Only a file whose text is one this plugin has shipped is ever replaced or
 * removed; anything else in its place belongs to the user.
 */

const GUIDE_FOLDER = 'sftp-commander-link'
const GUIDE_FILE = 'SKILL.md'
const MAX_GUIDE_BYTES = 256 * 1024

/**
 * SHA-256 of every guide ever shipped, oldest first. When SKILL.md changes, add its hash and keep
 * the others: without the old hash, an installed copy counts as changed by the user and stays.
 */
export const SHIPPED_GUIDE_HASHES: readonly string[] = [
  '7bf6486c625a74622d3cc13050b4bba0bd12883323efec9d9331b5e3f6a02e3f',
  '942c979803f12a3406e74848492fdab2affc4474811aa285ef403677213f158d',
  '18de3dccf34f747444283cc5999ba3e1532254f12730558691c0c269ce3a1b57'
]

/**
 * Agents that do not read `~/.agents/skills` (as in Orca's own list of skill folders). Theirs is
 * used only where the agent's folder exists.
 */
const OWN_SKILL_FOLDERS: readonly (readonly string[])[] = [
  ['.claude'],
  ['.cursor'],
  ['.continue'],
  ['.trae-cn'],
  ['.grok'],
  ['.augment'],
  ['.zcode'],
  ['.codebuddy'],
  ['.kiro'],
  ['.gemini', 'config'],
  ['.openclaude']
]

/** The few file operations needed, on this computer or over SFTP. */
export interface GuideFs {
  home(): Promise<string>
  join(...parts: string[]): string
  /** The real path, or null when nothing is there. */
  real(path: string): Promise<string | null>
  /** False when nothing is there. */
  isFolder(path: string): Promise<boolean>
  read(path: string): Promise<Buffer>
  makeFolder(path: string): Promise<void>
  /** Fails when the file exists. */
  create(folder: string, name: string, text: string): Promise<void>
  /** Replaces the whole file at once. */
  replace(path: string, text: string): Promise<void>
  unlink(path: string): Promise<void>
  /** Fails when the folder is not empty. */
  removeEmptyFolder(path: string): Promise<void>
}

/** SFTP status 2 (SSH_FX_NO_SUCH_FILE) or Node's codes for a path that leads nowhere. */
function isMissing(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return code === 2 || code === 'ENOENT' || code === 'ENOTDIR'
}

async function orWhenMissing<T, U>(promise: Promise<T>, fallback: U): Promise<T | U> {
  try {
    return await promise
  } catch (err) {
    if (isMissing(err)) return fallback
    throw err
  }
}

export const localGuideFs: GuideFs = {
  home: async () => getLocalHome(),
  join,
  real: (path) => orWhenMissing(realpath(path), null),
  isFolder: (path) => orWhenMissing(stat(path).then((st) => st.isDirectory()), false),
  read: (path) => readLocalBytes(path, MAX_GUIDE_BYTES),
  makeFolder: async (path) => void (await mkdir(path, { recursive: true })),
  create: async (folder, name, text) => void (await createFileLocal(folder, name, text)),
  replace: async (path, text) => void (await writeLocalText(path, text)),
  unlink,
  removeEmptyFolder: rmdir
}

export function remoteGuideFs(transport: RemoteTransport): GuideFs {
  const isFolder = (path: string) => orWhenMissing(transport.stat(path).then((st) => st.isDirectory), false)
  return {
    home: () => transport.realpath('.'),
    join: posixJoinAll,
    // Some servers answer REALPATH for a path that does not exist, so ask for the entry as well.
    real: async (path) => {
      if ((await orWhenMissing(transport.stat(path), null)) === null) return null
      return transport.realpath(path)
    },
    isFolder,
    read: (path) => transport.readBytes(path, MAX_GUIDE_BYTES),
    makeFolder: (path) => transport.mkdirRecursive(path),
    create: async (folder, name, text) => void (await transport.createFile(folder, name, text)),
    replace: async (path, text) => void (await transport.writeText(path, text)),
    unlink: (path) => transport.unlink(path),
    removeEmptyFolder: (path) => transport.rmdir(path)
  }
}

function posixJoinAll(...parts: string[]): string {
  return parts.reduce((path, part) => posixJoin(path, part))
}

export function guideHash(content: Buffer | string): string {
  const text = typeof content === 'string' ? content : content.toString('utf8')
  return createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex')
}

type CopyState =
  | 'missing'
  /** The text this plugin version ships. */
  | 'current'
  /** The unchanged text of another version. */
  | 'outdated'
  /** Not a text this plugin shipped, or a link to a place of the user's: never touched. */
  | 'foreign'
  /** Linked to the copy in another agent's folder. */
  | 'linked'

interface Copy {
  folder: string
  file: string
  state: CopyState
}

export class AgentGuide {
  private readonly text: string
  readonly hash: string

  constructor(text: string) {
    this.text = text
    this.hash = guideHash(text)
  }

  async status(fs: GuideFs): Promise<AgentGuideStatus> {
    return summarize(await this.inspect(fs))
  }

  /** Writes the guide where it is missing and brings unchanged older copies up to date. */
  async install(fs: GuideFs): Promise<AgentGuideStatus> {
    await this.write(fs, ['missing', 'outdated'])
    return this.status(fs)
  }

  /** Brings unchanged older copies up to date and writes nowhere else. */
  async update(fs: GuideFs): Promise<void> {
    await this.write(fs, ['outdated'])
  }

  async remove(fs: GuideFs): Promise<AgentGuideStatus> {
    const copies = await this.inspect(fs)
    // Links first: they lead to a copy that is about to go.
    for (const copy of copies) if (copy.state === 'linked') await this.removeLink(fs, copy)
    for (const copy of copies) {
      if (copy.state !== 'current' && copy.state !== 'outdated') continue
      await orWhenMissing(fs.unlink(copy.file), undefined)
      // Keeps the folder when the user put something else into it.
      await fs.removeEmptyFolder(copy.folder).catch(() => undefined)
    }
    return this.status(fs)
  }

  private async write(fs: GuideFs, states: readonly CopyState[]): Promise<void> {
    for (const copy of await this.inspect(fs)) {
      if (!states.includes(copy.state)) continue
      if (copy.state === 'missing') {
        // Two agents may share one folder through a link; the first write served both.
        if ((await fs.real(copy.file)) !== null) continue
        await fs.makeFolder(copy.folder)
        await fs.create(copy.folder, GUIDE_FILE, this.text)
      } else {
        await fs.replace(copy.file, this.text)
      }
    }
  }

  private async removeLink(fs: GuideFs, copy: Copy): Promise<void> {
    // Either the skill's folder is the link or the file in it. Unlinking a real folder fails.
    await fs.unlink(copy.folder).catch(async () => {
      await orWhenMissing(fs.unlink(copy.file), undefined)
      await fs.removeEmptyFolder(copy.folder).catch(() => undefined)
    })
  }

  private async inspect(fs: GuideFs): Promise<Copy[]> {
    const home = await fs.home()
    const skillFolders = [fs.join(home, '.agents', 'skills')]
    const present = await Promise.all(OWN_SKILL_FOLDERS.map((parts) => fs.isFolder(fs.join(home, ...parts))))
    OWN_SKILL_FOLDERS.forEach((parts, i) => {
      if (present[i]) skillFolders.push(fs.join(home, ...parts, 'skills'))
    })

    const found = await Promise.all(
      skillFolders.map(async (skills) => {
        const folder = fs.join(skills, GUIDE_FOLDER)
        const file = fs.join(folder, GUIDE_FILE)
        const real = await fs.real(file)
        const realSkills = real === null ? null : await fs.real(skills)
        return { folder, file, real, own: realSkills === null ? null : fs.join(realSkills, GUIDE_FOLDER, GUIDE_FILE) }
      })
    )
    const ownPaths = new Set(found.map((f) => f.own))
    return Promise.all(
      found.map(async ({ folder, file, real, own }): Promise<Copy> => {
        if (real === null) return { folder, file, state: 'missing' }
        // The skill itself is a link, for example one `npx skills` made, or into the user's own repository.
        if (real !== own) return { folder, file, state: ownPaths.has(real) ? 'linked' : 'foreign' }
        const hash = await fs.read(file).then(guideHash, () => null)
        if (hash === this.hash) return { folder, file, state: 'current' }
        return { folder, file, state: hash !== null && SHIPPED_GUIDE_HASHES.includes(hash) ? 'outdated' : 'foreign' }
      })
    )
  }
}

function summarize(copies: readonly Copy[]): AgentGuideStatus {
  const has = (state: CopyState) => copies.some((copy) => copy.state === state)
  const installed = has('current') || has('outdated')
  return {
    state: has('missing') || has('outdated') ? (installed ? 'incomplete' : 'missing') : installed ? 'installed' : 'kept',
    removable: installed,
    kept: copies.filter((copy) => copy.state === 'foreign').map((copy) => copy.file)
  }
}
