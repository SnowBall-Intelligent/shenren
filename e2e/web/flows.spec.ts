import { expect, test, type Page, type APIRequestContext } from '@playwright/test'
import { createPerson, createApprovedQuote, ensureAdmin } from '../helpers/api'
import { API, WEB, unique } from '../helpers/env'

test.use({ baseURL: WEB })

async function admin(page: Page, api: APIRequestContext) {
  await ensureAdmin(api)
  await page.context().addCookies((await api.storageState()).cookies)
}

async function select(page: Page, label: string, text: string, option: string) {
  const picker = page.getByRole('combobox', { name: label, exact: true })
  await picker.fill(text)
  await expect(picker).toHaveValue(text)
  await page.getByRole('option', { name: option }).click()
}

test.describe('admin workflows', () => {
  test('review, reject, resubmit, schedule and explicitly publish', async ({
    page,
    playwright,
  }) => {
    const api = await playwright.request.newContext({
      baseURL: API,
      extraHTTPHeaders: { Origin: WEB },
    })
    try {
      await admin(page, api)
      const p = await createPerson(api, unique('schedule'))
      const heading = unique('reference')
      const target = await createApprovedQuote(api, p, heading)
      const content = unique('queue')
      const submit = await api.post('/api/submissions', {
        data: {
          person_id: p,
          content,
          place_before_id: target,
          published_at: '2099-05-02T01:02:03.456Z',
        },
      })
      expect(submit.status()).toBe(201)
      const id = (await submit.json()).id
      const card = page.locator('[data-quote-id="' + id + '"]')
      await page.goto('/admin/quotes/review')
      await expect(card).toContainText(heading)
      await card.getByRole('button', { name: '驳回' }).click()
      await expect(card).toHaveCount(0)
      await page.getByRole('tab', { name: '已驳回' }).click()
      await card.getByRole('button', { name: '重新送审' }).click()
      await expect(card).toHaveCount(0)
      await page.getByRole('tab', { name: '待审核' }).click()
      await card.getByRole('button', { name: '审核通过' }).click()
      const dialog = page.getByRole('dialog')
      const publicationTime = dialog.getByLabel('发布时间', { exact: true })
      await expect(publicationTime).toHaveValue(/^2099-/)
      await expect(
        dialog.getByRole('checkbox', { name: '清除投稿位置，改按发布时间排序' }),
      ).not.toBeChecked()
      await dialog.getByRole('button', { name: '确认通过' }).click()
      await expect(dialog).toBeHidden()
      expect((await (await api.get('/api/quotes?q=' + content)).json()).total).toBe(0)
      await page.goto('/admin/quotes/list')
      await page.getByRole('tab', { name: '定时发布' }).click()
      await page.getByLabel('搜索神人或内容').fill(content)
      await page.getByRole('button', { name: '搜索', exact: true }).click()
      await card.getByRole('button', { name: '修改' }).click()
      await publicationTime.fill('2000-01-01T12:00')
      await dialog.getByRole('button', { name: '保存' }).click()
      await expect(dialog).toBeHidden()
      await expect(card).toHaveCount(0)
      expect((await (await api.get('/api/quotes?q=' + content)).json()).total).toBe(1)
    } finally {
      await api.dispose()
    }
  })

  test('editing without changing time preserves microseconds and selected position', async ({
    page,
    playwright,
  }) => {
    const api = await playwright.request.newContext({
      baseURL: API,
      extraHTTPHeaders: { Origin: WEB },
    })
    try {
      await admin(page, api)
      const p = await createPerson(api, unique('time'))
      const a = await createApprovedQuote(api, p, 'first')
      const at = '1999-10-20T01:02:03.123456Z'
      const content = unique('time')
      const created = await api.post('/api/admin/quotes', {
        data: { person_id: p, content, published_at: at, place_before_id: a },
      })
      expect(created.status()).toBe(201)
      const id = (await created.json()).id
      await page.goto('/admin/quotes/list')
      await page
        .locator('[data-quote-id="' + id + '"]')
        .getByRole('button', { name: '修改' })
        .click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('textbox', { name: '语录内容' }).fill(content + ' changed')
      await dialog.getByRole('button', { name: '保存' }).click()
      await expect(dialog).toBeHidden()
      const list = await (await api.get('/api/quotes?person_id=' + p)).json()
      expect(list.items).toMatchObject([
        { id, content: content + ' changed', published_at: at },
        { id: a },
      ])
    } finally {
      await api.dispose()
    }
  })

  test('deletion is blocked until references transfer to a different id', async ({
    page,
    playwright,
  }) => {
    const api = await playwright.request.newContext({
      baseURL: API,
      extraHTTPHeaders: { Origin: WEB },
    })
    try {
      await admin(page, api)
      const name = unique('同名')
      const first = await createPerson(api, name)
      const second = await createPerson(api, name)
      const id = await createApprovedQuote(api, first, 'transfer')
      await page.goto('/admin/persons')
      const row = page.getByRole('article', { name: name + ' #' + first, exact: true })
      await row.getByRole('button', { name: '删除' }).click()
      const dialog = page.getByRole('dialog')
      await expect(dialog).toContainText('仍关联 1 条语录')
      await expect(dialog.getByRole('button', { name: '确认转移' })).toBeDisabled()
      await select(page, '转移到', name, name + ' #' + second)
      await dialog.getByRole('button', { name: '确认转移' }).click()
      await expect(dialog).toBeHidden()
      await expect(row).toContainText('关联 0 条语录')
      page.once('dialog', (d) => void d.accept())
      await row.getByRole('button', { name: '删除' }).click()
      await expect(row).toHaveCount(0)
      expect((await (await api.get('/api/quotes?person_id=' + second)).json()).items[0].id).toBe(id)
    } finally {
      await api.dispose()
    }
  })

  test('inserted attribution stays with its selected id and content after switching people', async ({
    page,
    playwright,
  }) => {
    const api = await playwright.request.newContext({
      baseURL: API,
      extraHTTPHeaders: { Origin: WEB },
    })
    try {
      await admin(page, api)
      const name = unique('same')
      const a = await createPerson(api, name),
        b = await createPerson(api, name)
      const first = unique('first'),
        second = unique('second')
      await createApprovedQuote(api, a, first)
      await createApprovedQuote(api, b, second)
      await page.goto('/admin/quotes/list')
      await page.getByRole('button', { name: '添加语录' }).click()
      const editor = page.getByRole('textbox', { name: '语录内容' })
      await editor.fill('保留草稿')
      await page.getByRole('button', { name: '插入引用' }).click()
      await select(page, '引用哪位神人', name, name + ' #' + a)
      await select(page, '选择要引用的语录', first, first)
      const insert = page.getByRole('button', { name: '插入', exact: true })
      await expect(insert).toBeEnabled()
      await select(page, '引用哪位神人', name, name + ' #' + b)
      await expect(insert).toBeDisabled()
      await select(page, '选择要引用的语录', second, second)
      await insert.click()
      await expect(editor).toHaveValue(new RegExp('#' + b + '[^\\n]*' + second))
      await expect(editor).not.toHaveValue(new RegExp(first))
      await expect(editor).toHaveValue(/保留草稿/)
    } finally {
      await api.dispose()
    }
  })
})

test('dragging across the pin boundary is rejected; moving inside one group persists', async ({
  page,
  playwright,
}) => {
  const api = await playwright.request.newContext({
    baseURL: API,
    extraHTTPHeaders: { Origin: WEB },
  })
  try {
    await admin(page, api)
    await page.setViewportSize({ width: 1280, height: 1600 })
    const p = await createPerson(api, unique('drag'))
    const a = await createApprovedQuote(api, p, 'second regular')
    const b = await createApprovedQuote(api, p, 'first regular')
    const pinned = await api.post('/api/admin/quotes', {
      data: { person_id: p, pinned: true, content: 'pinned' },
    })
    expect(pinned.status()).toBe(201)
    const z = (await pinned.json()).id as string
    await page.goto('/admin/quotes/list')
    const row = (id: string) => page.locator('[data-quote-id="' + id + '"]')
    const orderPath = '/api/admin/quotes/reorder'
    const writes: string[][] = []
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === orderPath)
        writes.push(req.postDataJSON().ids)
    })
    const drag = async (from: string, to: string) => {
      const handle = row(from).getByRole('button', { name: '拖拽排序' })
      const target = row(to).getByRole('button', { name: '拖拽排序' })
      // Both cards must have settled before measuring the next drop.
      await handle.click({ trial: true })
      await target.click({ trial: true })
      const start = await handle.boundingBox()
      const finish = await target.boundingBox()
      if (!start || !finish) throw Error('Missing drag target')
      await page.mouse.move(start.x + 10, start.y + 10)
      await page.mouse.down()
      await page.mouse.move(start.x + 10, start.y + 20, { steps: 3 })
      await page.mouse.move(finish.x + 10, finish.y + 10, { steps: 12 })
      await page.mouse.up()
    }
    const ids = async () =>
      (await (await api.get('/api/quotes?person_id=' + p)).json()).items.map(
        (item: { id: string }) => item.id,
      )
    expect(await ids()).toEqual([z, b, a])
    await drag(b, z)
    await expect(page.getByText(/只能在同一分组内拖拽/)).toBeVisible()
    expect(await ids()).toEqual([z, b, a])
    expect(writes).toEqual([])
    const [saved] = await Promise.all([
      page.waitForResponse(
        (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === orderPath,
        { timeout: 15_000 },
      ),
      drag(a, b),
    ])
    expect(saved.status()).toBe(200)
    expect(writes).toHaveLength(1)
    expect(writes[0].filter((id) => [z, a, b].includes(id))).toEqual([a, b])
    await expect.poll(ids).toEqual([z, a, b])
    await page.reload()
    await expect(row(a)).toBeVisible()
    expect(await row(a).evaluate((el) => el.getBoundingClientRect().top)).toBeLessThan(
      await row(b).evaluate((el) => el.getBoundingClientRect().top),
    )
  } finally {
    await api.dispose()
  }
})

test('moderating the last record on page two returns to the last valid page', async ({
  page,
  playwright,
}) => {
  const api = await playwright.request.newContext({
    baseURL: API,
    extraHTTPHeaders: { Origin: WEB },
  })
  try {
    await admin(page, api)
    const token = unique('last-page')
    const p = await createPerson(api, token)
    for (let i = 0; i < 21; i++) {
      const submitted = await api.post('/api/submissions', {
        data: { person_id: p, content: token + ' ' + i },
      })
      expect(submitted.status()).toBe(201)
    }
    await page.goto('/admin/quotes/review')
    await page.getByLabel('搜索神人或内容').fill(token)
    await page.getByRole('button', { name: '搜索', exact: true }).click()
    await expect(page.getByText('1–20 / 21', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '下一页' }).click()
    await expect(page.getByRole('article')).toHaveCount(1)
    await page.getByRole('button', { name: '驳回', exact: true }).click()
    await expect(page.getByRole('article')).toHaveCount(20)
    await expect(page.getByText('1–20 / 20', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '下一页' })).toBeDisabled()
  } finally {
    await api.dispose()
  }
})

test('the timeline locates the start of oversized cards and keeps the selected marker active', async ({
  page,
  playwright,
}) => {
  const api = await playwright.request.newContext({
    baseURL: API,
    extraHTTPHeaders: { Origin: WEB },
  })
  const fixture: string[] = []
  try {
    await ensureAdmin(api)
    const p = await createPerson(api, unique('long-card'))
    const create = async (content: string) => {
      const response = await api.post('/api/admin/quotes', {
        data: { person_id: p, pinned: true, content },
      })
      expect(response.status()).toBe(201)
      const id = (await response.json()).id
      fixture.push(id)
      return id
    }
    const target = await create(Array.from({ length: 70 }, (_, n) => 'line ' + n).join('\n'))
    for (let i = 0; i < 5; i++) await create(unique('short'))
    await page.goto('/')
    const card = page.locator('[data-quote-id="' + target + '"]')
    await expect(card).toBeAttached()
    const seq = (await card.getAttribute('data-testid'))!.replace('quote-item-', '')
    const marker = page.getByTestId('timeline-marker-' + seq)
    await marker.click()
    await expect
      .poll(() => card.evaluate((el) => Math.abs(el.getBoundingClientRect().top - 80)))
      .toBeLessThan(4)
    await expect(marker).toHaveAttribute('aria-current', 'step')
    await expect(card.getByText(/line 0/)).toBeVisible()
  } finally {
    for (const id of fixture) await api.delete('/api/admin/quotes/' + id)
    await api.dispose()
  }
})

test('a password change signs the editor and another active device out', async ({
  page,
  playwright,
}) => {
  const options = { baseURL: API, extraHTTPHeaders: { Origin: WEB } }
  const owner = await playwright.request.newContext(options)
  const device = await playwright.request.newContext(options)
  const username = unique('password')
  const password = 'before-password-1'
  const replacement = 'after-password-2'
  let id: number | undefined
  try {
    await ensureAdmin(owner)
    const created = await owner.post('/api/admin/admins', {
      data: { username, password, role: 'admin' },
    })
    expect(created.status()).toBe(201)
    id = (await created.json()).id
    expect((await device.post('/api/admin/login', { data: { username, password } })).status()).toBe(
      200,
    )

    await page.goto('/admin/login')
    await page.getByLabel('用户名').fill(username)
    await page.getByLabel('密码').fill(password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page).toHaveURL(/\/admin\/quotes\/review/)
    await page.goto('/admin/account')
    await page.getByLabel('当前密码').fill(password)
    await page.getByLabel('新密码（可选）').fill(replacement)
    await page.getByLabel('确认新密码').fill('mismatched')
    const save = page.getByRole('button', { name: '保存账号' })
    await expect(save).toBeDisabled()
    expect((await device.get('/api/admin/me')).status()).toBe(200)
    await page.getByLabel('确认新密码').fill(replacement)
    await save.click()
    await expect(page).toHaveURL(/\/admin\/login/)
    await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible()
    expect((await device.get('/api/admin/me')).status()).toBe(401)
    await page.getByLabel('用户名').fill(username)
    await page.getByLabel('密码').fill(replacement)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page).toHaveURL(/\/admin\/quotes\/review/)
  } finally {
    if (id != null) await owner.delete('/api/admin/admins/' + id)
    await device.dispose()
    await owner.dispose()
  }
})

test('remote search can reach the 101st person and the 51st quote without clearing the draft', async ({
  page,
  playwright,
}) => {
  test.setTimeout(120_000)
  const api = await playwright.request.newContext({
    baseURL: API,
    extraHTTPHeaders: { Origin: WEB },
  })
  try {
    await admin(page, api)
    const prefix = unique('picker')
    for (let n = 0; n < 100; n++) await createPerson(api, prefix + '-' + String(n).padStart(3, '0'))
    const name = prefix + '-100'
    const target = await createPerson(api, name)
    const original = unique('oldest')
    await createApprovedQuote(api, target, original)
    for (let n = 0; n < 50; n++) await createApprovedQuote(api, target, 'newer ' + n)
    const firstPage = await api.get('/api/persons?q=' + prefix + '&limit=100')
    expect((await firstPage.json()).map((p: { id: number }) => p.id)).not.toContain(target)
    const firstQuotes = await api.get('/api/quotes?person_id=' + target + '&page_size=50')
    expect(
      (await firstQuotes.json()).items.map((q: { content: string }) => q.content),
    ).not.toContain(original)
    await page.goto('/admin/quotes/list')
    await page.getByRole('button', { name: '添加语录' }).click()
    const editor = page.getByRole('textbox', { name: '语录内容' })
    await editor.fill('保留搜索时的草稿')
    await page.getByRole('button', { name: '插入引用' }).click()
    const who = page.getByRole('combobox', { name: '引用哪位神人' })
    await who.fill('no-match-' + prefix)
    await expect(page.getByText('没有匹配的结果')).toBeVisible()
    await select(page, '引用哪位神人', name, name + ' #' + target)
    await select(page, '选择要引用的语录', original, original)
    await page.getByRole('button', { name: '插入', exact: true }).click()
    await expect(editor).toHaveValue(/保留搜索时的草稿/)
    await expect(editor).toHaveValue(new RegExp(original))
  } finally {
    await api.dispose()
  }
})

test('a concurrent edit blocks stale approval and the reviewer can reload the changed draft', async ({
  page,
  playwright,
}) => {
  const api = await playwright.request.newContext({
    baseURL: API,
    extraHTTPHeaders: { Origin: WEB },
  })
  try {
    await admin(page, api)
    const person_id = await createPerson(api, unique('moderator'))
    const content = unique('await-review')
    const submission = await api.post('/api/submissions', { data: { person_id, content } })
    expect(submission.status()).toBe(201)
    const id = (await submission.json()).id
    const card = page.locator('[data-quote-id="' + id + '"]')
    await page.goto('/admin/quotes/review')
    await card.getByRole('button', { name: '审核通过' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText(content)
    const latest = unique('changed-by-editor')
    const edit = await api.put('/api/admin/quotes/' + id, { data: { person_id, content: latest } })
    expect(edit.status()).toBe(200)
    const approve = dialog.getByRole('button', { name: '确认通过' })
    await approve.click()
    await expect(dialog).toContainText('内容已发生变化')
    await expect(approve).toBeDisabled()
    expect((await (await api.get('/api/quotes?person_id=' + person_id)).json()).items).toHaveLength(
      0,
    )
    await dialog.getByRole('button', { name: '关闭并刷新列表' }).click()
    await expect(card).toContainText(latest)
    await card.getByRole('button', { name: '审核通过' }).click()
    await expect(dialog).toContainText(latest)
    await approve.click()
    await expect(dialog).toBeHidden()
    expect(
      (await (await api.get('/api/quotes?person_id=' + person_id)).json()).items,
    ).toMatchObject([{ id, content: latest }])
  } finally {
    await api.dispose()
  }
})
