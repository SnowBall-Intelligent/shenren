import { expect, test, type APIRequestContext } from '@playwright/test'
import { createApprovedQuote, createPerson } from '../helpers/api'
import { unique } from '../helpers/env'

async function feed(request: APIRequestContext, person: number, size = 20) {
  const res = await request.get(`/api/quotes?person_id=${person}&page_size=${size}`)
  expect(res.status()).toBe(200)
  return (await res.json()).items as { id: string; content: string; published_at: string }[]
}
async function submit(request: APIRequestContext, person_id: number, extras = {}) {
  const res = await request.post('/api/submissions', {
    data: { person_id, content: unique('pending'), ...extras },
  })
  expect(res.status(), await res.text()).toBe(201)
  return (await res.json()).id as string
}

test('failed writes leave neither a public record nor a partially edited quote', async ({
  request,
}) => {
  const p = await createPerson(request, unique('atomic'))
  const id = await createApprovedQuote(request, p, 'original')
  const before = await feed(request, p)
  for (const data of [
    { place_before_id: id, place_after_id: id },
    { place_before_id: '00000000-0000-0000-0000-000000000099' },
    { pinned: true, place_after_id: id },
  ]) {
    const res = await request.post('/api/admin/quotes', {
      data: { person_id: p, content: 'invalid', ...data },
    })
    expect(res.status()).toBe(400)
    expect(await feed(request, p, 21)).toEqual(before)
  }
  const update = await request.put('/api/admin/quotes/' + id, {
    data: { person_id: p, content: 'edited', place_after_id: id },
  })
  expect(update.status()).toBe(400)
  expect(await feed(request, p, 21)).toEqual(before)
  const pending = await submit(request, p, { place_after_id: id })
  expect((await request.delete('/api/admin/quotes/' + id)).ok()).toBeTruthy()
  const approve = () => request.post('/api/admin/quotes/' + pending + '/approve-json', { data: {} })
  expect((await approve()).status()).toBe(400)
  expect(await feed(request, p)).toEqual([])
  const fixed = await request.post('/api/admin/quotes/' + pending + '/approve-json', {
    data: { clear_position: true },
  })
  expect(fixed.status()).toBe(200)
  expect((await feed(request, p)).map((item) => item.id)).toEqual([pending])
})

test('both approval forms splice pending intent without losing neighbouring manual positions', async ({
  request,
}) => {
  const p = await createPerson(request, unique('splice'))
  const a = await createApprovedQuote(request, p, 'A')
  const b = await createApprovedQuote(request, p, 'B')
  const c = await createApprovedQuote(request, p, 'C')
  expect(
    (await request.post('/api/admin/quotes/reorder', { data: { ids: [a, b, c] } })).status(),
  ).toBe(200)
  const x = await submit(request, p, { place_after_id: b })
  const y = await submit(request, p, { place_before_id: b })
  expect(
    (await request.post('/api/admin/quotes/' + x + '/approve-json', { data: {} })).status(),
  ).toBe(200)
  expect(
    (
      await request.post('/api/admin/quotes/' + y + '/approve', {
        multipart: { person_id: String(p) },
      })
    ).status(),
  ).toBe(200)
  for (const size of [20, 21, 50])
    expect((await feed(request, p, size)).map((q) => q.id)).toEqual([a, y, b, x, c])
  const pin = await request.put('/api/admin/quotes/' + b, {
    data: { person_id: p, content: 'B', pinned: true },
  })
  expect(pin.status()).toBe(200)
  const cross = await request.post('/api/admin/quotes/reorder', { data: { ids: [a, b] } })
  expect(cross.status()).toBe(400)
  expect((await feed(request, p)).map((q) => q.id)).toEqual([b, a, y, x, c])
})

test('one and only one concurrent decision wins, rejected items can return to pending', async ({
  request,
}) => {
  const p = await createPerson(request, unique('decision'))
  for (const actions of [
    ['approve-json', 'reject'],
    ['approve-json', 'approve-json'],
  ]) {
    const id = await submit(request, p)
    const responses = await Promise.all(
      actions.map((action) => request.post('/api/admin/quotes/' + id + '/' + action, { data: {} })),
    )
    expect(responses.map((r) => r.status()).sort()).toEqual([200, 409])
    const result = await responses.find((r) => r.ok())!.json()
    expect((await feed(request, p)).some((q) => q.id === id)).toBe(result.status === 'approved')
  }
  const id = await submit(request, p)
  const url = '/api/admin/quotes/' + id
  expect((await request.post(url + '/reject')).ok()).toBeTruthy()
  expect((await request.post(url + '/resubmit')).status()).toBe(200)
  expect((await request.post(url + '/resubmit')).status()).toBe(409)
  expect((await request.post(url + '/approve-json', { data: {} })).status()).toBe(200)
})

test('future items become public only when due, including approval time overrides', async ({
  request,
}) => {
  const p = await createPerson(request, unique('scheduled'))
  const future = '2099-08-23T01:02:00.321Z'
  const text = unique('future')
  const create = await request.post('/api/admin/quotes', {
    data: { person_id: p, content: text, published_at: future },
  })
  expect(create.status()).toBe(201)
  const saved = await create.json()
  expect(saved.published_at).toBe(future)
  const pending = await submit(request, p, { published_at: future })
  expect(
    (await request.post('/api/admin/quotes/' + pending + '/approve-json', { data: {} })).status(),
  ).toBe(200)
  expect(await feed(request, p)).toEqual([])
  expect(
    (await (await request.get('/api/quotes?recent=true&q=' + encodeURIComponent(text))).json())
      .total,
  ).toBe(0)
  const scheduled = (
    await (await request.get('/api/admin/quotes?status=scheduled&page_size=200')).json()
  ).items
  expect(scheduled.map((q: { id: string }) => q.id)).toEqual(
    expect.arrayContaining([pending, saved.id]),
  )
  const premature = await request.post('/api/submissions', {
    data: { person_id: p, content: 'hidden', place_after_id: saved.id },
  })
  expect(premature.status()).toBe(400)
  const early = await submit(request, p, { published_at: future })
  expect(
    (
      await request.post('/api/admin/quotes/' + early + '/approve-json', {
        data: { published_at: '1969-07-20T00:00:00Z' },
      })
    ).status(),
  ).toBe(200)
  expect((await feed(request, p)).map((x) => x.id)).toEqual([early])
  const later = await request.post('/api/admin/quotes', {
    data: { person_id: p, content: 'due', published_at: new Date(Date.now() + 1800).toISOString() },
  })
  expect(later.status()).toBe(201)
  expect(await feed(request, p)).toHaveLength(1)
  await expect.poll(async () => (await feed(request, p)).map((x) => x.content)).toContain('due')
})

test('person references block deletion until all statuses are transferred', async ({ request }) => {
  const a = await createPerson(request, unique('from'))
  const b = await createPerson(request, unique('to'))
  const id = await createApprovedQuote(request, a, 'live')
  const waiting = await submit(request, a)
  const url = '/api/admin/persons/' + a
  const blocked = await request.delete(url)
  expect(blocked.status()).toBe(409)
  expect((await blocked.json()).message).toContain('2')
  expect((await request.post(url + '/transfer', { data: { target_id: a } })).status()).toBe(400)
  expect((await feed(request, a))[0].id).toBe(id)
  const moved = await request.post(url + '/transfer', { data: { target_id: b } })
  expect((await moved.json()).transferred).toBe(2)
  expect((await request.delete(url)).status()).toBe(204)
  expect(
    (await request.post('/api/admin/quotes/' + waiting + '/approve-json', { data: {} })).status(),
  ).toBe(200)
  expect(await feed(request, b)).toHaveLength(2)
})

test('Markdown round trip, literal wildcard search, UTC order, pagination and revision conflicts', async ({
  request,
}) => {
  const p = await createPerson(request, unique('text'))
  const value = '1 < 2 && 3 > 2 Vec<T> \x60Vec<T>\x60 <https://example.org> %_'
  const create = (content: string, published_at: string) =>
    request.post('/api/admin/quotes', { data: { person_id: p, content, published_at } })
  const a = await create(value, '2026-01-01T11:00:00+08:00')
  expect((await a.json()).content).toBe(value)
  const rev = (await (await request.get('/api/admin/quotes?status=approved')).json()).revision
  const b = await create('<b>clean</b>', '2026-01-01T06:00:00Z')
  expect((await b.json()).content).toBe('clean')
  const records = await feed(request, p)
  expect(records.map((r) => r.content)).toEqual(['clean', value])
  const recent = await request.get('/api/quotes?recent=true&person_id=' + p)
  expect((await recent.json()).items).toEqual(records)
  const exact = await request.get('/api/quotes?person_id=' + p + '&q=%25_')
  expect((await exact.json()).total).toBe(1)
  expect(
    (
      await request.post('/api/admin/quotes/reorder', {
        data: { ids: records.map((x) => x.id), revision: rev },
      })
    ).status(),
  ).toBe(409)
  for (const query of ['page=bad', 'page=18446744073709551615', 'page_size=0']) {
    const res = await request.get('/api/quotes?' + query)
    expect(res.status()).toBe(400)
    expect((await res.json()).message).toBeTruthy()
  }
})

test('remote avatar stays remote on rename, corrupt image is rejected, reset is explicit', async ({
  request,
}) => {
  const created = await request.post('/api/admin/persons', {
    multipart: { name: 'Remote', avatar_url: 'HTTPS://example.com/letter-test.svg' },
  })
  const user = await created.json()
  expect(user.avatar_url).toBe('https://example.com/letter-test.svg')
  const url = '/api/admin/persons/' + user.id
  const rename = await request.put(url, { multipart: { name: 'Alpha' } })
  expect((await rename.json()).avatar_url).toBe(user.avatar_url)
  const corrupt = await request.put(url, {
    multipart: {
      name: 'Alpha',
      avatar: {
        name: 'x.png',
        mimeType: 'image/png',
        buffer: Buffer.from('89504e470d0a1a0a', 'hex'),
      },
    },
  })
  expect(corrupt.status()).toBe(400)
  const reset = await request.put(url, { multipart: { name: 'Alpha', reset_avatar: 'true' } })
  const avatar = (await reset.json()).avatar_url
  expect(avatar).toMatch(/^\/uploads\/letter-/)
  expect((await request.get(avatar)).status()).toBe(200)
})

test('editing text preserves manual ordering and subsecond timestamps, moving changes exactly one pair', async ({
  request,
}) => {
  const p = await createPerson(request, unique('manual'))
  const a = await createApprovedQuote(request, p, 'first')
  const b = await createApprovedQuote(request, p, 'second')
  const at = '1969-10-02T03:04:05.123456Z'
  const res = await request.post('/api/admin/quotes', {
    data: { person_id: p, content: 'old', published_at: at, place_before_id: b },
  })
  expect(res.status()).toBe(201)
  const id = (await res.json()).id
  const order = async () => (await feed(request, p)).map((row) => row.id)
  expect(await order()).toEqual([id, b, a])
  const before = (await (await request.get('/api/quotes?page_size=1&person_id=' + p)).json())
    .version
  const edit = await request.put('/api/admin/quotes/' + id, {
    data: { person_id: p, content: 'edited', pinned: false },
  })
  expect(edit.status()).toBe(200)
  expect((await edit.json()).published_at).toBe(at)
  expect(await order()).toEqual([id, b, a])
  const page = await (await request.get('/api/quotes?page=2&page_size=1&person_id=' + p)).json()
  expect(page.version).not.toBe(before)
  expect(page.items[0].id).toBe(b)
  const move = await request.post('/api/admin/quotes/' + id + '/move', {
    data: { direction: 'down' },
  })
  expect(move.status()).toBe(200)
  expect(await order()).toEqual([b, id, a])
  expect(
    (
      await request.put('/api/admin/quotes/' + id, {
        data: { person_id: p, content: 'invalid', published_at: '0999-12-31T23:59:59Z' },
      })
    ).status(),
  ).toBe(400)
  expect(await order()).toEqual([b, id, a])
})

test('pending anchor can be changed on edit or at approval, queues do not mix', async ({
  request,
}) => {
  const p = await createPerson(request, unique('review'))
  const a = await createApprovedQuote(request, p, 'one')
  const b = await createApprovedQuote(request, p, 'two')
  const content = unique('pending')
  const target = await submit(request, p, { content, place_after_id: a })
  const url = '/api/admin/quotes/' + target
  const lookup = async (status: string) =>
    (
      await (
        await request.get(
          '/api/admin/quotes?status=' + status + '&q=' + encodeURIComponent(content),
        )
      ).json()
    ).items
  expect(await lookup('pending')).toMatchObject([{ place_after_id: a, position_preview: 'one' }])
  expect(
    (await request.put(url, { data: { person_id: p, content, place_before_id: b } })).status(),
  ).toBe(200)
  expect(await lookup('pending')).toMatchObject([{ place_before_id: b, position_preview: 'two' }])
  expect((await request.post(url + '/reject')).status()).toBe(200)
  expect(await lookup('pending')).toEqual([])
  expect(await lookup('rejected')).toHaveLength(1)
  expect((await request.post(url + '/resubmit')).status()).toBe(200)
  expect(await lookup('rejected')).toEqual([])
  expect(
    (
      await request.post(url + '/approve-json', {
        data: { clear_position: true, place_after_id: b },
      })
    ).status(),
  ).toBe(400)
  const approved = await request.post(url + '/approve', {
    multipart: { place_after_id: b, published_at: '2000-01-01T00:00:01Z' },
  })
  expect(approved.status(), await approved.text()).toBe(200)
  expect((await feed(request, p)).map((row) => row.id)).toEqual([b, target, a])
  expect((await lookup('approved'))[0].published_at).toBe('2000-01-01T00:00:01Z')
})

test('duplicate names use stable ids across pages and admin counts include all statuses', async ({
  request,
}) => {
  const name = unique('Duplicate')
  const first = await createPerson(request, name)
  const second = await createPerson(request, name)
  for (const [page, id] of [
    [1, first],
    [2, second],
  ]) {
    const res = await request.get(
      '/api/persons?q=' + encodeURIComponent(name) + '&limit=1&page=' + page,
    )
    expect((await res.json())[0].id).toBe(id)
  }
  expect((await request.get('/api/persons?page=0')).status()).toBe(400)
  await createApprovedQuote(request, second, 'A')
  await submit(request, second)
  const list = await request.get('/api/admin/persons?page=1&page_size=20')
  expect(list.status(), await list.text()).toBe(200)
  const persons = (await list.json()).items
  expect(persons.find((row: { id: number }) => row.id === first)?.quote_count).toBe(0)
  expect(persons.find((row: { id: number }) => row.id === second)?.quote_count).toBe(2)
  const invalid = await request.post('/api/admin/persons', {
    multipart: { name: 'user', avatar_url: 'HTTPS://q2.qlogo.cn/headimg_dl?dst_uin=12345' },
  })
  expect(invalid.status()).toBe(400)
})

test('valid image upload is served while invalid formats and oversized files are rejected', async ({
  request,
}) => {
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
  const post = (buffer: Buffer) =>
    request.post('/api/admin/persons', {
      multipart: {
        name: unique('avatar'),
        avatar: { name: 'pixel.png', mimeType: 'image/png', buffer },
      },
    })
  const created = await post(bytes)
  expect(created.status(), await created.text()).toBe(201)
  const { avatar_url, id } = await created.json()
  expect((await (await request.get(avatar_url)).body()).equals(bytes)).toBeTruthy()
  const tooLarge = await post(Buffer.alloc(5 * 1024 * 1024 + 1))
  expect([400, 413]).toContain(tooLarge.status())
  expect((await tooLarge.json()).message).toBeTruthy()
  expect((await request.delete('/api/admin/persons/' + id)).status()).toBe(204)
  expect((await request.get(avatar_url)).status()).toBe(404)
})

test('frequent inserts into the same gap preserve all ids through rank re-spacing', async ({
  request,
}) => {
  const p = await createPerson(request, unique('gap'))
  const a = await createApprovedQuote(request, p, 'anchor')
  const b = await createApprovedQuote(request, p, 'tail')
  const expected = [b, a]
  for (let i = 0; i < 36; i++) {
    const r = await request.post('/api/admin/quotes', {
      data: { person_id: p, content: String(i), place_before_id: a },
    })
    expect(r.status()).toBe(201)
    expected.splice(expected.length - 1, 0, (await r.json()).id)
  }
  expect((await feed(request, p, 100)).map((x) => x.id)).toEqual(expected)
})

test('private submissions do not invalidate public pagination and due items invalidate old ETags', async ({
  request,
}) => {
  const p = await createPerson(request, unique('etag'))
  const path = '/api/quotes?person_id=' + p
  const at = new Date(Date.now() + 2200).toISOString()
  expect(
    (
      await request.post('/api/admin/quotes', {
        data: { person_id: p, content: 'planned', published_at: at },
      })
    ).status(),
  ).toBe(201)
  const first = await request.get(path)
  const etag = first.headers().etag
  expect(etag).toBeTruthy()
  expect((await first.json()).items).toEqual([])
  const conditional = () => request.get(path, { headers: { 'If-None-Match': etag } })
  const id = await submit(request, p)
  expect((await conditional()).status()).toBe(304)
  expect((await request.post('/api/admin/quotes/' + id + '/reject')).status()).toBe(200)
  expect((await conditional()).status()).toBe(304)
  await expect.poll(async () => (await conditional()).status()).toBe(200)
  expect((await (await conditional()).json()).items).toHaveLength(1)
})

test('API extraction and validation errors use a consistent JSON envelope', async ({ request }) => {
  const cases = [
    [await request.get('/api/quotes?page=oops'), 400, 'invalid_query'],
    [await request.get('/api/quotes?page=0'), 400, 'invalid_request'],
    [await request.post('/api/quotes', { data: {} }), 405, 'method_not_allowed'],
    [
      await request.post('/api/admin/quotes', { data: { person_id: 'invalid', content: 'no' } }),
      422,
      'invalid_body',
    ],
    [
      await request.post('/api/admin/quotes', {
        data: Buffer.from('not-json'),
        headers: { 'Content-Type': 'application/json' },
      }),
      400,
      'invalid_request',
    ],
    [await request.delete('/api/admin/persons/invalid'), 400, 'invalid_request'],
    [await request.post('/api/admin/persons', { data: { name: 'json' } }), 400, 'invalid_request'],
    [await request.get('/api/unknown'), 404, 'not_found'],
  ] as const
  for (const [res, status, code] of cases) {
    expect(res.status(), res.url()).toBe(status)
    expect(res.headers()['content-type']).toContain('application/json')
    expect(await res.json()).toMatchObject({
      code,
      message: expect.any(String),
      error: expect.any(String),
    })
  }
})

test('reviewers must refresh stale drafts before approving or reordering', async ({ request }) => {
  const p = await createPerson(request, unique('review-version'))
  const other = await createPerson(request, unique('review-target'))
  const id = await submit(request, p)
  const url = '/api/admin/quotes/' + id
  const revision = async () =>
    (await (await request.get('/api/admin/quotes?status=pending')).json()).revision as number
  const old = await revision()
  expect(Number.isInteger(old)).toBeTruthy()
  const edit = await request.put(url, {
    data: { person_id: other, content: 'review the latest change', revision: old },
  })
  expect(edit.status()).toBe(200)
  const fresh = await revision()
  expect(fresh).toBeGreaterThan(old)
  expect(
    (await request.post(url + '/approve-json', { data: { person_id: p, revision: old } })).status(),
  ).toBe(409)
  expect(
    (
      await request.post(url + '/approve', {
        multipart: { person_id: String(p), revision: String(old) },
      })
    ).status(),
  ).toBe(409)
  expect(
    (await request.post(url + '/approve', { multipart: { revision: 'broken' } })).status(),
  ).toBe(400)
  expect(
    (
      await request.post(url + '/approve-json', {
        data: { person_id: p, create_person_name: 'contradictory' },
      })
    ).status(),
  ).toBe(400)
  expect(await revision()).toBe(fresh)
  expect(await feed(request, p)).toEqual([])
  expect(await feed(request, other)).toEqual([])
  const success = await request.post(url + '/approve', {
    multipart: { person_id: String(other), revision: String(fresh) },
  })
  expect(success.status()).toBe(200)
  expect(await feed(request, other)).toMatchObject([{ id, content: 'review the latest change' }])
  const second = await createApprovedQuote(request, other, 'new quote')
  const current = await revision()
  const reorder = await request.post('/api/admin/quotes/reorder', {
    data: { ids: [id, second], revision: current },
  })
  expect(reorder.status()).toBe(200)
  expect((await reorder.json()).revision).toBe(current + 1)
  expect(await revision()).toBe(current + 1)
  expect(
    (
      await request.post('/api/admin/quotes/reorder', {
        data: { ids: [second, id], revision: current },
      })
    ).status(),
  ).toBe(409)
  expect((await feed(request, other)).map((q) => q.id)).toEqual([id, second])
})
