'use strict';

const { app } = require('electron');
const { createSafeWriter, isClosedPipeError } = require('./performance-recovery-safe-stdio.cjs');

const stderrWriter = createSafeWriter(process.stderr);
let parentChannelAvailable = typeof process.send === 'function' && process.connected === true;

function send(message) {
  if (!parentChannelAvailable || typeof process.send !== 'function' || process.connected !== true) return false;
  try {
    process.send(message, (error) => {
      if (error && (isClosedPipeError(error) || error.code === 'ERR_IPC_CHANNEL_CLOSED')) {
        parentChannelAvailable = false;
      }
    });
    return true;
  } catch (error) {
    if (isClosedPipeError(error) || error.code === 'ERR_IPC_CHANNEL_CLOSED') parentChannelAvailable = false;
    return false;
  }
}

send({
  type: 'authority-phase',
  phase: 'bootstrap-start',
  outstandingPromise: 'electron-ready',
});

// A harness window closing before publication must not trigger Electron's
// default all-windows-closed shutdown path.
app.on('window-all-closed', () => {});

app.whenReady().then(() => {
  send({
    type: 'authority-phase',
    phase: 'electron-ready',
    outstandingPromise: 'authority-module-import',
  });
  return import('./performance-recovery-renderer-soak-electron.mjs');
}).catch((error) => {
  const message = error?.stack || error?.message || String(error);
  send({ type: 'authority-failure', phase: 'bootstrap-failed', error: message });
  stderrWriter.write(`${message}\n`);
  app.exit(1);
});
