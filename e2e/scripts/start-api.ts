import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, rmSync, lstatSync, existsSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:net'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { API } from '../helpers/env'
import { emptyTestUrl, testingMySQL } from '../helpers/mysql'
import { tmpDir, runtimeDir, reuseServer } from '../helpers/test-runtime'

const root = fileURLToPath(new URL('../../', import.meta.url))
const backend = path.resolve(root, 'backend')
const binary = path.join(
  backend,
  'target/debug',
  process.platform === 'win32' ? 'shenren.exe' : 'shenren',
)

export async function startApi() {
  const url = new URL(API)
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  ) {
    throw Error('E2E_API_URL must be a loopback HTTP origin with an explicit port')
  }
  // Ignore the developer's DATABASE_URL. Never overwrite an existing database.
  const database = testingMySQL ? await emptyTestUrl() : 'sqlite://shenren.db?mode=rwc'
  const host = url.hostname === 'localhost' ? '127.0.0.1' : url.hostname
  const bindAddr = host + ':' + url.port
  if (reuseServer) {
    if (process.env.E2E_MYSQL === '1')
      throw Error('Cannot reuse a running server for the MySQL job')
    return async () => {}
  }
  // Build once in the same directory as CI and launch the native binary. No
  // shell or cargo process between the test runner and the child it owns.
  execFileSync('cargo', ['build', '--locked', '--target-dir', 'target'], {
    cwd: backend,
    stdio: 'inherit',
    windowsHide: true,
  })
  const probe = createServer()
  probe.listen(Number(url.port), host.replace(/^\[|\]$/g, ''))
  await once(probe, 'listening')
  probe.close()
  await once(probe, 'close')
  if (existsSync(tmpDir) && lstatSync(tmpDir).isSymbolicLink())
    throw Error('Refusing to use a linked runtime directory')
  mkdirSync(tmpDir, { recursive: true })
  // A collision must fail before starting the server or removing any files.
  mkdirSync(runtimeDir)
  mkdirSync(path.join(runtimeDir, 'uploads'))
  const child = spawn(binary, [], {
    cwd: runtimeDir,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      ...process.env,
      DATABASE_URL: database,
      CORS_ORIGINS: process.env.E2E_WEB_URL ?? 'http://127.0.0.1:5173',
      UPLOADS_DIR: 'uploads',
      LOG_ENABLED: 'true',
      LOG_LEVEL: 'info',
      LOG_TIMEZONE: 'UTC',
      BIND_ADDR: bindAddr,
      COOKIE_SECURE: 'false',
      COOKIE_SAMESITE: 'Lax',
      REQUEST_TIMEOUT_SECS: '10',
      SESSION_TTL_SECS: '43200',
      // CI + retries hit /login and /submissions far more than production defaults.
      RATE_LIMIT_LOGIN: '10000',
      RATE_LIMIT_SUBMIT: '10000',
      RATE_LIMIT_HOME: '10000',
      RATE_LIMIT_ADMIN: '10000',
      RATE_LIMIT_UPLOADS: '10000',
    },
  })
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      const exit = once(child, 'exit')
      child.kill()
      await exit
    }
    if (
      path.dirname(runtimeDir) !== tmpDir ||
      lstatSync(tmpDir).isSymbolicLink() ||
      lstatSync(runtimeDir).isSymbolicLink()
    )
      throw Error('Refusing to clean an unexpected runtime directory')
    rmSync(runtimeDir, { recursive: true, force: true, maxRetries: 4 })
  }
  try {
    await once(child, 'spawn')
    for (let n = 0; n < 150; n++) {
      if (child.exitCode !== null || child.signalCode !== null) break
      const ready = await fetch(API + '/health/ready', { signal: AbortSignal.timeout(2000) }).catch(
        () => null,
      )
      if (ready?.status === 204) return stop
      await delay(200)
    }
    throw Error('Dedicated API did not become ready')
  } catch (error) {
    await stop()
    throw error
  }
}
