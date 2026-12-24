/**
 * The view of a `.sftpcmd` file: an agent's request to show folders (and mark files) in the panel.
 * Opening the file hands its text to the worker, which validates it and moves the panes. The view
 * never edits the file. Prototype for #43.
 */
const statusLine = document.getElementById('status') as HTMLElement
const again = document.getElementById('again') as HTMLButtonElement
again.textContent = 'Show again'

let busy = false
let lastText: string | null = null

async function run(text: string): Promise<void> {
  if (busy) return
  busy = true
  statusLine.dataset.state = 'busy'
  statusLine.textContent = 'Opening in SFTP Commander …'
  try {
    const result = (await orca.plugin.request('agentLink.open', { text }, { timeoutMs: 60_000 })) as unknown as {
      summary: string
      panel: boolean
    }
    statusLine.dataset.state = 'ok'
    statusLine.textContent = result.panel ? result.summary : `${result.summary} (Open the SFTP Commander panel to see it.)`
  } catch (err) {
    statusLine.dataset.state = 'error'
    statusLine.textContent = err instanceof Error ? err.message : String(err)
  } finally {
    busy = false
  }
}

// Once per opened view: a document Orca replays or an agent rewrites later must not move panes again.
orca.document?.onDidChange((doc) => {
  const text = doc.content.kind === 'text' ? doc.content.text : ''
  const first = lastText === null
  lastText = text
  if (first) void run(text)
})
again.addEventListener('click', () => {
  if (lastText !== null) void run(lastText)
})
export {}
