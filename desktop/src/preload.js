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
  ...(process.isMainFrame && location.protocol === "file:" && location.pathname.endsWith("/file-access.html") ? {
    fileAccess: {
      pickSaveFolder: (current) => ipcRenderer.invoke("mike:pick-save-folder", current),
      setSaveFolder: (folder) => ipcRenderer.invoke("mike:set-save-folder", folder),
      continue: () => ipcRenderer.invoke("mike:file-access-continue"),
      showFolder: (which) => ipcRenderer.invoke("mike:show-folder", which),
      setOpenAtLogin: (open) => ipcRenderer.invoke("mike:set-open-at-login", open),
    },
  } : {}),
  chooseCloud: () => ipcRenderer.invoke("mike:choose-cloud"),
  guestCredentials: () => ipcRenderer.invoke("mike:guest-credentials"),
  openConnect: () => ipcRenderer.invoke("mike:open-connect"),
  onLocalStatus: (cb) =>
    ipcRenderer.on("mike:local-status", (_event, msg) => cb(String(msg))),
});

// Two-finger horizontal swipe goes Back or Forward, as it does in a browser
// on macOS. Electron only reports the three-finger form of the gesture (the
// window's "swipe" event), so the two-finger form is read from wheel events
// here. macOS only: on other platforms a horizontal wheel is not this gesture.
// A swipe that starts over something that scrolls sideways belongs to it.
if (process.platform === "darwin" && process.isMainFrame && /^https?:$/.test(location.protocol)) {
  const DISTANCE = 120;
  const GESTURE_GAP_MS = 150;
  let travelled = 0;
  let lastEvent = 0;
  let finished = false;
  const scrollsSideways = (target) => {
    for (let node = target instanceof Element ? target : null; node; node = node.parentElement) {
      if (node.scrollWidth <= node.clientWidth) continue;
      if (/^(auto|scroll)$/.test(getComputedStyle(node).overflowX)) return true;
    }
    return false;
  };
  window.addEventListener("wheel", (event) => {
    if (event.timeStamp - lastEvent > GESTURE_GAP_MS) {
      travelled = 0;
      finished = event.ctrlKey || scrollsSideways(event.target);
    }
    lastEvent = event.timeStamp;
    if (finished) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      finished = true;
      return;
    }
    travelled += event.deltaX;
    if (Math.abs(travelled) < DISTANCE) return;
    finished = true;
    ipcRenderer.send("mike:history-swipe", travelled < 0 ? -1 : 1);
  }, { passive: true, capture: true });
}
