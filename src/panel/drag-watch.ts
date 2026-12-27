/**
 * Calls `onEnd` once a drag is over, wherever it ended. The pane it was over may never hear of it: it
 * gets no `dragleave` when the element under the pointer was removed, nor the `dragend` of a row that
 * a new listing replaced. The browser sends no mouse moves during a drag, so the first one after it
 * ends it as well. Returns how to stop watching.
 */
export function watchDragEnd(target: EventTarget, onEnd: () => void): () => void {
  const events = ['dragend', 'drop', 'mousemove']
  // Capturing: a `drop` handler further down may stop the event
  for (const name of events) target.addEventListener(name, onEnd, { capture: true })
  return () => {
    for (const name of events) target.removeEventListener(name, onEnd, { capture: true })
  }
}
