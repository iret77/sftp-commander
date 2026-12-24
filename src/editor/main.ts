import { setLocale, t } from '../shared/i18n/index.ts'

/**
 * The view of a `.sftpcmd` file: an agent's request to show folders (and mark files) in the panel.
 * It hands the text to the worker, which validates it and moves the panes; it never edits the file.
 *
 * Orca reads a file outside the workspace again only when its link is clicked, so a new text in an
 * open view is a click as well. That is how all links of one chat share one file and one tab: Orca
 * has no way to close a plugin's editor tab.
 */
const statusLine = document.getElementById('status') as HTMLElement
const showButton = document.getElementById('show') as HTMLButtonElement

/** Orca's UI language. A view may load before Orca has told it, so it is read again for each request. */
function applyLocale(): string | null {
  const locale = typeof orca.locale === 'string' ? orca.locale : null
  document.documentElement.lang = setLocale(locale)
  showButton.textContent = t('link.show')
  return locale
}
applyLocale()

/** Names this view to the worker, which tells a clicked link from a restored tab (see link-views.ts). */
const view = `${Date.now()}-${Math.random()}`
setInterval(() => void orca.plugin.request('agentLink.alive', { view }).catch(() => undefined), 2000)

let busy = false
let current: string | null = null
/** The newest text that arrived while another one was being shown. */
let waiting: string | null = null

function setStatus(state: 'busy' | 'ok' | 'error', lines: string[]): void {
  statusLine.dataset.state = state
  statusLine.replaceChildren(
    ...lines.map((line) => {
      const p = document.createElement('p')
      p.textContent = line
      return p
    })
  )
}

async function show(text: string, auto: boolean): Promise<void> {
  if (busy) {
    waiting = text
    return
  }
  busy = true
  const locale = applyLocale()
  showButton.disabled = true
  setStatus('busy', [t('link.busy')])
  try {
    const result = await orca.plugin.request('agentLink.open', { text, auto, view, locale }, { timeoutMs: 60_000 })
    if (result.status === 'alreadyShown') setStatus('ok', [t('link.alreadyShown')])
    else if (result.status === 'held') setStatus('ok', [t('link.held')])
    else setStatus('ok', result.panel ? result.lines : [...result.lines, t('link.openPanel')])
  } catch (err) {
    setStatus('error', [err instanceof Error ? err.message : String(err)])
  } finally {
    busy = false
    showButton.disabled = false
  }
  if (waiting !== null) {
    const next = waiting
    waiting = null
    if (next !== text) void show(next, false)
  }
}

orca.document?.onDidChange((doc) => {
  const text = doc.content.kind === 'text' ? doc.content.text : ''
  // Orca may send the same document again; only a new text is a new request.
  if (text === current) return
  // The first text may come with a view Orca merely loaded again; a later one is a click.
  const justLoaded = current === null
  current = text
  void show(text, justLoaded)
})
showButton.addEventListener('click', () => {
  if (current !== null) void show(current, false)
})
