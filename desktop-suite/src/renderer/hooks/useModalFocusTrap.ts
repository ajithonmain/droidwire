import { useEffect, useRef } from 'react'

const CANDIDATE_SELECTOR = [
  'a[href]',
  'button',
  'input:not([type="hidden"])',
  'select',
  'textarea',
  '[tabindex]',
  '[contenteditable]:not([contenteditable="false"])',
].join(', ')

function isNodeVisibleAndInteractive(el: HTMLElement, root: HTMLElement): boolean {
  if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return false
  if (el.tabIndex < 0) return false

  let current: HTMLElement | null = el
  while (current) {
    if (
      current.hidden ||
      current.hasAttribute('inert') ||
      current.getAttribute('aria-hidden') === 'true'
    ) {
      return false
    }
    const style = window.getComputedStyle(current)
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.visibility === 'collapse'
    ) {
      return false
    }
    if (current === root) break
    current = current.parentElement
  }

  const rects = el.getClientRects()
  if (rects.length === 0) return false
  return true
}

/**
 * Returns elements inside `container` that participate in sequential keyboard
 * navigation (`Tab` / `Shift+Tab`), excluding:
 * - elements with `tabIndex < 0` (such as inactive roving `[role="tab"]` buttons)
 * - disabled or `aria-disabled="true"` controls
 * - elements inside `hidden`, `[inert]`, `[aria-hidden="true"]`, `display: none`,
 *   or `visibility: hidden` ancestors
 * - elements with zero layout boxes (`getClientRects().length === 0`)
 */
export function getSequentialFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(CANDIDATE_SELECTOR))
  const valid = candidates.filter(el => isNodeVisibleAndInteractive(el, container))
  // Preserve DOM order for tabIndex === 0; sort positive tabIndex values per HTML spec
  const zeroOrder: HTMLElement[] = []
  const positiveOrder: { el: HTMLElement; tabIndex: number; idx: number }[] = []
  valid.forEach((el, idx) => {
    if (el.tabIndex > 0) {
      positiveOrder.push({ el, tabIndex: el.tabIndex, idx })
    } else {
      zeroOrder.push(el)
    }
  })
  positiveOrder.sort((a, b) => a.tabIndex - b.tabIndex || a.idx - b.idx)
  return [...positiveOrder.map(p => p.el), ...zeroOrder]
}

export interface ModalFocusTrapOptions {
  /** Called when the user presses Escape while the modal is open. */
  onClose: () => void
  /** Optional selector inside the dialog to focus first when mounted. */
  initialFocusSelector?: string
  /** Optional document-level selector to focus on unmount if the original opener was detached while the modal was open. */
  fallbackRestoreSelector?: string
}

/**
 * Traps sequential keyboard `Tab`/`Shift+Tab` focus inside a modal dialog,
 * reclaims focus if programmatic/mouse actions or subtree removals move focus
 * outside the dialog (including to `document.body`), closes on `Escape` in the
 * capture phase (preventing background listeners from reacting), and restores
 * focus to the trigger element (or `fallbackRestoreSelector`) when unmounted.
 */
export function useModalFocusTrap<T extends HTMLElement = HTMLDivElement>({
  onClose,
  initialFocusSelector,
  fallbackRestoreSelector = 'button[data-tip="Device tools"]',
}: ModalFocusTrapOptions) {
  const containerRef = useRef<T | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const fallbackRestoreSelectorRef = useRef(fallbackRestoreSelector)
  fallbackRestoreSelectorRef.current = fallbackRestoreSelector
  const lastFocusedInsideRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    const previousActive = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const container = containerRef.current

    const focusInitialOrFallback = (root: HTMLElement) => {
      const preferred =
        (initialFocusSelector && root.querySelector<HTMLElement>(initialFocusSelector)) || null
      if (preferred && isNodeVisibleAndInteractive(preferred, root)) {
        preferred.focus()
        lastFocusedInsideRef.current = preferred
        return
      }
      const focusable = getSequentialFocusableElements(root)
      const target = focusable[0] || root
      target.focus()
      if (target !== root) {
        lastFocusedInsideRef.current = target
      }
    }

    const restoreFocusInsideIfLost = () => {
      const root = containerRef.current
      if (!root || !document.contains(root)) return
      const active = document.activeElement
      if (active instanceof HTMLElement && root.contains(active) && document.contains(active)) {
        return
      }
      const last = lastFocusedInsideRef.current
      if (last && root.contains(last) && isNodeVisibleAndInteractive(last, root)) {
        last.focus()
      } else {
        focusInitialOrFallback(root)
      }
    }

    if (container) {
      focusInitialOrFallback(container)
    }

    const handleFocusIn = (e: FocusEvent) => {
      const root = containerRef.current
      if (!root) return
      const target = e.target
      if (target instanceof HTMLElement && root.contains(target)) {
        lastFocusedInsideRef.current = target
        return
      }
      // If programmatic focus or a non-closing mouse click moved focus outside
      // the modal dialog while it remains mounted, pull focus back inside.
      restoreFocusInsideIfLost()
    }

    const handleFocusOut = (e: FocusEvent) => {
      const root = containerRef.current
      if (!root) return
      const nextTarget = e.relatedTarget
      if (nextTarget instanceof HTMLElement && root.contains(nextTarget)) {
        return
      }
      queueMicrotask(restoreFocusInsideIfLost)
    }

    const observer =
      container && typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            const root = containerRef.current
            if (!root) return
            const active = document.activeElement
            if (!active || active === document.body || !(active instanceof HTMLElement) || !root.contains(active)) {
              restoreFocusInsideIfLost()
            }
          })
        : null
    if (observer && container) {
      observer.observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'hidden', 'aria-hidden', 'tabindex'] })
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      const root = containerRef.current
      if (!root) return

      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onCloseRef.current()
        return
      }

      if (e.key !== 'Tab') return

      const focusable = getSequentialFocusableElements(root)
      if (focusable.length === 0) {
        e.preventDefault()
        root.focus()
        return
      }

      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
      const activeIndex = active ? focusable.indexOf(active) : -1

      e.preventDefault()
      if (e.shiftKey) {
        if (activeIndex <= 0) {
          last.focus()
          lastFocusedInsideRef.current = last
        } else {
          const prev = focusable[activeIndex - 1]
          prev.focus()
          lastFocusedInsideRef.current = prev
        }
      } else {
        if (activeIndex === -1 || activeIndex >= focusable.length - 1) {
          first.focus()
          lastFocusedInsideRef.current = first
        } else {
          const next = focusable[activeIndex + 1]
          next.focus()
          lastFocusedInsideRef.current = next
        }
      }
    }

    document.addEventListener('focusin', handleFocusIn, true)
    document.addEventListener('focusout', handleFocusOut, true)
    window.addEventListener('keydown', handleKeyDown, true)
    return () => {
      observer?.disconnect()
      document.removeEventListener('focusin', handleFocusIn, true)
      document.removeEventListener('focusout', handleFocusOut, true)
      window.removeEventListener('keydown', handleKeyDown, true)

      const restoreTarget =
        previousActive && document.contains(previousActive)
          ? previousActive
          : (fallbackRestoreSelectorRef.current &&
              document.querySelector<HTMLElement>(fallbackRestoreSelectorRef.current)) ||
            null

      if (restoreTarget && document.contains(restoreTarget)) {
        try {
          restoreTarget.focus()
        } catch {
          // Ignore focus errors if trigger became unfocusable while modal was open
        }
      }
    }
  }, [initialFocusSelector])

  return containerRef
}
