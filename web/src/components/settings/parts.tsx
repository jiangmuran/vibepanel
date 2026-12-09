import { useContext, useEffect, useRef } from 'react'
import { ChevronRight } from 'lucide-react'

import type { SettingsSection } from './groups'
import { OpenAtContext } from './openAt'

/**
 * One block inside a group, and one label/value line inside a block.
 *
 * `id` is not decoration. It is the name a caller deep-links by (see
 * groups.ts), and it is written into the DOM so a check driving a browser can
 * assert that asking for a section actually put it on screen — which is the
 * one thing the rail can get wrong in a way nobody notices: the dialog opens,
 * something is shown, and it is not what the notice promised.
 */
export function Section({
  id,
  title,
  children,
}: {
  id: SettingsSection
  title: string
  children: React.ReactNode
}) {
  return (
    <section data-section={id} className="@container mb-6 last:mb-0">
      <h3 className="mb-2 text-vp-base font-semibold tracking-tight text-ink">{title}</h3>
      {children}
    </section>
  )
}

export function Row({
  label,
  value,
  tone = 'normal',
}: {
  label: string
  value: string
  tone?: 'normal' | 'warn' | 'bad'
}) {
  return (
    <div className="flex items-baseline gap-3 border-b border-hairline py-1.5 last:border-0">
      <span className="shrink-0 text-vp-sm text-ink-2" style={{ width: 'clamp(6.5rem, 24cqi, 9.5rem)' }}>{label}</span>
      <span
        className={`tabular min-w-0 flex-1 truncate text-vp-base ${
          tone === 'bad' ? 'text-danger-ink' : tone === 'warn' ? 'text-warn-ink' : 'text-ink'
        }`}
        title={value}
      >
        {value}
      </span>
    </div>
  )
}

/**
 * What is rarely touched, under one line that says what it holds.
 *
 * `<details>`, not a state flag: the contents stay in the DOM, so a section's
 * `data-section` still answers a check asking whether the dialog drew it, and
 * the browser's own find-in-page opens it.
 */
export function Fold({
  id,
  title,
  sections,
  children,
}: {
  id: string
  title: string
  /** The sections inside, so a deep link to one of them opens the fold. */
  sections: SettingsSection[]
  children: React.ReactNode
}) {
  const at = useContext(OpenAtContext)
  const ref = useRef<HTMLDetailsElement>(null)
  const here = at !== null && sections.includes(at)
  // Opening it is half of arriving. The startup fold is at the bottom of its
  // group, under three sections, so a link that only opened it opened it
  // off-screen and the page looked as though the link did nothing.
  useEffect(() => {
    if (!here) return
    const target = ref.current?.querySelector(`[data-section="${at}"]`) ?? ref.current
    target?.scrollIntoView({ block: 'start' })
  }, [here, at])
  return (
    <details
      ref={ref}
      data-testid={`settings-fold-${id}`}
      open={here}
      className="group mb-6 rounded-vp border border-hairline last:mb-0"
    >
      <summary className="vp-press flex cursor-pointer list-none items-center gap-2 rounded-vp px-3.5 py-2.5 text-vp-base font-semibold tracking-tight text-ink [&::-webkit-details-marker]:hidden">
        <ChevronRight
          size={14}
          aria-hidden="true"
          className="shrink-0 text-ink-3 transition-transform duration-200 ease-vp group-open:rotate-90"
        />
        {title}
      </summary>
      <div className="border-t border-hairline px-3.5 pt-4 pb-3.5">{children}</div>
    </details>
  )
}

/**
 * A set of options read side by side, as radios on one wrapping line.
 *
 * The settings had stacked each option on its own line, so three questions of
 * three answers each were nine lines tall and read as one undivided list.
 * Real radios rather than buttons: the checks `.check()` them, and a radio is
 * what a screen reader announces as "one of four".
 */
export function Choices<T extends string | number>({
  name,
  value,
  options,
  onChange,
  testid,
  legend,
  disabled,
}: {
  name: string
  value: T | null
  options: { value: T; label: string }[]
  onChange: (v: T) => void
  /** Prefix: each radio is `${testid}-${value}`. */
  testid: string
  legend: string
  disabled?: boolean
}) {
  return (
    <fieldset className="min-w-0">
      <legend className="sr-only">{legend}</legend>
      <div className="flex flex-wrap gap-x-4 gap-y-1.5">
        {options.map((o) => (
          <label key={String(o.value)} className="vp-choice flex items-center gap-1.5 text-vp-base text-ink">
            <input
              type="radio"
              name={name}
              value={String(o.value)}
              checked={value === o.value}
              disabled={disabled}
              onChange={() => onChange(o.value)}
              data-testid={`${testid}-${String(o.value)}`}
            />
            <span>{o.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}

/**
 * One question inside a section: its label, then its answers. Beside each
 * other when the section is wide enough to read them on one line, stacked on
 * a phone. A container query, because the section is about a third of the
 * window on a laptop (AGENTS.md, "Conventions").
 */
export function Question({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1.5 border-b border-hairline py-2.5 first:pt-0 last:border-0 last:pb-0 @lg:grid-cols-[10rem_1fr] @lg:gap-4">
      <div className="text-vp-sm text-ink-2 @lg:pt-0.5">{label}</div>
      <div className="min-w-0">{children}</div>
    </div>
  )
}
