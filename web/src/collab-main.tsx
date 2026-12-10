import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'
import { GuestApp } from './components/collab/guest/GuestApp'
import { realTransport } from './components/collab/guest/transport'
import { watchSystemTheme } from './components/theme'

/**
 * The guest page's own root (docs/collab.md): served at /c/, built as its own
 * entry, and importing nothing that talks to the panel's API or socket.
 * collab-entry.test.ts holds that last part.
 */
const root = document.getElementById('root')
if (!root) throw new Error('missing #root')
watchSystemTheme()
createRoot(root).render(
  <StrictMode>
    <GuestApp transport={realTransport} />
  </StrictMode>,
)
