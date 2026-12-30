import { useState, useEffect, useMemo } from 'react'
import type { InstalledApp, DeviceContext } from '@droidwire/shared'
import { useTheme } from '../lib/ThemeContext'

export interface AppsPanelProps {
  onExportApk: (apkPath: string, fileName: string) => void
  context: DeviceContext | null
}

export function AppsPanel({ onExportApk, context }: AppsPanelProps) {
  const { theme } = useTheme()
  const [apps, setApps] = useState<InstalledApp[] | null>(null)
  const [includeSystem, setIncludeSystem] = useState(false)
  const [query, setQuery] = useState('')
  const [exported, setExported] = useState<Set<string>>(new Set())
  const [launching, setLaunching] = useState<string | null>(null)
  const [statusMessage, setStatusMessage] = useState('')
  const [launchError, setLaunchError] = useState('')
  const [loadError, setLoadError] = useState('')

  useEffect(() => {
    let alive = true
    setApps(null)
    setLoadError('')
    setLaunchError('')
    setStatusMessage('')
    if (!context || !context.serial) {
      setLoadError('No phone selected.')
      setApps([])
      return
    }
    window.droidwire
      .listApps(includeSystem, context)
      .then(a => {
        if (alive) setApps(a)
      })
      .catch(() => {
        if (alive) {
          setApps([])
          setLoadError('Could not read apps. Check the phone connection and try again.')
        }
      })
    return () => {
      alive = false
    }
  }, [includeSystem, context])

  const filtered = useMemo(() => {
    if (!apps) return []
    const q = query.trim().toLowerCase()
    return q ? apps.filter(a => a.pkg.toLowerCase().includes(q)) : apps
  }, [apps, query])

  const handleLaunch = async (pkg: string) => {
    if (!context || !context.serial || launching) return
    setLaunching(pkg)
    setStatusMessage('')
    setLaunchError('')
    try {
      await window.droidwire.launchApp(pkg, context)
      setStatusMessage(
        `Launch command sent for ${pkg} on ${context.serial}. Unlock the phone screen if the app does not appear immediately.`
      )
    } catch (e) {
      setLaunchError(
        e instanceof Error
          ? `Could not open ${pkg}: ${e.message}`
          : `Could not open ${pkg}. The package may not expose a launchable main screen or the phone rejected the launch command.`
      )
    } finally {
      setLaunching(null)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div style={{ display: 'flex', gap: '8px', alignItems: 'center', padding: '12px 20px 10px' }}>
        <input
          type="text"
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="Filter packages"
          aria-label="Filter installed packages"
          style={{
            flex: 1,
            height: '28px',
            boxSizing: 'border-box',
            background: theme.inputBg,
            border: `1px solid ${theme.border}`,
            borderRadius: '7px',
            padding: '0 10px',
            fontSize: '13px',
            color: theme.textPrimary,
          }}
        />
        <button
          type="button"
          aria-pressed={includeSystem}
          onClick={() => setIncludeSystem(s => !s)}
          style={{
            height: '28px',
            padding: '0 10px',
            fontSize: '12px',
            whiteSpace: 'nowrap',
            background: includeSystem ? theme.accentDim : 'transparent',
            border: `1px solid ${includeSystem ? theme.borderFocus : theme.border}`,
            borderRadius: '7px',
            color: includeSystem ? theme.accent : theme.textSecondary,
            cursor: 'pointer',
          }}
        >
          {includeSystem ? 'All apps' : 'User apps'}
        </button>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', padding: '0 20px 16px' }}>
        {statusMessage && (
          <div
            role="status"
            aria-live="polite"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
              margin: '0 0 10px',
              padding: '8px 10px',
              borderRadius: '7px',
              background: theme.surfaceHover,
              border: `1px solid ${theme.border}`,
              color: theme.textSecondary,
              fontSize: '12px',
            }}
          >
            <span>{statusMessage}</span>
            <button
              type="button"
              onClick={() => setStatusMessage('')}
              aria-label="Dismiss launch status notice"
              style={{
                background: 'none',
                border: 'none',
                color: theme.textMuted,
                cursor: 'pointer',
                fontSize: '11px',
                padding: '2px 4px',
              }}
            >
              Dismiss
            </button>
          </div>
        )}

        {launchError && (
          <div
            role="alert"
            aria-live="assertive"
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              justifyContent: 'space-between',
              gap: '8px',
              margin: '0 0 10px',
              padding: '8px 10px',
              borderRadius: '7px',
              background: theme.errorDim,
              border: `1px solid ${theme.error}`,
              color: theme.error,
              fontSize: '12px',
            }}
          >
            <span>{launchError}</span>
            <button
              type="button"
              onClick={() => setLaunchError('')}
              aria-label="Dismiss launch error"
              style={{
                background: 'none',
                border: 'none',
                color: theme.error,
                cursor: 'pointer',
                fontSize: '11px',
                fontWeight: 600,
                padding: '2px 4px',
                flexShrink: 0,
              }}
            >
              Dismiss
            </button>
          </div>
        )}

        {loadError && (
          <p
            role="alert"
            style={{
              color: theme.error,
              fontSize: '13px',
              margin: '0 0 10px',
              padding: '8px 10px',
              borderRadius: '7px',
              background: theme.errorDim,
              border: `1px solid ${theme.error}`,
            }}
          >
            {loadError}
          </p>
        )}

        {apps === null ? (
          <p role="status" aria-live="polite" style={{ fontSize: '13px', color: theme.textMuted, padding: '12px 0' }}>
            Loading app list…
          </p>
        ) : filtered.length === 0 ? (
          <p style={{ fontSize: '13px', color: theme.textMuted, padding: '12px 0' }}>No apps found.</p>
        ) : (
          filtered.map(a => (
            <div
              key={a.pkg}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
                padding: '7px 0',
                borderBottom: `1px solid ${theme.border}`,
              }}
            >
              <div style={{ flex: 1, minWidth: 0 }}>
                <div
                  style={{
                    fontSize: '13px',
                    color: theme.textPrimary,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {a.pkg}
                </div>
                <div
                  style={{
                    fontSize: '11px',
                    color: theme.textMuted,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {a.apkPath}
                </div>
              </div>
              <button
                type="button"
                disabled={launching !== null || !context || !context.serial}
                aria-label={`Open ${a.pkg} on phone`}
                onClick={() => void handleLaunch(a.pkg)}
                style={{
                  flexShrink: 0,
                  height: '24px',
                  padding: '0 10px',
                  fontSize: '12px',
                  borderRadius: '6px',
                  border: `1px solid ${theme.border}`,
                  background: theme.inputBg,
                  color: theme.textPrimary,
                  cursor: launching !== null || !context || !context.serial ? 'not-allowed' : 'pointer',
                  opacity: launching !== null || !context || !context.serial ? 0.6 : 1,
                }}
              >
                {launching === a.pkg ? 'Opening…' : 'Open'}
              </button>
              <button
                type="button"
                aria-label={exported.has(a.pkg) ? `${a.pkg} APK queued for export` : `Export ${a.pkg} APK`}
                onClick={() => {
                  onExportApk(a.apkPath, `${a.pkg}.apk`)
                  setExported(prev => new Set(prev).add(a.pkg))
                }}
                style={{
                  flexShrink: 0,
                  height: '24px',
                  padding: '0 10px',
                  fontSize: '12px',
                  background: exported.has(a.pkg) ? 'transparent' : theme.accentDim,
                  border: `1px solid ${exported.has(a.pkg) ? theme.border : theme.borderFocus}`,
                  borderRadius: '6px',
                  color: exported.has(a.pkg) ? theme.textMuted : theme.accent,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                {exported.has(a.pkg) ? 'Queued' : 'Export APK'}
              </button>
            </div>
          ))
        )}
      </div>

      {apps !== null && (
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '8px',
            padding: '8px 20px',
            borderTop: `1px solid ${theme.border}`,
            fontSize: '12px',
            color: theme.textMuted,
          }}
        >
          <span>
            {filtered.length} app{filtered.length !== 1 ? 's' : ''} — exports land in the transfers panel
          </span>
          {context?.serial && <span>Phone: {context.serial}</span>}
        </div>
      )}
    </div>
  )
}
