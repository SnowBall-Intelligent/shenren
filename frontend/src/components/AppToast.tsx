import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { Alert, Snackbar } from '@mui/material'
import { ApiError } from '../api/client'

import { ToastContext, type ToastSeverity, type ToastApi } from './useToast'

export function ToastProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const [toast, setToast] = useState<{ id: number; severity: ToastSeverity; message: string }>({
    id: 0,
    severity: 'success',
    message: '',
  })

  const show = useCallback((severity: ToastSeverity, message: string) => {
    if (!message) return
    // Give each notification its own full display time, including repeated successes.
    setToast((previous) => ({ id: previous.id + 1, severity, message }))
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
        key={toast.id}
        open={open}
        autoHideDuration={3000}
        onClose={handleClose}
        anchorOrigin={{ vertical: 'top', horizontal: 'right' }}
      >
        <Alert onClose={handleClose} severity={toast.severity} variant="filled" sx={{ width: '100%' }}>
          {toast.message}
        </Alert>
      </Snackbar>
    </ToastContext.Provider>
  )
}
