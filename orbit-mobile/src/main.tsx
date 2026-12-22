import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'
import MachineShell from './components/MachineShell'
import { acceptMachineFrame } from './services/accountSession'

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/mobile/sw.js', { scope: '/mobile/' })
      .then(registration => {
        registration.update().catch(() => {})
        registration.addEventListener('updatefound', () => {
          const installing = registration.installing
          if (!installing) return
          installing.addEventListener('statechange', () => {
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              // Settings owns activation and reload sequencing. Reloading here
              // previously raced controllerchange and could reopen old code.
              console.info('Orbit update is ready in Settings')
            }
          })
        })
      })
      .catch(err => console.error('SW registration failed', err))

  })
}

const root = createRoot(document.getElementById('root')!)
if (window.parent !== window && new URLSearchParams(location.search).has('account-frame')) {
  void acceptMachineFrame().then(() => root.render(<StrictMode><App /></StrictMode>))
    .catch(() => root.render(<p role="alert">Machine access unavailable.</p>))
} else {
  root.render(<StrictMode><MachineShell /></StrictMode>)
}
