import '../terminal-agent-protocol.ts'
import { t } from '../shared/i18n/index.ts'
import type { PaneEndpoint } from '../shared/types.ts'

/** A panel request to the worker (same contract as main.tsx's requestWorker). */
export function requestTerminalAgent<K extends keyof import('orca').PluginRequests>(
  name: K,
  input: import('orca').PluginRequestInput<K>
): Promise<import('orca').PluginRequestOutput<K>> {
  return (
    orca.plugin.request as (n: K, i: unknown) => Promise<import('orca').PluginRequestOutput<K>>
  )(name, JSON.parse(JSON.stringify(input)))
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** "Open terminal here": a folder opens itself, a file its folder, in Orca's focused workspace. */
export async function openTerminalHere(
  endpoint: PaneEndpoint,
  path: string,
  isDirectory: boolean,
  notify: (text: string, isError?: boolean) => void
): Promise<void> {
  try {
    const res = await requestTerminalAgent('terminal.openHere', {
      side: endpoint.kind,
      path,
      isDirectory,
      hostId: endpoint.kind === 'remote' ? endpoint.hostId : undefined
    })
    notify(t('handoff.toast.terminalOpened', { workspace: res.workspaceName }))
  } catch (err) {
    notify(errorText(err), true)
  }
}
