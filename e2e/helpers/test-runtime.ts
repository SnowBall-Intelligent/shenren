import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Playwright re-evaluates its config in workers. Inherit the same run id,
// never a caller-supplied filesystem path.
const root = fileURLToPath(new URL('../', import.meta.url))
const runId = (process.env.SHENREN_E2E_INSTANCE ??= randomUUID())
if (!/^[0-9a-f-]{36}$/.test(runId)) throw Error('Invalid E2E run id')

export const reuseServer = process.env.E2E_REUSE_SERVER === 'true'
export const tmpDir = path.join(root, '.tmp')
export const runtimeDir = path.join(tmpDir, reuseServer ? 'runtime' : 'runtime-' + runId)
export const adminAuthFile = path.join(
  reuseServer ? path.join(root, '.auth') : runtimeDir,
  'admin-' + runId + '.json',
)
