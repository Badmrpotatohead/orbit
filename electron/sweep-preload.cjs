// Minimal preload bridge for the Sweep viewer window.
//
// Mirrors electron/image-studio-preload.cjs but intentionally stripped down:
// Sweep has no onboarding-highlight targets and no app-side ready call. We emit
// 'sweep:ready' ourselves once the viewer document has loaded so the main
// process can treat the window as live. We do NOT modify the Sweep repo to add
// a ready call.

const { ipcRenderer } = require('electron');

function signalReady() {
  try { ipcRenderer.send('sweep:ready'); } catch { /* ignore */ }
}

if (document.readyState === 'complete' || document.readyState === 'interactive') {
  signalReady();
} else {
  window.addEventListener('DOMContentLoaded', signalReady, { once: true });
}
