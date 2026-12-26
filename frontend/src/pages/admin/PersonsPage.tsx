import { useState } from 'react'
import {
  Alert,
  Avatar,
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import DeleteIcon from '@mui/icons-material/Delete'
import EditIcon from '@mui/icons-material/Edit'
import { adminApi } from '../../api'
import type { Person } from '../../api/types'
import { ApiError, nameInitial, uploadUrl } from '../../api/client'
import { useAdminPage } from '../../components/useAdminPage'
import AdminPagination from '../../components/AdminPagination'
import { PersonPicker } from '../../components/RemotePicker'
import AvatarFields from '../../components/AvatarFields'
import {
  appendAvatar,
  type AvatarDraft,
  needsConfirmation,
  validateAvatar,
} from '../../utils/avatar'
import { lengthOf } from '../../utils/validation'
import QuoteCreateDialog from './QuoteCreateDialog'
import { useToast } from '../../components/useToast'

export default function PersonsPage() {
  const toast = useToast()
  const list = useAdminPage<Person>(adminApi.listPersons)
  const { items: persons, total, loading, error, refresh } = list
  const [dialog, setDialog] = useState<'create' | Person | null>(null)
  const [transfer, setTransfer] = useState<Person | null>(null)
  const [quotePerson, setQuotePerson] = useState<Person | null>(null)
  const [busy, setBusy] = useState(false)
  const handleDelete = async (p: Person) => {
    if (p.quote_count) {
      setTransfer(p)
      return
    }
    if (busy || !window.confirm('确定删除 ' + p.name + ' #' + p.id + '？')) return
    setBusy(true)
    try {
      await adminApi.deletePerson(p.id)
      toast.success('已删除神人')
    } catch (e) {
      toast.fromError(e)
    } finally {
      refresh()
      setBusy(false)
    }
  }

  return (
    <Box>
      <Stack direction="row" sx={{ mb: 2, justifyContent: 'space-between', alignItems: 'center' }}>
        <Typography variant="body2" color="text.secondary">
          共 {total} 位神人
        </Typography>
        <Button variant="contained" onClick={() => setDialog('create')}>
          新增神人
        </Button>
      </Stack>

      {error ? (
        <Alert severity="error" action={<Button onClick={() => refresh()}>重试</Button>}>
          {error}
        </Alert>
      ) : loading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}>
          <CircularProgress />
        </Box>
      ) : persons.length === 0 ? (
        <Typography color="text.secondary">暂无神人，请先新增。</Typography>
      ) : (
        <Stack spacing={1.5}>
          {persons.map((p) => (
            <Box
              key={p.id}
              role="article"
              aria-label={p.name + ' #' + p.id}
              sx={{
                display: 'flex',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 1.5,
                p: 1.5,
                bgcolor: 'background.paper',
                borderRadius: 2,
                border: '1px solid',
                borderColor: 'divider',
              }}
            >
              <Avatar src={uploadUrl(p.avatar_url)} alt={p.name}>
                {nameInitial(p.name)}
              </Avatar>
              <Box sx={{ flex: '1 1 130px', minWidth: 0, overflowWrap: 'anywhere' }}>
                <Typography>{p.name}</Typography>
                <Typography variant="caption" color="text.secondary">
                  #{p.id} · 关联 {p.quote_count ?? 0} 条语录
                </Typography>
              </Box>
              {!!p.quote_count && (
                <Button size="small" onClick={() => setTransfer(p)}>
                  转移语录
                </Button>
              )}
              <Button size="small" onClick={() => setQuotePerson(p)}>
                添加语录
              </Button>
              <IconButton size="small" onClick={() => setDialog(p)} aria-label="编辑">
                <EditIcon fontSize="small" />
              </IconButton>
              <IconButton
                size="small"
                color="error"
                disabled={busy}
                onClick={() => void handleDelete(p)}
                aria-label="删除"
              >
                <DeleteIcon fontSize="small" />
              </IconButton>
            </Box>
          ))}
        </Stack>
      )}

      <AdminPagination {...list} disabled={busy || loading} />
      {dialog && (
        <PersonDialog
          person={dialog === 'create' ? null : dialog}
          onClose={() => setDialog(null)}
          onSaved={() => {
            setDialog(null)
            refresh(dialog === 'create' ? 1 : list.page)
          }}
        />
      )}
      {transfer && (
        <TransferDialog
          person={transfer}
          close={() => setTransfer(null)}
          saved={() => {
            setTransfer(null)
            refresh()
          }}
        />
      )}
      {quotePerson && (
        <QuoteCreateDialog
          open
          person={quotePerson}
          onClose={() => setQuotePerson(null)}
          onCreated={() => {
            setQuotePerson(null)
            refresh()
          }}
        />
      )}
    </Box>
  )
}

function TransferDialog({
  person,
  close,
  saved,
}: {
  person: Person
  close: () => void
  saved: () => void
}) {
  const [target, setTarget] = useState<Person | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const toast = useToast()
  async function save() {
    if (!target || busy) return
    setBusy(true)
    try {
      toast.fromSuccess(await adminApi.transferPerson(person.id, target.id))
      saved()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '转移失败，请重试')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open onClose={busy ? undefined : close} fullWidth maxWidth="sm">
      <DialogTitle>转移语录</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          <Alert severity="warning">
            {person.name} #{person.id} 仍关联 {person.quote_count}{' '}
            条语录，暂不能删除。转移将包含所有审核状态，原人物会保留，已插入的引用不会改变。
          </Alert>
          {error && <Alert severity="error">{error}</Alert>}
          <PersonPicker
            label="转移到"
            excludeId={person.id}
            value={target}
            onChange={setTarget}
            required
          />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button disabled={busy} onClick={close}>
          取消
        </Button>
        <Button variant="contained" disabled={busy || !target} onClick={() => void save()}>
          确认转移
        </Button>
      </DialogActions>
    </Dialog>
  )
}

function PersonDialog({
  person,
  onClose,
  onSaved,
}: {
  person: Person | null
  onClose: () => void
  onSaved: () => void
}) {
  const [name, setName] = useState(person?.name ?? '')
  const [avatar, setAvatar] = useState<AvatarDraft>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function submit() {
    if (!name.trim() || lengthOf(name.trim()) > 128) return setError('名称需为 1 至 128 个字符')
    const invalid = validateAvatar(avatar)
    if (invalid) return setError(invalid)
    const form = new FormData()
    form.set('name', name.trim())
    appendAvatar(form, avatar)
    setBusy(true)
    try {
      if (person) await adminApi.updatePerson(person.id, form)
      else await adminApi.createPerson(form)
      onSaved()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '保存失败，请重试')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open onClose={busy ? undefined : onClose} fullWidth maxWidth="sm">
      <DialogTitle>{person ? '编辑神人' : '新增神人'}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          {error && <Alert severity="error">{error}</Alert>}
          <TextField
            label="名称"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            helperText="最多 128 个字符"
          />
          <AvatarFields
            name={name}
            value={avatar}
            onChange={setAvatar}
            current={person?.avatar_url}
          />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button disabled={busy} onClick={onClose}>
          取消
        </Button>
        <Button
          variant="contained"
          disabled={busy || (needsConfirmation(avatar) && !avatar.confirmed)}
          onClick={() => void submit()}
        >
          保存
        </Button>
      </DialogActions>
    </Dialog>
  )
}
