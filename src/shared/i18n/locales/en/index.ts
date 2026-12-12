import app from './app.ts'
import dialogs from './dialogs.ts'
import handoff from './handoff.ts'
import panes from './panes.ts'
import sync from './sync.ts'
import worker from './worker.ts'

export default { ...app, ...dialogs, ...panes, ...sync, ...worker, ...handoff }
