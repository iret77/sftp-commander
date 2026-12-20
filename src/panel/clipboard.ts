/**
 * Copies text to the system clipboard from inside an Orca plugin panel.
 *
 * Orca refuses every permission request a plugin panel makes, so `navigator.clipboard.writeText`
 * always rejects there with "Write permission denied" (seen in Orca 1.4.312), and the plugin host
 * API has no clipboard method. `document.execCommand('copy')` needs no permission, only the user's
 * click, so it runs first and synchronously, while that click is still active. The asynchronous
 * Clipboard API remains the fallback for an Orca that grants the permission.
 *
 * Call it directly from the click handler; after an `await` the click no longer counts.
 */
export async function copyText(text: string, doc: Document = document, clipboard: Clipboard | undefined = globalThis.navigator?.clipboard): Promise<boolean> {
  if (copyWithExecCommand(text, doc)) return true
  if (!clipboard) return false
  try {
    await clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

function copyWithExecCommand(text: string, doc: Document): boolean {
  if (!doc.body) return false
  const previousFocus = doc.activeElement as HTMLElement | null
  const area = doc.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.setAttribute('aria-hidden', 'true')
  area.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0;pointer-events:none'
  doc.body.appendChild(area)
  let copied = false
  try {
    area.select()
    copied = doc.execCommand('copy')
  } catch {
    copied = false
  } finally {
    area.remove()
    if (previousFocus?.isConnected && typeof previousFocus.focus === 'function') previousFocus.focus({ preventScroll: true })
  }
  return copied
}
