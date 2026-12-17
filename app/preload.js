'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cyd', {
  onState: (callback) => {
    const handler = (_event, state) => callback(state);
    ipcRenderer.on('state', handler);
    return () => ipcRenderer.removeListener('state', handler);
  },
  getState: () => ipcRenderer.invoke('state:get'),
  login: () => ipcRenderer.invoke('spotify:login'),
  logout: () => ipcRenderer.invoke('spotify:logout'),
  setClientId: (id) => ipcRenderer.invoke('settings:clientId', id),
  setSource: (mode) => ipcRenderer.invoke('settings:source', mode),
  retryApi: () => ipcRenderer.invoke('spotify:retry'),
  setOrientation: (portrait) => ipcRenderer.invoke('display:orientation', portrait),
  control: (action, value) => ipcRenderer.invoke('spotify:control', action, value),
  disconnect: () => ipcRenderer.invoke('device:disconnect'),
  onUsbSend: (callback) => {
    const handler = (_event, message) => callback(message);
    ipcRenderer.on('usb:send', handler);
    return () => ipcRenderer.removeListener('usb:send', handler);
  },
  usbMessage: (message) => ipcRenderer.send('usb:message', message),
  usbStatus: (connected) => ipcRenderer.send('usb:status', connected),
  testCard: () => ipcRenderer.invoke('device:test'),
  copy: (text) => ipcRenderer.invoke('clipboard:write', text),
  openExternal: (url) => ipcRenderer.invoke('shell:open', url),
});
