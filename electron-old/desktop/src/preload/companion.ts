import { contextBridge, ipcRenderer } from 'electron'

// Preload for the companion bar window only. It exposes exactly one method that forwards one of three fixed action
// names; the session is held by the main process and never passes through here.
const ACTIONS = ['back', 'home', 'recents'] as const
type Action = (typeof ACTIONS)[number]

contextBridge.exposeInMainWorld('companion', {
  nav: (action: Action): Promise<unknown> => {
    if (!(ACTIONS as readonly string[]).includes(action)) return Promise.reject(new Error('invalid action'))
    return ipcRenderer.invoke('companion:nav', action)
  },
})
