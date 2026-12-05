const assert = require("node:assert/strict");
const test = require("node:test");
const { registerPiBridge } = require("./pi-bridge");

function bind(openRuntime) {
  const pageUrl = "file:///test/app.asar/src/pages/pi.html";
  const handlers = new Map();
  const senderFrame = { url: pageUrl };
  const sender = { mainFrame: senderFrame };
  const bridge = registerPiBridge({
    ipcMain: { handle: (name, handle) => handlers.set(name, handle) },
    getWindow: () => ({ webContents: sender }),
    pageUrl,
    openRuntime,
  });
  return { handlers, bridge, event: { sender, senderFrame } };
}

test("only the bundled Pi page in the active window's main frame can use Pi", async () => {
  let opened = false;
  const { handlers, event, bridge } = bind(async () => { opened = true; });
  for (const handle of handlers.values()) {
    for (const url of ["https://mike.firm.example/", "file:///test/app.asar/src/pages/connect.html"]) {
      const oldUrl = event.senderFrame.url;
      event.senderFrame.url = url;
      await assert.rejects(handle(event), /Open the desktop assistant/);
      event.senderFrame.url = oldUrl;
    }
    await assert.rejects(handle({ ...event, sender: { ...event.sender } }), /Open the desktop assistant/);
    await assert.rejects(handle({ ...event, senderFrame: { ...event.senderFrame } }), /Open the desktop assistant/);
    await assert.rejects(handle({ ...event, senderFrame: null }), /Open the desktop assistant/);
  }
  assert.equal(opened, false);
  assert.equal(bridge.close(), undefined);
});

test("concurrent calls share the runtime, failures are sanitized, and initialization can be retried", async () => {
  let opens = 0;
  let closes = 0;
  const { handlers, event, bridge } = bind(async () => {
    if (++opens === 1) throw new Error("private storage path");
    return {
      state: () => ({ ready: true }),
      send: () => { throw new Error("private provider detail"); },
      close: async () => { closes++; },
    };
  });
  const state = handlers.get("mike:pi-state");
  const publicError = { message: "Mike could not open or update the local conversation." };
  await assert.rejects(state(event), publicError);
  const states = await Promise.all([state(event), state(event)]);
  assert.deepEqual(states, [{ ready: true }, { ready: true }]);
  assert.equal(opens, 2);
  await assert.rejects(handlers.get("mike:pi-send")(event, {}), publicError);
  await bridge.close();
  assert.equal(closes, 1);
});
