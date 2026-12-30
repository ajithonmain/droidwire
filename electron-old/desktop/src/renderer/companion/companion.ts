// Companion bar page. Three fixed buttons; every click sends only the action name through the one exposed method.
type Action = 'back' | 'home' | 'recents'
interface CompanionApi { nav(action: Action): Promise<{ ok: boolean; error?: { message?: string } }> }

const api = (window as unknown as { companion?: CompanionApi }).companion
const note = document.getElementById('note')
let clearTimer: ReturnType<typeof setTimeout> | undefined

function say(text: string): void {
  if (note) note.textContent = text
  if (clearTimer) clearTimeout(clearTimer)
  clearTimer = setTimeout(() => { if (note) note.textContent = '' }, 3000)
}

document.querySelectorAll<HTMLButtonElement>('button[data-action]').forEach(button => {
  button.addEventListener('click', () => {
    const action = button.dataset.action as Action
    if (!api) { say('Unavailable'); return }
    button.disabled = true
    api.nav(action)
      .then(res => { if (!res.ok) say('Not sent') })
      .catch(() => say('Not sent'))
      .finally(() => { button.disabled = false })
  })
})
