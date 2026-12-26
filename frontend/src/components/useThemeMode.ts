import { createContext, useContext } from 'react'
export type ThemePreference = 'system' | 'light' | 'dark'

type ThemeModeContextValue = {
  preference: ThemePreference
  resolvedMode: 'light' | 'dark'
  setPreference: (preference: ThemePreference) => void
}

export const STORAGE_KEY = 'shenren-theme'
export const ThemeModeContext = createContext<ThemeModeContextValue | null>(null)

export function useThemeMode() {
  const context = useContext(ThemeModeContext)
  if (!context) throw new Error('useThemeMode must be used inside ThemeModeProvider')
  return context
}
