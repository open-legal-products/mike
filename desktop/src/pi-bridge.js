// Only the bundled assistant's top frame can read local history or use a model key.
function registerPiBridge({ ipcMain, getWindow, pageUrl, openRuntime }) {
  let pendingRuntime;
  for (const method of ["state", "send", "setKey", "newChat", "selectChat"]) {
    ipcMain.handle(`mike:pi-${method}`, async (event, input) => {
      const contents = getWindow()?.webContents;
      if (!contents || contents !== event.sender || contents.mainFrame !== event.senderFrame ||
          event.senderFrame?.url !== pageUrl) {
        throw new Error("Open the desktop assistant to use this feature.");
      }
      try {
        pendingRuntime ??= openRuntime().catch((error) => {
          pendingRuntime = undefined;
          throw error;
        });
        const runtime = await pendingRuntime;
        return await runtime[method](input);
      } catch {
        // IPC serializes thrown messages. Storage errors can include local paths
        // and provider exceptions can include sensitive request details.
        throw new Error("Mike could not open or update the local conversation.");
      }
    });
  }
  // An unopened assistant has no resources and does not need to delay quit.
  return { close: () => pendingRuntime?.then((runtime) => runtime.close()) };
}

module.exports = { registerPiBridge };
