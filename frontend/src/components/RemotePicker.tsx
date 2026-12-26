import { useCallback, useEffect, useState } from 'react'
import {
  Alert,
  Autocomplete,
  Avatar,
  Box,
  Button,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import { publicApi, adminApi, normalizePersons } from '../api'
import { nameInitial, uploadUrl } from '../api/client'
import type { Person, Quote } from '../api/types'
import { quoteSummary, formatQuotePublishedAt } from '../utils/quoteTime'

interface PickerProps<T> {
  value: T | null
  onChange: (value: T | null) => void
  label: string
  required?: boolean
  hint?: string
  disabled?: boolean
}
type Row = { id: string | number }
type Options<T extends Row> = PickerProps<T> & {
  load: (search: string, page: number) => Promise<{ items: T[]; more: boolean }>
  describe: (row: T) => { title: string; subtitle?: string; avatar?: string }
  placeholder: string
}

function RemotePicker<T extends Row>({
  load,
  value,
  onChange,
  label,
  required,
  hint,
  disabled,
  describe,
  placeholder,
}: Options<T>) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [rows, setRows] = useState<T[]>([])
  const [loading, setLoading] = useState(false)
  const [more, setMore] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setError('')
    if (page === 1) {
      setRows([])
      setMore(false)
    }
    const timer = window.setTimeout(
      () => {
        load(search.trim(), page)
          .then((data) => {
            if (cancelled) return
            setRows((old) => {
              const previous = page === 1 ? [] : old
              const seen = new Set(previous.map((row) => row.id))
              return [...previous, ...data.items.filter((row) => !seen.has(row.id))]
            })
            setMore(data.more)
          })
          .catch(() => {
            if (!cancelled) setError('加载选项失败，请重试')
          })
          .finally(() => {
            if (!cancelled) setLoading(false)
          })
      },
      page === 1 && search ? 200 : 0,
    )
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [open, load, search, page, retry])

  const next = () => {
    if (more && !loading && !error) setPage((p) => p + 1)
  }
  return (
    <Stack spacing={0.5} sx={{ minWidth: 0, flex: 1 }}>
      <Autocomplete<T, false, false, false>
        fullWidth
        disabled={disabled}
        open={open}
        onOpen={() => setOpen(true)}
        onClose={() => {
          setOpen(false)
          setPage(1)
          setSearch('')
          setRows([])
          setLoading(false)
          setMore(false)
          setError('')
        }}
        options={rows}
        value={value}
        inputValue={value ? describe(value).title : search}
        onChange={(_, row) => onChange(row)}
        onInputChange={(_, next, reason) => {
          if (reason === 'input' || reason === 'clear') {
            if (value) onChange(null)
            setSearch(next)
            setPage(1)
            setRows([])
          }
        }}
        filterOptions={(options) => options}
        loading={loading}
        loadingText="正在加载…"
        noOptionsText={error || '没有匹配的结果'}
        getOptionKey={(option) => option.id}
        getOptionLabel={(option) => describe(option).title}
        isOptionEqualToValue={(a, b) => a.id === b.id}
        slotProps={{
          listbox: {
            onScroll: (event) => {
              const el = event.currentTarget
              if (el.scrollTop + el.clientHeight >= el.scrollHeight - 48) next()
            },
          },
        }}
        renderOption={(props, option) => {
          const { key, ...rest } = props
          const { title, subtitle, avatar } = describe(option)
          return (
            <li key={key} {...rest}>
              <Avatar
                src={uploadUrl(avatar)}
                alt=""
                sx={{ width: 28, height: 28, fontSize: 13, mr: 1 }}
              >
                {nameInitial(title)}
              </Avatar>
              <Box sx={{ minWidth: 0 }}>
                <Typography variant="body2" noWrap>
                  {title}
                </Typography>
                {subtitle && (
                  <Typography variant="caption" color="text.secondary" noWrap>
                    {subtitle}
                  </Typography>
                )}
              </Box>
            </li>
          )
        }}
        renderInput={(params) => (
          <TextField
            {...params}
            required={required}
            label={label}
            placeholder={placeholder}
            helperText={hint}
          />
        )}
      />
      {open && error && (
        <Alert
          severity="error"
          action={
            <Button onMouseDown={(e) => e.preventDefault()} onClick={() => setRetry((r) => r + 1)}>
              重试
            </Button>
          }
        >
          {error}
        </Alert>
      )}
      {open && more && !error && (
        <Button
          size="small"
          onMouseDown={(e) => e.preventDefault()}
          onClick={next}
          disabled={loading}
        >
          加载更多{label}
        </Button>
      )}
    </Stack>
  )
}

const PAGE_SIZE = 20
export function PersonPicker({
  excludeId,
  ...props
}: PickerProps<Person> & { excludeId?: number }) {
  const load = useCallback(
    async (q: string, page: number) => {
      const people = normalizePersons(await publicApi.getPersons(q, PAGE_SIZE, page))
      return { items: people.filter((p) => p.id !== excludeId), more: people.length === PAGE_SIZE }
    },
    [excludeId],
  )
  return (
    <RemotePicker
      {...props}
      load={load}
      placeholder="输入名称搜索，或展开选择"
      describe={(person) => ({ title: `${person.name} #${person.id}`, avatar: person.avatar_url })}
    />
  )
}

type QuoteFilter = { personId?: number; pinned?: boolean; excludeId?: string; admin?: boolean }
export function QuotePicker({
  personId,
  pinned,
  excludeId,
  admin,
  ...props
}: PickerProps<Quote> & QuoteFilter) {
  const load = useCallback(
    async (q: string, page: number) => {
      const data = admin
        ? await adminApi.listQuotes({ status: 'approved', page, page_size: PAGE_SIZE, q, pinned })
        : await publicApi.getQuotes(page, PAGE_SIZE, personId, { q, pinned })
      return {
        items: data.items.filter(
          (row) => row.id !== excludeId && (!personId || row.person_id === personId),
        ),
        more: data.total > page * PAGE_SIZE,
      }
    },
    [admin, personId, pinned, excludeId],
  )
  return (
    <RemotePicker
      {...props}
      load={load}
      placeholder="搜索神人或内容"
      describe={(q) => ({
        title: `${q.person?.name ?? '未知神人'} #${q.person_id} · ${quoteSummary(q.content, 40)}`,
        subtitle: formatQuotePublishedAt(q) + ' · ' + q.id.slice(0, 8),
        avatar: q.person?.avatar_url,
      })}
    />
  )
}
