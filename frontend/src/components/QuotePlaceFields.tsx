import {
  FormControl,
  FormControlLabel,
  FormLabel,
  Radio,
  RadioGroup,
  TextField,
} from '@mui/material'
import type { Quote } from '../api/types'
import { QuotePicker } from './RemotePicker'

export function PublicationField({
  value,
  onChange,
  hint,
}: {
  value: string
  onChange: (v: string) => void
  hint?: string
}) {
  return (
    <TextField
      label="发布时间"
      type="datetime-local"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      helperText={hint ?? '按本地时间填写。留空使用当前时间，未来时间将在审核通过且到点后公开。'}
      slotProps={{
        inputLabel: { shrink: true },
        htmlInput: { min: '1000-01-01T00:00', max: '9999-12-31T23:59' },
      }}
    />
  )
}

export default function QuotePlaceFields({
  source,
  enabled = true,
  excludeId,
  pinnedOnly,
  anchor,
  onAnchorChange,
  place,
  onPlaceChange,
  publishedAt,
  onPublishedAtChange,
  keepOrderHint,
  publishedHint,
}: {
  source: 'public' | 'admin'
  enabled?: boolean
  excludeId?: string
  pinnedOnly?: boolean
  anchor: Quote | null
  onAnchorChange: (q: Quote | null) => void
  place: 'before' | 'after'
  onPlaceChange: (p: 'before' | 'after') => void
  publishedAt: string
  onPublishedAtChange: (v: string) => void
  keepOrderHint?: string
  publishedHint?: string
}) {
  return (
    <>
      <FormControl>
        <FormLabel>位置</FormLabel>
        <RadioGroup row value={place} onChange={(_, v) => onPlaceChange(v as 'before' | 'after')}>
          <FormControlLabel value="before" control={<Radio />} label="排在某条前面" />
          <FormControlLabel value="after" control={<Radio />} label="排在某条后面" />
        </RadioGroup>
      </FormControl>
      <QuotePicker
        key={String(pinnedOnly)}
        admin={source === 'admin'}
        excludeId={excludeId}
        pinned={pinnedOnly}
        value={anchor}
        onChange={onAnchorChange}
        disabled={!enabled}
        label={place === 'before' ? '插在哪条前面' : '插在哪条后面'}
        hint={keepOrderHint ?? '只能选择同一置顶分组的言论。留空按发布时间排序。'}
      />
      <PublicationField value={publishedAt} onChange={onPublishedAtChange} hint={publishedHint} />
    </>
  )
}
