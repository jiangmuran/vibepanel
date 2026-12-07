import { readPptx } from './pptx'
import type { Deck } from './model'
import { SLIDES_MAX_BYTES } from './step'

/**
 * Fetches a deck from the download route and reads it. The download, not the
 * inline route: the bytes are never anything the browser renders, they are
 * read by readPptx and drawn by SlidesView. Stopped at SLIDES_MAX_BYTES
 * however large the response says it is, since a file an agent is still
 * writing grows between the size the tree showed and the read.
 */
export async function loadDeck(url: string, signal?: AbortSignal): Promise<Deck> {
  const res = await fetch(url, { signal })
  if (!res.ok || !res.body) {
    await res.arrayBuffer().catch(() => {})
    throw new Error(`HTTP ${res.status}`)
  }
  const reader = res.body.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > SLIDES_MAX_BYTES) {
      await reader.cancel().catch(() => {})
      throw new Error(`more than ${SLIDES_MAX_BYTES} bytes`)
    }
    parts.push(value)
  }
  const buf = new Uint8Array(total)
  let o = 0
  for (const p of parts) {
    buf.set(p, o)
    o += p.length
  }
  return readPptx(buf)
}

export { outline } from './pptx'
