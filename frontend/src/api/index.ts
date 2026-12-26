import { apiForm, apiJson } from './client'
import type {
  Admin,
  AdminAccountUpdate,
  AdminMe,
  AdminRole,
  BootstrapStatus,
  Paginated,
  Person,
  CaptchaSettings,
  Quote,
  QuoteWrite,
  SiteInfo,
  SiteSettingsUpdate,
  SubmissionPayload,
  ApiKey,
  ApiKeyWrite,
} from './types'

export const publicApi = {
  getSite: () => apiJson<SiteInfo>('/api/site'),

  getQuotes: (
    page = 1,
    pageSize = 20,
    personId?: number,
    extras?: { q?: string; pinned?: boolean; recent?: boolean; signal?: AbortSignal },
  ) => {
    const q = new URLSearchParams()
    q.set('page', String(page))
    q.set('page_size', String(pageSize))
    if (personId != null) q.set('person_id', String(personId))
    if (extras?.q?.trim()) q.set('q', extras.q.trim())
    if (extras?.pinned != null) q.set('pinned', String(extras.pinned))
    if (extras?.recent) q.set('recent', 'true')
    return apiJson<Paginated<Quote>>(`/api/quotes?${q}`, { signal: extras?.signal })
  },

  getPersons: (q?: string, limit = 50, page = 1) => {
    const params = new URLSearchParams()
    if (q) params.set('q', q)
    params.set('limit', String(limit))
    params.set('page', String(page))
    return apiJson<Person[] | { items: Person[] }>(`/api/persons?${params}`)
  },

  submit: (payload: SubmissionPayload) =>
    apiJson<{ id: string; status?: string; message?: string }>('/api/submissions', {
      method: 'POST',
      body: payload,
    }),
}

export function normalizePersons(data: Person[] | { items: Person[] }): Person[] {
  return Array.isArray(data) ? data : data.items
}

export const adminApi = {
  bootstrapStatus: () => apiJson<BootstrapStatus>('/api/admin/bootstrap-status'),

  setup: (username: string, password: string) =>
    apiJson<AdminMe>('/api/admin/setup', {
      method: 'POST',
      body: { username, password },
    }),

  login: (username: string, password: string) =>
    apiJson<AdminMe>('/api/admin/login', {
      method: 'POST',
      body: { username, password },
    }),

  logout: () => apiJson<void>('/api/admin/logout', { method: 'POST' }),

  me: () => apiJson<AdminMe>('/api/admin/me'),

  updateMe: (body: AdminAccountUpdate) =>
    apiJson<AdminMe>('/api/admin/me', { method: 'PUT', body }),

  // Quotes review
  listQuotes: (
    params: {
      status?: string
      page?: number
      page_size?: number
      q?: string
      pinned?: boolean
      recent?: boolean
      signal?: AbortSignal
    } = {},
  ) => {
    const q = new URLSearchParams()
    if (params.status) q.set('status', params.status)
    q.set('page', String(params.page ?? 1))
    q.set('page_size', String(params.page_size ?? 20))
    if (params.q?.trim()) q.set('q', params.q.trim())
    if (params.pinned != null) q.set('pinned', String(params.pinned))
    if (params.recent) q.set('recent', 'true')
    return apiJson<Paginated<Quote>>(`/api/admin/quotes?${q}`, { signal: params.signal })
  },

  approveQuote: (
    id: string,
    body?: {
      revision?: number
      person_id?: number
      create_person_name?: string
      qq?: string
      avatar_url?: string
      qq_public_confirmed?: boolean
      published_at?: string
      clear_position?: boolean
      place_before_id?: string
      place_after_id?: string
      reset_avatar?: boolean
    },
  ) =>
    apiJson<Quote>(`/api/admin/quotes/${id}/approve-json`, {
      method: 'POST',
      body: body ?? {},
    }),

  /** Approve while uploading a new person avatar (multipart). */
  approveQuoteWithAvatar: (id: string, form: FormData) =>
    apiForm<Quote>(`/api/admin/quotes/${id}/approve`, form),

  resubmitQuote: (id: string) =>
    apiJson<Quote>(`/api/admin/quotes/${id}/resubmit`, { method: 'POST' }),
  rejectQuote: (id: string) =>
    apiJson<Quote>(`/api/admin/quotes/${id}/reject`, { method: 'POST', body: {} }),

  createQuote: (body: QuoteWrite) =>
    apiJson<Quote & { message?: string }>('/api/admin/quotes', { method: 'POST', body }),

  updateQuote: (id: string, body: QuoteWrite) =>
    apiJson<Quote & { message?: string }>(`/api/admin/quotes/${id}`, { method: 'PUT', body }),

  moveQuote: (id: string, direction: 'up' | 'down', revision?: number) =>
    apiJson<Quote & { message?: string }>(`/api/admin/quotes/${id}/move`, {
      method: 'POST',
      body: { direction, revision },
    }),

  reorderQuotes: (ids: string[], revision?: number) =>
    apiJson<{ message?: string; revision: number }>('/api/admin/quotes/reorder', {
      method: 'POST',
      body: { ids, revision },
    }),

  deleteQuote: (id: string) =>
    apiJson<{ message?: string }>(`/api/admin/quotes/${id}`, { method: 'DELETE' }),

  // Persons
  listPersons: (params: { page?: number; page_size?: number; signal?: AbortSignal } = {}) => {
    const q = new URLSearchParams()
    q.set('page', String(params.page ?? 1))
    q.set('page_size', String(params.page_size ?? 20))
    return apiJson<Paginated<Person>>(`/api/admin/persons?${q}`, { signal: params.signal })
  },

  createPerson: (form: FormData) => apiForm<Person>('/api/admin/persons', form),

  updatePerson: (id: number, form: FormData) =>
    apiForm<Person>(`/api/admin/persons/${id}`, form, 'PUT'),

  transferPerson: (id: number, target_id: number) =>
    apiJson<{ message: string; transferred: number }>(`/api/admin/persons/${id}/transfer`, {
      method: 'POST',
      body: { target_id },
    }),

  deletePerson: (id: number) => apiJson<void>(`/api/admin/persons/${id}`, { method: 'DELETE' }),

  // Settings
  getSettings: () => apiJson<SiteInfo>('/api/admin/settings'),

  updateSettings: (body: SiteSettingsUpdate) =>
    apiJson<SiteInfo>('/api/admin/settings', { method: 'PUT', body }),

  getCaptcha: () => apiJson<CaptchaSettings>('/api/admin/captcha'),

  updateCaptcha: (body: Pick<CaptchaSettings, 'providers' | 'account_update_enabled'>) =>
    apiJson<CaptchaSettings>('/api/admin/captcha', {
      method: 'PUT',
      body: {
        account_update_enabled: body.account_update_enabled,
        providers: body.providers.map(({ provider, site_key, secret, secret_configured }) => ({
          provider,
          site_key,
          secret: secret?.trim() || undefined,
          keep_secret: secret_configured && !secret?.trim(),
        })),
      },
    }),

  // Admins
  listAdmins: () => apiJson<Admin[] | { items: Admin[] }>('/api/admin/admins'),

  createAdmin: (username: string, password: string, role: AdminRole = 'admin') =>
    apiJson<Admin>('/api/admin/admins', {
      method: 'POST',
      body: { username, password, role },
    }),

  updateAdminRole: (id: number, role: AdminRole) =>
    apiJson<Admin>(`/api/admin/admins/${id}/role`, {
      method: 'PUT',
      body: { role },
    }),

  deleteAdmin: (id: number) => apiJson<void>(`/api/admin/admins/${id}`, { method: 'DELETE' }),

  listApiKeys: () => apiJson<ApiKey[]>('/api/admin/api-keys'),

  createApiKey: (body: ApiKeyWrite) =>
    apiJson<ApiKey>('/api/admin/api-keys', { method: 'POST', body }),

  updateApiKey: (id: number, body: ApiKeyWrite) =>
    apiJson<ApiKey>(`/api/admin/api-keys/${id}`, { method: 'PUT', body }),

  resetApiKeyUsage: (id: number) =>
    apiJson<ApiKey>(`/api/admin/api-keys/${id}/reset-usage`, { method: 'POST', body: {} }),

  deleteApiKey: (id: number) =>
    apiJson<{ message: string }>(`/api/admin/api-keys/${id}`, { method: 'DELETE' }),
}

export function normalizeAdmins(data: Admin[] | { items: Admin[] }): Admin[] {
  return Array.isArray(data) ? data : data.items
}
