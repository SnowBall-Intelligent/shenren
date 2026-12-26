import { expect, test } from '@playwright/test'
import { ADMIN_PASS, ADMIN_USER, unique } from '../helpers/env'

test('admin login reaches the review page', async ({ page }) => {
  await page.goto('/admin/login')
  await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible()
  await page.getByLabel('用户名').fill(ADMIN_USER)
  await page.getByLabel('密码').fill(ADMIN_PASS)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page).toHaveURL(/\/admin\/quotes\/review/)
  await expect(page.getByRole('heading', { name: '言论审核' })).toBeVisible()
})

test('admin can create a person from the UI', async ({ page }) => {
  const name = unique('界面神人')
  await page.goto('/admin/login')
  await page.getByLabel('用户名').fill(ADMIN_USER)
  await page.getByLabel('密码').fill(ADMIN_PASS)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page).toHaveURL(/\/admin\/quotes/)

  await page.goto('/admin/persons')
  await page.getByRole('button', { name: '新增神人' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.getByLabel('名称').fill(name)
  await page.route('https://q2.qlogo.cn/**', (route) => route.abort())
  await page.getByLabel('QQ 号获取头像（可选）').fill('123456789')
  await expect(page.getByRole('button', { name: '保存' })).toBeDisabled()
  await page.getByRole('checkbox', { name: /完整 QQ 号/ }).check()
  await page.getByRole('button', { name: '保存' }).click()
  await expect(page.getByText(name)).toBeVisible()
})

test('super admin can manage roles and ordinary admins only see business modules', async ({
  page,
}) => {
  const username = unique('界面普通管理员')
  const password = 'web-ordinary-pass-12'

  await page.goto('/admin/login')
  await page.getByLabel('用户名').fill(ADMIN_USER)
  await page.getByLabel('密码').fill(ADMIN_PASS)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page).toHaveURL(/\/admin\/quotes\/review/)
  const systemSettings = page.getByRole('button', { name: '系统设置', exact: true }).last()
  await expect(systemSettings).toBeVisible()
  await systemSettings.click()
  await expect(page.getByRole('link', { name: '基本信息', exact: true }).last()).toBeVisible()
  await page.getByRole('link', { name: '人机验证', exact: true }).last().click()
  await expect(page).toHaveURL(/\/admin\/settings\/captcha/)
  await expect(page.getByRole('switch', { name: '修改管理员账号时要求人机验证' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'API Key', exact: true }).last()).toBeVisible()
  await page.getByRole('link', { name: '管理员', exact: true }).last().click()
  await expect(page).toHaveURL(/\/admin\/admins/)

  await expect(page.getByLabel(`编辑${ADMIN_USER}角色`)).toBeDisabled()
  await expect(page.getByLabel(`删除${ADMIN_USER}`)).toBeDisabled()

  await page.getByRole('button', { name: '新增管理员' }).click()
  const createDialog = page.getByRole('dialog', { name: '新增管理员' })
  await expect(createDialog.getByText('可完整管理言论和神人，不能访问其他后台模块。')).toBeVisible()
  await createDialog.getByLabel('用户名').fill(username)
  await createDialog.getByLabel('密码').fill(password)
  await createDialog.getByRole('button', { name: '创建' }).click()
  await expect(page.getByText(username, { exact: true })).toBeVisible()

  await page.getByLabel(`编辑${username}角色`).click()
  const editDialog = page.getByRole('dialog', { name: '编辑管理员角色' })
  await editDialog.getByRole('combobox', { name: '角色' }).click()
  await page.getByRole('option', { name: '超级管理员' }).click()
  await editDialog.getByRole('button', { name: '保存' }).click()
  await expect(editDialog).toBeHidden()
  await expect(page.getByText('角色已更新')).toBeVisible()

  await page.getByLabel(`编辑${username}角色`).click()
  await editDialog.getByRole('combobox', { name: '角色' }).click()
  await page.getByRole('option', { name: '普通管理员' }).click()
  await editDialog.getByRole('button', { name: '保存' }).click()
  await expect(editDialog).toBeHidden()
  await expect(page.getByText('角色已更新')).toBeVisible()

  await page.getByRole('button', { name: '退出', exact: true }).click()
  await page.getByLabel('用户名').fill(username)
  await page.getByLabel('密码').fill(password)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page).toHaveURL(/\/admin\/quotes\/review/)
  await expect(page.getByRole('button', { name: '言论管理', exact: true }).last()).toBeVisible()
  await expect(page.getByRole('link', { name: '神人管理', exact: true }).last()).toBeVisible()
  await page.getByRole('link', { name: '账号设置', exact: true }).last().click()
  await expect(page).toHaveURL(/\/admin\/account/)
  await expect(page.getByRole('heading', { name: '账号设置' })).toBeVisible()
  await expect(page.getByRole('textbox', { name: '用户名' })).toHaveValue(username)
  await expect(page.getByLabel('当前密码')).toBeVisible()
  await expect(page.getByLabel('新密码（可选）')).toBeVisible()
  await expect(page.getByText('系统设置')).toHaveCount(0)
  await expect(page.getByText('API Key')).toHaveCount(0)
  await expect(page.getByText('管理员', { exact: true })).toHaveCount(0)

  await page.goto('/admin/admins')
  await expect(page).toHaveURL(/\/admin\/quotes\/review/)

  await page.getByRole('button', { name: '退出', exact: true }).click()
  await page.getByLabel('用户名').fill(ADMIN_USER)
  await page.getByLabel('密码').fill(ADMIN_PASS)
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page).toHaveURL(/\/admin\/quotes\/review/)
  await page.goto('/admin/admins')
  page.once('dialog', (dialog) => void dialog.accept())
  await page.getByLabel(`删除${username}`).click()
  await expect(page.getByText(username, { exact: true })).toHaveCount(0)
})

test('theme preference persists across reloads', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: '外观模式' }).click()
  await page.getByRole('menuitem', { name: '深色' }).click()
  await expect
    .poll(() => page.evaluate(() => document.documentElement.style.colorScheme))
    .toBe('dark')
  await page.reload()
  await expect
    .poll(() => page.evaluate(() => document.documentElement.style.colorScheme))
    .toBe('dark')
})
