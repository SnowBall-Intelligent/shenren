import { useCallback, useEffect, useState, type ReactNode } from 'react'
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core'
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import {
  Alert,
  Tabs,
  Tab,
  FormControlLabel,
  Checkbox,
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  InputLabel,
  MenuItem,
  Select,
  Stack,
  TextField,
  Typography,
  IconButton,
  Chip,
} from '@mui/material'
import EditIcon from '@mui/icons-material/Edit'
import DeleteIcon from '@mui/icons-material/Delete'
import ArrowUpwardIcon from '@mui/icons-material/ArrowUpward'
import ArrowDownwardIcon from '@mui/icons-material/ArrowDownward'
import DragIndicatorIcon from '@mui/icons-material/DragIndicator'
import { adminApi } from '../../api'
import type { Person, Quote } from '../../api/types'
import { ApiError } from '../../api/client'
import QuoteMarkdown from '../../components/QuoteMarkdown'
import QuoteCreateDialog from './QuoteCreateDialog'
import { useToast } from '../../components/useToast'

import { useSearchParams } from 'react-router-dom'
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
import QuotePlaceFields from '../../components/QuotePlaceFields'
import { fromDatetimeLocal, toDatetimeLocal } from '../../utils/quoteTime'

const queues = {
  pending: '待审核',
  rejected: '已驳回',
  unbound: '待绑定',
  approved: '已公开',
  scheduled: '定时发布',
}
type Queue = keyof typeof queues
const reviewQueues: Queue[] = ['pending', 'rejected', 'unbound']
const listQueues: Queue[] = ['approved', 'scheduled']

export default function QuotesPage({ variant }: { variant: 'review' | 'list' }) {
  const [params, setParams] = useSearchParams()
  const options = variant === 'review' ? reviewQueues : listQueues
  const current = options.find((s) => s === params.get('queue')) ?? options[0]
  return (
    <Box>
      <Tabs
        variant="scrollable"
        allowScrollButtonsMobile
        value={current}
        onChange={(_, queue: Queue) => setParams({ queue })}
        sx={{ mb: 2, borderBottom: 1, borderColor: 'divider' }}
      >
        {options.map((value) => (
          <Tab key={value} value={value} label={queues[value]} />
        ))}
      </Tabs>
      <QuoteQueue key={current} status={current} />
    </Box>
  )
}

function QuoteQueue({ status }: { status: Queue }) {
  const toast = useToast()
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const load = useCallback(
    (params: { page: number; page_size: number; signal: AbortSignal }) =>
      adminApi.listQuotes({ ...params, status, q: query }),
    [query, status],
  )
  const list = useAdminPage<Quote>(load)
  const { items: quotes, error, loading, revision, refresh } = list
  const [approveTarget, setApproveTarget] = useState<Quote | null>(null)
  const [editing, setEditing] = useState<Quote | 'create' | null>(null)
  const [busy, setBusy] = useState(false)
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }))
  const canSort = status === 'approved' && !query && !busy && !loading
  const canAdd = listQueues.includes(status)
  const firstDue = status === 'scheduled' ? quotes[0]?.published_at : undefined
  useEffect(() => {
    if (!firstDue || loading || error || editing || approveTarget) return
    const delay = Math.max(1000, new Date(firstDue).getTime() - Date.now() + 500)
    if (delay > 2147483647) return
    const timer = window.setTimeout(() => refresh(), delay)
    return () => window.clearTimeout(timer)
  }, [firstDue, loading, error, refresh, editing, approveTarget])

  async function act(action: () => Promise<{ message?: string }>) {
    if (busy || loading) return
    setBusy(true)
    try {
      const result = await action()
      toast.fromSuccess(result)
    } catch (e) {
      toast.fromError(e)
    } finally {
      refresh()
      setBusy(false)
    }
  }
  function drag({ active, over }: DragEndEvent) {
    if (!canSort || !over || active.id === over.id) return
    const from = quotes.findIndex((row) => row.id === active.id)
    const to = quotes.findIndex((row) => row.id === over.id)
    if (from < 0 || to < 0) return
    if (!!quotes[from].pinned !== !!quotes[to].pinned) {
      toast.info('只能在同一分组内拖拽，请在修改语录时切换置顶状态')
      return
    }
    const ids = arrayMove(quotes, from, to)
      .filter((row) => row.pinned === quotes[from].pinned)
      .map((row) => row.id)
    void act(() => adminApi.reorderQuotes(ids, revision))
  }
  const afterEdit = () => {
    refresh(editing === 'create' ? 1 : list.page)
    setEditing(null)
  }
  return (
    <>
      <Stack
        direction="row"
        spacing={1}
        sx={{ mb: 2, alignItems: 'center', flexWrap: 'wrap', rowGap: 1 }}
      >
        <Box
          component="form"
          sx={{ display: 'flex', gap: 1, flex: '1 1 250px' }}
          onSubmit={(e) => {
            e.preventDefault()
            setQuery(search.trim())
            refresh(1)
          }}
        >
          <TextField
            size="small"
            label="搜索神人或内容"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            sx={{ flex: 1, minWidth: 0 }}
          />
          <Button type="submit" disabled={busy}>
            搜索
          </Button>
        </Box>
        {query && (
          <Button
            onClick={() => {
              setSearch('')
              setQuery('')
              refresh(1)
            }}
          >
            清空
          </Button>
        )}
        {canAdd && (
          <Button variant="contained" onClick={() => setEditing('create')}>
            添加语录
          </Button>
        )}
      </Stack>
      {status === 'approved' && (
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          {query
            ? '清空搜索后可以调整顺序。'
            : '仅支持同组排序。需要置顶或取消置顶时，请修改语录。'}
        </Typography>
      )}
      {status === 'scheduled' && (
        <Alert severity="info" sx={{ mb: 2 }}>
          以下语录已通过审核，将在指定时间公开，按发布时间从早到晚排列。
        </Alert>
      )}
      {status === 'unbound' && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          这些语录缺少关联人物，暂不公开。绑定后保留原审核状态。
        </Alert>
      )}
      {error ? (
        <Alert severity="error" action={<Button onClick={() => refresh()}>重试</Button>}>
          {error}
        </Alert>
      ) : loading ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}>
          <CircularProgress />
        </Box>
      ) : !quotes.length ? (
        <Typography color="text.secondary">暂无记录</Typography>
      ) : (
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={drag}>
          <SortableContext items={quotes.map((q) => q.id)} strategy={verticalListSortingStrategy}>
            <Stack spacing={2}>
              {quotes.map((q, index) => (
                <SortableQuoteCard key={q.id} id={q.id} pinned={!!q.pinned} draggable={canSort}>
                  <Stack
                    direction="row"
                    sx={{ mb: 1, alignItems: 'center', flexWrap: 'wrap', gap: 1 }}
                  >
                    <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
                      {q.person
                        ? q.person.name + ' #' + q.person.id
                        : q.proposed_person_name
                          ? q.proposed_person_name + ' · 新神人提案'
                          : '待绑定'}
                    </Typography>
                    {q.pinned && <Chip label="置顶" color="primary" size="small" />}
                    {status === 'unbound' && q.status && (
                      <Chip
                        label={q.status === 'approved' ? '已通过' : queues[q.status]}
                        size="small"
                      />
                    )}
                    <Typography variant="caption" color="text.secondary" sx={{ ml: 'auto' }}>
                      发布时间 {formatTime(q.published_at ?? q.created_at)}
                    </Typography>
                  </Stack>
                  <QuoteMarkdown content={q.content} />
                  {q.source && (
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      sx={{ display: 'block', overflowWrap: 'anywhere' }}
                    >
                      来源 · {q.source}
                    </Typography>
                  )}
                  {reviewQueues.includes(status) && (
                    <Box sx={{ mt: 1 }}>
                      <Typography variant="caption" color="text.secondary">
                        投稿时间 {formatTime(q.created_at)}
                      </Typography>
                      <PlacementSummary quote={q} />
                    </Box>
                  )}
                  <Stack
                    direction="row"
                    sx={{ gap: 0.5, mt: 1, justifyContent: 'flex-end', flexWrap: 'wrap' }}
                  >
                    {status === 'pending' && (
                      <>
                        <Button
                          size="small"
                          variant="contained"
                          disabled={busy}
                          onClick={() => setApproveTarget(q)}
                        >
                          审核通过
                        </Button>
                        <Button
                          size="small"
                          color="error"
                          disabled={busy}
                          onClick={() => void act(() => adminApi.rejectQuote(q.id))}
                        >
                          驳回
                        </Button>
                      </>
                    )}
                    {status === 'rejected' && (
                      <Button
                        disabled={busy}
                        onClick={() => void act(() => adminApi.resubmitQuote(q.id))}
                      >
                        重新送审
                      </Button>
                    )}
                    {canSort && (
                      <>
                        <IconButton
                          size="small"
                          aria-label="上移"
                          disabled={
                            index === 0 ? list.page === 1 : quotes[index - 1].pinned !== q.pinned
                          }
                          onClick={() => void act(() => adminApi.moveQuote(q.id, 'up', revision))}
                        >
                          <ArrowUpwardIcon fontSize="small" />
                        </IconButton>
                        <IconButton
                          size="small"
                          aria-label="下移"
                          disabled={
                            index === quotes.length - 1
                              ? list.page * list.pageSize >= list.total
                              : quotes[index + 1].pinned !== q.pinned
                          }
                          onClick={() => void act(() => adminApi.moveQuote(q.id, 'down', revision))}
                        >
                          <ArrowDownwardIcon fontSize="small" />
                        </IconButton>
                      </>
                    )}
                    {status === 'unbound' ? (
                      <Button disabled={busy} onClick={() => setEditing(q)}>
                        绑定神人
                      </Button>
                    ) : (
                      q.person && (
                        <IconButton
                          size="small"
                          disabled={busy}
                          aria-label="修改"
                          onClick={() => setEditing(q)}
                        >
                          <EditIcon fontSize="small" />
                        </IconButton>
                      )
                    )}
                    <IconButton
                      size="small"
                      disabled={busy}
                      aria-label="删除"
                      color="error"
                      onClick={() => {
                        if (window.confirm('确定删除这条语录？'))
                          void act(() => adminApi.deleteQuote(q.id))
                      }}
                    >
                      <DeleteIcon fontSize="small" />
                    </IconButton>
                  </Stack>
                </SortableQuoteCard>
              ))}
            </Stack>
          </SortableContext>
        </DndContext>
      )}
      <AdminPagination {...list} disabled={busy || loading} />
      {editing && (
        <QuoteCreateDialog
          open
          quote={editing === 'create' ? null : editing}
          revision={revision}
          onClose={() => {
            if (editing !== 'create') refresh()
            setEditing(null)
          }}
          onCreated={afterEdit}
        />
      )}
      {approveTarget && (
        <ApproveDialog
          quote={approveTarget}
          revision={revision}
          onClose={() => {
            setApproveTarget(null)
            refresh()
          }}
        />
      )}
    </>
  )
}

function PlacementSummary({ quote }: { quote: Quote }) {
  const target = quote.place_before_id ?? quote.place_after_id
  return (
    <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
      {target
        ? `投稿位置 · 排在「${quote.position_preview || '参考语录已不可用'}」${quote.place_before_id ? '前面' : '后面'}（${target}）`
        : '投稿位置 · 按发布时间排序'}
    </Typography>
  )
}

function SortableQuoteCard({
  id,
  pinned,
  draggable,
  children,
}: {
  id: string
  pinned: boolean
  draggable: boolean
  children: ReactNode
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
    active,
    over,
  } = useSortable({ id, disabled: !draggable, data: { pinned } })
  // Leave the original order visible while hovering over an invalid group.
  const crossesGroup = active && over && active.data.current?.pinned !== over.data.current?.pinned
  return (
    <Box
      ref={setNodeRef}
      role="article"
      data-quote-id={id}
      style={{
        transform: crossesGroup ? undefined : CSS.Transform.toString(transform),
        transition: crossesGroup ? undefined : transition,
        opacity: isDragging ? 0.65 : 1,
      }}
      sx={{
        p: 2,
        bgcolor: 'background.paper',
        borderRadius: 2,
        border: '1px solid',
        borderColor: 'divider',
        display: 'flex',
        gap: 1,
      }}
    >
      {draggable ? (
        <IconButton
          ref={setActivatorNodeRef}
          size="small"
          {...attributes}
          {...listeners}
          aria-label="拖拽排序"
          sx={{ cursor: 'grab', touchAction: 'none', alignSelf: 'flex-start', mt: 0.25 }}
        >
          <DragIndicatorIcon fontSize="small" />
        </IconButton>
      ) : null}
      <Box sx={{ flex: 1, minWidth: 0 }}>{children}</Box>
    </Box>
  )
}

function formatTime(iso: string) {
  try {
    return new Date(iso).toLocaleString('zh-CN')
  } catch {
    return iso
  }
}

function ApproveDialog({
  quote,
  revision,
  onClose,
}: {
  quote: Quote
  revision?: number
  onClose: () => void
}) {
  const [mode, setMode] = useState<'create' | 'bind'>(quote.person ? 'bind' : 'create')
  const [person, setPerson] = useState<Person | null>(quote.person)
  const [name, setName] = useState(quote.proposed_person_name ?? '')
  const [avatar, setAvatar] = useState<AvatarDraft>({
    url: quote.proposed_person_avatar_url ?? undefined,
  })
  const original = toDatetimeLocal(quote.published_at ?? quote.created_at)
  const [time, setTime] = useState(original)
  const [anchor, setAnchor] = useState<Quote | null>(null)
  const [place, setPlace] = useState<'before' | 'after'>(quote.place_after_id ? 'after' : 'before')
  const [clear, setClear] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const toast = useToast()
  const hasPosition = !!(quote.place_after_id || quote.place_before_id)
  async function submit() {
    const form = new FormData()
    if (revision != null) form.set('revision', String(revision))
    if (mode === 'bind') {
      if (!person) return setError('请选择要绑定的神人')
      form.set('person_id', String(person.id))
    } else {
      if (!name.trim() || lengthOf(name.trim()) > 128) return setError('名称需为 1 至 128 个字符')
      const invalid = validateAvatar(avatar)
      if (invalid) return setError(invalid)
      form.set('create_person_name', name.trim())
      appendAvatar(form, avatar)
    }
    if (time !== original) {
      const at = fromDatetimeLocal(time)
      if (!at) return setError('请填写有效的发布时间')
      form.set('published_at', at)
    }
    if (anchor) form.set(place === 'before' ? 'place_before_id' : 'place_after_id', anchor.id)
    else if (clear) form.set('clear_position', 'true')
    setBusy(true)
    try {
      const result = await adminApi.approveQuoteWithAvatar(quote.id, form)
      toast.success(
        result.published_at && Date.parse(result.published_at) > Date.now()
          ? '已审核通过，进入定时发布队列'
          : '审核已通过',
      )
      onClose()
    } catch (e) {
      setConflict(e instanceof ApiError && e.status === 409)
      setError(e instanceof ApiError ? e.message : '审核失败，请重试')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open onClose={busy ? undefined : onClose} fullWidth maxWidth="sm">
      <DialogTitle>审核通过</DialogTitle>
      <DialogContent dividers>
        <Stack spacing={2}>
          <QuoteMarkdown content={quote.content} />
          {!quote.person && (
            <FormControl fullWidth>
              <InputLabel id="approve-mode">处理方式</InputLabel>
              <Select
                labelId="approve-mode"
                label="处理方式"
                value={mode}
                onChange={(e) => setMode(e.target.value as 'create' | 'bind')}
              >
                <MenuItem value="create">创建新神人</MenuItem>
                <MenuItem value="bind">绑定到已有神人</MenuItem>
              </Select>
            </FormControl>
          )}
          {mode === 'bind' ? (
            <PersonPicker value={person} onChange={setPerson} label="选择神人" required />
          ) : (
            <>
              <TextField
                label="神人名称"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
              <AvatarFields proposal value={avatar} onChange={setAvatar} name={name} />
            </>
          )}
          <PlacementSummary quote={quote} />
          {hasPosition && !anchor && (
            <FormControlLabel
              control={<Checkbox checked={clear} onChange={(_, v) => setClear(v)} />}
              label="清除投稿位置，改按发布时间排序"
            />
          )}
          <QuotePlaceFields
            source="admin"
            pinnedOnly={!!quote.pinned}
            anchor={anchor}
            onAnchorChange={(v) => {
              setAnchor(v)
              setClear(false)
            }}
            place={place}
            onPlaceChange={setPlace}
            publishedAt={time}
            onPublishedAtChange={setTime}
            keepOrderHint="如需调整位置，请重新选择参考语录。未改动则沿用投稿位置。"
            publishedHint="按本地时间填写。未改动则保留原始精度，未来时间将进入定时队列。"
          />
          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button disabled={busy} onClick={onClose}>
          {conflict ? '关闭并刷新列表' : '取消'}
        </Button>
        <Button
          variant="contained"
          disabled={
            busy ||
            conflict ||
            (mode === 'create' && needsConfirmation(avatar) && !avatar.confirmed)
          }
          onClick={() => void submit()}
        >
          确认通过
        </Button>
      </DialogActions>
    </Dialog>
  )
}
