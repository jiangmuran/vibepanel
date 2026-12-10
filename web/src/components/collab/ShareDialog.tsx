import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, Check, Copy } from 'lucide-react'

import { t, useLang } from '../../i18n'
import { copyTextInGesture } from '../../clipboard'
import { CodedError } from '../../protocol/api'
import { Presence } from '../Presence'
import { useDialogFocus } from '../useDialogFocus'
import { INPUT } from '../pages/bits'
import { useSlidingMarker } from '../useSlidingMarker'
import { LEVELS, collab } from './store'
import type { Expiry, Invite, Level } from './store'
import { LEVEL_HINT, LEVEL_ICON, LEVEL_LABEL } from './words'

const WARN = {
  background: tint(10),
  borderColor: tint(35),
}

function tint(pct: number) {
  return `color-mix(in srgb, var(--vp-state-waiting) ${pct}%, transparent)`
}

/**
 * Who, what they may do, for how long. The rest is the link.
 *
 * The four levels are the whole permission model (docs/collab.md), and each
 * gives everything the one before it does, so they are one segmented track
 * rather than four rows of equal weight. One line under it says what the
 * chosen one lets the other person do. Co-drive hands over a shell: it caps
 * the expiry at a day, and its strip is where "only while I am here" lives,
 * because no other level has typing to hold back.
 *
 * The link and the code are shown here once. The server keeps only their
 * hashes, so closing the dialog is the last chance to copy them -- which is
 * why the dialog does not close on its own after creating them.
 */
export function ShareDialog({
  open,
  sessionId,
  sessionLabel,
  narrow,
  onClose,
}: {
  open: boolean
  sessionId: string
  sessionLabel: string
  narrow: boolean
  onClose: () => void
}) {
  return createPortal(
    <Presence show={open}>
      {open && <Panel sessionId={sessionId} sessionLabel={sessionLabel} narrow={narrow} onClose={onClose} />}
    </Presence>,
    document.body,
  )
}

function Panel({ sessionId, sessionLabel, narrow, onClose }: { sessionId: string; sessionLabel: string; narrow: boolean; onClose: () => void }) {
  const lang = useLang()
  const ref = useRef<HTMLDivElement>(null)
  const track = useRef<HTMLDivElement>(null)
  // Once the request is out, Done is the only way out. The link and the
  // code are shown once and the server keeps only their hashes: an Escape
  // or a stray click after "Create link" was an invite nobody could use,
  // counting against the limit until it lapsed.
  const sealed = useRef(false)
  useDialogFocus(ref, () => {
    if (!sealed.current) onClose()
  })
  const [who, setWho] = useState('')
  const [level, setLevel] = useState<Level>('view')
  const [expiry, setExpiry] = useState<Expiry>('day')
  const [code, setCode] = useState(false)
  const [onlyOnline, setOnlyOnline] = useState(true)
  const [made, setMade] = useState<Invite | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState<'link' | 'code' | null>(null)
  const marker = useSlidingMarker(track, `${level}:${lang}`)
  const btn = narrow ? 'h-10 px-4' : 'h-8 px-3'
  const drive = level === 'drive'
  const shown: Expiry = drive && expiry === 'week' ? 'day' : expiry
  const select = `${narrow ? 'h-10' : 'h-8'} min-w-0 flex-1 rounded-vp border border-hairline bg-surface px-2 text-vp-sm text-ink disabled:opacity-60`
  const link = made ? `${location.origin}${made.path}` : ''
  const locked = made !== null || busy

  const create = () => {
    sealed.current = true
    setBusy(true)
    setError('')
    collab
      .invite(sessionId, { level, expiry: shown, label: who.trim(), code, onlyOnline: drive ? onlyOnline : false })
      .then(setMade)
      .catch((err: unknown) => {
        sealed.current = false
        setError(err instanceof CodedError && err.code === 'full' ? t('collab.full') : t('collab.failed'))
      })
      .finally(() => setBusy(false))
  }
  const copy = (what: 'link' | 'code', text: string) => {
    copyTextInGesture(text, (ok) => {
      if (!ok) return
      setCopied(what)
      setTimeout(() => setCopied((c) => (c === what ? null : c)), 1600)
    })
  }

  return (
    <div className="vp-backdrop fixed inset-0 z-50 flex items-center justify-center vp-scrim p-4" onClick={made || busy ? undefined : onClose}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby="vp-share-title"
        data-vp-modal="share"
        data-testid="share-dialog"
        onClick={(e) => e.stopPropagation()}
        className="vp-panel-in flex max-h-full w-full max-w-md flex-col overflow-hidden rounded-vp border border-hairline bg-surface shadow-xl"
      >
        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto p-4">
          <h2 id="vp-share-title" className="truncate text-vp-md font-medium text-ink">
            {t('collab.dialogTitle', { name: sessionLabel })}
          </h2>

          <input
            value={who}
            onChange={(e) => setWho(e.target.value)}
            placeholder={t('collab.whoHint')}
            aria-label={t('collab.who')}
            maxLength={40}
            disabled={locked}
            data-testid="share-label"
            className={`${INPUT} disabled:opacity-60`}
          />

          <div className="flex flex-col gap-2">
            <div
              ref={track}
              role="radiogroup"
              aria-label={t('collab.can')}
              onKeyDown={(e) => {
                // A radio group moves with the arrows, as a native one does.
                const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0
                if (step === 0 || locked) return
                e.preventDefault()
                const next = LEVELS[(LEVELS.indexOf(level) + step + LEVELS.length) % LEVELS.length]
                setLevel(next)
                track.current?.querySelector<HTMLButtonElement>(`[data-testid="share-role-${next}"]`)?.focus()
              }}
              data-marker={marker ? 'on' : 'off'}
              className="vp-segmented vp-segmented-fill"
            >
              {marker && (
                <span
                  aria-hidden="true"
                  className="vp-marker-2d"
                  style={{
                    width: marker.width,
                    height: marker.height,
                    transform: `translate3d(${marker.left}px, ${marker.top}px, 0)`,
                  }}
                />
              )}
              {LEVELS.map((l) => {
                const Icon = LEVEL_ICON[l]
                return (
                  <button
                    key={l}
                    type="button"
                    role="radio"
                    aria-checked={l === level}
                    tabIndex={l === level ? 0 : -1}
                    data-active={l === level}
                    data-testid={`share-role-${l}`}
                    disabled={locked}
                    onClick={() => setLevel(l)}
                    className={`vp-tab h-auto min-w-0 flex-1 basis-0 flex-col gap-0.5 px-1 text-vp-sm ${narrow ? 'py-2' : 'py-1.5'}`}
                  >
                    <Icon size={15} aria-hidden="true" className="vp-tab-icon" />
                    {t(LEVEL_LABEL[l])}
                  </button>
                )
              })}
            </div>
            <p className="px-0.5 text-vp-sm text-ink-3" data-testid="share-hint">
              {t(LEVEL_HINT[level])}
            </p>
            {/* The screen they open is the pane with its history, as you
                see it when you scroll up: what was printed before you
                invited them is part of what you are sharing. */}
            <p className="px-0.5 text-vp-xs text-ink-3">{t('collab.history')}</p>

            <div className="vp-fold" data-open={drive}>
              <div className="vp-fold-inner">
                <div className="flex flex-col gap-2 rounded-vp border px-3 py-2.5 text-vp-sm text-ink" style={WARN} data-testid="drive-warn">
                  <span className="flex items-start gap-2">
                    <AlertTriangle size={15} aria-hidden="true" className="mt-0.5 shrink-0" style={{ color: 'var(--ui-warn-ink)' }} />
                    {t('collab.driveWarn')}
                  </span>
                  <label className="flex items-center gap-2 pl-[23px] text-ink-2">
                    <input
                      type="checkbox"
                      role="switch"
                      checked={onlyOnline}
                      disabled={locked}
                      data-testid="share-only-online"
                      onChange={(e) => setOnlyOnline(e.target.checked)}
                    />
                    {t('collab.onlyOnline')}
                  </label>
                </div>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <select
              aria-label={t('collab.expiry')}
              value={shown}
              disabled={locked}
              data-testid="share-expiry"
              onChange={(e) => setExpiry(e.target.value as Expiry)}
              className={select}
            >
              <option value="hour">{t('collab.hour')}</option>
              <option value="day">{t('collab.day')}</option>
              <option value="week" disabled={drive}>
                {t('collab.week')}
              </option>
            </select>
            <select
              aria-label={t('collab.withPassword')}
              value={code ? 'yes' : 'no'}
              disabled={locked}
              data-testid="share-code"
              onChange={(e) => setCode(e.target.value === 'yes')}
              className={select}
            >
              <option value="no">{t('collab.noPassword')}</option>
              <option value="yes">{t('collab.withPassword')}</option>
            </select>
          </div>

          {error && (
            <p role="alert" className="text-vp-sm text-danger-ink">
              {error}
            </p>
          )}
        </div>

        <div className="flex flex-col gap-2 border-t border-hairline bg-bg/40 px-4 py-3">
          {made === null ? (
            <div className="flex justify-end gap-2">
              <button type="button" onClick={onClose} disabled={busy} className={`vp-outline text-vp-sm ${btn}`}>
                {t('collab.cancel')}
              </button>
              <button
                type="button"
                data-testid="share-create"
                onClick={create}
                disabled={busy}
                className={`vp-primary text-vp-sm ${btn}`}
              >
                {t('collab.create')}
              </button>
            </div>
          ) : (
            // The button becomes the link where it stood: same row, same
            // dialog, nothing to look for.
            <>
              <div key="link" className="vp-panel-in flex items-center gap-2">
                <code
                  data-testid="share-link"
                  className="min-w-0 flex-1 truncate rounded-md border border-hairline bg-surface px-2.5 py-2 font-mono text-vp-xs text-ink-2 select-all"
                >
                  {link}
                </code>
                <button type="button" data-testid="share-copy" onClick={() => copy('link', link)} className={`vp-primary shrink-0 text-vp-sm ${btn}`}>
                  {copied === 'link' ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                  {copied === 'link' ? t('collab.copied') : t('collab.copy')}
                </button>
              </div>
              {made.code && (
                <div className="vp-panel-in flex items-center gap-2">
                  <span className="text-vp-sm text-ink-2">{t('collab.code')}</span>
                  <code data-testid="share-code-value" className="font-mono text-vp-md font-semibold tracking-[0.2em] text-ink tabular select-all">
                    {made.code}
                  </code>
                  <button
                    type="button"
                    onClick={() => copy('code', made.code)}
                    title={t('collab.copy')}
                    aria-label={`${t('collab.copy')}: ${t('collab.code')}`}
                    className={`vp-control ml-auto shrink-0 ${narrow ? 'size-10' : 'size-8'}`}
                  >
                    {copied === 'code' ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                </div>
              )}
              <div className="flex items-center gap-2">
                <p className="min-w-0 flex-1 text-vp-xs text-ink-3">{t(made.code ? 'collab.onceCode' : 'collab.once')}</p>
                <button type="button" data-testid="share-done" onClick={onClose} className={`vp-outline shrink-0 text-vp-sm ${btn}`}>
                  {t('collab.done')}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
