import { useEffect, useRef, useState } from 'preact/hooks'
import { formatBytes } from '../../shared/file-utils.ts'
import { t } from '../../shared/i18n/index.ts'
import type { PaneEndpoint } from '../../shared/types.ts'
import type { HandoffContentMode, HandoffInfo } from '../../terminal-agent-protocol.ts'
import { errorText, requestTerminalAgent } from '../terminal-agent-actions.ts'
import { AgentLinkOffer, type GuideAction } from './AgentLinkSetup.tsx'

export interface AgentHandoffTarget {
  endpoint: PaneEndpoint
  path: string
}

const POLL_MS = 400

const styles = {
  card: { maxWidth: '560px' },
  subtitle: {
    fontFamily: 'var(--font-mono, ui-monospace, Menlo, monospace)',
    fontSize: '11.5px',
    color: 'var(--muted-fg)',
    overflowWrap: 'anywhere' as const
  },
  grid: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '10px' },
  textarea: {
    minHeight: '84px',
    padding: '8px',
    borderRadius: 'var(--radius)',
    border: '1px solid var(--input-border)',
    background: 'var(--bg)',
    color: 'var(--fg)',
    font: 'inherit',
    fontSize: '12px',
    resize: 'vertical' as const
  },
  counter: { fontSize: '11px', color: 'var(--muted-fg)', alignSelf: 'flex-end' as const },
  fieldset: {
    border: '1px solid var(--border)',
    borderRadius: 'var(--radius)',
    padding: '8px 10px',
    margin: 0,
    display: 'flex',
    flexDirection: 'column' as const,
    gap: '6px'
  },
  legend: { fontSize: '11px', color: 'var(--muted-fg)', padding: '0 4px' },
  radio: { display: 'flex', alignItems: 'flex-start', gap: '8px', fontSize: '12px', color: 'var(--fg)' },
  error: { color: 'var(--danger)', fontSize: '11.5px' },
  progress: { fontSize: '11.5px', color: 'var(--muted-fg)' }
}

export function AgentHandoffDialog({
  target,
  onClose,
  notify,
  runGuide,
  onGuideInstalled
}: {
  target: AgentHandoffTarget
  onClose: () => void
  notify: (text: string, isError?: boolean) => void
  runGuide: GuideAction
  onGuideInstalled: () => void
}) {
  const [info, setInfo] = useState<HandoffInfo | null>(null)
  const [agent, setAgent] = useState('')
  const [workspaceId, setWorkspaceId] = useState('')
  const [prompt, setPrompt] = useState('')
  const [mode, setMode] = useState<HandoffContentMode>('tail')
  const [error, setError] = useState<string | null>(null)
  const [jobId, setJobId] = useState<string | null>(null)
  const [percent, setPercent] = useState(0)
  const jobRef = useRef<string | null>(null)
  const hostId = target.endpoint.kind === 'remote' ? target.endpoint.hostId : undefined

  useEffect(() => {
    let alive = true
    let setupId: string | null = null
    const load = async (): Promise<HandoffInfo | null> => {
      for (;;) {
        const res = await requestTerminalAgent('agent.handoffInfo', {
          side: target.endpoint.kind,
          path: target.path,
          hostId,
          jobId: setupId ?? undefined
        })
        if (res.info) return res.info
        if (!alive) {
          void requestTerminalAgent('agent.handoffCancel', { jobId: res.jobId }).catch(() => undefined)
          return null
        }
        setupId = res.jobId
      }
    }
    load()
      .then((res) => {
        if (!alive || !res) return
        setInfo(res)
        setAgent(res.defaultAgent)
        setWorkspaceId(res.focusedWorkspaceId ?? res.workspaces[0]?.id ?? '')
        setPrompt(res.defaultPrompt)
      })
      .catch((err) => alive && setError(errorText(err)))
    return () => {
      alive = false
      // Closing the dialog while the host connects or the file is read stops the handover.
      const running = jobRef.current ?? setupId
      if (running) void requestTerminalAgent('agent.handoffCancel', { jobId: running }).catch(() => undefined)
    }
  }, [target.endpoint.kind, target.path, hostId])

  const workspace = info?.workspaces.find((w) => w.id === workspaceId)
  const copyAllowed = !workspace || workspace.local
  useEffect(() => {
    if (!copyAllowed && mode === 'copy') setMode('tail')
  }, [copyAllowed, mode])

  const limit = info?.promptLimit ?? 4096
  const tooLong = prompt.length > limit
  const busy = jobId !== null

  const follow = async (id: string) => {
    for (;;) {
      await new Promise((r) => setTimeout(r, POLL_MS))
      if (jobRef.current !== id) return
      const state = await requestTerminalAgent('agent.handoffStatus', { jobId: id })
      if (state.status === 'running') {
        setPercent(state.bytesTotal > 0 ? Math.floor((state.bytesDone / state.bytesTotal) * 100) : 0)
        continue
      }
      jobRef.current = null
      setJobId(null)
      if (state.status === 'done') {
        const agentLabel = info?.agents.find((a) => a.id === agent)?.label ?? agent
        notify(t('handoff.toast.agentStarted', { agent: agentLabel, workspace: workspace?.name ?? '' }))
        onClose()
      } else if (state.status === 'cancelled') {
        notify(t('handoff.toast.cancelled'))
        onClose()
      } else {
        setError(state.message ?? null)
      }
      return
    }
  }

  const start = async (e: Event) => {
    e.preventDefault()
    if (!info || busy || !workspaceId || tooLong) return
    setError(null)
    setPercent(0)
    try {
      const res = await requestTerminalAgent('agent.handoffStart', {
        side: target.endpoint.kind,
        path: info.path,
        hostId,
        agent,
        workspaceId,
        prompt,
        content: mode
      })
      jobRef.current = res.jobId
      setJobId(res.jobId)
      await follow(res.jobId)
    } catch (err) {
      jobRef.current = null
      setJobId(null)
      setError(errorText(err))
    }
  }

  const cancel = () => {
    const running = jobRef.current
    if (running) {
      void requestTerminalAgent('agent.handoffCancel', { jobId: running }).catch(() => undefined)
      return
    }
    onClose()
  }

  const agentLabel = (id: string, label: string) => {
    if (!info || id !== info.defaultAgent) return label
    if (info.defaultReason === 'running') return t('handoff.dialog.running', { name: label })
    if (info.defaultReason === 'last') return t('handoff.dialog.lastUsed', { name: label })
    return label
  }

  return (
    <div class="modal-backdrop" onClick={() => !busy && onClose()}>
      <form
        class="modal-card"
        role="dialog"
        aria-labelledby="agent-handoff-title"
        style={styles.card}
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => void start(e)}
      >
        <h3 id="agent-handoff-title">{t('handoff.dialog.title')}</h3>
        {info ? (
          <span style={styles.subtitle}>
            {info.hostLabel}: {info.path} · {formatBytes(info.size)}
          </span>
        ) : (
          !error && <span style={styles.progress}>{t('handoff.dialog.loading')}</span>
        )}

        {info && (
          <>
            <div style={styles.grid}>
              <div class="field">
                <label for="agent-handoff-agent">{t('handoff.dialog.agent')}</label>
                <select
                  id="agent-handoff-agent"
                  value={agent}
                  disabled={busy}
                  onChange={(e) => setAgent((e.target as HTMLSelectElement).value)}
                >
                  {info.agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {agentLabel(a.id, a.label)}
                    </option>
                  ))}
                </select>
              </div>
              <div class="field">
                <label for="agent-handoff-workspace">{t('handoff.dialog.workspace')}</label>
                <select
                  id="agent-handoff-workspace"
                  value={workspaceId}
                  disabled={busy || info.workspaces.length === 0}
                  onChange={(e) => setWorkspaceId((e.target as HTMLSelectElement).value)}
                >
                  {info.workspaces.length === 0 && <option value="">{t('handoff.dialog.noWorkspace')}</option>}
                  {info.workspaces.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.focused ? t('handoff.dialog.focused', { name: w.name }) : w.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div class="field">
              <label for="agent-handoff-prompt">{t('handoff.dialog.prompt')}</label>
              <textarea
                id="agent-handoff-prompt"
                rows={4}
                style={styles.textarea}
                value={prompt}
                disabled={busy}
                onInput={(e) => setPrompt((e.target as HTMLTextAreaElement).value)}
              />
              <span style={tooLong ? { ...styles.counter, color: 'var(--danger)' } : styles.counter}>
                {t('handoff.dialog.promptLength', { length: prompt.length, limit })}
              </span>
            </div>

            <fieldset style={styles.fieldset} disabled={busy}>
              <legend style={styles.legend}>{t('handoff.dialog.content')}</legend>
              <label style={styles.radio}>
                <input type="radio" name="handoff-content" checked={mode === 'tail'} onChange={() => setMode('tail')} />
                {t('handoff.dialog.modeTail', { limit })}
              </label>
              <label style={copyAllowed ? styles.radio : { ...styles.radio, opacity: 0.5 }}>
                <input
                  type="radio"
                  name="handoff-content"
                  checked={mode === 'copy'}
                  disabled={!copyAllowed}
                  onChange={() => setMode('copy')}
                />
                {t('handoff.dialog.modeCopy', { size: formatBytes(info.size) })}
              </label>
              <label style={styles.radio}>
                <input type="radio" name="handoff-content" checked={mode === 'path'} onChange={() => setMode('path')} />
                {t('handoff.dialog.modePath')}
              </label>
            </fieldset>

            {workspace?.host && !busy && (
              <AgentLinkOffer
                hostId={workspace.host.id}
                hostName={workspace.host.name ?? t('link.localHost')}
                run={runGuide}
                onInstalled={onGuideInstalled}
              />
            )}
          </>
        )}

        {busy && <span style={styles.progress}>{t('handoff.dialog.reading', { percent })}</span>}
        {error && <div style={styles.error}>{error}</div>}

        <div class="modal-actions">
          <button type="button" class="btn ghost" onClick={cancel}>
            {t('dialogs.common.cancel')}
          </button>
          <button type="submit" class="btn primary" disabled={!info || busy || !workspaceId || tooLong || !prompt.trim()}>
            {t('handoff.dialog.start')}
          </button>
        </div>
      </form>
    </div>
  )
}
