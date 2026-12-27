import { posixBasename } from '../shared/file-utils.ts'
import { t } from '../shared/i18n/index.ts'
import type { RemoteTransport } from './transport-types.ts'

/** A create or rename was refused because its target name is already taken. */
export class AlreadyExistsError extends Error {
  readonly code = 'EEXIST'
  readonly path: string

  constructor(path: string, name: string) {
    super(t('worker.error.alreadyExists', { name }))
    this.name = 'AlreadyExistsError'
    this.path = path
  }
}

export function isAlreadyExists(err: unknown): err is AlreadyExistsError {
  return err instanceof AlreadyExistsError
}

/** The two operations a backup needs, on either side (local file system or SFTP). */
export interface BackupOps {
  /** True when anything (file, folder, symlink) exists under this path. */
  exists(path: string): Promise<boolean>
  /** Renames, failing with AlreadyExistsError instead of replacing an existing target. */
  renameNoOverwrite(oldPath: string, newPath: string): Promise<void>
}

const MAX_BACKUP_CANDIDATES = 1000

function backupStamp(now: Date): string {
  return now.toISOString().replace(/[:.]/g, '-').slice(0, 19)
}

/** `<target>.bak`, then `<target>.<stamp>.bak`, then `<target>.<stamp>-2.bak`, `-3`, … */
function backupCandidate(targetPath: string, stamp: string, index: number): string {
  if (index === 0) return `${targetPath}.bak`
  if (index === 1) return `${targetPath}.${stamp}.bak`
  return `${targetPath}.${stamp}-${index}.bak`
}

/**
 * Moves an existing `targetPath` aside to a backup name that is still free, so an earlier backup is
 * never replaced. Returns the backup path, or null when there is nothing to back up. Any failure other
 * than a taken name propagates, so the caller does not go on to overwrite the target without a backup.
 */
export async function moveAsideAsBackup(
  ops: BackupOps,
  targetPath: string,
  baseName: string,
  now = new Date()
): Promise<string | null> {
  if (!(await ops.exists(targetPath))) return null
  const stamp = backupStamp(now)
  for (let index = 0; index < MAX_BACKUP_CANDIDATES; index++) {
    const candidate = backupCandidate(targetPath, stamp, index)
    if (await ops.exists(candidate)) continue
    try {
      await ops.renameNoOverwrite(targetPath, candidate)
      return candidate
    } catch (err) {
      // Taken between the check and the rename: try the next name
      if (isAlreadyExists(err)) continue
      throw err
    }
  }
  throw new Error(t('worker.error.noFreeBackupName', { name: baseName }))
}

/** Moves an existing remote file aside to a free backup name; returns the backup path or null. */
export function backupRemoteBeforeOverwrite(transport: RemoteTransport, targetPath: string): Promise<string | null> {
  return moveAsideAsBackup(
    {
      exists: async (path) => (await transport.lstat(path)) !== null,
      renameNoOverwrite: (oldPath, newPath) => transport.renameNoOverwrite(oldPath, newPath)
    },
    targetPath,
    posixBasename(targetPath)
  )
}
