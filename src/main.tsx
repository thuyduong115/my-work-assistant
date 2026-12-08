import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { registerSW } from 'virtual:pwa-register'
import './index.css'
import App from './App'
import { seed } from './db/db'
import { initSync } from './sync/sync'
import { startPrefsSync } from './sync/prefs'
import { ErrorBoundary, reloadOnce } from './components/ErrorBoundary'

// seed first so default rows can never land on top of freshly pulled ones
void seed().finally(() => {
  if (location.hash.startsWith('#/mini')) return
  startPrefsSync()
  void initSync()
})
// Look for a new version every 30 minutes and whenever the tab comes back, so a device
// left open doesn't keep running (and syncing with) old code. autoUpdate reloads the page.
registerSW({
  immediate: true,
  onRegisteredSW(_url, reg) {
    if (!reg) return
    const check = () => void reg.update().catch(() => undefined)
    setInterval(check, 30 * 60_000)
    document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && check())
  },
})
// a page chunk from an older deploy is gone → load the new version
window.addEventListener('vite:preloadError', (e) => {
  if (reloadOnce('preload error')) e.preventDefault()
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary resetKey="root" fullScreen>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
