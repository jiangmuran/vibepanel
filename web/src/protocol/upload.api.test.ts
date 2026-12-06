import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  api,
  MAX_UPLOAD_BYTES,
  UnauthorizedError,
  UnreadableFileError,
  UploadTooLargeError,
  UploadTransportError,
} from './api'

/**
 * The upload is the one call that does not go through `request`.
 *
 * It was rewritten from fetch to XMLHttpRequest for the progress bar, and
 * nothing covered it: the status handling, the 401 that returns the shell to
 * the sign-in screen, and the three ways an upload ends without a response
 * could all be deleted with every test still passing. `upload.test.ts` mocks
 * the whole api module, so it exercises none of this.
 */
class FakeXHR {
  static last: FakeXHR | null = null
  status = 0
  statusText = ''
  responseText = ''
  method = ''
  url = ''
  sent: unknown = null
  upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void } =
    {}
  onload?: () => void
  onerror?: () => void
  onabort?: () => void
  ontimeout?: () => void

  constructor() {
    FakeXHR.last = this
  }
  open(method: string, url: string) {
    this.method = method
    this.url = url
  }
  send(body: unknown) {
    this.sent = body
  }

  /** The server answered. */
  answer(status: number, body: string, statusText = '') {
    this.status = status
    this.statusText = statusText
    this.responseText = body
    this.onload?.()
  }
  /** Bytes left the browser. */
  progress(loaded: number, total: number, lengthComputable = true) {
    this.upload.onprogress?.({ lengthComputable, loaded, total })
  }
}

/**
 * The request, once it has been sent.
 *
 * Asynchronous because the upload reads every file before it opens anything
 * (see readIntoMemory), so there is no request yet when `api.upload` returns.
 */
function withFakeXHR() {
  vi.stubGlobal('XMLHttpRequest', FakeXHR as unknown as typeof XMLHttpRequest)
  return () =>
    vi.waitFor(() => {
      const xhr = FakeXHR.last
      if (!xhr?.sent) throw new Error('nothing sent a request')
      return xhr
    })
}

const file = () => new File(['x'], 'shot.png', { type: 'image/png' })

afterEach(() => {
  vi.unstubAllGlobals()
  FakeXHR.last = null
})

describe('uploading a file', () => {
  it('posts to the project and hands back the paths', async () => {
    const sent = withFakeXHR()
    const done = api.upload('p1', 'sub dir', [file()])
    const xhr = await sent()
    expect(xhr.method).toBe('POST')
    expect(xhr.url).toBe('/api/projects/p1/upload?path=sub%20dir')
    xhr.answer(200, JSON.stringify({ paths: ['/p/shot.png'] }))
    await expect(done).resolves.toEqual({ paths: ['/p/shot.png'] })
  })

  it('asks for the panel directory when told to', async () => {
    const sent = withFakeXHR()
    const done = api.upload('p1', '', [file()], 'panel')
    const xhr = await sent()
    expect(xhr.url).toContain('&dest=panel')
    xhr.answer(200, JSON.stringify({ paths: [] }))
    await done
  })

  // A 200 whose body is not the answer is a proxy in the way, not an upload of
  // nothing. `paths ?? []` reported success, and "0 files uploaded" is
  // indistinguishable from a request that really did store none.
  it('refuses a success whose body is not the answer', async () => {
    const sent = withFakeXHR()
    const done = api.upload('p1', '', [file()])
    const xhr = await sent()
    xhr.answer(200, '<html>gateway</html>', 'OK')
    await expect(done).rejects.toThrow('200 OK')
  })

  // Distinguished so the shell can return to the sign-in screen rather than
  // showing a permission error inside a panel the person cannot use.
  it('tells an expired session apart from a refusal', async () => {
    const sent = withFakeXHR()
    const done = api.upload('p1', '', [file()])
    const xhr = await sent()
    xhr.answer(401, JSON.stringify({ error: 'sign in', setupRequired: true }))
    await expect(done).rejects.toBeInstanceOf(UnauthorizedError)
  })

  it("carries the server's own message on a refusal", async () => {
    const sent = withFakeXHR()
    const done = api.upload('p1', '', [file()])
    const xhr = await sent()
    xhr.answer(409, JSON.stringify({ error: 'shot.png already exists' }))
    await expect(done).rejects.toThrow('shot.png already exists')
  })

  // Every way this ends without a response. An unsettled promise leaves the
  // "uploading…" toast on screen with its bar where it stopped, for good.
  for (const [name, kind] of [
    ['onerror', 'network'],
    ['onabort', 'aborted'],
    ['ontimeout', 'timeout'],
  ] as const) {
    it(`settles on ${name}`, async () => {
      const sent = withFakeXHR()
      const done = api.upload('p1', '', [file()])
      const xhr = await sent()
      xhr[name]?.()
      await expect(done).rejects.toBeInstanceOf(UploadTransportError)
      await expect(done).rejects.toMatchObject({ kind })
    })
  }
})

/**
 * A File with no bytes behind it: what a drop out of WinRAR or 7-Zip hands the
 * page, a path to a staging copy that is already gone or was never written
 * (docs/build-log.md, 2026-12-05). Chromium rejects the read, with
 * NotFoundError on Linux and NotReadableError on Windows; this uses the first.
 */
function vanished(name: string): File {
  const f = new File([''], name)
  Object.defineProperty(f, 'arrayBuffer', {
    value: () => Promise.reject(new DOMException('gone', 'NotFoundError')),
  })
  return f
}

describe('a dropped file is sent as bytes, never as a path', () => {
  // A File put into a FormData as it is goes out as a path the browser reopens
  // at send time. The request has to carry a copy the page already read.
  it('sends the bytes it read, not the file it was handed', async () => {
    const sent = withFakeXHR()
    const dropped = new File(['hello from an archive'], 'notes.txt', {
      type: 'text/plain',
      lastModified: 1_700_000_000_000,
    })
    // Whether the bytes were read is the observable half. A browser's FormData
    // keeps a dropped File as a path, and Node's has no paths at all, so the
    // copy in the body looks the same either way here.
    const read = vi.spyOn(dropped, 'arrayBuffer')
    const done = api.upload('p1', '', [dropped])
    const xhr = await sent()

    expect(read).toHaveBeenCalledTimes(1)
    const body = xhr.sent as FormData
    const copy = body.get('file') as File
    expect(copy.name).toBe('notes.txt')
    expect(copy.type).toBe('text/plain')
    expect(copy.lastModified).toBe(1_700_000_000_000)
    expect(await copy.text()).toBe('hello from an archive')

    xhr.answer(200, JSON.stringify({ paths: ['/p/notes.txt'] }))
    await done
  })

  // Not "the panel could not be reached", which is what the browser's failed
  // send turned into, and not a request at all.
  it('names a file it cannot read and sends nothing', async () => {
    withFakeXHR()
    const done = api.upload('p1', '', [file(), vanished('report.txt')])
    await expect(done).rejects.toBeInstanceOf(UnreadableFileError)
    await expect(done).rejects.toMatchObject({ file: 'report.txt' })
    expect(FakeXHR.last).toBeNull()
  })
})

describe('a drop over the limit', () => {
  // Read into memory first, so the size has to be checked before the read:
  // the server's own refusal arrives only after the bytes have been sent.
  it('reads nothing and sends nothing', async () => {
    withFakeXHR()
    const big = new File(['x'], 'huge.iso')
    Object.defineProperty(big, 'size', { value: MAX_UPLOAD_BYTES + 1 })
    const read = vi.spyOn(big, 'arrayBuffer')
    await expect(api.upload('p1', '', [big])).rejects.toBeInstanceOf(UploadTooLargeError)
    expect(read).not.toHaveBeenCalled()
    expect(FakeXHR.last).toBeNull()
  })

  it('counts the whole drop, not each file', async () => {
    withFakeXHR()
    const half = () => {
      const f = new File(['x'], 'half.bin')
      Object.defineProperty(f, 'size', { value: MAX_UPLOAD_BYTES / 2 + 1 })
      return f
    }
    await expect(api.upload('p1', '', [half(), half()])).rejects.toBeInstanceOf(UploadTooLargeError)
  })
})

describe('what the progress bar is told', () => {
  it('stops just short of the end until the server has answered', async () => {
    const sent = withFakeXHR()
    const seen: number[] = []
    const done = api.upload('p1', '', [file()], undefined, (f) => seen.push(f))
    const xhr = await sent()
    xhr.progress(50, 100)
    xhr.progress(100, 100)
    // The last byte leaving the browser is not the upload finishing: the
    // server still has to write the files, and a full bar puts the toast back
    // on its four-second timer.
    expect(seen).toEqual([0.5, 0.99])
    xhr.answer(200, JSON.stringify({ paths: ['/p/shot.png'] }))
    await done
    expect(seen[seen.length - 1]).toBe(1)
  })

  it('says nothing when the length is unknown', async () => {
    const sent = withFakeXHR()
    const seen: number[] = []
    const done = api.upload('p1', '', [file()], undefined, (f) => seen.push(f))
    const xhr = await sent()
    xhr.progress(50, 0, false)
    expect(seen).toEqual([])
    xhr.answer(200, JSON.stringify({ paths: [] }))
    await done
  })

  // A failed upload must not leave a full bar behind saying it worked.
  it('does not fill the bar on a failure', async () => {
    const sent = withFakeXHR()
    const seen: number[] = []
    const done = api.upload('p1', '', [file()], undefined, (f) => seen.push(f))
    const xhr = await sent()
    xhr.progress(100, 100)
    xhr.answer(500, JSON.stringify({ error: 'disk full' }))
    await expect(done).rejects.toThrow('disk full')
    expect(seen).not.toContain(1)
  })
})
