// Bridge for the window's top row (pages/shell.html), which is the only page
// that gets it. main.js checks the sender on every channel as well.

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("mikeShell", {
  ready: () => ipcRenderer.invoke("mike:shell-ready"),
  onState: (listener) => ipcRenderer.on("mike:shell-state", (_event, state) => listener(state)),
  activateTab: (id, options) => ipcRenderer.send("mike:shell-activate-tab", id, options),
  closeTab: (id) => ipcRenderer.send("mike:shell-close-tab", id),
  moveTab: (id, index) => ipcRenderer.send("mike:shell-move-tab", id, index),
  newTab: () => ipcRenderer.send("mike:shell-new-tab"),
  tabMenu: (id) => ipcRenderer.send("mike:shell-tab-menu", id),
  goHistory: (offset) => ipcRenderer.send("mike:shell-history", offset),
  appMenu: (position) => ipcRenderer.send("mike:shell-app-menu", position),
  retry: () => ipcRenderer.send("mike:shell-retry"),
});
