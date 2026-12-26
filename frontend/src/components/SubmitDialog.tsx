import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert,
  CircularProgress,
  Avatar,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  Radio,
  RadioGroup,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import { PersonPicker } from './RemotePicker'
import QqConfirmation from './QqConfirmation'
import { lengthOf, quoteError } from '../utils/validation'
import { publicApi } from '../api'
import type { CaptchaPayload, Person, Quote, SiteInfo } from '../api/types'
import QuoteMarkdownEditor from './QuoteMarkdownEditor'
import QuotePlaceFields from './QuotePlaceFields'
import { fromDatetimeLocal } from '../utils/quoteTime'
import CaptchaWidget from './CaptchaWidget'
import { publicCaptchaList } from '../utils/captcha'
import { useToast } from './useToast'
import { ApiError, nameInitial, qqAvatarUrl } from '../api/client'

type Mode = 'existing' | 'propose'

export default function SubmitDialog({
  open,
  onClose,
  onSite,
}: {
  open: boolean
  onClose: () => void
  onSite: (site: SiteInfo) => void
}) {
  const [site, setSite] = useState<SiteInfo | null>(null)
  const [siteError, setSiteError] = useState('')
  const [retry, setRetry] = useState(0)
  const [qqConfirmed, setQqConfirmed] = useState(false)
  const allowPropose = site?.allow_propose_person ?? false
  const toast = useToast()

  const [mode, setMode] = useState<Mode>('existing')
  const [person, setPerson] = useState<Person | null>(null)
  const [proposedName, setProposedName] = useState('')
  const [proposedQq, setProposedQq] = useState('')
  const [content, setContent] = useState('')
  const [source, setSource] = useState('')
  const [anchor, setAnchor] = useState<Quote | null>(null)
  const [place, setPlace] = useState<'before' | 'after'>('before')
  const [publishedAt, setPublishedAt] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [captcha, setCaptcha] = useState<CaptchaPayload | null>(null)
  const [captchaKey, setCaptchaKey] = useState(0)
  const [skipSignal, setSkipSignal] = useState(0)
  const captchaProviders = useMemo(() => publicCaptchaList(site?.captcha), [site?.captcha])
  const captchaRequired = captchaProviders.length > 0

  const handleCaptchaChange = useCallback((payload: CaptchaPayload | null) => {
    setCaptcha(payload)
  }, [])

  const handleCaptchaExhausted = useCallback(
    (message: string) => {
      toast.error(message)
    },
    [toast],
  )

  const resetCaptcha = () => {
    setCaptcha(null)
    setCaptchaKey((k) => k + 1)
  }

  useEffect(() => {
    if (!open) return
    let active = true
    setSiteError('')
    publicApi
      .getSite()
      .then((current) => {
        if (!active) return
        setSite(current)
        onSite(current)
      })
      .catch((err) => {
        if (active)
          setSiteError(err instanceof ApiError ? err.message : '未能读取投稿规则，请重试。')
      })
    return () => {
      active = false
    }
  }, [open, retry, onSite])

  useEffect(() => {
    if (site && !allowPropose && mode === 'propose') {
      setMode('existing')
    }
  }, [allowPropose, mode, site])

  const canSubmit = useMemo(() => {
    if (!site || !content.trim()) return false
    if (mode === 'propose' && proposedQq && !qqConfirmed) return false
    if (captchaRequired && !captcha) return false
    if (mode === 'existing') return person != null
    return proposedName.trim().length > 0
  }, [captcha, captchaRequired, content, mode, person, proposedName, proposedQq, qqConfirmed, site])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!canSubmit || submitting) return
    const invalid = quoteError(content, source)
    if (invalid) return toast.error(invalid)
    if (mode === 'propose' && lengthOf(proposedName.trim()) > 64)
      return toast.error('新神人名称不能超过 64 个字符')
    const published = fromDatetimeLocal(publishedAt)
    if (publishedAt && !published) {
      toast.error('发布时间无效')
      return
    }
    if (mode === 'propose' && proposedQq.trim() && !qqAvatarUrl(proposedQq)) {
      toast.error('请输入 5-20 位、首位不为 0 的 QQ 号')
      return
    }
    setSubmitting(true)
    try {
      const data = await publicApi.submit({
        qq_public_confirmed: mode === 'propose' && qqConfirmed,
        person_id: mode === 'existing' ? person!.id : null,
        proposed_person_name: mode === 'propose' ? proposedName.trim() : null,
        proposed_person_qq: mode === 'propose' ? proposedQq.trim() || null : null,
        content: content.trim(),
        source: source.trim() || null,
        published_at: published,
        place_before_id: anchor && place === 'before' ? anchor.id : null,
        place_after_id: anchor && place === 'after' ? anchor.id : null,
        captcha: captcha ?? undefined,
      })
      toast.fromSuccess(data)
      setContent('')
      setSource('')
      setProposedName('')
      setProposedQq('')
      setPerson(null)
      setCaptcha(null)
      onClose()
    } catch (err) {
      const fallback = err instanceof ApiError && err.body?.captcha_fallback
      if (fallback) {
        setCaptcha(null)
        setSkipSignal((n) => n + 1)
      } else {
        toast.fromError(err)
        resetCaptcha()
        if (err instanceof ApiError && (err.status === 409 || err.status === 400)) {
          setSite(null)
          setRetry((n) => n + 1)
        }
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog
      open={open}
      onClose={submitting ? undefined : onClose}
      fullWidth
      maxWidth="sm"
      scroll="paper"
    >
      <form onSubmit={(e) => void handleSubmit(e)}>
        <DialogTitle>投稿</DialogTitle>
        <DialogContent dividers>
          {!site ? (
            siteError ? (
              <Alert
                severity="error"
                action={<Button onClick={() => setRetry((n) => n + 1)}>重试</Button>}
              >
                {siteError}
              </Alert>
            ) : (
              <CircularProgress size={24} />
            )
          ) : (
            <>
              <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                投稿通过审核后公开。若填写未来时间，需等到指定时间后才会显示。
              </Typography>

              <Stack spacing={2.5}>
                {allowPropose ? (
                  <RadioGroup row value={mode} onChange={(_, v) => setMode(v as Mode)}>
                    <FormControlLabel value="existing" control={<Radio />} label="选择已有神人" />
                    <FormControlLabel value="propose" control={<Radio />} label="提出新神人" />
                  </RadioGroup>
                ) : null}

                {mode === 'existing' ? (
                  <PersonPicker label="神人" required value={person} onChange={setPerson} />
                ) : (
                  <Stack spacing={2}>
                    <TextField
                      label="新神人名称"
                      required
                      value={proposedName}
                      onChange={(e) => setProposedName(e.target.value)}
                      helperText="最多 64 个字符"
                    />
                    <TextField
                      label="QQ 号获取头像（可选）"
                      value={proposedQq}
                      onChange={(e) => {
                        setProposedQq(e.target.value.replace(/\D/g, '').slice(0, 20))
                        setQqConfirmed(false)
                      }}
                      helperText="留空使用首字头像。使用 QQ 头像会公开完整 QQ 号。"
                      slotProps={{ htmlInput: { inputMode: 'numeric' } }}
                    />
                    {proposedQq && (
                      <QqConfirmation checked={qqConfirmed} onChange={setQqConfirmed} />
                    )}
                    <Box sx={{ display: 'flex', justifyContent: 'center' }}>
                      <Avatar
                        src={qqConfirmed ? qqAvatarUrl(proposedQq) : undefined}
                        alt={proposedName}
                        sx={{ width: 56, height: 56 }}
                      >
                        {nameInitial(proposedName)}
                      </Avatar>
                    </Box>
                  </Stack>
                )}

                <QuoteMarkdownEditor
                  label="言论内容"
                  required
                  value={content}
                  onChange={setContent}
                  helperText="支持 Markdown，可使用「插入引用」。"
                />

                <TextField
                  label="来源 / 备注（可选）"
                  value={source}
                  onChange={(e) => setSource(e.target.value)}
                  helperText="最多 500 个字符"
                />

                <QuotePlaceFields
                  source="public"
                  enabled={open}
                  pinnedOnly={false}
                  anchor={anchor}
                  onAnchorChange={setAnchor}
                  place={place}
                  onPlaceChange={setPlace}
                  publishedAt={publishedAt}
                  onPublishedAtChange={setPublishedAt}
                  keepOrderHint="可搜索神人或内容，仅显示已公开的普通语录。留空按发布时间排序。"
                />

                {open && captchaRequired ? (
                  <CaptchaWidget
                    key={captchaKey}
                    providers={captchaProviders}
                    skipSignal={skipSignal}
                    onChange={handleCaptchaChange}
                    onExhausted={handleCaptchaExhausted}
                  />
                ) : null}
              </Stack>
            </>
          )}
        </DialogContent>
        <DialogActions>
          <Button disabled={submitting} onClick={onClose}>
            关闭
          </Button>
          <Button type="submit" variant="contained" disabled={!canSubmit || submitting}>
            {submitting ? '提交中…' : '提交'}
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  )
}
