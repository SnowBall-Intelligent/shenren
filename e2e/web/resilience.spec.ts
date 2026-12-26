import { expect, test, type Page, type APIRequestContext } from '@playwright/test'
import { createPerson, createApprovedQuote, ensureAdmin } from '../helpers/api'
import { API, WEB, unique } from '../helpers/env'

async function auth(page: Page, api: APIRequestContext) {
  await ensureAdmin(api)
  await page.context().addCookies((await api.storageState()).cookies)
}

test('network errors offer retry, failed logout stays on the current screen, 401 expires it', async ({
  page,
  playwright,
}) => {
  const api = await playwright.request.newContext({
    baseURL: API,
    extraHTTPHeaders: { Origin: WEB },
  })
  try {
    await auth(page, api)
    await page.route('**/api/admin/me', (route) => route.abort())
    await page.goto('/admin/quotes/list')
    await expect(page.getByText(/无法连接后台/)).toBeVisible()
    await page.unroute('**/api/admin/me')
    await page.getByRole('button', { name: '重试' }).click()
    await expect(page.getByRole('tab', { name: '已公开' })).toBeVisible()
    await page.route('**/api/admin/logout', (route) =>
      route.fulfill({ status: 503, json: { message: '退出暂不可用' } }),
    )
    await page.getByRole('button', { name: '退出', exact: true }).click()
    await expect(page.getByText('退出暂不可用')).toBeVisible()
    await expect(page).toHaveURL(/quotes\/list/)
    await api.post('/api/admin/logout')
    await page.getByRole('tab', { name: '定时发布' }).click()
    await expect(page).toHaveURL(/admin\/login/)
  } finally {
    await api.dispose()
  }
})

test('theme still changes in memory when storage is unavailable', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      get() {
        throw new DOMException('denied', 'SecurityError')
      },
    })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '外观模式' }).click()
  await page.getByRole('menuitem', { name: '深色' }).click()
  await expect
    .poll(() => page.evaluate(() => document.documentElement.style.colorScheme))
    .toBe('dark')
})

test('one-time key dialog reports clipboard failures and leaves the value available', async ({
  page,
  playwright,
}) => {
  const api = await playwright.request.newContext({
    baseURL: API,
    extraHTTPHeaders: { Origin: WEB },
  })
  try {
    await auth(page, api)
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async () => {
            throw Error('denied')
          },
        },
      })
    })
    await page.goto('/admin/api-keys')
    await page.getByRole('button', { name: '生成 Key' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('名称').fill(unique('copy'))
    await dialog.getByRole('button', { name: '保存' }).click()
    await dialog.getByRole('button', { name: '复制' }).click()
    await expect(page.getByText(/复制失败/)).toBeVisible()
    await expect(page.getByText('已复制', { exact: true })).toHaveCount(0)
    await expect(dialog.getByLabel('完整 API Key')).toBeVisible()
  } finally {
    await api.dispose()
  }
})

test('site settings can be retried and new QQ avatars require explicit confirmation', async ({
  page,
}) => {
  await page.route('**/api/site', (route) => route.abort())
  await page.route('https://q2.qlogo.cn/**', (route) => route.abort())
  await page.goto('/')
  await expect(page.getByText(/站点配置暂不可用/)).toBeVisible()
  await page.getByRole('button', { name: '投稿', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText(/未能读取投稿规则/)).toBeVisible()
  await page.unroute('**/api/site')
  await page.route('**/api/site', async (route) => {
    const response = await route.fetch()
    await route.fulfill({
      response,
      json: { ...(await response.json()), allow_propose_person: true },
    })
  })
  await dialog.getByRole('button', { name: '重试' }).click()
  await dialog.getByRole('radio', { name: '提出新神人' }).check()
  await dialog.getByLabel('新神人名称').fill('test')
  await dialog.getByLabel('QQ 号获取头像（可选）').fill('1234567')
  await dialog.getByRole('textbox', { name: '言论内容' }).fill('content')
  const submit = dialog.getByRole('button', { name: '提交', exact: true })
  await expect(submit).toBeDisabled()
  await dialog.getByRole('checkbox', { name: /完整 QQ 号/ }).check()
  await expect(submit).toBeEnabled()
  await dialog.getByLabel('QQ 号获取头像（可选）').fill('1234568')
  await expect(submit).toBeDisabled()
})

test('broken SDKs fall back and a manual retry requests a fresh script', async ({ page }) => {
  await page.route('**/api/site', async (route) => {
    const response = await route.fetch()
    const captcha = {
      providers: [
        { provider: 'turnstile', site_key: 'a' },
        { provider: 'recaptcha', site_key: 'b' },
      ],
    }
    await route.fulfill({ response, json: { ...(await response.json()), captcha } })
  })
  let attempts = 0
  await page.route('https://challenges.cloudflare.com/**', (route) => {
    attempts++
    return route.abort()
  })
  await page.route('https://www.recaptcha.net/**', (route) => route.abort())
  await page.goto('/submit')
  const retry = page.getByRole('button', { name: '重新加载验证' })
  await expect(retry).toBeVisible()
  const previous = attempts
  expect(previous).toBeGreaterThan(0)
  await retry.click()
  await expect.poll(() => attempts).toBeGreaterThan(previous)
  await expect(retry).toBeVisible()
  await expect(page.getByRole('button', { name: '提交', exact: true })).toBeDisabled()
})

test('switching captcha providers clears both fields and saved secrets are never prefilled', async ({
  page,
  playwright,
}) => {
  const api = await playwright.request.newContext({
    baseURL: API,
    extraHTTPHeaders: { Origin: WEB },
  })
  try {
    await auth(page, api)
    await page.route('**/api/admin/captcha', (route) =>
      route.fulfill({
        json: {
          providers: [{ provider: 'turnstile', site_key: 'public-site', secret_configured: true }],
          account_update_enabled: false,
        },
      }),
    )
    await page.goto('/admin/settings/captcha')
    await expect(page.getByLabel('Site Key')).toHaveValue('public-site')
    await expect(page.getByLabel('Secret Key')).toHaveValue('')
    await page.getByLabel('Secret Key').fill('replacement')
    await page.getByRole('combobox', { name: '验证厂商' }).click()
    await page.getByRole('option', { name: /reCAPTCHA/ }).click()
    await expect(page.getByLabel('Site Key')).toHaveValue('')
    await expect(page.getByLabel('Secret Key')).toHaveValue('')
    await expect(page.getByLabel('Secret Key')).toHaveAttribute('required', '')
  } finally {
    await api.dispose()
  }
})

test('pagination preserves the first page on failure and restarts after a version change', async ({
  page,
  playwright,
}) => {
  const api = await playwright.request.newContext({
    baseURL: API,
    extraHTTPHeaders: { Origin: WEB },
  })
  try {
    await ensureAdmin(api)
    const p = await createPerson(api, unique('page'))
    for (let i = 0; i < 26; i++) await createApprovedQuote(api, p, unique('page-' + i))
    let calls = 0
    await page.route('**/api/quotes?**', async (route) => {
      if (new URL(route.request().url()).searchParams.get('page') === '2' && ++calls === 1) {
        await route.fulfill({
          status: 429,
          headers: { 'Retry-After': '2' },
          json: { message: '请稍后' },
        })
      } else await route.continue()
    })
    await page.goto('/')
    const items = page.getByTestId(/^quote-item-/)
    await expect(items).toHaveCount(20)
    await items.last().scrollIntoViewIfNeeded()
    await expect(page.getByText(/2 秒后重试/)).toBeVisible()
    await expect(items).toHaveCount(20)
    expect(calls).toBe(1)
    const changed = unique('new-first')
    const create = await api.post('/api/admin/quotes', {
      data: { person_id: p, pinned: true, content: changed },
    })
    expect(create.status()).toBe(201)
    await page.getByRole('button', { name: '重试', exact: true }).click()
    await expect(page.getByText(/言论列表已更新/)).toBeVisible()
    await expect(items).toHaveCount(20)
    await page.getByRole('button', { name: '刷新列表' }).click()
    await expect(items.first()).toContainText(changed)
    await items.last().scrollIntoViewIfNeeded()
    await expect.poll(() => items.count()).toBeGreaterThan(20)
    const ids = await items.evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('data-quote-id')),
    )
    expect(new Set(ids).size).toBe(ids.length)
  } finally {
    await api.dispose()
  }
})
