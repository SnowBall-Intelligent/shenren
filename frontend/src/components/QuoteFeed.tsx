import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Alert, Box, Button, CircularProgress, Stack, Typography } from '@mui/material'
import { publicApi } from '../api'
import type { Quote } from '../api/types'
import QuoteBubble from './QuoteBubble'
import QuoteTimeline from './QuoteTimeline'
import { ApiError } from '../api/client'

const PAGE_SIZE = 20

function headerOffset() {
  return window.innerWidth < 600 ? 72 : 80
}

type Watch = (node: HTMLDivElement, index: number, visible: (show: boolean) => void) => () => void

// Keep an addressable slot for each sequence number, but unmount expensive
// Markdown, avatars and links well outside the viewport. Preserve measured
// heights so navigating the rail never collapses earlier content.
const QuoteSlot = memo(function QuoteSlot({
  quote,
  index,
  samePerson,
  watch,
}: {
  quote: Quote
  index: number
  samePerson: boolean
  watch: Watch
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(index < PAGE_SIZE)
  const [focus, setFocus] = useState(false)
  const height = useRef(samePerson ? 76 : 114)
  const show = near || focus
  useLayoutEffect(() => {
    const node = ref.current
    if (node) return watch(node, index, setNear)
  }, [index, watch])
  useLayoutEffect(() => {
    const node = ref.current
    if (!node || !show) return
    const measure = () => {
      if (node.offsetHeight) height.current = node.offsetHeight
    }
    measure()
    const resize = new ResizeObserver(measure)
    resize.observe(node)
    return () => resize.disconnect()
  }, [show])
  return (
    <Box
      ref={ref}
      data-testid={`quote-item-${index + 1}`}
      data-quote-id={quote.id}
      role="article"
      aria-label={`第 ${index + 1} 条言论`}
      onFocusCapture={() => setFocus(true)}
      onBlurCapture={() => setFocus(false)}
      sx={{ minWidth: 0, display: 'flow-root' }}
      style={{ height: show ? undefined : height.current }}
    >
      {show ? (
        <QuoteBubble
          quote={quote}
          sequence={index + 1}
          showIdentity={!samePerson}
          tightGap={samePerson}
        />
      ) : null}
    </Box>
  )
})

export default function QuoteFeed() {
  const [quotes, setQuotes] = useState<Quote[]>([])
  const [page, setPage] = useState(0)
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [changed, setChanged] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const current = useRef<AbortController | null>(null)
  const version = useRef<string | undefined>(undefined)
  const sentinel = useRef<HTMLDivElement>(null)
  const slots = useRef(new Map<number, HTMLDivElement>())
  const selected = useRef<number | null>(null)

  const loadPage = useCallback(async (next: number) => {
    if (current.current) return
    const controller = new AbortController()
    current.current = controller
    setLoading(true)
    setError('')
    try {
      const data = await publicApi.getQuotes(next, PAGE_SIZE, undefined, {
        signal: controller.signal,
      })
      if (controller.signal.aborted) return
      if (next > 1 && data.version !== version.current) {
        setChanged(true)
        return
      }
      version.current = data.version
      if (next === 1) {
        selected.current = null
        setChanged(false)
        setActiveIndex(0)
        window.scrollTo({ top: 0, behavior: 'instant' })
      }
      setPage(data.page)
      setTotal(data.total)
      setQuotes((old) => {
        const result = new Map((next === 1 ? [] : old).map((q) => [q.id, q]))
        for (const item of data.items) result.set(item.id, item)
        return Array.from(result.values())
      })
    } catch (err) {
      if (!controller.signal.aborted)
        setError(err instanceof ApiError ? err.message : '加载失败，请检查网络后重试')
    } finally {
      if (controller === current.current) {
        current.current = null
        setLoading(false)
      }
    }
  }, [])
  useEffect(() => {
    void loadPage(1)
    return () => {
      current.current?.abort()
      current.current = null
    }
  }, [loadPage])

  const hasMore = page * PAGE_SIZE < total
  useEffect(() => {
    const node = sentinel.current
    if (!node || !hasMore || loading || error || changed) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadPage(page + 1)
      },
      { rootMargin: '240px' },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasMore, page, loading, error, changed, loadPage])

  const watch = useMemo<Watch>(() => {
    const listeners = new WeakMap<Element, (show: boolean) => void>()
    const observer = new IntersectionObserver(
      (entries) => {
        for (const item of entries) listeners.get(item.target)?.(item.isIntersecting)
      },
      { rootMargin: '1000px 0px' },
    )
    return (node, index, listener) => {
      slots.current.set(index, node)
      listeners.set(node, listener)
      observer.observe(node)
      return () => {
        observer.unobserve(node)
        listeners.delete(node)
        slots.current.delete(index)
      }
    }
  }, [])

  useEffect(() => {
    if (!quotes.length) return
    let frame = 0
    const update = () => {
      frame = 0
      if (selected.current !== null) return
      // Locate the last item starting at or above the header, including tall items.
      let lo = 0,
        hi = quotes.length
      const line = headerOffset() + 2
      while (lo < hi) {
        const middle = (lo + hi) >>> 1
        const top = slots.current.get(middle)?.getBoundingClientRect().top ?? Infinity
        if (top <= line) lo = middle + 1
        else hi = middle
      }
      setActiveIndex(Math.max(0, lo - 1))
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    const release = () => {
      selected.current = null
      schedule()
    }
    const onKey = (e: KeyboardEvent) => {
      if (['ArrowDown', 'ArrowUp', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key))
        release()
    }
    update()
    window.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', release)
    window.addEventListener('wheel', release, { passive: true })
    window.addEventListener('touchmove', release, { passive: true })
    window.addEventListener('pointerdown', release)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', release)
      window.removeEventListener('wheel', release)
      window.removeEventListener('touchmove', release)
      window.removeEventListener('pointerdown', release)
      window.removeEventListener('keydown', onKey)
      cancelAnimationFrame(frame)
    }
  }, [quotes.length])

  const locate = useCallback((index: number) => {
    const node = slots.current.get(index)
    if (!node) return
    selected.current = index
    setActiveIndex(index)
    window.scrollTo({
      top: Math.max(0, window.scrollY + node.getBoundingClientRect().top - headerOffset()),
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
        ? 'instant'
        : 'smooth',
    })
  }, [])

  const rows = useMemo(
    () =>
      quotes.map((quote, index) => (
        <QuoteSlot
          key={quote.id}
          quote={quote}
          index={index}
          watch={watch}
          samePerson={!!quote.person_id && quote.person_id === quotes[index - 1]?.person_id}
        />
      )),
    [quotes, watch],
  )
  const retry = (
    <Alert
      severity="error"
      action={
        <Button color="inherit" onClick={() => void loadPage(changed ? 1 : page + 1)}>
          重试
        </Button>
      }
    >
      {error}
    </Alert>
  )
  if (!quotes.length) {
    if (loading)
      return (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}>
          <CircularProgress size={28} />
        </Box>
      )
    if (error) return retry
    return (
      <Typography color="text.secondary" sx={{ textAlign: 'center', py: 6 }}>
        暂无已收录言论
      </Typography>
    )
  }
  return (
    <Box
      sx={{
        display: 'grid',
        gridTemplateColumns: { xs: '28px minmax(0, 1fr)', sm: '32px minmax(0, 1fr)' },
        columnGap: { xs: 0.5, sm: 1 },
        alignItems: 'start',
      }}
    >
      <QuoteTimeline quotes={quotes} activeIndex={activeIndex} onLocate={locate} />
      <Stack sx={{ minWidth: 0 }}>
        {rows}
        <Box ref={sentinel} sx={{ display: 'flex', justifyContent: 'center', py: 3 }}>
          {loading ? (
            <CircularProgress size={22} />
          ) : error ? (
            retry
          ) : changed ? (
            <Alert
              severity="info"
              action={<Button onClick={() => void loadPage(1)}>刷新列表</Button>}
            >
              言论列表已更新，请刷新后继续浏览
            </Alert>
          ) : !hasMore ? (
            <Typography variant="caption" color="text.secondary">
              没有更多了
            </Typography>
          ) : null}
        </Box>
      </Stack>
    </Box>
  )
}
