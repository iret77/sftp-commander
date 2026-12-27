import type { Side } from './shared/types.ts'

/**
 * Requests of "Open terminal here" and "Hand to an agent" (0.6.0). Kept apart from protocol.ts so
 * the feature's contract stays in one place; both the worker and the panel import this file.
 */

/** What the agent receives besides the task: the file's last lines, a local copy, or host and path. */
export type HandoffContentMode = 'tail' | 'copy' | 'path'

export interface HandoffAgentOption {
  id: string
  label: string
}

export interface HandoffWorkspaceOption {
  id: string
  name: string
  focused: boolean
  /** On this computer (a local copy is reachable there). */
  local: boolean
  /** The host profile it runs on (both null: this computer); null when the plugin knows none. */
  host: { id: string | null; name: string | null } | null
}

export interface HandoffInfo {
  agents: HandoffAgentOption[]
  defaultAgent: string
  /** Why `defaultAgent` was chosen: it runs in the focused workspace, it was used last, or neither. */
  defaultReason: 'running' | 'last' | 'none'
  workspaces: HandoffWorkspaceOption[]
  focusedWorkspaceId: string | null
  /** The host as the prompt names it. */
  hostLabel: string
  path: string
  size: number
  /** Orca's limit for a prompt, in characters. */
  promptLimit: number
  /** The prefilled task; it names nothing of the file (host, path and content follow as data at launch). */
  defaultPrompt: string
}

export interface HandoffStartInput {
  side: Side
  path: string
  hostId?: string
  agent: string
  workspaceId: string
  prompt: string
  content: HandoffContentMode
}

export interface HandoffJobState {
  status: 'running' | 'done' | 'error' | 'cancelled'
  bytesDone: number
  bytesTotal: number
  terminalId?: string
  copyPath?: string
  message?: string
}

declare module 'orca' {
  interface PluginRequests {
    /** Opens a terminal in Orca's focused workspace, in the entry's folder (a file: its folder). */
    'terminal.openHere': {
      input: { side: Side; path: string; isDirectory: boolean; hostId?: string }
      output: { terminalId: string; workspaceName: string }
    }
    /**
     * Answers within 20 s. `info` is null while the host is still connecting: ask again with `jobId`,
     * or give up with `agent.handoffCancel`.
     */
    'agent.handoffInfo': {
      input: { side: Side; path: string; hostId?: string; jobId?: string }
      output: { jobId: string; info: HandoffInfo | null }
    }
    /** Starts a handoff job and answers at once; `agent.handoffStatus` reports its progress. */
    'agent.handoffStart': {
      input: HandoffStartInput
      output: { jobId: string }
    }
    /** Answers at once. A running job nobody asks about for 30 s is cancelled. */
    'agent.handoffStatus': {
      input: { jobId: string }
      output: HandoffJobState
    }
    'agent.handoffCancel': {
      input: { jobId: string }
      output: { found: boolean }
    }
  }
}
