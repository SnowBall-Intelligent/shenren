import { useEffect, useState } from 'react'
import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  Checkbox,
  Switch,
  TextField,
} from '@mui/material'
import { adminApi } from '../../api'
import type { Person, Quote } from '../../api/types'
import { ApiError } from '../../api/client'
import { PersonPicker } from '../../components/RemotePicker'
import { quoteError } from '../../utils/validation'
import { fromDatetimeLocal, toDatetimeLocal } from '../../utils/quoteTime'
import QuoteMarkdownEditor from '../../components/QuoteMarkdownEditor'
import QuotePlaceFields from '../../components/QuotePlaceFields'
import { useToast } from '../../components/useToast'

export default function QuoteCreateDialog({
  open,
  person = null,
  quote = null,
  revision,
  onClose,
  onCreated,
}: {
  open: boolean
  person?: Person | null
  quote?: Quote | null
  revision?: number
  onClose: () => void
  onCreated: () => void | Promise<void>
}) {
  const toast = useToast()
  const editing = quote != null
  const locked = person != null && !editing
  const [selected, setSelected] = useState<Person | null>(null)
  const [content, setContent] = useState('')
  const [source, setSource] = useState('')
  const [pinned, setPinned] = useState(false)
  const original = quote ? toDatetimeLocal(quote.published_at ?? quote.created_at) : ''
  const [publishedAt, setPublishedAt] = useState('')
  const [anchor, setAnchor] = useState<Quote | null>(null)
  const [place, setPlace] = useState<'before' | 'after'>('before')
  const [resetOrder, setResetOrder] = useState(false)
  const [busy, setBusy] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  useEffect(() => {
    if (open) {
      setSelected(person ?? quote?.person ?? null)
      setContent(quote?.content ?? '')
      setSource(quote?.source ?? '')
      setPinned(quote?.pinned ?? false)
      setPublishedAt(original)
      setAnchor(null)
      setResetOrder(false)
      setPlace('before')
      setConflict(false)
      setFormError(null)
    }
  }, [open, person, quote, original])

  const submit = async () => {
    if (!selected) {
      setFormError('请选择神人')
      return
    }
    const trimmed = content.trim()
    const invalid = quoteError(trimmed, source)
    if (invalid) return setFormError(invalid)
    const published = fromDatetimeLocal(publishedAt)
    if ((publishedAt || editing) && !published) {
      setFormError('发布时间无效')
      return
    }
    setBusy(true)
    setFormError(null)
    try {
      const payload = {
        person_id: selected.id,
        content: trimmed,
        source: source.trim() || null,
        pinned,
        published_at: publishedAt === original ? undefined : published,
        revision: editing ? revision : undefined,
        clear_position: !anchor && resetOrder,
        place_before_id: anchor && place === 'before' ? anchor.id : null,
        place_after_id: anchor && place === 'after' ? anchor.id : null,
      }
      const data = editing
        ? await adminApi.updateQuote(quote.id, payload)
        : await adminApi.createQuote(payload)
      toast.fromSuccess(data)
      await onCreated()
    } catch (e) {
      setConflict(e instanceof ApiError && e.status === 409)
      setFormError(e instanceof ApiError ? e.message : '保存失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} fullWidth maxWidth="md">
      <DialogTitle>{editing ? '修改语录' : '添加语录'}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, mt: 1 }}>
          {formError ? (
            <Alert severity="error" onClose={() => setFormError(null)}>
              {formError}
            </Alert>
          ) : null}
          {locked ? (
            <TextField
              label="神人"
              value={person ? `${person.name} #${person.id}` : ''}
              fullWidth
              disabled
            />
          ) : (
            <PersonPicker value={selected} onChange={setSelected} required label="神人" />
          )}
          <QuoteMarkdownEditor
            label="语录内容"
            value={content}
            onChange={setContent}
            required
            helperText={
              editing
                ? '内容以 Markdown 保存。'
                : '添加后立即通过，无需审核。内容以 Markdown 保存。'
            }
          />
          <TextField
            label="来源 / 备注（可选）"
            value={source}
            onChange={(e) => setSource(e.target.value)}
            fullWidth
            helperText="最多 500 个字符"
          />
          <FormControlLabel
            control={
              <Switch
                checked={pinned}
                onChange={(e) => {
                  setPinned(e.target.checked)
                  setAnchor(null)
                  setResetOrder(e.target.checked !== !!quote?.pinned && editing)
                }}
              />
            }
            label="置顶（单独排在首页最前一组）"
          />
          {editing && !anchor && (
            <>
              {quote.place_before_id || quote.place_after_id ? (
                <Alert severity="info">
                  当前排在「{quote.position_preview ?? '参考语录已不可用'}」
                  {quote.place_before_id ? '前面' : '后面'}
                </Alert>
              ) : null}
              <FormControlLabel
                control={<Checkbox checked={resetOrder} onChange={(_, v) => setResetOrder(v)} />}
                label="清除手工位置，按发布时间重新排序"
              />
            </>
          )}
          <QuotePlaceFields
            source="admin"
            enabled={open}
            excludeId={quote?.id}
            pinnedOnly={pinned}
            anchor={anchor}
            onAnchorChange={(next) => {
              setAnchor(next)
              setResetOrder(false)
            }}
            place={place}
            onPlaceChange={setPlace}
            publishedAt={publishedAt}
            onPublishedAtChange={setPublishedAt}
            keepOrderHint={
              editing
                ? '留空保持原位置。调整发布时间或置顶分组后会按时间排序。'
                : '可搜索同一置顶分组的已公开语录，留空按发布时间排序。'
            }
            publishedHint={
              editing ? '不修改会保留原始时间精度。未来时间到点后才会公开。' : undefined
            }
          />
        </Box>
      </DialogContent>
      <DialogActions>
        <Button disabled={busy} onClick={onClose}>
          {conflict ? '关闭并刷新列表' : '取消'}
        </Button>
        <Button variant="contained" disabled={busy || conflict} onClick={() => void submit()}>
          {editing ? '保存' : '添加'}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
