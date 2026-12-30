import { useEffect, useRef, type CSSProperties, type ReactNode, type RefObject } from 'react'
import type { Theme } from './theme'
import { useTheme } from './ThemeContext'
import { Icon, type IconName } from './icons'

/** The theme as CSS variables, for suite.css. */
function themeVars(t: Theme): string {
  const vars: Record<string, string> = {
    bg: t.bg, surface: t.surface, hover: t.surfaceHover, press: t.surfaceActive, line: t.border, focus: t.borderFocus, accent: t.accent,
    dim: t.accentDim, on: t.accentText, text: t.textPrimary, text2: t.textSecondary, mute: t.textMuted, error: t.error, warn: t.warning,
    field: t.inputBg, overlay: t.overlay, shadow: t.shadow,
  }
  return `:root{${Object.entries(vars).map(([k, v]) => `--${k}:${v}`).join(';')}}`
}

export function SuiteStyle() {
  const { theme } = useTheme()
  return <style>{themeVars(theme)}</style>
}

export function IconButton({ icon, label, onClick, disabled, badge, innerRef, expanded }: {
  icon: IconName; label: string; onClick: () => void; disabled?: boolean; badge?: number; innerRef?: RefObject<HTMLButtonElement>; expanded?: boolean
}) {
  return (
    <button ref={innerRef} type="button" className="icb" aria-label={badge ? `${label}, ${badge} new` : label} aria-expanded={expanded}
      data-tip={label} onClick={onClick} disabled={disabled}>
      <Icon name={icon} />
      {!!badge && <span className="badge num">{badge > 99 ? '99' : badge}</span>}
    </button>
  )
}

export function Row({ title, sub, children, lead }: { title: ReactNode; sub?: ReactNode; children?: ReactNode; lead?: ReactNode }) {
  return (
    <div className="row">
      {lead}
      <div className="grow"><div className="cut">{title}</div>{sub && <div className="sub cut">{sub}</div>}</div>
      {children}
    </div>
  )
}

/** How every page with cards looks: its name, one line of state and what it can do, then groups. No toolbar: that is for pages with a grid. */
export function Page({ title, status, actions, children }: { title: ReactNode; status?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="page">
      <div className="scroll"><div className="form"><PageHead title={title} status={status} actions={actions} />{children}</div></div>
    </div>
  )
}

export function PageHead({ title, status, actions }: { title: ReactNode; status?: ReactNode; actions?: ReactNode }) {
  return <header className="head"><div className="grow"><h1 className="cut">{title}</h1><div className="second num">{status}</div></div>{actions}</header>
}

/** A titled card with rows, and what there is to know about it below. */
export function Group({ title, note, children }: { title?: string; note?: ReactNode; children: ReactNode }) {
  return <section>{title && <h2>{title}</h2>}<div className="grp">{children}</div>{note && <p className="note">{note}</p>}</section>
}

export function SwitchRow({ title, sub, checked, disabled, onChange }: { title: string; sub?: string; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="row">
      <span className="grow">{title}{sub && <span className="sub" style={{ display: 'block' }}>{sub}</span>}</span>
      <input className="sw" type="checkbox" role="switch" disabled={disabled} checked={checked} onChange={e => onChange(e.target.checked)} />
    </label>
  )
}

/** Something that needs attention, or went wrong. */
export function Notice({ kind = 'info', title, children, onDismiss, dismissLabel, testId }: {
  kind?: 'info' | 'warn' | 'bad'; title?: ReactNode; children: ReactNode; onDismiss?: () => void; dismissLabel?: string; testId?: string
}) {
  return (
    <div className={`grp notice ${kind}`} role={kind === 'bad' ? 'alert' : 'status'} data-testid={testId}>
      <div className="grow">{title && <b>{title}</b>}<div>{children}</div></div>
      {onDismiss && <button type="button" className="btn" aria-label={dismissLabel} onClick={onDismiss}>Dismiss</button>}
    </div>
  )
}

/** A key of the phone, with its name below. */
export function KeyButton({ icon, label, name = label, onClick, disabled, testId }: { icon: ReactNode; label: string; name?: string; onClick: () => void; disabled?: boolean; testId?: string }) {
  return <button type="button" className="keyb" aria-label={name} data-testid={testId} disabled={disabled} onClick={onClick}>{icon}<span>{label}</span></button>
}

export function Segments<T extends string>({ value, options, onChange, label, disabled }: { value: T; options: [T, string][]; onChange: (v: T) => void; label: string; disabled?: boolean }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map(([id, text]) => <button key={id} type="button" disabled={disabled} aria-pressed={value === id} onClick={() => onChange(id)}>{text}</button>)}
    </div>
  )
}

/** A modal dialog. The browser keeps focus inside, closes it on Escape and gives focus back afterwards. */
export function Sheet({ label, className = '', onClose, children }: { label: string; className?: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current
    if (d && !d.open) d.showModal()
    return () => d?.close()
  }, [])
  return (
    <dialog ref={ref} role="dialog" aria-modal="true" aria-label={label} className={`sheet ${className}`}
      onCancel={e => { e.preventDefault(); onClose() }}
      onMouseDown={e => { if (e.target === e.currentTarget) { const r = e.currentTarget.getBoundingClientRect(); if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) onClose() } }}>
      {children}
    </dialog>
  )
}

/** Hangs under a header button; closes on Escape, a click elsewhere, or when the window loses focus. */
export function Popover({ anchor, label, onClose, children }: { anchor: RefObject<HTMLElement>; label: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const away = (e: MouseEvent): void => {
      if (e.target instanceof Node && !ref.current?.contains(e.target) && !anchor.current?.contains(e.target)) onClose()
    }
    const key = (e: KeyboardEvent): void => { if (e.key === 'Escape') { e.preventDefault(); onClose(); anchor.current?.focus() } }
    document.addEventListener('mousedown', away, true)
    document.addEventListener('keydown', key, true)
    window.addEventListener('blur', onClose)
    return () => { document.removeEventListener('mousedown', away, true); document.removeEventListener('keydown', key, true); window.removeEventListener('blur', onClose) }
  }, [anchor, onClose])
  const at = anchor.current?.getBoundingClientRect()
  const style = { top: (at?.bottom ?? 40) + 7, right: Math.max(10, window.innerWidth - (at?.right ?? 0) - 60), WebkitAppRegion: 'no-drag' } as CSSProperties
  return <div ref={ref} className="pop" role="group" aria-label={label} style={style}>{children}</div>
}

export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
