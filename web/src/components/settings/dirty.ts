import { createContext, useContext, useEffect } from 'react'

/**
 * Which forms inside the settings dialog currently hold unsaved edits.
 *
 * Switching rail groups remounts the body (`key={group}` in Settings.tsx), and
 * closing unmounts the whole dialog, so an edited form that has not pressed
 * Save loses its draft without a word unless the rail and the close button
 * know to ask first. A callback into a ref-backed Set keeps every keystroke in
 * a field from re-rendering the settings shell around it.
 */
export const DirtyContext = createContext<(id: string, dirty: boolean) => void>(() => {})

export function useSettingsDirty(id: string, dirty: boolean): void {
  const report = useContext(DirtyContext)
  useEffect(() => {
    report(id, dirty)
    return () => report(id, false)
  }, [report, id, dirty])
}
