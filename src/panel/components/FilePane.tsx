import { createPortal } from 'preact/compat'
import type { ComponentChildren } from 'preact'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { formatBytes, formatTimestamp, posixDirname } from '../../shared/file-utils.ts'
import { deduplicateHostsForDisplay } from '../../shared/host-display.ts'
import { getLocale, t } from '../../shared/i18n/index.ts'
import type {
  FileEntry,
  HostConnectionState,
  HostProfile,
  HostSftpState,
  PaneEndpoint,
  PaneId,
  SearchResultEntry,
  Side,
  TransferDirection
} from '../../shared/types.ts'
import { selectionSummary } from '../transfer-view.ts'
import { Icon } from './Icons.tsx'

type SortField = 'name' | 'size' | 'mtime'
type SortDir = 'asc' | 'desc'

type PaneCommand = 'view' | 'edit' | 'copy' | 'move' | 'mkdir' | 'delete'

export interface FilePaneProps {
  paneId: PaneId
  blocked: boolean
  active: boolean
  onActivate: () => void
  onSwitch: () => void
  onCommand: (action: PaneCommand, entries: FileEntry[]) => void
  commandSlot: HTMLElement | null
  targetPath: string
  side: Side
  endpoint: PaneEndpoint | null
  title: string
  hostState?: HostSftpState
  hosts: HostProfile[]
  hostStates: Record<string, HostSftpState>
  otherPaneTitle?: string
  transferDirection?: TransferDirection | null
  path: string
  homePath: string
  /** The "Go to workspace" button next to Home: its tooltip, and whether a workspace is in focus. */
  workspaceButton: { title: string; enabled: boolean }
  onGoToWorkspace: () => void
  entries: FileEntry[]
  loading: boolean
  error: string | null
  connected: boolean
  showHidden: boolean
  narrow?: boolean
  /** Shown in the pane header after the endpoint picker (workspace chip, follow toggle, bookmarks). */
  headerAccessory?: ComponentChildren
  selectedPaths: Set<string>
  onSelectEndpoint: (endpoint: PaneEndpoint) => void
  onOpenConnectionsManager: () => void
  onToggleHidden: () => void
  onNavigate: (path: string, relativeAction?: { kind: 'enter'; name: string } | { kind: 'up' }) => void
  onRefresh: () => void
  onSelectChange: (next: Set<string>) => void
  onOpenEntry: (entry: FileEntry) => void
  onContextMenu: (e: MouseEvent, entries: FileEntry[]) => void
  onTransferSelected: (entries: FileEntry[]) => void
  /** `from`: the endpoint the dragged entries were listed from (null when the drag did not say). */
  onDropFromOtherPane: (entries: FileEntry[], from: PaneEndpoint | null) => void
  onDropExternalFiles?: (files: FileList) => void
  /** `signal` aborts when the search is superseded (new query, other folder) or the pane goes away. */
  onRecursiveSearch: (
    query: string,
    signal: AbortSignal
  ) => Promise<{ results: SearchResultEntry[]; truncated: boolean }>
  onOpenSearchResult: (result: SearchResultEntry) => void
  canTransfer: boolean
  disconnectedAction?: { label: string; onClick: () => void; hint: string; secondaryLabel?: string; onSecondaryClick?: () => void }
}

function getRealState(hostId: string, hostStates: Record<string, HostSftpState>): HostConnectionState {
  return hostStates[hostId]?.state || 'disconnected'
}

function dotClass(state: HostConnectionState): string {
  if (state === 'connected') return 'connected'
  if (state === 'connecting') return 'connecting'
  return 'disconnected'
}

/** Keep the current folder visible and move whole leading segments into the overflow menu. */
function PathCrumbs({ path, onNavigate }: Pick<FilePaneProps, 'path' | 'onNavigate'>) {
  const bar = useRef<HTMLDivElement>(null)
  const [hidden, setHidden] = useState(0)
  const parts = useMemo(() => {
    const names = path.split('/').filter(Boolean)
    if (path.startsWith('/')) names.unshift('')
    return names.map((name, i) => ({
      label: !name ? '/' : i === names.length - 1 ? name : name + '/',
      target: names.slice(0, i + 1).join('/') || '/'
    }))
  }, [path])

  useLayoutEffect(() => {
    const node = bar.current!
    const menu = node.querySelector('label')!
    const segments = Array.from(node.querySelectorAll('button span'))
    const fit = () => {
      // Measure the full text even when a segment is hidden or the final name is clipped.
      const widths = segments.map(segment => segment.getBoundingClientRect().width)
      let width = widths.reduce((sum, w) => sum + w, 0)
      let count = 0
      if (width > node.clientWidth) {
        width += menu.getBoundingClientRect().width
        while (width > node.clientWidth && count < widths.length - 1) width -= widths[count++]
      }
      setHidden(count)
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(node)
    for (const segment of segments) observer.observe(segment)
    return () => observer.disconnect()
  }, [parts])

  return (
    <div class="crumbs" ref={bar} title={path}>
      <label class={hidden ? '' : 'offscreen-crumb'}>
        …/
        <select aria-label={path} value="" onChange={e => {
          const target = e.currentTarget.value
          e.currentTarget.value = ''
          if (target) onNavigate(target)
        }}>
          <option value="" hidden />
          {parts.slice(0, hidden).map(({ target }) => <option key={target} value={target}>{target}</option>)}
        </select>
      </label>
      {parts.map(({ target, label }, i) => (
        <button key={target} class={i < hidden ? 'offscreen-crumb' : ''} title={target}
          onClick={() => onNavigate(target)}>
          <span>{label}</span>
        </button>
      ))}
    </div>
  )
}

export function FilePane(props: FilePaneProps) {
  const [pathDraft, setPathDraft] = useState(props.path)
  const [search, setSearch] = useState('')
  const [recursiveMode, setRecursiveMode] = useState(false)
  const [recursiveLoading, setRecursiveLoading] = useState(false)
  const [recursiveResults, setRecursiveResults] = useState<SearchResultEntry[]>([])
  const [recursiveTruncated, setRecursiveTruncated] = useState(false)
  const [sortField, setSortField] = useState<SortField>('name')
  const [sortDir, setSortDir] = useState<SortDir>('asc')
  const [dragOver, setDragOver] = useState(false)
  const [dragHint, setDragHint] = useState<string | null>(null)
  const [endpointMenuOpen, setEndpointMenuOpen] = useState(false)
  const list = useRef<HTMLDivElement>(null)
  const pathInput = useRef<HTMLInputElement>(null)
  const filter = useRef<HTMLInputElement>(null)
  const [editingPath, setEditingPath] = useState(false)
  const [commandMode, setCommandMode] = useState(false)
  const [cursor, setCursor] = useState('')
  const [history, setHistory] = useState<string[]>([])
  const lastClickedIdx = useRef<number>(-1)
  const endpointMenuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setPathDraft(props.path)
    if (recursiveMode) {
      setRecursiveResults([])
    }
  }, [props.path])

  // Search results and the shift-click anchor belong to the endpoint they came from
  const endpointKey = !props.endpoint ? '' : props.endpoint.kind === 'local' ? 'local' : `remote:${props.endpoint.hostId}`
  useEffect(() => {
    setRecursiveResults([])
    setRecursiveTruncated(false)
    lastClickedIdx.current = -1
  }, [endpointKey])

  useLayoutEffect(() => {
    setHistory([])
    setEditingPath(false)
  }, [endpointKey])
  useLayoutEffect(() => {
    setSearch('')
    setCursor('')
    setCommandMode(false)
    lastClickedIdx.current = -1
  }, [endpointKey, props.path])
  useLayoutEffect(() => {
    if (props.path && props.endpoint && !props.loading && !props.error) {
      setHistory(paths => [props.path, ...paths.filter(p => p !== props.path)].slice(0, 20))
    }
  }, [endpointKey, props.path, props.loading, props.error])
  useLayoutEffect(() => {
    if (editingPath) pathInput.current?.focus()
  }, [props.path, editingPath])

  // Close endpoint selector menu on outside click / Escape
  useEffect(() => {
    if (!endpointMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if (endpointMenuRef.current && !endpointMenuRef.current.contains(e.target as Node)) {
        setEndpointMenuOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setEndpointMenuOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [endpointMenuOpen])

  // Debounced recursive subfolder search
  useEffect(() => {
    if (!recursiveMode) {
      setRecursiveResults([])
      setRecursiveTruncated(false)
      return
    }
    const q = search.trim()
    if (q.length < 2) {
      setRecursiveResults([])
      setRecursiveTruncated(false)
      return
    }
    let cancelled = false
    const controller = new AbortController()
    const timer = setTimeout(() => {
      setRecursiveLoading(true)
      void props
        .onRecursiveSearch(q, controller.signal)
        .then((res) => {
          if (cancelled) return
          setRecursiveResults(res.results)
          setRecursiveTruncated(res.truncated)
        })
        .catch(() => {
          if (!cancelled) setRecursiveResults([])
        })
        .finally(() => {
          if (!cancelled) setRecursiveLoading(false)
        })
    }, 320)
    return () => {
      cancelled = true
      clearTimeout(timer)
      // Stops the superseded search in the worker (and its remote find) instead of letting it run on.
      controller.abort()
    }
  }, [recursiveMode, search, props.path, endpointKey])

  const filteredEntries = useMemo(() => {
    const q = search.trim().toLowerCase()
    const list = props.entries.filter((entry) => {
      if (!props.showHidden && entry.isHidden) return false
      if (q && !entry.name.toLowerCase().includes(q)) return false
      return true
    })

    list.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
      let cmp = 0
      if (sortField === 'name') cmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
      else if (sortField === 'size') cmp = a.size - b.size
      else cmp = a.mtimeMs - b.mtimeMs
      return sortDir === 'asc' ? cmp : -cmp
    })

    return list
  }, [props.entries, props.showHidden, search, sortField, sortDir])

  // Sort hosts for the pane endpoint picker: active SFTP/Orca sessions first, then available hosts.
  // Hide hosts currently in 'connecting' state (user can monitor/reconnect them in Orca or Connections Manager).
  const sortedMenuHosts = useMemo(() => {
    const inUse = new Set<string>()
    if (props.endpoint?.kind === 'remote') inUse.add(props.endpoint.hostId)
    const uniqueHosts = deduplicateHostsForDisplay(props.hosts, props.hostStates, inUse)

    const connected: HostProfile[] = []
    const others: HostProfile[] = []
    for (const h of uniqueHosts) {
      const st = getRealState(h.id, props.hostStates)
      if (st === 'connecting') continue
      if (st === 'connected') connected.push(h)
      else others.push(h)
    }
    return { connected, others }
  }, [props.endpoint, props.hosts, props.hostStates])

  const toggleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortField(field)
      setSortDir(field === 'mtime' ? 'desc' : 'asc')
    }
  }

  const handleRowClick = (e: MouseEvent, entry: FileEntry, idx: number) => {
    setCursor(entry.path)
    list.current?.focus({ preventScroll: true })
    const next = new Set(props.selectedPaths)
    setCommandMode(false)
    if (e.shiftKey && lastClickedIdx.current >= 0) {
      const start = Math.min(lastClickedIdx.current, idx)
      const end = Math.max(lastClickedIdx.current, idx)
      if (!e.metaKey && !e.ctrlKey) next.clear()
      for (let i = start; i <= end; i++) {
        if (filteredEntries[i]) next.add(filteredEntries[i].path)
      }
    } else if (e.metaKey || e.ctrlKey) {
      if (next.has(entry.path)) next.delete(entry.path)
      else next.add(entry.path)
      lastClickedIdx.current = idx
    } else {
      next.clear()
      next.add(entry.path)
      lastClickedIdx.current = idx
    }
    props.onSelectChange(next)
  }

  const getSelectedEntries = (): FileEntry[] =>
    filteredEntries.filter((e) => props.selectedPaths.has(e.path))

  const handleRowContextMenu = (e: MouseEvent, entry: FileEntry) => {
    e.preventDefault()
    e.stopPropagation()
    setCursor(entry.path)
    let entriesToAct: FileEntry[]
    if (props.selectedPaths.has(entry.path)) {
      entriesToAct = getSelectedEntries()
    } else {
      props.onSelectChange(new Set([entry.path]))
      entriesToAct = [entry]
    }
    props.onContextMenu(e, entriesToAct)
  }

  const handleBgContextMenu = (e: MouseEvent) => {
    e.preventDefault()
    props.onContextMenu(e, [])
  }

  const handleDragStart = (e: DragEvent, entry: FileEntry) => {
    const dragging = props.selectedPaths.has(entry.path) ? getSelectedEntries() : [entry]
    e.dataTransfer?.setData(
      'application/x-orca-sftp-entries',
      JSON.stringify({ paneId: props.paneId, side: props.side, endpoint: props.endpoint, entries: dragging })
    )
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy'
  }

  const handleDragOver = (e: DragEvent) => {
    if (!props.connected) return
    const types = e.dataTransfer?.types || []
    if (types.includes('application/x-orca-sftp-entries')) {
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
      setDragOver(true)
      setDragHint(
        props.side === 'remote'
          ? t('panes.pane.dropToUpload', { target: props.title })
          : t('panes.pane.dropToDownload')
      )
    } else if (props.side === 'remote' && props.onDropExternalFiles && types.includes('Files')) {
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
      setDragOver(true)
      setDragHint(t('panes.pane.dropExternal', { target: props.title }))
    }
  }

  const handleDrop = (e: DragEvent) => {
    e.preventDefault()
    setDragOver(false)
    setDragHint(null)
    if (!props.connected) return

    const raw = e.dataTransfer?.getData('application/x-orca-sftp-entries')
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as {
          paneId?: PaneId
          side: Side
          endpoint?: PaneEndpoint | null
          entries: FileEntry[]
        }
        const isFromOther = parsed.paneId ? parsed.paneId !== props.paneId : parsed.side !== props.side
        if (isFromOther && Array.isArray(parsed.entries) && parsed.entries.length) {
          props.onDropFromOtherPane(parsed.entries, parsed.endpoint ?? null)
        }
      } catch {
        // ignore
      }
      return
    }

    if (props.side === 'remote' && props.onDropExternalFiles && e.dataTransfer?.files?.length) {
      props.onDropExternalFiles(e.dataTransfer.files)
    }
  }

  const parentPath = posixDirname(props.path || '/')
  const selectedEntries = getSelectedEntries()
  const index = Math.max(0, filteredEntries.findIndex(e => e.path === cursor))
  const current = filteredEntries[index]
  const batch = selectedEntries.length ? selectedEntries : current ? [current] : []
  const target = [props.otherPaneTitle, props.targetPath].filter(Boolean).join(' · ')
  const recursive = recursiveMode && search.trim().length >= 2
  const icons = { view: 'eye', edit: 'edit', copy: 'copy', move: 'arrows-up-down', mkdir: 'folder', delete: 'trash' } as const
  // Slash cannot occur in a file name. It leaves plain letters available for filtering.
  const letters = getLocale() === 'de' ? 'ABKVNL' : getLocale() === 'en' ? 'VECMND' : 'VECMNX'
  const commands = [
    ['view', !!current],
    ['edit', !!current?.isEditableText && !current.isDirectory],
    ['copy', !!batch.length && props.canTransfer],
    ['move', !!batch.length && props.canTransfer && !batch.some(e => e.isSymlink)],
    ['mkdir', true],
    ['delete', !!batch.length]
  ] as const
  const run = ([action, enabled]: typeof commands[number]) => {
    if (props.blocked || props.loading || recursive || !enabled) return
    props.onCommand(action, action === 'view' || action === 'edit' ? [current] : batch)
  }
  useLayoutEffect(() => {
    if (list.current === document.activeElement) {
      list.current?.querySelector('.cursor')?.scrollIntoView({ block: 'nearest' })
    }
  }, [current?.path, index, search])
  const onListKey = (e: KeyboardEvent) => {
    if (props.blocked || document.querySelector('.modal-backdrop') || e.altKey || e.ctrlKey || e.metaKey || e.isComposing || e.defaultPrevented) return
    const key = e.key
    if (key === '/') {
      e.preventDefault()
      if (!e.repeat) setCommandMode(!commandMode)
      return
    }
    if (commandMode && (key === 'Escape' || key.length === 1)) {
      e.preventDefault()
      setCommandMode(false)
      const i = letters.indexOf(key.toUpperCase())
      if (!e.repeat && i >= 0) run(commands[i])
      return
    }
    if (key === 'Tab' && !e.shiftKey) props.onSwitch()
    else if (e.shiftKey && key.length > 1) return
    else if (key === 'Escape') {
      if (search) setSearch('')
      else props.onSelectChange(new Set())
    } else if (key === 'Backspace') {
      if (search) setSearch(search.slice(0, -1))
      else if (props.path !== '/') props.onNavigate(parentPath, { kind: 'up' })
    } else if (key === 'Enter' && current && !props.loading) props.onOpenEntry(current)
    else if (key === ' ' || key === 'Insert') {
      if (current && !e.repeat) {
        const next = new Set(props.selectedPaths)
        if (!next.delete(current.path)) next.add(current.path)
        props.onSelectChange(next)
        setCursor(filteredEntries[index + 1]?.path ?? current.path)
      }
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) {
      const next = key === 'Home' ? 0 : key === 'End' ? filteredEntries.length - 1
        : index + (key === 'ArrowDown' ? 1 : -1)
      setCursor(filteredEntries[next]?.path ?? current?.path ?? '')
    } else if (key.length === 1) {
      setRecursiveMode(false)
      setSearch(search + key)
      filter.current?.focus()
    } else return
    setCommandMode(false)
    e.preventDefault()
  }
  const paneEvents = {
    'data-pane': props.paneId,
    'data-active': props.active,
    onFocusIn: props.onActivate,
    onPointerDown: props.onActivate
  }
  const entryIcon = (entry: FileEntry) => {
    if (entry.isDirectory) return 'folder'
    if (entry.isSymlink) return 'symlink'
    if (entry.isArchive) return 'archive'
    if (entry.isImage) return 'image'
    if (entry.isLogFile) return 'terminal'
    if (entry.isEditableText) return 'file-text'
    return 'file'
  }

  const isLocal = props.endpoint?.kind === 'local'
  const currentHostId = props.endpoint?.kind === 'remote' ? props.endpoint.hostId : null
  const currentRemoteState: HostConnectionState = currentHostId
    ? props.hostState?.state || getRealState(currentHostId, props.hostStates)
    : 'disconnected'

  const renderEndpointSubbar = () => {
    return (
      <div class="pane-subbar">
        <div ref={endpointMenuRef} class="pane-endpoint-wrap">
          <button
            class={`pane-endpoint-btn ${endpointMenuOpen ? 'open' : ''}`}
            title={
              isLocal
                ? t('panes.pane.endpointLocalTitle')
                : t('panes.pane.endpointRemoteTitle', { name: props.title })
            }
            onClick={() => setEndpointMenuOpen((v) => !v)}
          >
            {!isLocal && (
              <span class={`status-dot sm ${dotClass(currentRemoteState)}`} />
            )}
            <span class="pane-endpoint-text">
              {isLocal
                ? t('panes.common.local')
                : currentHostId
                  ? props.title
                  : t('panes.pane.remoteSelect')}
            </span>
            <span class="pane-endpoint-chevron">
              <Icon name="chevron-down" size={11} />
            </span>
          </button>

          {endpointMenuOpen && (
            <div class="pane-endpoint-menu" role="menu">
              <div class="pane-endpoint-menu-section">{t('panes.pane.menu.source')}</div>
              <button
                class={`pane-endpoint-option ${isLocal ? 'selected' : ''}`}
                onClick={() => {
                  setEndpointMenuOpen(false)
                  props.onSelectEndpoint({ kind: 'local' })
                }}
              >
                <span class="pane-endpoint-option-left">
                  <Icon name="folder" size={12} />
                  <span>{t('panes.pane.menu.thisComputer')}</span>
                </span>
                {isLocal && <Icon name="check" size={12} />}
              </button>

              {sortedMenuHosts.connected.length > 0 && (
                <>
                  <div class="ctx-sep" />
                  <div class="pane-endpoint-menu-section">{t('panes.pane.menu.activeSessions')}</div>
                  {sortedMenuHosts.connected.map((h) => {
                    const st = getRealState(h.id, props.hostStates)
                    const active = currentHostId === h.id
                    return (
                      <button
                        key={h.id}
                        class={`pane-endpoint-option ${active ? 'selected' : ''}`}
                        title={`${h.name} (${h.sourceLabel})`}
                        onClick={() => {
                          setEndpointMenuOpen(false)
                          props.onSelectEndpoint({ kind: 'remote', hostId: h.id })
                        }}
                      >
                        <span class="pane-endpoint-option-left">
                          <span class={`status-dot sm ${dotClass(st)}`} />
                          <span class="pane-endpoint-option-name">{h.name}</span>
                        </span>
                        {active && <Icon name="check" size={12} />}
                      </button>
                    )
                  })}
                </>
              )}

              {sortedMenuHosts.others.length > 0 && (
                <>
                  <div class="ctx-sep" />
                  <div class="pane-endpoint-menu-section">{t('panes.pane.menu.availableServers')}</div>
                  {sortedMenuHosts.others.map((h) => {
                    const st = getRealState(h.id, props.hostStates)
                    const active = currentHostId === h.id
                    return (
                      <button
                        key={h.id}
                        class={`pane-endpoint-option ${active ? 'selected' : ''}`}
                        title={`${h.name} (${h.sourceLabel})`}
                        onClick={() => {
                          setEndpointMenuOpen(false)
                          props.onSelectEndpoint({ kind: 'remote', hostId: h.id })
                        }}
                      >
                        <span class="pane-endpoint-option-left">
                          <span class={`status-dot sm ${dotClass(st)}`} />
                          <span class="pane-endpoint-option-name">{h.name}</span>
                        </span>
                        <span class="pane-endpoint-option-tag">
                          {h.kind === 'orca-env' ? 'Orca' : h.kind === 'orca-ssh' ? 'SSH' : h.kind === 'ssh-config' ? 'cfg' : t('panes.pane.menu.manual')}
                        </span>
                      </button>
                    )
                  })}
                </>
              )}

              <div class="ctx-sep" />
              <button
                class="pane-endpoint-option manage"
                onClick={() => {
                  setEndpointMenuOpen(false)
                  props.onOpenConnectionsManager()
                }}
              >
                <span class="pane-endpoint-option-left">
                  <Icon name="server" size={12} />
                  <span>{t('panes.pane.menu.manage')}</span>
                </span>
              </button>
            </div>
          )}
        </div>

        {props.headerAccessory}
      </div>
    )
  }

  if (props.side === 'remote' && !props.connected) {
    const isConnecting = currentRemoteState === 'connecting'
    return (
      <div {...paneEvents} class={`file-pane ${props.narrow ? 'narrow' : ''}`}>
        {renderEndpointSubbar()}
        <div class="empty-state">
          <Icon name={isConnecting ? 'refresh' : 'plug'} size={26} />
          <h3>
            {isConnecting
              ? t('panes.pane.connectingTo', { name: props.title })
              : currentHostId
                ? t('panes.pane.hostDisconnected', { name: props.title })
                : t('panes.pane.noRemoteHost')}
          </h3>
          <p>
            {props.error ||
              props.disconnectedAction?.hint ||
              t('panes.pane.disconnectedHint')}
          </p>
          {!isConnecting && props.disconnectedAction && (
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', justifyContent: 'center' }}>
              <button class="btn primary" onClick={props.disconnectedAction.onClick}>
                {props.disconnectedAction.label}
              </button>
              {props.disconnectedAction.secondaryLabel && props.disconnectedAction.onSecondaryClick && (
                <button class="btn" onClick={props.disconnectedAction.onSecondaryClick}>
                  {props.disconnectedAction.secondaryLabel}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    )
  }

  return (
    <div
      {...paneEvents}
      class={`file-pane ${props.narrow ? 'narrow' : ''} ${dragOver ? 'drag-over' : ''}`}
      onDragOver={handleDragOver}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
      onContextMenu={handleBgContextMenu}
    >
      {renderEndpointSubbar()}

      <div class={`path-toolbar ${props.narrow ? 'compact' : ''}`}>
        <div class="path-toolbar-icons">
          <div class="path-toolbar-icons-left">
            <button
              class={`icon-btn ${props.showHidden ? 'active' : ''}`}
              title={props.showHidden ? t('panes.pane.hideHidden') : t('panes.pane.showHidden')}
              onClick={props.onToggleHidden}
            >
              <Icon name={props.showHidden ? 'eye' : 'eye-off'} size={13} />
            </button>
            <button
              class="icon-btn"
              title={t('panes.pane.upTitle')}
              disabled={!props.path || props.path === '/'}
              onClick={() => props.onNavigate(parentPath, { kind: 'up' })}
            >
              <Icon name="up" size={13} />
            </button>
            <button
              class="icon-btn"
              title={t('panes.pane.homeTitle')}
              onClick={() => props.onNavigate(props.homePath || '.')}
            >
              <Icon name="home" size={13} />
            </button>
            <button
              class="icon-btn"
              title={props.workspaceButton.title}
              aria-label={props.workspaceButton.title}
              disabled={!props.workspaceButton.enabled}
              onClick={props.onGoToWorkspace}
            >
              <Icon name="git-branch" size={13} />
            </button>
          </div>

          {props.narrow && (
            <button class="icon-btn" title={t('panes.pane.refreshTitle')} onClick={props.onRefresh}>
              <Icon name="refresh" size={13} />
            </button>
          )}
        </div>

        {editingPath ? <input
          ref={pathInput}
          onFocus={e => e.currentTarget.select()}
          onBlur={() => setEditingPath(false)}
          class="path-input"
          value={pathDraft}
          title={props.path || t('panes.pane.pathTitle')}
          onInput={(e) => setPathDraft((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') { setEditingPath(false); list.current?.focus() }
            if (e.key === 'Enter') {
              setEditingPath(false)
              const next = pathDraft.trim()
              if (next) props.onNavigate(next)
              list.current?.focus()
            }
          }}
        /> : (
          <div class="path-trail">
            <PathCrumbs path={props.path} onNavigate={props.onNavigate} />
            <button title={t('panes.pane.pathTitle')} onClick={() => { setPathDraft(props.path); setEditingPath(true) }}>
              <Icon name="edit" size={12} />
            </button>
            <label title={t('panes.command.history')}>
              <Icon name="chevron-down" size={13} />
              <select aria-label={t('panes.command.history')} value={props.path}
                onChange={e => props.onNavigate(e.currentTarget.value)}>
                {history.map(path => <option key={path} value={path}>{path}</option>)}
              </select>
            </label>
          </div>
        )}

        {!props.narrow && (
          <button class="icon-btn" title={t('panes.pane.refreshTitle')} onClick={props.onRefresh}>
            <Icon name="refresh" size={13} />
          </button>
        )}
      </div>

      <div class="search-row">
        <div class="search-wrap">
          <span class="search-icon">
            <Icon name="search" size={12} />
          </span>
          <input
            ref={filter}
            onKeyDown={e => {
              if (e.key === 'Escape') { setSearch(''); setRecursiveMode(false) }
              else if (recursive || !['Enter', 'ArrowDown'].includes(e.key)) return
              e.preventDefault()
              list.current?.focus()
            }}
            class="search-input"
            placeholder={
              recursiveMode
                ? t('panes.pane.searchSubfoldersPlaceholder')
                : props.side === 'local'
                  ? t('panes.pane.searchLocalPlaceholder')
                  : t('panes.pane.searchRemotePlaceholder')
            }
            value={search}
            onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
          />
          {search && (
            <button class="search-clear" onClick={() => setSearch('')} title={t('panes.pane.clearFilterTitle')}>
              ✕
            </button>
          )}
        </div>
        <button
          class={`btn xs ${recursiveMode ? 'primary' : ''}`}
          title={t('panes.pane.recursiveTitle')}
          onClick={() => setRecursiveMode((v) => !v)}
        >
          {t('panes.pane.subfolders')}
        </button>
      </div>

      {dragOver && dragHint && <div class="drop-hint-banner">{dragHint}</div>}

      {props.error && (
        <div class="banner-error">
          <span>{props.error}</span>
          <button class="btn xs" onClick={props.onRefresh}>
            {t('panes.pane.retry')}
          </button>
        </div>
      )}

      {recursiveMode && search.trim().length >= 2 ? (
        <div class="file-list">
          {recursiveLoading && (
            <div class="empty-state">
              <p>{t('panes.pane.searchingSubfolders')}</p>
            </div>
          )}
          {!recursiveLoading && recursiveResults.length === 0 && (
            <div class="empty-state">
              <p>{t('panes.pane.noSubfolderResults', { query: search })}</p>
            </div>
          )}
          {!recursiveLoading &&
            recursiveResults.map((res) => (
              <div
                key={res.path}
                class="search-result-row"
                onClick={() => props.onOpenSearchResult(res)}
                title={res.path}
              >
                <div class="file-name-cell">
                  <Icon
                    name={res.isDirectory ? 'folder' : res.isImage ? 'image' : res.isEditableText ? 'file-text' : 'file'}
                    size={14}
                  />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div class="file-name">{res.name}</div>
                    <div class="search-result-rel">{res.relativePath}</div>
                  </div>
                </div>
              </div>
            ))}
          {recursiveTruncated && (
            <div style={{ padding: '6px 10px', fontSize: '11px', color: 'var(--muted-fg)' }}>
              {t('panes.pane.resultsTruncated')}
            </div>
          )}
        </div>
      ) : (
        <>
          <div class="file-table-head">
            <button class="sort-col" onClick={() => toggleSort('name')}>
              {t('panes.pane.column.name')} {sortField === 'name' ? (sortDir === 'asc' ? '▲' : '▼') : ''}
            </button>
            <button class="sort-col right" onClick={() => toggleSort('size')}>
              {t('panes.pane.column.size')} {sortField === 'size' ? (sortDir === 'asc' ? '▲' : '▼') : ''}
            </button>
            <button class="sort-col right col-mtime" onClick={() => toggleSort('mtime')}>
              {t('panes.pane.column.modified')} {sortField === 'mtime' ? (sortDir === 'asc' ? '▲' : '▼') : ''}
            </button>
          </div>

          <div class="file-list" ref={list} tabIndex={0} role="listbox" aria-label={props.title}
            aria-multiselectable="true" aria-activedescendant={current ? props.paneId + index : undefined}
            onBlur={() => setCommandMode(false)} onKeyDown={onListKey}>
            {props.path && props.path !== '/' && !search && (
              <div
                class="file-row"
                onDblClick={() => props.onNavigate(parentPath, { kind: 'up' })}
                title={t('panes.pane.parentTitle')}
              >
                <div class="file-name-cell">
                  <Icon name="folder" size={14} />
                  <span class="file-name">..</span>
                </div>
                <div class="file-size-cell" />
                <div class="file-mtime-cell col-mtime" />
              </div>
            )}

            {props.loading && filteredEntries.length === 0 && (
              <div class="empty-state">
                <p>{t('panes.pane.loading')}</p>
              </div>
            )}

            {!props.loading && filteredEntries.length === 0 && (
              <div class="empty-state">
                <p>{search ? t('panes.pane.noFilterResults', { query: search }) : t('panes.pane.emptyFolder')}</p>
              </div>
            )}

            {filteredEntries.map((entry, idx) => {
              const isSelected = props.selectedPaths.has(entry.path)
              return (
                <div
                  key={entry.path}
                  id={props.paneId + idx}
                  role="option"
                  aria-selected={isSelected}
                  class={`file-row ${idx === index ? 'cursor' : ''} ${isSelected ? 'selected' : ''} ${entry.isHidden ? 'hidden-file' : ''}`}
                  draggable
                  onClick={(e) => handleRowClick(e, entry, idx)}
                  onDblClick={() => props.onOpenEntry(entry)}
                  onContextMenu={(e) => handleRowContextMenu(e, entry)}
                  onDragStart={(e) => handleDragStart(e, entry)}
                  title={`${entry.path}\n${entry.permissions}${entry.isDirectory ? '' : ` · ${formatBytes(entry.size)}`}`}
                >
                  <div class="file-name-cell">
                    <Icon name={entryIcon(entry)} size={14} />
                    <span class="file-name">{entry.name}</span>
                  </div>
                  <div class="file-size-cell">{entry.isDirectory ? '—' : formatBytes(entry.size)}</div>
                  <div class="file-mtime-cell col-mtime">{formatTimestamp(entry.mtimeMs)}</div>
                </div>
              )
            })}
          </div>
        </>
      )}

      {props.active && props.commandSlot && !recursive && createPortal(
        <div class={commandMode ? 'command-bar listening' : 'command-bar'} role="toolbar" aria-label={props.title}>
          {commands.map((command, i) => {
            const [action, enabled] = command
            const label = t(`panes.command.${action}` as const)
            return <button key={action} disabled={!enabled || props.loading}
              title={'/' + letters[i] + ' · ' + label + (action === 'copy' || action === 'move' ? ' → ' + target : '')}
              onClick={() => run(command)}>
              <kbd>{commandMode ? '' : '/'}{letters[i]}</kbd><span><Icon name={icons[action]} size={13} />{label}</span>
            </button>
          })}
        </div>, props.commandSlot)}
      {props.connected && selectedEntries.length > 0 && props.canTransfer ? (
        <SelectionBar
          entries={selectedEntries}
          direction={props.transferDirection ?? 'upload'}
          targetTitle={target}
          targetName={props.otherPaneTitle}
          onTransfer={() => props.onTransferSelected(selectedEntries)}
          onClear={() => props.onSelectChange(new Set())}
        />
      ) : (
        <div class="pane-footer">
          <span>
            {t('panes.pane.itemCount', { count: filteredEntries.length })}
            {selectedEntries.length > 0
              ? ` · ${t('panes.pane.selectedCount', { count: selectedEntries.length })}`
              : ''}
          </span>
          <span class="pane-footer-hint" style={{ opacity: 0.75 }}>
            {t('panes.pane.contextHint')}
          </span>
        </div>
      )}
    </div>
  )
}

/**
 * The pane footer while entries are selected and can be transferred: count and size, the transfer
 * to the other pane, and a way to clear the selection. Shrinks down to icons in a narrow pane.
 */
function SelectionBar(props: {
  entries: FileEntry[]
  direction: TransferDirection
  targetName?: string
  targetTitle: string
  onTransfer: () => void
  onClear: () => void
}) {
  const { count, bytes } = selectionSummary(props.entries)
  const icon = props.direction === 'remote-to-remote' ? 'arrows-up-down' : props.direction === 'download' ? 'download' : 'upload'
  const label =
    props.direction === 'remote-to-remote'
      ? t('panes.pane.send')
      : props.direction === 'download'
        ? t('panes.pane.download')
        : t('panes.pane.upload')
  const title = t('panes.pane.transferSelectedTitle', { count, target: props.targetTitle })
  return (
    <div class="pane-footer selection-mode" role="toolbar" aria-label={t('panes.pane.selectionBarLabel')}>
      <span class="pane-selection-info" title={t('panes.pane.selectedCount', { count })}>
        <strong class="pane-selection-word">{t('panes.pane.selectedCount', { count })}</strong>
        <strong class="pane-selection-number">{count}</strong>
        {bytes !== null && <span class="pane-selection-size"> · {formatBytes(bytes)}</span>}
      </span>
      <span class="pane-selection-actions">
        <button class="btn primary xs" onClick={props.onTransfer} title={title} aria-label={title}>
          <Icon name={icon} size={11} />
          <span class="pane-selection-label">{props.targetName || label}</span>
        </button>
        <button
          class="icon-btn sm"
          onClick={props.onClear}
          title={t('panes.pane.clearSelection')}
          aria-label={t('panes.pane.clearSelection')}
        >
          <Icon name="close" size={12} />
        </button>
      </span>
    </div>
  )
}
