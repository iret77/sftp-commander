import { useEffect, useRef, useState } from 'preact/hooks'
import { t } from '../../shared/i18n/index.ts'
import type { AgentGuideStatus } from '../../shared/types.ts'
import { Icon } from './Icons.tsx'

const STORAGE_KEY = 'sftp.agentLinkHintDone.v1'
/** Apart from the hint's: whoever closed that one may not have been working with agents then. */
const OFFER_KEY = 'sftp.agentLinkOfferClosed.v1'

/** A one-time line that tells about chat links; gone for good once set up or closed. */
export function AgentLinkHint(props: { show: boolean; installed: boolean; onSetUp: () => void }) {
  // Hidden until the stored answer is known, so a closed hint never flashes up again.
  const [done, setDone] = useState(true)
  useEffect(() => {
    orca.storage
      .get(STORAGE_KEY)
      .then((value) => setDone(value === true))
      .catch(() => undefined)
  }, [])
  const finish = () => {
    setDone(true)
    void orca.storage.set(STORAGE_KEY, true).catch(() => undefined)
  }
  useEffect(() => {
    if (props.installed) finish()
  }, [props.installed])
  if (done || !props.show) return null

  return (
    <div class="agent-link-hint" role="note">
      <span class="agent-link-hint-text">{t('link.setup.hint')}</span>
      <button type="button" class="btn xs primary" onClick={props.onSetUp}>
        {t('link.setup.action')}
      </button>
      <button type="button" class="icon-btn" title={t('link.setup.dismiss')} aria-label={t('link.setup.dismiss')} onClick={finish}>
        <Icon name="close" size={12} />
      </button>
    </div>
  )
}

/** Null: this computer. */
export type GuideAction = (action: 'status' | 'install' | 'remove', hostId: string | null) => Promise<AgentGuideStatus>

/** Turns agent links on or off for this computer and the connected hosts. */
export function AgentLinkSetupDialog(props: {
  hosts: { id: string; name: string }[]
  run: GuideAction
  onInstalled: () => void
  onClose: () => void
}) {
  // On the window, as a clicked button may disappear and take the focus with it; and before
  // whatever lies below, which closes on Escape as well.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopImmediatePropagation()
      props.onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [props.onClose])
  return (
    <div class="modal-backdrop" onClick={props.onClose}>
      <div class="modal-card agent-guide-dialog" role="dialog" aria-modal="true" aria-labelledby="agent-guide-title" onClick={(e) => e.stopPropagation()}>
        <h3 id="agent-guide-title">{t('link.setup.title')}</h3>
        <p class="modal-desc">{t('link.setup.hint')}</p>
        <p class="modal-desc">{t('link.setup.how')}</p>
        <div class="agent-guide-list">
          <GuideRow name={t('link.localHost')} hostId={null} run={props.run} onInstalled={props.onInstalled} />
          {props.hosts.map((host) => (
            <GuideRow key={host.id} name={host.name} hostId={host.id} run={props.run} onInstalled={props.onInstalled} />
          ))}
        </div>
        <p class="modal-desc">{t('link.setup.otherHosts')}</p>
        <div class="modal-actions">
          <button type="button" class="btn" data-initial-focus onClick={props.onClose}>
            {t('link.setup.close')}
          </button>
        </div>
      </div>
    </div>
  )
}

function GuideRow(props: { name: string; hostId: string | null; run: GuideAction; onInstalled: () => void }) {
  const [status, setStatus] = useState<AgentGuideStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // A slow answer to the first look must not replace the result of a click.
  const latest = useRef(0)

  const run = async (action: 'status' | 'install' | 'remove') => {
    const turn = ++latest.current
    setBusy(action !== 'status')
    setError(null)
    try {
      const next = await props.run(action, props.hostId)
      if (action === 'install' && next.state === 'installed') props.onInstalled()
      if (turn === latest.current) setStatus(next)
    } catch (err) {
      if (turn === latest.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (turn === latest.current) setBusy(false)
    }
  }
  useEffect(() => {
    void run('status')
  }, [props.hostId])

  const on = status?.removable ?? false
  // With nothing but files of the user's in every place, there is nothing to turn on or off.
  const switchable = error !== null || (status !== null && status.state !== 'kept')
  return (
    <div class="agent-guide-row">
      <div class="agent-guide-info">
        <div class="conn-row-name">{props.name}</div>
        <div class="agent-guide-state" role="status">
          {busy ? t('link.setup.busy') : status ? t(`link.setup.state.${status.state}`) : error ? '' : t('link.setup.checking')}
        </div>
        {status && status.kept.length > 0 && <div class="agent-guide-state">{t('link.setup.keptFiles', { files: status.kept.join(', ') })}</div>}
        {error && <div class="agent-guide-error">{error}</div>}
      </div>
      {status?.state === 'incomplete' && on && (
        <button type="button" class="btn xs" disabled={busy} onClick={() => void run('install')}>
          {t('link.setup.update')}
        </button>
      )}
      {switchable && (
        <button
          type="button"
          class="switch"
          role="switch"
          aria-checked={on}
          aria-label={t('link.setup.switch', { host: props.name })}
          title={on ? t('link.setup.on') : t('link.setup.off')}
          disabled={busy}
          onClick={() => void run(on ? 'remove' : 'install')}
        />
      )}
    </div>
  )
}

/**
 * Offers agent links where someone hands a file to an agent, for the host that agent runs on. Shown
 * only while they are off there, until closed for good.
 */
export function AgentLinkOffer(props: { hostId: string | null; hostName: string; run: GuideAction; onInstalled: () => void }) {
  const [state, setState] = useState<'hidden' | 'offered' | 'busy' | 'done'>('hidden')
  const [error, setError] = useState<string | null>(null)
  const latest = useRef(0)

  useEffect(() => {
    const turn = ++latest.current
    setState('hidden')
    setError(null)
    Promise.all([orca.storage.get(OFFER_KEY), props.run('status', props.hostId)])
      .then(([closed, status]) => {
        if (turn === latest.current && closed !== true && status.state === 'missing') setState('offered')
      })
      .catch(() => undefined)
    return () => {
      latest.current++
    }
  }, [props.hostId])

  const enable = async () => {
    const turn = latest.current
    setState('busy')
    setError(null)
    try {
      const status = await props.run('install', props.hostId)
      if (status.state === 'installed') props.onInstalled()
      if (turn === latest.current) setState('done')
    } catch (err) {
      if (turn !== latest.current) return
      setError(err instanceof Error ? err.message : String(err))
      setState('offered')
    }
  }
  const close = () => {
    setState('hidden')
    void orca.storage.set(OFFER_KEY, true).catch(() => undefined)
  }

  if (state === 'hidden') return null
  if (state === 'done') {
    return (
      <div class="agent-link-offer" role="status">
        {t('link.offer.done')}
      </div>
    )
  }
  return (
    <div class="agent-link-offer" role="note">
      <div class="agent-guide-info">
        <div>{t('link.offer.text')}</div>
        <div class="agent-guide-state">{t('link.offer.how', { host: props.hostName })}</div>
        {error && <div class="agent-guide-error">{error}</div>}
      </div>
      <button type="button" class="btn xs" disabled={state === 'busy'} onClick={() => void enable()}>
        {state === 'busy' ? t('link.setup.busy') : t('link.offer.enable')}
      </button>
      <button type="button" class="icon-btn" title={t('link.setup.dismiss')} aria-label={t('link.setup.dismiss')} onClick={close}>
        <Icon name="close" size={12} />
      </button>
    </div>
  )
}
