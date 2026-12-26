import { qqAvatarUrl } from '../api/client'
import { avatarError } from './validation'

export type AvatarDraft = {
  file?: File
  qq?: string
  url?: string
  reset?: boolean
  confirmed?: boolean
}
export function hasQQ(value?: string | null) {
  if (!value) return false
  try {
    const url = new URL(value)
    return (
      /(^|\.)qlogo\.cn\.?$/i.test(url.hostname) &&
      (url.searchParams.has('dst_uin') || url.searchParams.has('nk'))
    )
  } catch {
    return false
  }
}

export function needsConfirmation(value: AvatarDraft) {
  return !!value.qq || hasQQ(value.url)
}

export function validateAvatar(value: AvatarDraft) {
  if (value.file) return avatarError(value.file)
  if (value.qq && !qqAvatarUrl(value.qq)) return '请输入 5 至 20 位、首位不为 0 的 QQ 号'
  if (value.url?.trim()) {
    const message = '请使用不含账号信息的 HTTP 或 HTTPS 头像地址'
    try {
      const url = new URL(value.url)
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.href.length > 2048
      )
        return message
    } catch {
      return message
    }
  }
  if (needsConfirmation(value) && !value.confirmed) return '请确认 QQ 号将随头像链接公开'
  return ''
}

export function appendAvatar(form: FormData, value: AvatarDraft) {
  if (value.file) form.set('avatar', value.file)
  if (value.qq) form.set('qq', value.qq)
  if (value.url?.trim()) form.set('avatar_url', value.url.trim())
  if (value.reset) form.set('reset_avatar', 'true')
  if (value.confirmed) form.set('qq_public_confirmed', 'true')
}
