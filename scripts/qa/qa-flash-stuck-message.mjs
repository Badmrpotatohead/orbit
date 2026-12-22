#!/usr/bin/env node
/**
 * qa-flash-stuck-message.mjs
 * Verifies the IPC delivery path for stuck-session Flash messages.
 * Required checks (all must pass):
 *   1. electron/main.js has ipcMain.on('flash:stuck-message', ...)
 *   2. electron/flash-window.js:
 *      - exports sendStuckMessageToFlash
 *      - has _pendingStuckMessage stored in main process (not renderer)
 *      - has _flashRendererReady flag
 *      - has _deliverPendingStuck function
 *      - registers ipcMain.on('flash:renderer-ready', ...) to deliver pending on renderer init
 *   3. electron/preload.cjs allows 'flash:renderer-ready' in send channel whitelist
 *   4. src/dashboard.html:
 *      - has onFlashStuckMessage IPC receiver
 *      - sets window._flashStuckReady = true after wiring listener
 *      - sends 'flash:renderer-ready' to notify main process when ready
 *      - dedup key prevents double-render
 * Exits 0 if all pass, 1 if any fail.
 */

import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '../..');

function read(rel) {
  return readFileSync(resolve(root, rel), 'utf8');
}

let failed = false;
function check(label, pass, hint = '') {
  if (pass) {
    console.log(`  ✅ ${label}`);
  } else {
    console.error(`  ❌ FAIL: ${label}${hint ? `\n       ${hint}` : ''}`);
    failed = true;
  }
}

// ── 1. electron/main.js ──────────────────────────────────────────────────────
console.log('\n[1] electron/main.js — ipcMain handler');
const mainJs = read('electron/main.js');
check(
  "ipcMain.on('flash:stuck-message', ...) registered",
  /ipcMain\.on\(['"]flash:stuck-message['"]/.test(mainJs),
  "Add: ipcMain.on('flash:stuck-message', (_event, data) => sendStuckMessageToFlash(data));"
);
check(
  'sendStuckMessageToFlash imported from flash-window.js',
  /sendStuckMessageToFlash/.test(mainJs),
  'Import sendStuckMessageToFlash from ./flash-window.js'
);

// ── 2. electron/flash-window.js ──────────────────────────────────────────────
console.log('\n[2] electron/flash-window.js — pending message & renderer-ready delivery');
const flashWindowJs = read('electron/flash-window.js');
check(
  '_pendingStuckMessage variable declared (pending stored in main process)',
  /_pendingStuckMessage\s*=\s*null/.test(flashWindowJs),
  'Add: let _pendingStuckMessage = null;'
);
check(
  '_flashRendererReady flag declared',
  /_flashRendererReady\s*=\s*false/.test(flashWindowJs),
  'Add: let _flashRendererReady = false;'
);
check(
  'sendStuckMessageToFlash function exported',
  /export function sendStuckMessageToFlash/.test(flashWindowJs),
  'Add: export function sendStuckMessageToFlash(data) {...}'
);
check(
  '_deliverPendingStuck function defined',
  /function _deliverPendingStuck\(/.test(flashWindowJs),
  'Add: function _deliverPendingStuck() {...}'
);
check(
  "ipcMain.on('flash:renderer-ready', ...) registered to deliver pending on renderer init",
  /ipcMain\.on\(['"]flash:renderer-ready['"]/.test(flashWindowJs),
  "Add: ipcMain.on('flash:renderer-ready', (event) => { _flashRendererReady = true; _deliverPendingStuck(); });"
);
check(
  '_deliverPendingStuck called from flash:renderer-ready handler',
  (() => {
    // Find the flash:renderer-ready handler body and confirm it calls _deliverPendingStuck
    const match = flashWindowJs.match(/ipcMain\.on\(['"]flash:renderer-ready['"][^}]+\{([^}]+)\}/s);
    return match ? /_deliverPendingStuck\(\)/.test(match[1]) : false;
  })(),
  '_deliverPendingStuck() must be called inside the flash:renderer-ready ipcMain handler'
);
check(
  'No fixed-delay setTimeout in _deliverPendingStuck (removed 1000ms hack)',
  (() => {
    const start = flashWindowJs.indexOf('function _deliverPendingStuck(');
    if (start === -1) return false;
    let depth = 0, i = start;
    while (i < flashWindowJs.length) {
      if (flashWindowJs[i] === '{') depth++;
      else if (flashWindowJs[i] === '}') { depth--; if (depth === 0) break; }
      i++;
    }
    const body = flashWindowJs.slice(start, i + 1);
    return !/setTimeout/.test(body);
  })(),
  'Remove all setTimeout calls from _deliverPendingStuck — use flash:renderer-ready event instead'
);

// ── 3. electron/preload.cjs — channel whitelist ──────────────────────────────
console.log('\n[3] electron/preload.cjs — send channel whitelist');
const preload = read('electron/preload.cjs');
check(
  "'flash:renderer-ready' in allowed send channels",
  /['"]flash:renderer-ready['"]/.test(preload),
  "Add 'flash:renderer-ready' to the allowed channels array in preload.cjs"
);

// ── 4. src/dashboard.html — receiver, ready flag, renderer-ready signal ──────
console.log('\n[4] src/dashboard.html — Flash renderer IPC receiver');
const dashboard = read('src/dashboard.html');
check(
  'onFlashStuckMessage listener registered in renderer',
  /window\.orbit\?\.onFlashStuckMessage\?\.\(/.test(dashboard),
  "Add: window.orbit?.onFlashStuckMessage?.((data) => { ... });"
);
check(
  'window._flashStuckReady = true set after listener registration',
  /window\._flashStuckReady\s*=\s*true/.test(dashboard),
  'Add: window._flashStuckReady = true; after window.orbit?.onFlashStuckMessage?.() call'
);
check(
  "window.orbit?.send?.('flash:renderer-ready') called to notify main process",
  /window\.orbit\?\.send\?\.\(['"]flash:renderer-ready['"]/.test(dashboard),
  "Add: window.orbit?.send?.('flash:renderer-ready'); after setting window._flashStuckReady = true"
);
check(
  'Message rendered into _flashMessages (not as a system banner)',
  /_flashMessages\.push\(\s*\{/.test(dashboard),
  'Push message into _flashMessages array and call flashRenderMessages()'
);
check(
  'Dedup key prevents double-render on retry',
  /_flashLastStuckKey/.test(dashboard),
  'Add a dedup key check so a duplicate send does not render the message twice'
);

// ── Summary ───────────────────────────────────────────────────────────────────
console.log('');
if (failed) {
  console.error('QA FAILED — one or more checks did not pass. See details above.');
  process.exit(1);
} else {
  console.log('All checks passed.');
  process.exit(0);
}
