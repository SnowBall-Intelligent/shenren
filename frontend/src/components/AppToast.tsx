import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { Alert, Snackbar } from '@mui/material'
import { ApiError } from '../api/client'

import { ToastContext, type ToastSeverity, type ToastApi } from './useToast'

export function ToastProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const [severity, setSeverity] = useState<ToastSeverity>('success')
  const [message, setMessage] = useState('')

  const show = useCallback((next: ToastSeverity, nextMessage: string) => {
    if (!nextMessage) return
    setSeverity(next)
    setMessage(nextMessage)
    setOpen(true)
  }, [])

  const api = useMemo<ToastApi>(
    () => ({
      success: (m) => show('success', m),
      error: (m) => show('error', m),
      info: (m) => show('info', m),
      fromSuccess: (data) => {
        if (data?.message) show('success', data.message)
      },
      fromError: (err) => {
        if (err instanceof ApiError && err.message) {
          show('error', err.message)
          return
        }
        if (err instanceof TypeError) {
          show('error', '网络请求失败，请检查连接后重试')
          return
        }
        if (err instanceof Error && err.message) {
          show('error', err.message)
        }
      },
    }),
    [show],
  )

  const handleClose = (_?: unknown, reason?: string) => {
    if (reason === 'clickaway') return
    setOpen(false)
  }

  return (
    <ToastContext.Provider value={api}>
      {children}
      <Snackbar
        open={open}
        autoHideDuration={3000}
        onClose={handleClose}
        anchorOrigin={{ vertical: 'top', horizontal: 'right' }}
      >
        <Alert onClose={handleClose} severity={severity} variant="filled" sx={{ width: '100%' }}>
          {message}
        </Alert>
      </Snackbar>
    </ToastContext.Provider>
  )
}
