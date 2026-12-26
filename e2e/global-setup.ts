import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { request as playwrightRequest } from '@playwright/test'
import { startApi } from './scripts/start-api'
import { ensureAdmin } from './helpers/api'
import { API, WEB } from './helpers/env'
import { adminAuthFile, reuseServer } from './helpers/test-runtime'

export default async function globalSetup() {
  const stopApi = await startApi()
  const stop = async () => {
    await stopApi()
    if (reuseServer) rmSync(adminAuthFile, { force: true })
  }
  try {
    mkdirSync(path.dirname(adminAuthFile), { recursive: true })
    const request = await playwrightRequest.newContext({
      baseURL: API,
      extraHTTPHeaders: { Origin: WEB },
    })
    try {
      await ensureAdmin(request)
      await request.storageState({ path: adminAuthFile })
    } finally {
      await request.dispose()
    }
    return stop
  } catch (error) {
    await stop()
    throw error
  }
}
