import { useEffect, useState } from 'react'
import { Avatar, Alert, Button, Stack, TextField, Typography } from '@mui/material'
import { nameInitial, qqAvatarUrl, uploadUrl } from '../api/client'
import { type AvatarDraft, hasQQ, needsConfirmation, validateAvatar } from '../utils/avatar'
import { avatarAccept, avatarHint, avatarError } from '../utils/validation'
import QqConfirmation from './QqConfirmation'

interface Props {
  name: string
  value: AvatarDraft
  onChange: (value: AvatarDraft) => void
  current?: string
  proposal?: boolean
}

export default function AvatarFields({ name, value, onChange, current, proposal }: Props) {
  const [error, setError] = useState('')
  const [localSrc, setLocalSrc] = useState<string>()
  useEffect(() => {
    if (!value.file) {
      setLocalSrc(undefined)
      return
    }
    const src = URL.createObjectURL(value.file)
    setLocalSrc(src)
    return () => URL.revokeObjectURL(src)
  }, [value.file])
  function change(next: AvatarDraft) {
    setError('')
    // Clearing a proposed avatar must not silently reapply the submission's link.
    if (proposal && !next.file && !next.qq && !next.url?.trim()) next.reset = true
    onChange(next)
  }
  const modified = !!(value.file || value.qq || value.url?.trim() || value.reset)
  const src = value.file
    ? localSrc
    : modified
      ? validateAvatar(value)
        ? undefined
        : qqAvatarUrl(value.qq ?? '') || value.url?.trim() || undefined
      : uploadUrl(current)
  return (
    <>
      <Stack direction="row" spacing={2} sx={{ alignItems: 'center' }}>
        <Avatar src={src} alt="" sx={{ width: 56, height: 56 }}>
          {nameInitial(name)}
        </Avatar>
        <Stack spacing={0.5} sx={{ minWidth: 0 }}>
          <Button variant="outlined" component="label" sx={{ overflowWrap: 'anywhere' }}>
            {value.file?.name ?? (current ? '更换头像（可选）' : '上传头像（可选）')}
            <input
              type="file"
              hidden
              accept={avatarAccept}
              onChange={(event) => {
                const file = event.target.files?.[0]
                event.target.value = ''
                if (!file) return
                const invalid = avatarError(file)
                if (invalid) {
                  setError(invalid)
                  return
                }
                change({ file })
              }}
            />
          </Button>
          <Typography variant="caption" color="text.secondary">
            {avatarHint}
          </Typography>
        </Stack>
      </Stack>
      {error && (
        <Alert severity="error" onClose={() => setError('')}>
          {error}
        </Alert>
      )}
      {!modified && hasQQ(current) && (
        <Alert severity="info">当前头像链接中含完整 QQ 号，公开页面和 API 均可见。</Alert>
      )}
      <TextField
        label="QQ 号获取头像（可选）"
        value={value.qq ?? ''}
        onChange={(e) => change({ qq: e.target.value.replace(/\D/g, '').slice(0, 20) })}
        helperText="选用 QQ 头像会在头像链接中公开完整 QQ 号。"
        slotProps={{ htmlInput: { inputMode: 'numeric' } }}
      />
      <TextField
        label="头像 URL（可选）"
        value={value.url ?? ''}
        onChange={(e) => change({ url: e.target.value })}
        placeholder="https://"
        helperText={
          value.reset
            ? '将生成姓名首字头像。'
            : current
              ? '不修改头像时保留原图。'
              : '未指定头像时使用姓名首字。'
        }
      />
      {needsConfirmation(value) && (
        <QqConfirmation
          checked={!!value.confirmed}
          onChange={(confirmed) => change({ ...value, confirmed })}
        />
      )}
      <Stack direction="row" spacing={1}>
        {(modified || current) && (
          <Button size="small" onClick={() => change({ reset: true })}>
            使用首字头像
          </Button>
        )}
        {modified && current && (
          <Button size="small" onClick={() => change({})}>
            保留原图
          </Button>
        )}
      </Stack>
    </>
  )
}
