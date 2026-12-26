import { test, expect } from '@playwright/test'
import type { RowDataPacket } from 'mysql2/promise'
import { testConnection, testingMySQL } from '../helpers/mysql'
import { createPerson, createApprovedQuote } from '../helpers/api'
import { unique, WEB } from '../helpers/env'

if (testingMySQL) {
  test('MySQL row lock timeouts roll back both quote mutations and API credits', async ({
    request,
  }) => {
    const person_id = await createPerson(request, unique('mysql-lock'))
    const id = await createApprovedQuote(request, person_id, 'original')
    const create = await request.post('/api/admin/api-keys', {
      data: { name: unique('mysql-quota'), total_quota: 1 },
    })
    expect(create.status()).toBe(201)
    const key = await create.json()
    const headers = { Authorization: 'Bearer ' + key.key }
    const db = await testConnection()
    try {
      await db.beginTransaction()
      try {
        await db.query('SELECT id FROM quotes WHERE id=? FOR UPDATE', [id])
        await db.query('SELECT id FROM api_keys WHERE id=? FOR UPDATE', [key.id])
        const [edit, get] = await Promise.all([
          request.put('/api/admin/quotes/' + id, { data: { person_id, content: 'timed-out' } }),
          request.get('/api/v1/quotes', { headers }),
        ])
        expect(edit.status()).toBe(408)
        expect(edit.headers()['access-control-allow-origin']).toBe(WEB)
        expect(get.status()).toBe(408)
        expect((await get.json()).code).toBe('timeout')
      } finally {
        await db.rollback()
      }
      // Locking reads wait for the queued database statements and their rollbacks.
      const [quotes] = await db.query<RowDataPacket[]>(
        'SELECT content FROM quotes WHERE id=? FOR UPDATE',
        [id],
      )
      const [keys] = await db.query<RowDataPacket[]>(
        'SELECT used_count FROM api_keys WHERE id=? FOR UPDATE',
        [key.id],
      )
      expect(quotes[0].content).toBe('original')
      expect(Number(keys[0].used_count)).toBe(0)
      const success = await request.get('/api/v1/quotes', { headers })
      expect(success.status()).toBe(200)
      expect(success.headers()['x-quota-remaining']).toBe('0')
      const after = await request.get('/api/quotes?person_id=' + person_id)
      expect((await after.json()).items[0].content).toBe('original')
    } finally {
      await db.end()
    }
  })
}
