import type en from '../en/index.ts'
import app from './app.ts'
import dialogs from './dialogs.ts'
import handoff from './handoff.ts'
import panes from './panes.ts'
import worker from './worker.ts'

export default { ...app, ...dialogs, ...panes, ...worker, ...handoff } satisfies Record<keyof typeof en, string>
