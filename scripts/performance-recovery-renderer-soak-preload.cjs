'use strict';

const { ipcRenderer } = require('electron');

try {
  const authorityFlags = JSON.parse(process.env.ORBIT_PERFORMANCE_AUTHORITY_FLAGS_JSON || '{}');
  window.__ORBIT_PERF_RECOVERY_FLAGS__ = authorityFlags;
} catch {
  window.__ORBIT_PERF_RECOVERY_FLAGS__ = {};
}
window.__ORBIT_PERF_SOAK_HARNESS__ = {
  mode: process.env.ORBIT_PERFORMANCE_AUTHORITY_MODE || 'stabilized',
  scenarioVersion: process.env.ORBIT_PERFORMANCE_AUTHORITY_SCENARIO || 'orbit-renderer-soak-2b-v1',
  authorityKind: process.env.ORBIT_PERFORMANCE_AUTHORITY_KIND || 'fixture',
};
// The production dashboard expects the normal Electron preload bridge. The
// authority window is deliberately isolated from desktop application IPC, so
// expose only inert renderer-facing methods while all server calls continue to
// use the real localhost HTTP authority.
window.orbit = window.orbit || {
  isElectron: true,
  send() {},
  invoke: async () => null,
  on: () => () => {},
  openExternal: async () => false,
  shell: {
    openExternal: async () => false,
    showItemInFolder: async () => false,
    openInVSCode: async () => false,
  },
  sivants: {
    getAccount: async () => ({ loggedIn: false }),
  },
};

window.__ORBIT_PERFORMANCE_AUTHORITY_PRELOAD_READY__ = true;
ipcRenderer.send('orbit-performance-authority-phase', {
  phase: 'preload-ready',
  outstandingPromise: 'renderer-bootstrap',
});
