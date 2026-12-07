import { createContext } from 'react'

import type { SettingsSection } from './groups'

/**
 * The section a caller asked the dialog for, so a fold that holds it can
 * start open. Without it a deep link to a folded section lands on the right
 * rail item with the thing it promised shut away under a heading.
 *
 * Its own file because a module that exports components and a context breaks
 * vite's fast refresh for every component in it.
 */
export const OpenAtContext = createContext<SettingsSection | null>(null)
