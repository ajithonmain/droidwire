import { memo } from 'react'
import { useTheme } from '../lib/ThemeContext'
import type { Theme } from '../lib/theme'
import { presentChecksumStatus, RETAINED_ORIGINAL_WARNING, type ChecksumStatusProps, type ChecksumStatusTone } from '../lib/checksumStatus'

/** Tone to app theme token, applied to the decorative glyph only. textMuted is too faint on the light theme. */
const TONE_TOKEN: Record<ChecksumStatusTone, keyof Theme> = {
  neutral: 'textSecondary',
  pending: 'textSecondary',
  success: 'success',
  warning: 'warning',
  danger: 'error',
}

/**
 * Presentation-only checksum status. Non-interactive (no tab stop, no action): a later integration packet owns any
 * "Check again" control. A polite status region, never role="alert", so repeated updates do not interrupt. The
 * region is always rendered so assistive tech announces changes to its text. Meaning is carried by visible text (label and
 * description), the glyph is decorative.
 */
function ChecksumStatusImpl(props: ChecksumStatusProps) {
  const view = presentChecksumStatus(props)
  const { theme } = useTheme()
  // Tone colour is for the decorative glyph only. The light theme's success/warning tokens fail 4.5:1 for 12px text,
  // so all text uses textPrimary/textSecondary; meaning never depends on the tone colour.
  const glyphColor = theme[TONE_TOKEN[view.tone]]
  return (
    <span
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-checksum-kind={view.kind}
      style={{ display: 'inline-flex', flexDirection: 'column', gap: 2, fontSize: 12, color: theme.textSecondary }}
    >
      <span>
        <span aria-hidden="true" style={{ marginRight: 4, color: glyphColor }}>{view.glyph}</span>
        <span style={{ fontWeight: 600, color: theme.textPrimary }}>{view.label}</span>
      </span>
      <span>{view.description}</span>
      {view.retainedWarning && (
        <span data-checksum-retained="true" style={{ fontWeight: 600, color: theme.textPrimary }}>
          <span aria-hidden="true" style={{ marginRight: 4, color: theme.warning }}>!</span>
          {'Warning: '}{view.retainedWarning}
        </span>
      )}
    </span>
  )
}

export const ChecksumStatus = memo(ChecksumStatusImpl)

/**
 * The retained-original warning on its own, for rows that have no checksum summary (policy off, queued or requeued).
 * Same text and styling as the warning inside ChecksumStatus, so a row shows it exactly once either way.
 */
function RetainedOriginalNoticeImpl({ id }: { id?: string }) {
  const { theme } = useTheme()
  return (
    <span id={id} data-checksum-retained="true" style={{ fontSize: 12, fontWeight: 600, color: theme.textPrimary }}>
      <span aria-hidden="true" style={{ marginRight: 4, color: theme.warning }}>!</span>
      {'Warning: '}{RETAINED_ORIGINAL_WARNING}
    </span>
  )
}

export const RetainedOriginalNotice = memo(RetainedOriginalNoticeImpl)
