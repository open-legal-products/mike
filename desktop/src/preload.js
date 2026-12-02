// Bridge for the shell's own pages (the connection screen). The Mike web app
// itself gets no privileged APIs — it must behave identically in a browser —
// with one deliberate exception: guestCredentials, which the login page uses
// to offer "Continue as guest" in local mode. It is read-only and gated
// main-side to local mode + the local frontend's origin.

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("mikeDesktop", {
  getServerUrl: () => ipcRenderer.invoke("mike:get-server-url"),
  setServerUrl: (url) => ipcRenderer.invoke("mike:set-server-url", url),
  retry: () => ipcRenderer.invoke("mike:retry"),
  // Local mode (self-contained stack). startLocal is gated main-side to the
  // shell's own pages; localAvailable and onLocalStatus are read-only.
  localAvailable: () => ipcRenderer.invoke("mike:local-available"),
  startLocal: () => ipcRenderer.invoke("mike:start-local"),
  openWorkspaces: () => ipcRenderer.invoke("mike:open-workspaces"),
  startPi: () => ipcRenderer.invoke("mike:start-pi"),
  // The main process also checks the exact bundled URL and sender frame.
  ...(process.isMainFrame && location.protocol === "file:" && location.pathname.endsWith("/pi.html") ? {
    pi: {
      state: () => ipcRenderer.invoke("mike:pi-state"),
      newChat: () => ipcRenderer.invoke("mike:pi-newChat"),
      selectChat: (id) => ipcRenderer.invoke("mike:pi-selectChat", id),
      onMenuAction: (callback) => {
        ipcRenderer.on("mike:pi-menu", (_event, action) => callback(action));
      },
      send: (input) => ipcRenderer.invoke("mike:pi-send", input),
      setKey: (key) => ipcRenderer.invoke("mike:pi-setKey", key),
    },
  } : {}),
  chooseCloud: () => ipcRenderer.invoke("mike:choose-cloud"),
  guestCredentials: () => ipcRenderer.invoke("mike:guest-credentials"),
  openConnect: () => ipcRenderer.invoke("mike:open-connect"),
  onLocalStatus: (cb) =>
    ipcRenderer.on("mike:local-status", (_event, msg) => cb(String(msg))),
});
