// Snip overlay preload — minimal IPC bridge for the selection overlay window.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('__snipIpc', {
  capture: (bounds) => ipcRenderer.send('snip:capture', bounds),
  cancel:  ()       => ipcRenderer.send('snip:cancel'),
});
