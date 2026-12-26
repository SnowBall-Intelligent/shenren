import type { Quote } from '../api/types'

const localDateTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

export function formatQuotePublishedAt(quote: Quote) {
  const primary = quote.published_at ?? quote.created_at
  const primaryDate = new Date(primary)
  const date = Number.isNaN(primaryDate.getTime()) ? new Date(quote.created_at) : primaryDate
  if (Number.isNaN(date.getTime())) return '时间未知'

  const parts = Object.fromEntries(
    localDateTimeFormatter
      .formatToParts(date)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value]),
  )
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`
}

export function quoteSummary(content: string, maxLength = 100) {
  const plain = content.replace(/\s+/g, ' ').trim()
  const chars = Array.from(plain)
  return chars.length > maxLength ? `${chars.slice(0, maxLength).join('')}…` : plain
}

export function toDatetimeLocal(iso?: string): string {
  const d = iso ? new Date(iso) : new Date()
  if (Number.isNaN(d.getTime())) return ''
  const pad2 = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function fromDatetimeLocal(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const d = new Date(trimmed)
  if (
    Number.isNaN(d.getTime()) ||
    d.getUTCFullYear() < 1000 ||
    d.getUTCFullYear() > 9999 ||
    toDatetimeLocal(d.toISOString()) !== trimmed.slice(0, 16)
  )
    return null
  return d.toISOString()
}
