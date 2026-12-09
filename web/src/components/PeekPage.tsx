import { useCallback, useEffect, useState } from 'react'
import { ArrowLeft, Check, Clock, Copy, RefreshCw, TriangleAlert } from 'lucide-react'

import { copyTextInGesture } from '../clipboard'
import { getLang, t, useLang } from '../i18n'
import { api } from '../protocol/api'
import { SHARING_PATH } from '../routes'
import { safeText } from './text'

/**
 * What a handed-out link shows, for its owner, under a bar that says this is
 * not that link.
 *
 * The sharing page's "see this screen" used to open a fifteen-minute copy of
 * the link at the copy's own address, `/share/<token>/`, which nothing told
 * apart from the link itself. On one evening the copy went from an address bar
 * to eight people, all of whom met "this link no longer works" a quarter of an
 * hour later, and the owner met it too each time they reloaded to look at the
 * next publish. So the copy is drawn here instead: the address bar holds the
 * panel's address, which asks a stranger to sign in, and every load mints a
 * fresh copy. The bar says how long it lasts and has the real address one
 * press away, because that is what somebody here wanting to send it needs.
 *
 * The page is framed as the Preview pane frames a draft: `sandbox` with
 * scripts and nothing else, on top of the CSP the server already sends.
 */
export function PeekPage({ linkId }: { linkId: string }) {
  useLang()
  const [peek, setPeek] = useState<{ token: string; expiresAt: number } | null>(null)
  const [error, setError] = useState('')
  // The address the link was handed out at. Absent for a link made before
  // addresses were kept (the server answers 409); the bar then offers nothing
  // to copy rather than this tab's address.
  const [realURL, setRealURL] = useState('')
  const [copied, setCopied] = useState<boolean | null>(null)

  const mint = useCallback(
    () =>
      api.viewShare(linkId).then(
        (got) => {
          setError('')
          setPeek(got)
        },
        (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
      ),
    [linkId],
  )

  useEffect(() => {
    void mint()
    // Fetched now rather than on the press: a copy after an await is outside
    // the gesture, and Safari refuses it.
    void api.shareURL(linkId).then(
      (got) => setRealURL(got.url),
      () => setRealURL(''),
    )
  }, [linkId, mint])

  useEffect(() => {
    if (copied === null) return
    const timer = window.setTimeout(() => setCopied(null), 2000)
    return () => window.clearTimeout(timer)
  }, [copied])

  useEffect(() => {
    document.title = `${t('peek.title')} · vibepanel`
  })

  const until = peek
    ? new Date(peek.expiresAt * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : ''

  return (
    <div data-testid="peek-page" className="flex h-full w-full flex-col bg-bg text-ink">
      <header
        className="vp-safe-pad-top flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b-2 bg-surface px-3 py-2 text-vp-sm"
        style={{ borderBottomColor: 'var(--vp-state-waiting)' }}
      >
        <a
          href={SHARING_PATH}
          data-testid="peek-back"
          title={t('peek.back')}
          aria-label={t('peek.back')}
          className="vp-control vp-press vp-tap"
        >
          <ArrowLeft size={15} />
        </a>
        {/* The clock is the part that survives a screen without colour (red
            line 4): this is a copy that runs out. */}
        {/* A basis rather than flex-1 alone: on a phone the sentence takes a
            line of its own and the buttons wrap under it, instead of the
            buttons keeping the row and the sentence becoming a column four
            characters wide and a third of the screen tall. */}
        <span className="flex min-w-0 flex-[1_1_16rem] items-start gap-1.5 text-ink">
          <Clock size={14} className="mt-0.5 shrink-0" style={{ color: 'var(--vp-state-waiting)' }} />
          <span data-testid="peek-notice" className="min-w-0">
            {peek ? (
              <>
                {t('peek.notice', { time: until })}
                {getLang() === 'zh' ? '' : ' '}
                <strong>{t('peek.noForward')}</strong>
              </>
            ) : error ? (
              <strong>{t('peek.noForward')}</strong>
            ) : (
              <>
                {t('peek.loading')}
                {/* Chinese sentences run on; English ones want the space. */}
                {getLang() === 'zh' ? '' : ' '}
                <strong>{t('peek.noForward')}</strong>
              </>
            )}
          </span>
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {realURL && (
            <button
              type="button"
              data-testid="peek-copy"
              onClick={() => copyTextInGesture(realURL, setCopied)}
              className="vp-primary text-vp-sm"
            >
              {copied === true ? <Check size={12} /> : <Copy size={12} />}
              {copied === true ? t('peek.copied') : copied === false ? t('peek.copyFailed') : t('peek.copy')}
            </button>
          )}
          <button
            type="button"
            data-testid="peek-renew"
            onClick={() => void mint()}
            title={t('peek.renewWhy')}
            className="vp-outline text-vp-sm"
          >
            <RefreshCw size={12} />
            {t('peek.renew')}
          </button>
        </span>
      </header>

      {error && (
        <p
          role="alert"
          data-testid="peek-error"
          className="flex items-start gap-1.5 px-3 py-2 text-vp-sm"
          style={{ color: 'var(--vp-state-crashed)' }}
        >
          <TriangleAlert size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0">{safeText(t('peek.failed', { msg: error }))}</span>
        </p>
      )}

      {peek && (
        <iframe
          // Keyed by the token, so a renewed copy is a fresh document rather
          // than the old one polling an address that has stopped answering.
          key={peek.token}
          data-testid="peek-frame"
          title={t('peek.title')}
          src={`/share/${peek.token}/`}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          className="min-h-0 w-full flex-1 border-0"
        />
      )}
    </div>
  )
}
