const test = require("node:test");
const assert = require("node:assert/strict");
const { shouldUseLowResourceMode, applyLowResourceFlags } = require("./low-resource");

test("defaults to enabled on Windows and disabled on macOS/Linux", () => {
  assert.equal(shouldUseLowResourceMode({ platform: "win32", argv: [], env: {}, settings: {} }), true);
  assert.equal(shouldUseLowResourceMode({ platform: "darwin", argv: [], env: {}, settings: {} }), false);
  assert.equal(shouldUseLowResourceMode({ platform: "linux", argv: [], env: {}, settings: {} }), false);
});

test("respects saved settings, env var, and CLI flags in precedence order", () => {
  assert.equal(
    shouldUseLowResourceMode({
      platform: "win32",
      argv: [],
      env: {},
      settings: { lowResourceMode: false },
    }),
    false,
  );
  assert.equal(
    shouldUseLowResourceMode({
      platform: "darwin",
      argv: [],
      env: { MIKE_LOW_RESOURCE: "1" },
      settings: { lowResourceMode: false },
    }),
    true,
  );
  assert.equal(
    shouldUseLowResourceMode({
      platform: "win32",
      argv: ["--no-low-resource"],
      env: { MIKE_LOW_RESOURCE: "1" },
      settings: { lowResourceMode: true },
    }),
    false,
  );
  assert.equal(
    shouldUseLowResourceMode({
      platform: "darwin",
      argv: ["--low-resource"],
      env: { MIKE_LOW_RESOURCE: "0" },
      settings: { lowResourceMode: false },
    }),
    true,
  );
});

test("applyLowResourceFlags disables hardware acceleration and caps renderer resources", () => {
  let hwDisabled = false;
  const switches = [];
  const fakeApp = {
    disableHardwareAcceleration() {
      hwDisabled = true;
    },
    commandLine: {
      appendSwitch(name, value) {
        switches.push([name, value]);
      },
    },
  };

  applyLowResourceFlags(fakeApp);

  assert.equal(hwDisabled, true);
  assert.deepEqual(switches, [
    ["disable-gpu-compositing", undefined],
    ["renderer-process-limit", "2"],
    ["js-flags", "--max-old-space-size=512"],
  ]);
});
