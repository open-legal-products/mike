// Bridge for a tab's page, which is the Mike web app. The web app must behave
// the same in a browser, so this gives it no privileged APIs: it can say what
// the tab is showing, ask for another tab, and (until sign-in is removed from
// the desktop app) read the local guest account. main.js accepts each only
// from the web app's own origin.

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("mikeDesktop", {
  platform: process.platform,
  // { title, icon, busy, contentStart, dark }: what the tab row shows for
  // this page. Any subset may be sent.
  updateTab: (patch) => ipcRenderer.send("mike:tab-update", patch),
  // Opens `target` (a path in the app) in a new tab; { background: true }
  // leaves the current tab in front.
  openTab: (target, options) => ipcRenderer.send("mike:tab-open", target, options),
  guestCredentials: () => ipcRenderer.invoke("mike:guest-credentials"),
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
