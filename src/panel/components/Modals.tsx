import { useEffect, useRef, useState } from 'preact/hooks'
import { formatBytes, formatTimestamp } from '../../shared/file-utils.ts'
import { t } from '../../shared/i18n/index.ts'
import type {
  ArchiveFormat,
  AuthMethod,
  CompressCheckResult,
  ConflictDiffResult,
  ExtractCheckResult,
  FileEntry,
  HostProfile,
  PaneId,
  SaveHostInput,
  Side,
  TransferConflict,
  TransferDirection,
  TransferPriority
} from '../../shared/types.ts'

export type ModalState =
  | null
  | { kind: 'agentGuide' }
  | { kind: 'host'; initial?: Partial<HostProfile>; attachToPane?: PaneId }
  | { kind: 'mkdir'; paneId: PaneId; side: Side }
  | { kind: 'newFile'; paneId: PaneId; side: Side }
  | { kind: 'rename'; paneId: PaneId; side: Side; entry: FileEntry }
  | { kind: 'chmod'; paneId: PaneId; side: Side; entry: FileEntry }
  | { kind: 'compress'; paneId: PaneId; side: Side; entries: FileEntry[]; defaultFormat: ArchiveFormat }
  | {
      kind: 'compressConflict'
      paneId: PaneId
      side: Side
      cwd: string
      entries: FileEntry[]
      format: ArchiveFormat
      check: CompressCheckResult
    }
  | {
      kind: 'extractConflict'
      paneId: PaneId
      side: Side
      entry: FileEntry
      destinationDir: string
      createSubfolder: boolean
      check: ExtractCheckResult
    }
  | { kind: 'delete'; paneId: PaneId; side: Side; entries: FileEntry[] }
  | {
      kind: 'conflict'
      fromPane: PaneId
      direction: TransferDirection
      sourceLabel: string
      targetLabel: string
      entries: FileEntry[]
      conflicts: TransferConflict[]
      priority: TransferPriority
    }

export function HostModal({
  initial,
  onSave,
  onDelete,
  onClose
}: {
  initial?: Partial<HostProfile>
  onSave: (input: SaveHostInput) => Promise<void>
  onDelete?: (hostId: string) => Promise<void>
  onClose: () => void
}) {
  const isOrcaEnvBinding = Boolean(initial?.orcaEnvironmentId)
  const [name, setName] = useState(initial?.name || '')
  const [hostname, setHostname] = useState(initial?.hostname || '')
  const [port, setPort] = useState(String(initial?.port || 22))
  const [username, setUsername] = useState(initial?.username || '')
  const [authMethod, setAuthMethod] = useState<AuthMethod>(
    initial?.authMethod || (initial?.sshAlias ? 'openssh' : 'agent')
  )
  const [sshAlias, setSshAlias] = useState(initial?.sshAlias || '')
  const [identityFile, setIdentityFile] = useState(initial?.identityFile || '~/.ssh/id_ed25519')
  const [secret, setSecret] = useState('')
  const [defaultRemotePath, setDefaultRemotePath] = useState(initial?.defaultRemotePath || '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: Event) => {
    e.preventDefault()
    if (authMethod !== 'openssh' && !hostname.trim()) {
      setError(t('dialogs.host.errorHostnameRequired'))
      return
    }
    if (authMethod === 'openssh' && !sshAlias.trim() && !hostname.trim()) {
      setError(t('dialogs.host.errorAliasRequired'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      await onSave({
        id: initial?.id,
        name: name.trim() || hostname.trim() || sshAlias.trim(),
        hostname: hostname.trim() || sshAlias.trim(),
        port: Number.parseInt(port, 10) || 22,
        // Empty means "as OpenSSH would log in" (User from ~/.ssh/config, else the local user name).
        // The OpenSSH mode has no username field: its alias (or user@host) defines the user.
        username: authMethod === 'openssh' ? '' : username.trim(),
        authMethod,
        sshAlias: authMethod === 'openssh' ? sshAlias.trim() || hostname.trim() : undefined,
        identityFile: authMethod === 'key' ? identityFile.trim() : undefined,
        password: authMethod === 'password' ? secret || undefined : undefined,
        passphrase: authMethod === 'key' ? secret || undefined : undefined,
        orcaEnvironmentId: initial?.orcaEnvironmentId,
        defaultRemotePath: defaultRemotePath.trim() || undefined
      })
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <form class="modal-card" onClick={(e) => e.stopPropagation()} onSubmit={(e) => void submit(e)}>
        <h3>
          {isOrcaEnvBinding
            ? t('dialogs.host.titleBind', { name: initial?.name ?? '' })
            : initial?.id
              ? t('dialogs.host.titleEdit')
              : t('dialogs.host.titleNew')}
        </h3>
        {isOrcaEnvBinding && (
          <p class="modal-desc">
            {t('dialogs.host.bindDescription', {
              endpoint: initial?.hostname || t('dialogs.host.endpointFallback')
            })}
          </p>
        )}

        <div class="field">
          <label>{t('dialogs.host.displayName')}</label>
          <input value={name} placeholder={t('dialogs.host.displayNamePlaceholder')} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
        </div>

        <div class="field">
          <label>{t('dialogs.host.authentication')}</label>
          <select value={authMethod} onChange={(e) => setAuthMethod((e.target as HTMLSelectElement).value as AuthMethod)}>
            <option value="openssh">{t('dialogs.host.authOpenssh')}</option>
            <option value="agent">{t('dialogs.host.authAgent')}</option>
            <option value="key">{t('dialogs.host.authKey')}</option>
            <option value="password">{t('dialogs.host.authPassword')}</option>
          </select>
        </div>

        {authMethod === 'openssh' ? (
          <div class="field">
            <label>{t('dialogs.host.aliasLabel')}</label>
            <input
              value={sshAlias}
              placeholder={t('dialogs.host.aliasPlaceholder')}
              onInput={(e) => setSshAlias((e.target as HTMLInputElement).value)}
            />
          </div>
        ) : (
          <>
            <div class="field-row">
              <div class="field">
                <label>{t('dialogs.host.hostLabel')}</label>
                <input
                  value={hostname}
                  placeholder={t('dialogs.host.hostPlaceholder')}
                  onInput={(e) => setHostname((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="field">
                <label>{t('dialogs.host.port')}</label>
                <input value={port} type="number" onInput={(e) => setPort((e.target as HTMLInputElement).value)} />
              </div>
            </div>

            <div class="field">
              <label>{t('dialogs.host.username')}</label>
              <input
                value={username}
                placeholder={t('dialogs.host.usernamePlaceholder')}
                onInput={(e) => setUsername((e.target as HTMLInputElement).value)}
              />
            </div>
          </>
        )}

        {authMethod === 'key' && (
          <>
            <div class="field">
              <label>{t('dialogs.host.keyPath')}</label>
              <input
                value={identityFile}
                placeholder="~/.ssh/id_ed25519"
                onInput={(e) => setIdentityFile((e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="field">
              <label>{t('dialogs.host.passphrase')}</label>
              <input
                type="password"
                value={secret}
                placeholder={initial?.hasSecret ? t('dialogs.host.secretKeepCurrent') : t('dialogs.host.optional')}
                onInput={(e) => setSecret((e.target as HTMLInputElement).value)}
              />
            </div>
          </>
        )}

        {authMethod === 'password' && (
          <div class="field">
            <label>{t('dialogs.host.password')}</label>
            <input
              type="password"
              value={secret}
              placeholder={initial?.hasSecret ? t('dialogs.host.secretKeepCurrent') : t('dialogs.host.passwordPlaceholder')}
              onInput={(e) => setSecret((e.target as HTMLInputElement).value)}
            />
          </div>
        )}

        <div class="field">
          <label>{t('dialogs.host.defaultRemotePath')}</label>
          <input
            value={defaultRemotePath}
            placeholder={t('dialogs.host.defaultRemotePathPlaceholder')}
            onInput={(e) => setDefaultRemotePath((e.target as HTMLInputElement).value)}
          />
        </div>

        {error && <div style={{ color: 'var(--danger)', fontSize: '11.5px' }}>{error}</div>}

        <div class="modal-actions">
          {initial?.id && initial.kind === 'manual' && onDelete && (
            <button
              type="button"
              class="btn danger"
              style={{ marginRight: 'auto' }}
              disabled={busy}
              onClick={() => void onDelete(initial.id!).then(onClose)}
            >
              {t('dialogs.common.delete')}
            </button>
          )}
          <button type="button" class="btn ghost" onClick={onClose}>
            {t('dialogs.common.cancel')}
          </button>
          <button type="submit" class="btn primary" disabled={busy}>
            {busy ? t('dialogs.host.saving') : t('dialogs.host.saveAndConnect')}
          </button>
        </div>
      </form>
    </div>
  )
}

export function PromptModal({
  title,
  description,
  label,
  initialValue,
  placeholder,
  confirmLabel,
  onConfirm,
  onClose
}: {
  title: string
  description?: string
  label: string
  initialValue?: string
  placeholder?: string
  confirmLabel: string
  onConfirm: (value: string) => Promise<void>
  onClose: () => void
}) {
  const [value, setValue] = useState(initialValue || '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: Event) => {
    e.preventDefault()
    if (!value.trim()) {
      setError(t('dialogs.prompt.errorEmpty'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      await onConfirm(value.trim())
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <form class="modal-card" onKeyDown={e => { if (!busy && e.key === 'Escape') onClose() }} onClick={(e) => e.stopPropagation()} onSubmit={(e) => void submit(e)}>
        <h3>{title}</h3>
        {description && <p class="modal-desc">{description}</p>}
        <div class="field">
          <label>{label}</label>
          <input
            value={value}
            placeholder={placeholder}
            data-initial-focus
            onInput={(e) => setValue((e.target as HTMLInputElement).value)}
          />
        </div>
        {error && <div style={{ color: 'var(--danger)', fontSize: '11.5px' }}>{error}</div>}
        <div class="modal-actions">
          <button type="button" class="btn ghost" onClick={onClose}>
            {t('dialogs.common.cancel')}
          </button>
          <button type="submit" class="btn primary" disabled={busy}>
            {busy ? t('dialogs.prompt.processing') : confirmLabel}
          </button>
        </div>
      </form>
    </div>
  )
}

export function CompressModal({
  side,
  entries,
  defaultFormat,
  onConfirm,
  onClose
}: {
  side: Side
  entries: FileEntry[]
  defaultFormat: ArchiveFormat
  /** Resolves to `false` when another dialog took over, so this one must not close it. */
  onConfirm: (archiveName: string, format: ArchiveFormat) => Promise<boolean | void>
  onClose: () => void
}) {
  const baseName = entries.length === 1 ? entries[0].name : `archive-${new Date().toISOString().slice(0, 10)}`
  const [format, setFormat] = useState<ArchiveFormat>(defaultFormat)
  const [archiveName, setArchiveName] = useState(baseName)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: Event) => {
    e.preventDefault()
    if (!archiveName.trim()) {
      setError(t('dialogs.compress.errorNameRequired'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      if ((await onConfirm(archiveName.trim(), format)) !== false) onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <form class="modal-card" onClick={(e) => e.stopPropagation()} onSubmit={(e) => void submit(e)}>
        <h3>{side === 'remote' ? t('dialogs.compress.titleRemote') : t('dialogs.compress.titleLocal')}</h3>
        <p class="modal-desc">
          {entries.length === 1
            ? t('dialogs.compress.selectedItem', { name: entries[0].name })
            : side === 'remote'
              ? t('dialogs.compress.selectedItemsRemote', { count: entries.length })
              : t('dialogs.compress.selectedItemsLocal', { count: entries.length })}
        </p>

        <div class="field">
          <label>{t('dialogs.compress.format')}</label>
          <select value={format} onChange={(e) => setFormat((e.target as HTMLSelectElement).value as ArchiveFormat)}>
            <option value="zip">ZIP (.zip)</option>
            <option value="tar.gz">TAR GZIP (.tar.gz)</option>
          </select>
        </div>

        <div class="field">
          <label>{t('dialogs.compress.outputName')}</label>
          <input
            value={archiveName}
            autoFocus
            onInput={(e) => setArchiveName((e.target as HTMLInputElement).value)}
          />
        </div>

        {error && <div style={{ color: 'var(--danger)', fontSize: '11.5px' }}>{error}</div>}

        <div class="modal-actions">
          <button type="button" class="btn ghost" onClick={onClose}>
            {t('dialogs.common.cancel')}
          </button>
          <button type="submit" class="btn primary" disabled={busy}>
            {busy ? t('dialogs.compress.compressing') : t('dialogs.compress.submit', { format })}
          </button>
        </div>
      </form>
    </div>
  )
}

/** Focuses the element once after mount (the `autofocus` attribute is unreliable for late-mounted dialogs). */
function useInitialFocus<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  useEffect(() => {
    ref.current?.focus()
  }, [])
  return ref
}

/**
 * Shown before compressing when the archive name already exists. The default action keeps the
 * existing archive and uses another (free) name; replacing it is an explicit, separate choice.
 */
export function CompressConflictModal({
  check,
  onReplace,
  onUseName,
  onClose
}: {
  check: CompressCheckResult
  onReplace: () => Promise<void>
  /** Resolves to `false` when the new name exists too (the dialog then shows that conflict). */
  onUseName: (name: string) => Promise<boolean | void>
  onClose: () => void
}) {
  const [name, setName] = useState(check.suggestedName || '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useInitialFocus<HTMLInputElement>()

  const run = async (fn: () => Promise<boolean | void>) => {
    setBusy(true)
    setError(null)
    try {
      if ((await fn()) !== false) onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const submit = (e: Event) => {
    e.preventDefault()
    if (!name.trim()) {
      setError(t('dialogs.compress.errorNameRequired'))
      return
    }
    void run(async () => {
      const done = await onUseName(name.trim())
      // Still open: the new name exists too (the dialog re-opens for it, or stays if it is the same name).
      if (done === false) setError(t('dialogs.compressConflict.nameExists'))
      return done
    })
  }

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <form class="modal-card conflict-modal-card" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <div class="conflict-modal-head">
          <h3>{t('dialogs.compressConflict.title')}</h3>
          <p class="modal-desc">{t('dialogs.compressConflict.description', { name: check.archiveName })}</p>
        </div>
        <div class="field">
          <label>{t('dialogs.compressConflict.newName')}</label>
          <input ref={inputRef} value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
        </div>
        {error && <div style={{ color: 'var(--danger)', fontSize: '11.5px' }}>{error}</div>}
        <div class="modal-actions">
          <button type="button" class="btn ghost" style={{ marginRight: 'auto' }} disabled={busy} onClick={onClose}>
            {t('dialogs.common.cancel')}
          </button>
          <button
            type="button"
            class="btn danger"
            disabled={busy}
            title={t('dialogs.compressConflict.replaceTitle', { name: check.archiveName })}
            onClick={() => void run(onReplace)}
          >
            {t('dialogs.compressConflict.replace')}
          </button>
          <button type="submit" class="btn primary" disabled={busy || !name.trim()}>
            {t('dialogs.compressConflict.useName')}
          </button>
        </div>
      </form>
    </div>
  )
}

/**
 * Shown before extracting when files of the archive already exist in the target folder, or when
 * the archive's contents could not be checked. Every choice except "Overwrite" leaves existing
 * files untouched; the safest one (a new folder) has the initial focus.
 */
export function ExtractConflictModal({
  archiveName,
  check,
  onOverwrite,
  onKeepExisting,
  onNewFolder,
  onClose
}: {
  archiveName: string
  check: ExtractCheckResult
  onOverwrite: () => Promise<void>
  onKeepExisting: () => Promise<void>
  onNewFolder: (folderName: string) => Promise<void>
  onClose: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const newFolderRef = useInitialFocus<HTMLButtonElement>()
  const keepRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  // A single .gz holds exactly one file: "keep existing" would extract nothing.
  const canKeep = !(check.archiveType === 'gz' && check.checked)
  const folder = check.suggestedSubfolder
  const hiddenCount = Math.max(0, check.conflictCount - check.conflicts.length)

  useEffect(() => {
    if (!folder) (canKeep ? keepRef : cancelRef).current?.focus()
  }, [])

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <div class="modal-card conflict-modal-card" style={{ maxWidth: '460px' }} onClick={(e) => e.stopPropagation()}>
        <div class="conflict-modal-head">
          <h3>{check.checked ? t('dialogs.extractConflict.title') : t('dialogs.extractConflict.titleUnchecked')}</h3>
          <p class="modal-desc">
            {check.checked
              ? check.conflictCount > 0
                ? t('dialogs.extractConflict.description', { count: check.conflictCount, name: archiveName, target: check.targetDir })
                : t('dialogs.extractConflict.noConflictsSoFar', { name: archiveName, target: check.targetDir })
              : check.uncheckedReason === 'toolMissing'
                ? t('dialogs.extractConflict.uncheckedToolMissing', { name: archiveName, target: check.targetDir })
                : t('dialogs.extractConflict.uncheckedFailed', { name: archiveName, target: check.targetDir })}
          </p>
        </div>

        {check.conflicts.length > 0 && (
          <ul class="archive-conflict-list">
            {check.conflicts.map((p) => (
              <li key={p} title={p}>
                {p}
              </li>
            ))}
          </ul>
        )}
        {hiddenCount > 0 && <p class="modal-desc">{t('dialogs.extractConflict.andMore', { count: hiddenCount })}</p>}
        {check.truncated && (
          <p class="modal-desc">{t('dialogs.extractConflict.truncated', { count: check.entriesChecked })}</p>
        )}
        {check.unsafeCount > 0 && (
          <p class="modal-desc">{t('dialogs.extractConflict.unsafeEntries', { count: check.unsafeCount })}</p>
        )}

        {error && <div style={{ color: 'var(--danger)', fontSize: '11.5px' }}>{error}</div>}

        <div class="modal-actions">
          <button ref={cancelRef} class="btn ghost" style={{ marginRight: 'auto' }} disabled={busy} onClick={onClose}>
            {t('dialogs.common.cancel')}
          </button>
          <button
            class="btn danger"
            disabled={busy}
            title={t('dialogs.extractConflict.overwriteTitle')}
            onClick={() => void run(onOverwrite)}
          >
            {t('dialogs.extractConflict.overwrite')}
          </button>
          {canKeep && (
            <button
              ref={keepRef}
              class="btn"
              disabled={busy}
              title={t('dialogs.extractConflict.keepTitle')}
              onClick={() => void run(onKeepExisting)}
            >
              {t('dialogs.extractConflict.keep')}
            </button>
          )}
          {folder && (
            <button
              ref={newFolderRef}
              class="btn primary"
              disabled={busy}
              title={t('dialogs.extractConflict.newFolderTitle', { folder })}
              onClick={() => void run(() => onNewFolder(folder))}
            >
              {t('dialogs.extractConflict.newFolder', { folder })}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

export function ConfirmDeleteModal({
  side,
  host,
  entries,
  onConfirm,
  onClose
}: {
  side: Side
  host: string
  entries: FileEntry[]
  onConfirm: () => Promise<void>
  onClose: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleConfirm = async () => {
    setBusy(true)
    setError(null)
    try {
      await onConfirm()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div class="modal-backdrop" onKeyDown={e => { if (!busy && e.key === 'Escape') onClose() }} onClick={busy ? undefined : onClose}>
      <div class="modal-card" onClick={(e) => e.stopPropagation()}>
        <h3>{t('dialogs.delete.title', { side: side === 'remote' ? t('dialogs.common.remote') : t('dialogs.common.local') })}</h3>
        <strong class="command-path">{host}</strong>
        <div class="command-files">{entries.map(e => <div key={e.path}>{e.path}</div>)}</div>
        <p class="modal-desc">
          {entries.length === 1
            ? entries[0].isDirectory
              ? t('dialogs.delete.confirmFolder', { name: entries[0].name })
              : t('dialogs.delete.confirmFile', { name: entries[0].name })
            : t('dialogs.delete.confirmMany', { count: entries.length })}
        </p>
        {error && <div style={{ color: 'var(--danger)', fontSize: '11.5px' }}>{error}</div>}
        <div class="modal-actions">
          <button class="btn ghost" data-initial-focus disabled={busy} onClick={onClose}>
            {t('dialogs.common.cancel')}
          </button>
          <button class="btn danger" disabled={busy} onClick={() => void handleConfirm()}>
            {busy ? t('dialogs.delete.deleting') : t('dialogs.delete.submit')}
          </button>
        </div>
      </div>
    </div>
  )
}

export function ConflictModal({
  direction,
  sourceLabel,
  targetLabel,
  totalCount,
  conflicts,
  onRequestDiff,
  onOverwrite,
  onRename,
  onSkip,
  onClose
}: {
  direction: TransferDirection
  sourceLabel?: string
  targetLabel?: string
  totalCount: number
  conflicts: TransferConflict[]
  onRequestDiff: (conflict: TransferConflict) => Promise<ConflictDiffResult>
  onOverwrite: (backupBeforeOverwrite: boolean) => Promise<void>
  onRename: (customNames: Record<string, string>) => Promise<void>
  onSkip: () => Promise<void>
  onClose: () => void
}) {
  const single = conflicts.length === 1 ? conflicts[0] : null
  const [customName, setCustomName] = useState(single ? single.suggestedName : '')
  const [backupBak, setBackupBak] = useState(true)
  const [diffByPath, setDiffByPath] = useState<Record<string, ConflictDiffResult>>({})
  const [diffLoading, setDiffLoading] = useState<string | null>(null)
  const [openDiffPath, setOpenDiffPath] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const destTitle =
    direction === 'upload'
      ? targetLabel || t('dialogs.conflict.remoteServer')
      : direction === 'download'
        ? t('dialogs.conflict.localDirectory')
        : targetLabel || t('dialogs.conflict.destinationServer')
  const srcTag = sourceLabel || (direction === 'upload' ? t('dialogs.common.local') : t('dialogs.common.remote'))
  const dstTag =
    targetLabel ||
    (direction === 'upload'
      ? t('dialogs.common.remote')
      : direction === 'download'
        ? t('dialogs.common.local')
        : t('dialogs.conflict.destinationHost'))
  const [titleBefore, titleAfter = ''] = t('dialogs.conflict.title').split('{dest}')
  const nonConflictingCount = Math.max(0, totalCount - conflicts.length)

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const toggleDiff = async (conflict: TransferConflict) => {
    if (openDiffPath === conflict.sourcePath) {
      setOpenDiffPath(null)
      return
    }
    if (diffByPath[conflict.sourcePath]) {
      setOpenDiffPath(conflict.sourcePath)
      return
    }
    setDiffLoading(conflict.sourcePath)
    setError(null)
    try {
      const res = await onRequestDiff(conflict)
      setDiffByPath((prev) => ({ ...prev, [conflict.sourcePath]: res }))
      setOpenDiffPath(conflict.sourcePath)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setDiffLoading(null)
    }
  }

  const activeDiff = openDiffPath ? diffByPath[openDiffPath] : null

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <div
        class="modal-card conflict-modal-card"
        style={{ maxWidth: activeDiff ? '580px' : '440px' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div class="conflict-modal-head">
          <h3>
            {titleBefore}
            <span class="conflict-dest-name">{destTitle}</span>
            {titleAfter}
          </h3>
          <p class="modal-desc">
            {single
              ? t('dialogs.conflict.singleDescription', { name: single.name })
              : t('dialogs.conflict.manyDescription', { count: conflicts.length, target: dstTag })}
          </p>
        </div>

        <div class="conflict-box">
          {conflicts.map((c) => (
            <div key={c.sourcePath} class="conflict-item">
              <div class="conflict-item-top">
                <strong class="conflict-item-name" title={c.name}>{c.name}</strong>
                {!c.isDirectory && !c.targetIsDirectory && (
                  <button
                    type="button"
                    class={`btn xs ${openDiffPath === c.sourcePath ? 'primary' : ''}`}
                    disabled={diffLoading === c.sourcePath}
                    onClick={() => void toggleDiff(c)}
                  >
                    {diffLoading === c.sourcePath
                      ? t('dialogs.conflict.comparing')
                      : openDiffPath === c.sourcePath
                        ? t('dialogs.conflict.hideDiff')
                        : t('dialogs.conflict.showDiff')}
                  </button>
                )}
              </div>

              <div class="conflict-rows">
                <div class="conflict-side-row">
                  <span class="conflict-role">{t('dialogs.conflict.roleSource')}</span>
                  <div class="conflict-side-detail">
                    <div class="conflict-side-line">
                      <span class="conflict-host-name">{srcTag}</span>
                      <span class="conflict-sep">·</span>
                      <span class="conflict-side-path" title={c.sourcePath}>{c.sourcePath}</span>
                    </div>
                    <div class="conflict-side-stats">
                      {c.isDirectory ? t('dialogs.common.folder') : formatBytes(c.sourceSize)}
                      {c.sourceMtimeMs ? ` · ${formatTimestamp(c.sourceMtimeMs)}` : ''}
                    </div>
                  </div>
                </div>

                <div class="conflict-side-row target">
                  <span class="conflict-role target">{t('dialogs.conflict.roleTarget')}</span>
                  <div class="conflict-side-detail">
                    <div class="conflict-side-line">
                      <span class="conflict-host-name target">{dstTag}</span>
                      <span class="conflict-sep">·</span>
                      <span class="conflict-side-path" title={c.targetPath}>{c.targetPath}</span>
                    </div>
                    <div class="conflict-side-stats">
                      {c.targetIsDirectory ? t('dialogs.common.folder') : formatBytes(c.targetSize)}
                      {c.targetMtimeMs ? ` · ${formatTimestamp(c.targetMtimeMs)}` : ''}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>

        {activeDiff && (
          <div class="diff-box">
            <div class="diff-header">
              <span class="diff-hosts-legend">
                <span class="diff-host-label target">− {t('dialogs.conflict.diffCurrent', { host: dstTag })}</span>
                <span class="conflict-sep">→</span>
                <span class="diff-host-label source">+ {t('dialogs.conflict.diffNew', { host: srcTag })}</span>
              </span>
              {!activeDiff.binary && !activeDiff.tooLarge && activeDiff.lines.length > 0 && (
                <span>
                  <span class="diff-stat-add">+{activeDiff.added}</span>{' '}
                  <span class="diff-stat-rem">-{activeDiff.removed}</span>
                  {activeDiff.truncated ? ` ${t('dialogs.conflict.diffTruncated')}` : ''}
                </span>
              )}
            </div>
            {activeDiff.binary ? (
              <div class="diff-empty">
                {t('dialogs.conflict.diffBinary', {
                  source: srcTag,
                  sourceSize: formatBytes(activeDiff.sourceSize),
                  target: dstTag,
                  targetSize: formatBytes(activeDiff.targetSize)
                })}
              </div>
            ) : activeDiff.tooLarge ? (
              <div class="diff-empty">
                {t('dialogs.conflict.diffTooLarge', {
                  source: srcTag,
                  sourceSize: formatBytes(activeDiff.sourceSize),
                  target: dstTag,
                  targetSize: formatBytes(activeDiff.targetSize)
                })}
              </div>
            ) : activeDiff.lines.length === 0 ? (
              <div class="diff-empty">
                {t('dialogs.conflict.diffIdentical', { source: srcTag, target: dstTag })}
              </div>
            ) : (
              <div class="diff-lines">
                {activeDiff.lines.map((line, i) => (
                  <div key={i} class={`diff-line ${line.kind}`}>
                    <span class="diff-sign">
                      {line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '}
                    </span>
                    <span class="diff-text">{line.text || ' '}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {single && (
          <div class="field">
            <label>{t('dialogs.conflict.renameLabel')}</label>
            <input
              value={customName}
              onInput={(e) => setCustomName((e.target as HTMLInputElement).value)}
            />
          </div>
        )}

        <label class="checkbox-row">
          <input
            type="checkbox"
            checked={backupBak}
            onChange={(e) => setBackupBak((e.target as HTMLInputElement).checked)}
          />
          <span>{t('dialogs.conflict.backup', { target: dstTag })}</span>
        </label>

        {error && <div style={{ color: 'var(--danger)', fontSize: '11.5px' }}>{error}</div>}

        <div class="modal-actions">
          <button class="btn ghost" style={{ marginRight: 'auto' }} disabled={busy} onClick={onClose}>
            {t('dialogs.common.cancel')}
          </button>
          {nonConflictingCount > 0 && (
            <button class="btn" disabled={busy} onClick={() => void runAction(onSkip)}>
              {t('dialogs.conflict.skip', { count: nonConflictingCount })}
            </button>
          )}
          <button
            class="btn danger"
            disabled={busy}
            title={t('dialogs.conflict.overwriteTitle', { target: dstTag })}
            onClick={() => void runAction(() => onOverwrite(backupBak))}
          >
            {backupBak ? t('dialogs.conflict.overwriteWithBackup') : t('dialogs.conflict.overwrite')}
          </button>
          <button
            class="btn primary"
            disabled={busy || (Boolean(single) && !customName.trim())}
            onClick={() =>
              void runAction(async () => {
                const map: Record<string, string> = {}
                if (single) {
                  map[single.sourcePath] = customName.trim()
                } else {
                  for (const c of conflicts) map[c.sourcePath] = c.suggestedName
                }
                await onRename(map)
              })
            }
          >
            {single ? t('dialogs.common.rename') : t('dialogs.conflict.renameAll')}
          </button>
        </div>
      </div>
    </div>
  )
}
