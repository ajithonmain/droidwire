import React, { useCallback, useEffect, useMemo, useState } from 'react'
import type { DeviceContext, DuEntry } from '@droidwire/shared'
import { formatSize } from '../lib/format'
import { useTheme } from '../lib/ThemeContext'

/** Squarified treemap of folder sizes; click a folder to look inside. */

interface TreemapRect extends DuEntry {
  x: number
  y: number
  w: number
  h: number
}

function layoutTreemap(items: DuEntry[], width: number, height: number): TreemapRect[] {
  const positive = items.filter(i => i.bytes > 0)
  const total = positive.reduce((s, i) => s + i.bytes, 0)
  if (total <= 0 || width <= 0 || height <= 0) return []
  const scaled = positive.map(i => ({ item: i, area: (i.bytes / total) * width * height }))

  const rects: TreemapRect[] = []
  let x = 0, y = 0, rw = width, rh = height
  let row: typeof scaled = []
  let i = 0

  const worst = (r: typeof scaled, length: number): number => {
    const sum = r.reduce((s, e) => s + e.area, 0)
    const max = Math.max(...r.map(e => e.area))
    const min = Math.min(...r.map(e => e.area))
    const s2 = sum * sum
    const l2 = length * length
    return Math.max((l2 * max) / s2, s2 / (l2 * min))
  }

  const layoutRow = (r: typeof scaled): void => {
    const sum = r.reduce((s, e) => s + e.area, 0)
    if (rw >= rh) {
      const stripW = sum / rh
      let cy = y
      for (const e of r) {
        const ih = e.area / stripW
        rects.push({ ...e.item, x, y: cy, w: stripW, h: ih })
        cy += ih
      }
      x += stripW
      rw -= stripW
    } else {
      const stripH = sum / rw
      let cx = x
      for (const e of r) {
        const iw = e.area / stripH
        rects.push({ ...e.item, x: cx, y, w: iw, h: stripH })
        cx += iw
      }
      y += stripH
      rh -= stripH
    }
  }

  while (i < scaled.length) {
    const length = Math.min(rw, rh)
    if (row.length === 0 || worst([...row, scaled[i]], length) <= worst(row, length)) {
      row.push(scaled[i])
      i++
    } else {
      layoutRow(row)
      row = []
    }
  }
  if (row.length > 0) layoutRow(row)
  return rects
}

const STORAGE_ROOT = '/storage/emulated/0'

export function FolderSizes({ context }: { context: DeviceContext | null }) {
  const { theme } = useTheme()
  const [path, setPath] = useState(STORAGE_ROOT)
  const [entries, setEntries] = useState<DuEntry[] | null>(null)
  const [totalBytes, setTotalBytes] = useState(0)
  const [error, setError] = useState<string | null>(null)
  // Cache per path so going back up is instant
  const cacheRef = React.useRef(new Map<string, { entries: DuEntry[]; totalBytes: number }>())

  const load = useCallback(
    (p: string) => {
      setPath(p)
      setError(null)
      const cached = cacheRef.current.get(p)
      if (cached) {
        setEntries(cached.entries)
        setTotalBytes(cached.totalBytes)
        return
      }
      setEntries(null)
      window.droidwire
        .duChildren(p, context ?? undefined)
        .then(res => {
          cacheRef.current.set(p, res)
          setEntries(res.entries)
          setTotalBytes(res.totalBytes)
        })
        .catch(e => setError(e instanceof Error ? e.message : 'Scan failed'))
    },
    [context]
  )

  useEffect(() => {
    cacheRef.current.clear()
    load(STORAGE_ROOT)
  }, [load])

  const MAP_W = 660
  const MAP_H = 300
  const rects = useMemo(() => (entries ? layoutTreemap(entries.slice(0, 40), MAP_W, MAP_H) : []), [entries])

  // Deterministic shade per entry - accent for dirs, muted for the files block
  const fillFor = (r: TreemapRect, idx: number): string => {
    if (!r.isDir) return theme.surfaceHover
    const alphas = [0.55, 0.42, 0.32, 0.25, 0.19, 0.14, 0.1]
    const a = alphas[Math.min(idx, alphas.length - 1)]
    return `rgba(0, 216, 74, ${a})`
  }

  const crumbs = path.startsWith(STORAGE_ROOT)
    ? [STORAGE_ROOT, ...path.slice(STORAGE_ROOT.length).split('/').filter(Boolean)]
    : path.split('/').filter(Boolean)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <nav
        aria-label="Storage path breadcrumbs"
        style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '12px 20px 8px', flexWrap: 'wrap' }}
      >
        {crumbs.map((c, i) => {
          const target = i === 0 ? STORAGE_ROOT : STORAGE_ROOT + '/' + crumbs.slice(1, i + 1).join('/')
          const label = i === 0 ? 'Internal Storage' : c
          const isLast = i === crumbs.length - 1
          return (
            <React.Fragment key={target}>
              {i > 0 && (
                <span aria-hidden="true" style={{ fontSize: '12px', color: theme.textMuted }}>
                  /
                </span>
              )}
              {isLast ? (
                <span
                  aria-current="location"
                  style={{
                    fontSize: '13px',
                    fontWeight: 600,
                    color: theme.textPrimary,
                  }}
                >
                  {label}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => load(target)}
                  style={{
                    background: 'none',
                    border: 'none',
                    padding: 0,
                    fontSize: '13px',
                    fontWeight: 400,
                    color: theme.accent,
                    cursor: 'pointer',
                  }}
                >
                  {label}
                </button>
              )}
            </React.Fragment>
          )
        })}
        <span style={{ flex: 1 }} />
        {entries !== null && (
          <span style={{ fontSize: '12px', color: theme.textMuted }}>{formatSize(totalBytes)} total</span>
        )}
      </nav>

      <div style={{ flex: 1, overflowY: 'auto', padding: '0 20px 16px' }}>
        {error ? (
          <p role="alert" style={{ fontSize: '13px', color: theme.error, padding: '12px 0' }}>
            {error}
          </p>
        ) : entries === null ? (
          <p role="status" aria-live="polite" style={{ fontSize: '13px', color: theme.textMuted, padding: '12px 0' }}>
            Measuring folder sizes… this can take a while on large folders.
          </p>
        ) : entries.length === 0 ? (
          <p style={{ fontSize: '13px', color: theme.textMuted, padding: '12px 0' }}>Empty folder.</p>
        ) : (
          <>
            <div
              style={{
                position: 'relative',
                width: `${MAP_W}px`,
                height: `${MAP_H}px`,
                maxWidth: '100%',
                borderRadius: '8px',
                overflow: 'hidden',
                border: `1px solid ${theme.border}`,
              }}
            >
              {rects.map((r, idx) => (
                <div
                  key={r.path + r.name}
                  role={r.isDir ? 'button' : undefined}
                  tabIndex={r.isDir ? 0 : undefined}
                  aria-label={r.isDir ? `Inspect folder ${r.name}, ${formatSize(r.bytes)}` : undefined}
                  onClick={() => {
                    if (r.isDir) load(r.path)
                  }}
                  onKeyDown={e => {
                    if (r.isDir && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault()
                      load(r.path)
                    }
                  }}
                  title={`${r.name} - ${formatSize(r.bytes)}`}
                  style={{
                    position: 'absolute',
                    left: `${r.x}px`,
                    top: `${r.y}px`,
                    width: `${Math.max(0, r.w - 1)}px`,
                    height: `${Math.max(0, r.h - 1)}px`,
                    background: fillFor(r, idx),
                    cursor: r.isDir ? 'pointer' : 'default',
                    overflow: 'hidden',
                    boxSizing: 'border-box',
                    padding: '4px 6px',
                  }}
                >
                  {r.w > 60 && r.h > 26 && (
                    <>
                      <div
                        style={{
                          fontSize: '11px',
                          fontWeight: 600,
                          color: theme.textPrimary,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {r.name}
                      </div>
                      {r.h > 40 && (
                        <div style={{ fontSize: '10px', color: theme.textSecondary }}>{formatSize(r.bytes)}</div>
                      )}
                    </>
                  )}
                </div>
              ))}
            </div>

            <div style={{ marginTop: '12px' }}>
              {entries.slice(0, 12).map(e => {
                const pct = totalBytes > 0 ? (e.bytes / totalBytes) * 100 : 0
                return (
                  <div
                    key={e.path + e.name}
                    role={e.isDir ? 'button' : undefined}
                    tabIndex={e.isDir ? 0 : undefined}
                    aria-label={e.isDir ? `Inspect folder ${e.name}, ${formatSize(e.bytes)}` : undefined}
                    onClick={() => {
                      if (e.isDir) load(e.path)
                    }}
                    onKeyDown={ev => {
                      if (e.isDir && (ev.key === 'Enter' || ev.key === ' ')) {
                        ev.preventDefault()
                        load(e.path)
                      }
                    }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '10px',
                      padding: '5px 0',
                      borderBottom: `1px solid ${theme.border}`,
                      cursor: e.isDir ? 'pointer' : 'default',
                    }}
                  >
                    <span
                      style={{
                        fontSize: '13px',
                        color: e.isDir ? theme.textPrimary : theme.textMuted,
                        flex: 1,
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {e.name}
                    </span>
                    <div
                      style={{
                        width: '120px',
                        height: '4px',
                        background: theme.surfaceHover,
                        borderRadius: '2px',
                        overflow: 'hidden',
                        flexShrink: 0,
                      }}
                    >
                      <div style={{ width: `${pct}%`, height: '100%', background: theme.accent, borderRadius: '2px' }} />
                    </div>
                    <span
                      style={{
                        fontSize: '12px',
                        color: theme.textMuted,
                        width: '70px',
                        textAlign: 'right',
                        flexShrink: 0,
                      }}
                    >
                      {formatSize(e.bytes)}
                    </span>
                  </div>
                )
              })}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
