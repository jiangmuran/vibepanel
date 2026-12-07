import { afterEach, describe, expect, it, vi } from 'vitest'

import { loadDeck } from './load'
import { SLIDES_MAX_BYTES } from './step'

afterEach(() => vi.unstubAllGlobals())

describe('loadDeck', () => {
  it('stops reading at the cap, whatever the response claims, and cancels the rest', async () => {
    // A file that grows while it is read: chunks of a megabyte, to 16 MB
    // past the cap. Not forever: with the cap gone, a stream without end is
    // a test that fills the machine's memory before it fails.
    const chunks = SLIDES_MAX_BYTES / (1 << 20) + 16
    let pulled = 0
    let cancelled = false
    const chunk = new Uint8Array(1 << 20)
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++
        if (pulled > chunks) c.close()
        else c.enqueue(chunk)
      },
      cancel() {
        cancelled = true
      },
    })
    vi.stubGlobal('fetch', async () => new Response(body, { headers: { 'Content-Length': '1000' } }))
    await expect(loadDeck('/x')).rejects.toThrow(/more than/)
    expect(cancelled).toBe(true)
    expect(pulled).toBeLessThanOrEqual(SLIDES_MAX_BYTES / (1 << 20) + 3)
  })

  it('says what the server answered when it is not the file', async () => {
    vi.stubGlobal('fetch', async () => new Response('gone', { status: 404 }))
    await expect(loadDeck('/x')).rejects.toThrow('HTTP 404')
  })
})
