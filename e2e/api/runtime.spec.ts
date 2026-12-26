import { expect, test, request, type APIRequestContext } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'node:net'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { WEB } from '../helpers/env'
import { createApprovedQuote, createPerson, ensureAdmin } from '../helpers/api'

const root = fileURLToPath(new URL('../../', import.meta.url))
const exe = path.join(
  root,
  'backend/target/debug',
  process.platform === 'win32' ? 'shenren.exe' : 'shenren',
)

async function instance(cwd: string, env: Record<string, string>) {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('Cannot bind temporary API')
  const bind = '127.0.0.1:' + addr.port
  server.close()
  await once(server, 'close')
  const proc = spawn(exe, [], {
    cwd,
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      BIND_ADDR: bind,
      DATABASE_URL: 'sqlite://private.db?mode=rwc',
      UPLOADS_DIR: 'uploads',
      COOKIE_SECURE: 'false',
      COOKIE_SAMESITE: 'Lax',
      LOG_ENABLED: 'true',
      LOG_LEVEL: 'info',
      ...env,
    },
  })
  const api = await request.newContext({
    baseURL: 'http://' + bind,
    extraHTTPHeaders: { Origin: WEB },
    storageState: { cookies: [], origins: [] },
  })
  const stop = async () => {
    await api.dispose()
    if (proc.exitCode == null && proc.signalCode == null) {
      const exit = once(proc, 'exit')
      proc.kill()
      await exit
    }
  }
  try {
    await expect
      .poll(async () => (await api.get('/health/ready').catch(() => null))?.status())
      .toBe(204)
    return { api, stop }
  } catch (err) {
    await stop()
    throw err
  }
}

async function isolated(
  env: Record<string, string>,
  fn: (api: APIRequestContext, dir: string) => Promise<void>,
) {
  const dir = await mkdtemp(path.join(root, 'e2e/.tmp/api-case-'))
  try {
    const app = await instance(dir, env)
    try {
      await fn(app.api, dir)
    } finally {
      await app.stop()
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 4 })
  }
}

async function audit(dir: string) {
  const folder = path.join(dir, 'data/logs/admin')
  const files = await readdir(folder)
  return (await Promise.all(files.map((f) => readFile(path.join(folder, f), 'utf8')))).join('\n')
}

test('two API instances agree on deletion and a blocked write never commits later', async () => {
  await isolated({ REQUEST_TIMEOUT_SECS: '3' }, async (api, dir) => {
    await ensureAdmin(api)
    const pid = await createPerson(api, 'tester')
    const id = await createApprovedQuote(api, pid, 'original')
    const second = await instance(dir, {})
    try {
      expect((await (await second.api.get('/api/quotes')).json()).total).toBe(1)
      const db = new DatabaseSync(path.join(dir, 'private.db'))
      try {
        db.exec('BEGIN IMMEDIATE')
        const res = await api.put('/api/admin/quotes/' + id, {
          data: { person_id: pid, content: 'uncommitted' },
        })
        expect([408, 503]).toContain(res.status())
        expect(res.headers()['access-control-allow-origin']).toBe(WEB)
        db.exec('ROLLBACK')
        await expect
          .poll(() => audit(dir))
          .toMatch(/action="update" resource="quotes".*outcome="failure"/)
        expect((await (await api.get('/api/quotes')).json()).items[0].content).toBe('original')
        expect(db.prepare('select content from quotes').get()?.content).toBe('original')
      } finally {
        db.close()
      }
      expect((await api.delete('/api/admin/quotes/' + id)).ok()).toBeTruthy()
      expect((await (await second.api.get('/api/quotes')).json()).total).toBe(0)
    } finally {
      await second.stop()
    }
  })
})

test('rate limited reads include CORS and audit successes survive warn threshold', async () => {
  await isolated({ RATE_LIMIT_HOME: '1', LOG_LEVEL: 'warn' }, async (api, dir) => {
    await ensureAdmin(api)
    await createPerson(api, 'admin action')
    await expect.poll(() => audit(dir)).toContain('action="create"')
    expect((await api.get('/api/site')).status()).toBe(200)
    const res = await api.get('/api/site')
    expect(res.status()).toBe(429)
    expect(res.headers()['access-control-allow-origin']).toBe(WEB)
    expect(Number(res.headers()['retry-after'])).toBeGreaterThan(0)
    expect((await api.get('/health/ready')).ok()).toBeTruthy()
  })
})

test('failed database changes leave old avatars and associations intact; historical orphans stay private', async () => {
  await isolated({}, async (api, dir) => {
    await ensureAdmin(api)
    const id = await createPerson(api, 'Alpha')
    const quote = await createApprovedQuote(api, id, 'private after loss')
    const pending = await api.post('/api/submissions', {
      data: { person_id: id, content: 'still pending' },
    })
    const pid = (await pending.json()).id
    const db = new DatabaseSync(path.join(dir, 'private.db'))
    try {
      const uploads = path.join(dir, 'uploads')
      const initial = await readdir(uploads)
      expect(initial).toHaveLength(1)
      db.exec(
        "CREATE TRIGGER person_failure BEFORE UPDATE ON persons BEGIN SELECT RAISE(ABORT, 'forced update failure'); END;",
      )
      const res = await api.put('/api/admin/persons/' + id, { multipart: { name: 'Beta' } })
      expect(res.ok()).toBeFalsy()
      expect(await readdir(uploads)).toEqual(initial)
      expect((await api.get('/uploads/' + initial[0])).status()).toBe(200)
      db.exec('DROP TRIGGER person_failure')
      expect((await api.delete('/api/admin/persons/' + id)).status()).toBe(409)
      expect(
        db.prepare('select count(*) as count from quotes where person_id=?').get(id)?.count,
      ).toBe(2)
      db.exec('UPDATE quotes SET person_id=NULL')
      const list = async (status: string) =>
        (await (await api.get('/api/admin/quotes?status=' + status)).json()).items
      expect((await list('unbound')).map((q: { id: string }) => q.id).sort()).toEqual(
        [quote, pid].sort(),
      )
      expect(await list('pending')).toEqual([])
      expect((await (await api.get('/api/quotes')).json()).items).toEqual([])
      for (const [key, status] of [
        [pid, 'pending'],
        [quote, 'approved'],
      ]) {
        const update = await api.put('/api/admin/quotes/' + key, {
          data: { person_id: id, content: 'rebound' },
        })
        expect((await update.json()).status).toBe(status)
      }
      expect(await list('unbound')).toEqual([])
      expect((await (await api.get('/api/quotes')).json()).items).toHaveLength(1)
    } finally {
      db.close()
    }
  })
})

test('concurrent setup creates one administrator; login audit follows the new account', async () => {
  await isolated({ LOG_LEVEL: 'error', RATE_LIMIT_LOGIN: '30' }, async (api, dir) => {
    const pass = '🌿'.repeat(6)
    const setup = (username: string) =>
      api.post('/api/admin/setup', { data: { username, password: pass } })
    const admin = await Promise.all([setup('first'), setup('second')])
    expect(admin.map((r) => r.status()).sort()).toEqual([201, 403])
    const winner = await admin.find((response) => response.ok())!.json()
    expect(
      (
        await api.post('/api/admin/login', { data: { username: winner.username, password: pass } })
      ).status(),
    ).toBe(200)
    expect(await (await api.get('/api/admin/admins')).json()).toHaveLength(1)
    const username = '雪'.repeat(64)
    for (const [u, p] of [
      [username + 'A', pass],
      [username, '长密码'],
      [username, '      '],
      [username, '🌿'.repeat(129)],
    ]) {
      expect(
        (await api.post('/api/admin/admins', { data: { username: u, password: p } })).status(),
      ).toBe(400)
    }
    const password = '🌿'.repeat(128)
    const create = await api.post('/api/admin/admins', { data: { username, password } })
    expect(create.status()).toBe(201)
    const actor = (await create.json()).id
    const login = await api.post('/api/admin/login', { data: { username, password } })
    expect(login.status()).toBe(200)
    expect((await api.get('/api/admin/admins')).status()).toBe(403)
    expect(
      (
        await api.put('/api/admin/me', {
          data: { username: 'updated', new_password: '', current_password: password },
        })
      ).status(),
    ).toBe(200)
    expect((await api.get('/api/admin/me')).status()).toBe(200)
    expect(
      (
        await api.post('/api/admin/login', { data: { username: 'other', password: 'incorrect' } })
      ).status(),
    ).toBe(401)
    await expect.poll(() => audit(dir)).toContain('username=other role=- action="login"')
    expect(await audit(dir)).toContain(
      'admin_id=' + actor + ' username=' + username + ' role=admin action="login"',
    )
    expect(await audit(dir)).not.toContain(pass)
  })
})

test('failed external writes never debit quota or expose underlying database errors', async () => {
  await isolated({}, async (api, dir) => {
    await ensureAdmin(api)
    await createApprovedQuote(api, await createPerson(api, 'quota'), 'available')
    const key = await (
      await api.post('/api/admin/api-keys', { data: { name: 'quota', total_quota: 1 } })
    ).json()
    const headers = { Authorization: 'Bearer ' + key.key }
    const db = new DatabaseSync(path.join(dir, 'private.db'))
    try {
      db.exec(
        "CREATE TRIGGER charge_failure BEFORE UPDATE ON api_keys BEGIN SELECT RAISE(ABORT, 'forced quota error'); END;",
      )
      const res = await api.get('/api/v1/quotes', { headers })
      expect(res.status()).toBe(500)
      expect(await res.text()).not.toContain('forced quota error')
      db.exec('DROP TRIGGER charge_failure')
      expect(db.prepare('select used_count from api_keys').get()?.used_count).toBe(0)
      expect((await api.get('/api/v1/quotes/random', { headers })).status()).toBe(200)
      expect(db.prepare('select used_count from api_keys').get()?.used_count).toBe(1)
    } finally {
      db.close()
    }
  })
})

test('verbose logs keep secrets, quote bodies and unknown paths out of the files', async () => {
  await isolated({ LOG_LEVEL: 'trace' }, async (api, dir) => {
    await ensureAdmin(api)
    const secret = 'sensitive-value-unique-53'
    const note = 'private-quote-body-445'
    const key = await (await api.post('/api/admin/api-keys', { data: { name: 'redact' } })).json()
    const owner = await createPerson(api, 'audit')
    await createApprovedQuote(api, owner, note)
    expect(
      (
        await api.get('/api/v1/quotes', { headers: { Authorization: 'Bearer ' + key.key } })
      ).status(),
    ).toBe(200)
    const saved = await api.put('/api/admin/captcha', {
      data: { providers: [{ provider: 'turnstile', site_key: 'site-id', secret }] },
    })
    expect(saved.status()).toBe(200)
    const id = 'sensitive-identifier-only-in-path'
    await api.delete('/api/admin/quotes/' + id)
    await api.get('/api/unknown/' + id)
    const logs = path.join(dir, 'data/logs')
    await expect.poll(() => audit(dir)).toMatch(/action="delete" resource="quotes".*status=404/)
    const system = (
      await Promise.all(
        (await readdir(logs))
          .filter((n) => n.startsWith('system-'))
          .map((n) => readFile(path.join(logs, n), 'utf8')),
      )
    ).join('')
    const all = system + (await audit(dir))
    for (const value of [secret, note, key.key, id, 'shenren_session=', 'Authorization: Bearer'])
      expect(all.includes(value)).toBe(false)
  })
})

test('active requests renew idle sessions and expired sessions return a readable 401', async () => {
  await isolated({ SESSION_TTL_SECS: '4' }, async (api) => {
    await ensureAdmin(api)
    for (let i = 0; i < 3; i++) {
      await delay(1600)
      const me = await api.get('/api/admin/me')
      expect(me.status()).toBe(200)
      expect(me.headers()['set-cookie']?.includes('Max-Age=4')).toBe(true)
    }
    await delay(4300)
    const expired = await api.get('/api/admin/me')
    expect(expired.status()).toBe(401)
    expect(expired.headers()['access-control-allow-origin']).toBe(WEB)
    expect((await expired.json()).message).toBeTruthy()
  })
})

test('expired queued requests return 408 with CORS and audit records and do not commit after unlock', async () => {
  await isolated({ REQUEST_TIMEOUT_SECS: '2', DATABASE_MAX_CONNECTIONS: '1' }, async (api, dir) => {
    await ensureAdmin(api)
    const person_id = await createPerson(api, 'queue')
    const id = await createApprovedQuote(api, person_id, 'unchanged')
    const db = new DatabaseSync(path.join(dir, 'private.db'))
    try {
      db.exec('BEGIN IMMEDIATE')
      const responses = await Promise.all(
        Array.from({ length: 6 }, (_, n) =>
          api.put('/api/admin/quotes/' + id, {
            data: { person_id, content: 'queued update ' + n },
          }),
        ),
      )
      db.exec('ROLLBACK')
      const timed = responses.filter((r) => r.status() === 408)
      expect(timed.length).toBeGreaterThan(0)
      for (const response of responses) {
        expect([503, 408]).toContain(response.status())
        expect(response.headers()['access-control-allow-origin']).toBe(WEB)
        expect((await response.json()).message).toBeTruthy()
      }
      await expect.poll(() => audit(dir)).toMatch(/action="update" resource="quotes".*status=408/)
      const logs = path.join(dir, 'data/logs')
      const content = async () =>
        (
          await Promise.all(
            (await readdir(logs))
              .filter((n) => n.startsWith('system-'))
              .map((n) => readFile(path.join(logs, n), 'utf8')),
          )
        ).join('')
      await expect.poll(content).toMatch(/method=PUT .*status=408/)
      expect(await content()).not.toContain('queued update')
      expect((await (await api.get('/api/quotes')).json()).items[0].content).toBe('unchanged')
      expect(db.prepare('select content from quotes').get()?.content).toBe('unchanged')
    } finally {
      db.close()
    }
  })
})

test('failed scheduling and concurrent approval of a proposal do not create extra people or orphan files', async () => {
  await isolated({}, async (api, dir) => {
    await ensureAdmin(api)
    const saved = await (await api.get('/api/admin/settings')).json()
    expect(
      (
        await api.put('/api/admin/settings', { data: { ...saved, allow_propose_person: true } })
      ).status(),
    ).toBe(200)
    const name = 'proposal'
    const pending = await api.post('/api/submissions', {
      data: { proposed_person_name: name, content: 'proposal quote' },
    })
    expect(pending.status()).toBe(201)
    const url = '/api/admin/quotes/' + (await pending.json()).id + '/approve-json'
    const db = new DatabaseSync(path.join(dir, 'private.db'))
    try {
      db.exec(
        "CREATE TRIGGER approval_failure BEFORE UPDATE ON quotes BEGIN SELECT RAISE(ABORT, 'refused'); END;",
      )
      expect((await api.post(url, { data: {} })).status()).toBe(500)
      expect((await api.get('/api/persons')).ok()).toBeTruthy()
      expect(await readdir(path.join(dir, 'uploads'))).toEqual([])
      expect(db.prepare('SELECT count(*) AS n FROM persons').get()?.n).toBe(0)
      db.exec('DROP TRIGGER approval_failure')
      const results = await Promise.all([api.post(url, { data: {} }), api.post(url, { data: {} })])
      expect(results.map((r) => r.status()).sort()).toEqual([200, 409])
      expect(await (await api.get('/api/persons')).json()).toHaveLength(1)
      expect(await readdir(path.join(dir, 'uploads'))).toHaveLength(1)
    } finally {
      db.close()
    }
  })
})

test('public, admin and external reads leave damaged legacy links and current ranks intact', async () => {
  await isolated({}, async (api, dir) => {
    await ensureAdmin(api)
    const person = await createPerson(api, 'legacy')
    const ids: string[] = []
    for (const name of ['older', 'middle', 'newer'])
      ids.push(await createApprovedQuote(api, person, name))
    const order = [ids[1], ids[0], ids[2]]
    expect((await api.post('/api/admin/quotes/reorder', { data: { ids: order } })).status()).toBe(
      200,
    )
    const key = await api.post('/api/admin/api-keys', { data: { name: 'legacy-read' } })
    expect(key.status()).toBe(201)
    const headers = { Authorization: 'Bearer ' + (await key.json()).key }
    const db = new DatabaseSync(path.join(dir, 'private.db'))
    try {
      db.prepare('UPDATE quotes SET place_before_id=?, place_after_id=? WHERE id=?').run(
        ids[1],
        ids[1],
        ids[0],
      )
      db.prepare('UPDATE quotes SET place_before_id=? WHERE id=?').run(ids[0], ids[1])
      const snapshot = () =>
        db
          .prepare(
            'SELECT id,place_after_id,place_before_id,display_rank,status FROM quotes ORDER BY display_rank',
          )
          .all()
      const before = snapshot()
      expect(before.map((q) => q.id)).toEqual(order)
      for (const url of ['/api/quotes', '/api/admin/quotes?status=approved', '/api/v1/quotes']) {
        const response = await api.get(url, url.includes('/v1/') ? { headers } : {})
        expect(response.status()).toBe(200)
        expect((await response.json()).items.map((q: { id: string }) => q.id)).toEqual(order)
      }
      const random = await api.get('/api/v1/quotes/random', { headers })
      expect(random.status()).toBe(200)
      expect(order).toContain((await random.json()).id)
      expect(snapshot()).toEqual(before)
    } finally {
      db.close()
    }
  })
})
