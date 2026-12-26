import { useCallback, useEffect, useState } from 'react'
import type { Paginated } from '../api/types'
import { ApiError } from '../api/client'

export function useAdminPage<T>(
  load: (params: { page: number; page_size: number; signal: AbortSignal }) => Promise<Paginated<T>>,
) {
  const [page, setPage] = useState(1)
  const [pageSize, setSize] = useState(20)
  const [sequence, setSequence] = useState(0)
  const [data, setData] = useState<Paginated<T> | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    setLoading(true)
    load({ page, page_size: pageSize, signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return
        const last = Math.max(1, Math.ceil(result.total / pageSize))
        if (page > last) {
          setPage(last)
          return
        }
        setData(result)
        setLoading(false)
      })
      .catch((err) => {
        if (controller.signal.aborted) return
        setError(err instanceof ApiError ? err.message : '列表加载失败，请检查网络后重试')
        setLoading(false)
      })
    return () => controller.abort()
  }, [load, page, pageSize, sequence])
  const refresh = useCallback(
    (next = page) => {
      setLoading(true)
      setPage(next)
      setSequence((n) => n + 1)
    },
    [page],
  )
  const changeSize = (size: number) => {
    setPage(1)
    setSize(size)
  }
  return {
    page,
    pageSize,
    loading,
    error,
    items: data?.items ?? [],
    total: data?.total ?? 0,
    revision: data?.revision,
    setPage,
    refresh,
    changeSize,
  }
}
