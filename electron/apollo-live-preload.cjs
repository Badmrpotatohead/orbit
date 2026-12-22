// #8213: This local-only companion exposes only its own window controls.
// Meeting data still goes through the authenticated plugin HTTP API.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('orbit', {
  apolloLive: {
    ready: () => ipcRenderer.invoke('apollo-live:ready'),
    minimize: () => ipcRenderer.invoke('apollo-live:minimize'),
    close: () => ipcRenderer.invoke('apollo-live:close'),
    getState: () => ipcRenderer.invoke('apollo-live:get-state'),
    setPinned: pinned => ipcRenderer.invoke('apollo-live:set-pinned', pinned),
    openReview: payload => ipcRenderer.invoke('apollo-live:open-review', payload),
    updateMeetingState: payload => ipcRenderer.invoke('apollo-live:update-meeting-state', payload),
    onOpen: callback => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('apollo-live:open', listener);
      return () => ipcRenderer.removeListener('apollo-live:open', listener);
    },
  },
});
