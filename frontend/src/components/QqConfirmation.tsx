import { Checkbox, FormControlLabel } from '@mui/material'

export default function QqConfirmation({
  checked,
  onChange,
}: {
  checked: boolean
  onChange: (value: boolean) => void
}) {
  return (
    <FormControlLabel
      control={<Checkbox checked={checked} onChange={(_, value) => onChange(value)} required />}
      label="我确认使用 QQ 头像。完整 QQ 号会保存在头像链接中，公开页面和 API 的访问者都能看到。"
    />
  )
}
