import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import MyLocationIcon from '@mui/icons-material/MyLocation'
import CloseIcon from '@mui/icons-material/Close'
import {
  Box,
  Button,
  IconButton,
  Paper,
  Stack,
  Tooltip,
  Typography,
  useMediaQuery,
  useTheme,
} from '@mui/material'
import type { Quote } from '../api/types'
import { formatQuotePublishedAt, quoteSummary } from '../utils/quoteTime'

interface QuoteTimelineProps {
  quotes: Quote[]
  activeIndex: number
  onLocate: (index: number) => void
}

const RAIL_HEIGHT = 250
const OVERSCAN = 16

function markerWidth(distance: number, mobile: boolean) {
  const widths = mobile ? [19, 16, 13, 10, 8] : [26, 21, 17, 14, 12]
  return widths[Math.min(distance, widths.length - 1)] ?? widths[widths.length - 1]
}

function personName(quote: Quote) {
  return quote.person?.name ?? quote.proposed_person_name ?? '未知神人'
}

function TimelinePreview({ quote, index }: { quote: Quote; index: number }) {
  return (
    <Stack spacing={0.5} sx={{ minWidth: 0 }}>
      <Typography variant="caption" sx={{ color: 'text.secondary' }}>
        #{index + 1} · {formatQuotePublishedAt(quote)}
      </Typography>
      <Typography variant="body2" sx={{ fontWeight: 600 }}>
        {personName(quote)}
      </Typography>
      <Typography variant="body2" sx={{ color: 'text.secondary', wordBreak: 'break-word' }}>
        {quoteSummary(quote.content)}
      </Typography>
    </Stack>
  )
}

export default function QuoteTimeline({ quotes, activeIndex, onLocate }: QuoteTimelineProps) {
  const theme = useTheme()
  const mobile = useMediaQuery(theme.breakpoints.down('sm'))
  const railRef = useRef<HTMLDivElement | null>(null)
  const slot = mobile ? 28 : 22
  const [scrollTop, setScrollTop] = useState(0)
  const [focused, setFocused] = useState<number | null>(null)
  const count = Math.ceil(RAIL_HEIGHT / slot) + OVERSCAN * 2
  const first = Math.min(
    Math.max(0, quotes.length - count),
    Math.max(0, Math.floor(scrollTop / slot) - OVERSCAN),
  )
  const indexes = Array.from(
    { length: Math.min(count, quotes.length - first) },
    (_, n) => first + n,
  )
  if (focused != null && focused < quotes.length && !indexes.includes(focused))
    indexes.push(focused)
  const [previewIndex, setPreviewIndex] = useState<number | null>(null)
  const railInteractionRef = useRef(false)
  const interactionTimerRef = useRef<number | null>(null)
  const scrollFrameRef = useRef(0)

  useLayoutEffect(() => {
    const rail = railRef.current
    if (!rail || railInteractionRef.current) return
    const centered = (activeIndex + 0.5) * slot - rail.clientHeight / 2
    rail.scrollTop = Math.max(0, centered)
    setScrollTop(rail.scrollTop)
  }, [activeIndex, slot])

  useEffect(() => {
    if (!mobile) {
      setPreviewIndex(null)
    }
  }, [mobile])

  useEffect(
    () => () => {
      if (interactionTimerRef.current != null) window.clearTimeout(interactionTimerRef.current)
      if (scrollFrameRef.current) window.cancelAnimationFrame(scrollFrameRef.current)
    },
    [],
  )

  const markRailInteraction = () => {
    railInteractionRef.current = true
    if (interactionTimerRef.current != null) window.clearTimeout(interactionTimerRef.current)
    interactionTimerRef.current = window.setTimeout(() => {
      railInteractionRef.current = false
    }, 180)
  }

  const handleRailScroll = () => {
    if (scrollFrameRef.current) return
    scrollFrameRef.current = window.requestAnimationFrame(() => {
      scrollFrameRef.current = 0
      const rail = railRef.current
      if (!rail) return
      setScrollTop(rail.scrollTop)
      if (!mobile || !railInteractionRef.current) return
      const centered = Math.floor((rail.scrollTop + rail.clientHeight / 2) / slot)
      setPreviewIndex(Math.max(0, Math.min(quotes.length - 1, centered)))
      markRailInteraction()
    })
  }

  const markerKey = (event: KeyboardEvent, index: number) => {
    if (event.key === 'Escape') {
      setPreviewIndex(null)
      return
    }
    const next =
      event.key === 'ArrowDown'
        ? index + 1
        : event.key === 'ArrowUp'
          ? index - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? quotes.length - 1
              : null
    if (next == null || next < 0 || next >= quotes.length) return
    event.preventDefault()
    const rail = railRef.current
    if (!rail) return
    markRailInteraction()
    rail.scrollTop = Math.max(0, (next + 0.5) * slot - rail.clientHeight / 2)
    setScrollTop(rail.scrollTop)
    setFocused(next)
    window.requestAnimationFrame(() =>
      rail
        .querySelector<HTMLButtonElement>('[data-index="' + next + '"]')
        ?.focus({ preventScroll: true }),
    )
  }

  const handleMarker = (index: number) => {
    railInteractionRef.current = false
    if (mobile) {
      setPreviewIndex(index)
    } else {
      onLocate(index)
    }
  }

  const closePreview = () => {
    setPreviewIndex(null)
  }

  const locatePreview = () => {
    railInteractionRef.current = false
    if (previewIndex != null) onLocate(previewIndex)
    closePreview()
  }

  const focusIndex = mobile && previewIndex != null ? previewIndex : activeIndex

  return (
    <>
      <Box
        ref={railRef}
        component="nav"
        aria-label="言论时间轴"
        data-testid="quote-timeline"
        sx={{
          position: 'sticky',
          top: { xs: 72, sm: 80 },
          alignSelf: 'start',
          width: '100%',
          maxHeight: `min(${RAIL_HEIGHT}px, calc(100vh - 96px))`,
          overflowY: 'auto',
          overflowX: 'hidden',
          overscrollBehavior: 'contain',
          touchAction: 'pan-y',
          scrollbarWidth: 'none',
          '&::-webkit-scrollbar': { display: 'none' },
        }}
        onWheel={markRailInteraction}
        onPointerDown={markRailInteraction}
        onKeyDown={markRailInteraction}
        onScroll={handleRailScroll}
      >
        <Box sx={{ position: 'relative', height: quotes.length * slot }}>
          {indexes.map((index) => {
            const quote = quotes[index]
            const active = index === activeIndex
            const selected = index === focusIndex
            const distance = Math.abs(index - focusIndex)
            const label = `定位到第 ${index + 1} 条言论：${personName(quote)}，${formatQuotePublishedAt(quote)}`
            const marker = (
              <Box
                key={quote.id}
                data-index={index}
                onKeyDown={(event) => markerKey(event, index)}
                onFocus={() => setFocused(index)}
                onBlur={() => setFocused(null)}
                tabIndex={index === (focused ?? activeIndex) ? 0 : -1}
                component="button"
                type="button"
                aria-label={label}
                aria-current={active ? 'step' : undefined}
                data-selected={selected ? 'true' : undefined}
                data-testid={`timeline-marker-${index + 1}`}
                onClick={() => handleMarker(index)}
                sx={{
                  appearance: 'none',
                  border: 0,
                  bgcolor: 'transparent',
                  width: '100%',
                  position: 'absolute',
                  left: 0,
                  top: index * slot,
                  height: slot,
                  p: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'flex-start',
                  cursor: 'pointer',
                  '&::before': {
                    content: '""',
                    display: 'block',
                    height: selected ? 3 : 2,
                    width: markerWidth(distance, mobile),
                    borderRadius: 1,
                    bgcolor: selected ? 'primary.main' : 'text.disabled',
                    transition: theme.transitions.create(['width', 'background-color']),
                  },
                  '&:hover::before, &:focus-visible::before': {
                    width: { xs: 19, sm: 26 },
                    bgcolor: selected ? 'primary.main' : 'text.secondary',
                  },
                  '&:focus-visible': {
                    outline: '2px solid',
                    outlineColor: 'primary.main',
                    outlineOffset: 1,
                  },
                }}
              />
            )
            return mobile ? (
              marker
            ) : (
              <Tooltip
                key={quote.id}
                placement="right"
                arrow
                title={
                  <Box sx={{ width: 260, maxWidth: 'min(260px, calc(100vw - 64px))', p: 0.5 }}>
                    <TimelinePreview quote={quote} index={index} />
                  </Box>
                }
              >
                {marker}
              </Tooltip>
            )
          })}
        </Box>
      </Box>

      {mobile && previewIndex != null && quotes[previewIndex] ? (
        <Paper
          elevation={10}
          data-testid="timeline-mobile-preview"
          role="dialog"
          aria-label={`第 ${previewIndex + 1} 条言论预览`}
          sx={{
            position: 'fixed',
            left: '50%',
            top: '50%',
            transform: 'translate(-50%, -50%)',
            zIndex: theme.zIndex.modal,
            width: 'min(320px, calc(100vw - 64px))',
            maxHeight: 'min(360px, calc(100vh - 96px))',
            overflowY: 'auto',
            p: 1.5,
            borderRadius: 2,
          }}
        >
          <Stack spacing={1.25}>
            <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1 }}>
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <TimelinePreview quote={quotes[previewIndex]} index={previewIndex} />
              </Box>
              <IconButton size="small" aria-label="关闭言论预览" onClick={closePreview}>
                <CloseIcon fontSize="small" />
              </IconButton>
            </Box>
            <Button variant="contained" startIcon={<MyLocationIcon />} onClick={locatePreview}>
              定位
            </Button>
          </Stack>
        </Paper>
      ) : null}
    </>
  )
}
