import { useState, useEffect, useRef, useCallback } from 'react'
import type { ConnectionStatus, StorageInfo } from '@droidwire/shared'
import { getStorage } from '../lib/api'

export interface DeviceInfo {
  name: string
  battery: number
  serial: string
}

const POLL_CONNECTED_MS = 5000
const POLL_DISCONNECTED_MS = 3000

export interface AdbDevice {
  serial: string
  state: string
  model: string
}

export function useDevice() {
  const [status, setStatus] = useState<ConnectionStatus>('connecting')
  const [device, setDevice] = useState<DeviceInfo | null>(null)
  const [devices, setDevices] = useState<AdbDevice[]>([])
  const [storage, setStorage] = useState<StorageInfo | null>(null)
  const [safeToUnplug, setSafeToUnplug] = useState(false)
  const [issues, setIssues] = useState<{ serial: string; state: string }[]>([])

  const mounted = useRef(true)
  const pauseUntil = useRef(0)
  const deviceRef = useRef<DeviceInfo | null>(null)
  const intervalRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Keep ref in sync with state (avoids check() recreating on every device change)
  const setDeviceSync = (d: DeviceInfo | null) => {
    deviceRef.current = d
    setDevice(d)
  }

  const scheduleNext = useCallback((connected: boolean) => {
    if (intervalRef.current) clearTimeout(intervalRef.current)
    if (!mounted.current) return
    intervalRef.current = setTimeout(check, connected ? POLL_CONNECTED_MS : POLL_DISCONNECTED_MS)
  }, [])

  const check = useCallback(async () => {
    if (!mounted.current) return
    if (Date.now() < pauseUntil.current) {
      scheduleNext(false)
      return
    }
    try {
      const res = await window.droidwire.getDevices()
      if (!mounted.current) return

      const online = res.devices.filter(d => d.state === 'device')
      setDevices(online)
      setIssues(res.issues ?? [])
      if (online.length === 0 || !res.active) {
        setStatus('disconnected')
        setDeviceSync(null)
        setStorage(null)
        scheduleNext(false)
        return
      }

      // Refetch storage on first connect and whenever the active device changes
      const serialChanged = deviceRef.current?.serial !== res.active
      const info = await window.droidwire.getDeviceInfo()
      if (!mounted.current) return

      setDeviceSync({ name: info.name, battery: info.battery, serial: res.active })
      setStatus('connected')

      if (serialChanged) {
        getStorage().then(s => { if (mounted.current) setStorage(s) }).catch(() => {})
      }
      scheduleNext(true)
    } catch {
      if (mounted.current) {
        setStatus('disconnected')
        setDeviceSync(null)
        scheduleNext(false)
      }
    }
  }, [scheduleNext])

  useEffect(() => {
    mounted.current = true
    check()
    return () => {
      mounted.current = false
      if (intervalRef.current) clearTimeout(intervalRef.current)
    }
  }, [check])

  const disconnect = useCallback(() => {
    // Eject stops polling entirely - no auto-reconnect while the phone stays
    // plugged in. rescan() (user picking a connection again) resumes.
    pauseUntil.current = Infinity
    setDeviceSync(null)
    setStorage(null)
    setStatus('disconnected')
    setSafeToUnplug(true)
    setTimeout(() => {
      if (mounted.current) setSafeToUnplug(false)
    }, 3000)
  }, [])

  const rescan = useCallback(() => {
    // A user-initiated rescan also brings back individually ejected devices
    window.droidwire.unejectAll().catch(() => {})
    pauseUntil.current = 0
    if (intervalRef.current) clearTimeout(intervalRef.current)
    check()
  }, [check])

  const selectDevice = useCallback(async (serial: string) => {
    await window.droidwire.setDevice(serial)
    pauseUntil.current = 0
    if (intervalRef.current) clearTimeout(intervalRef.current)
    check()
  }, [check])

  // Eject one device of several - the poll switches to the next one
  const ejectDevice = useCallback(async (serial: string) => {
    await window.droidwire.ejectDevice(serial)
    pauseUntil.current = 0
    if (intervalRef.current) clearTimeout(intervalRef.current)
    check()
  }, [check])

  const refreshStorage = useCallback(() => {
    getStorage().then(s => { if (mounted.current) setStorage(s) }).catch(() => {})
  }, [])

  return { refreshStorage, status, device, devices, issues, storage, safeToUnplug, disconnect, rescan, selectDevice, ejectDevice }
}
