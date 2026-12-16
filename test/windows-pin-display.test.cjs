'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { WindowsPinDisplay } = require('../dist/windows-pin-display');

function setup(overrides = {}) {
  const calls = [];
  const api = {
    isWindow: () => 1,
    getWindowThreadProcessId: (_, owner) => { owner.writeUInt32LE(process.pid); return 1; },
    isIconic: () => 0,
    isWindowVisible: () => 1,
    showWindow: (...args) => { calls.push(['show', ...args]); return 0; },
    setWindowPos: (...args) => { calls.push(['position', ...args]); return 1; },
    getLastError: () => 5,
    ...overrides,
  };
  const handle = Buffer.alloc(8);
  handle.writeBigUInt64LE(0x1234n);
  return { display: new WindowsPinDisplay(api), handle, calls };
}

test('Windows show reasserts topmost ordering with no activation or owner reordering', () => {
  const { display, handle, calls } = setup();
  display.show(handle, true);
  assert.deepEqual(calls, [['position', 0x1234n, -1n, 0, 0, 0, 0, 0x653]]);
});

test('Windows show preserves non-topmost preference and supports 32-bit HWND buffers', () => {
  const { display, calls } = setup();
  const handle = Buffer.alloc(4);
  handle.writeUInt32LE(0x1234);
  display.show(handle, false);
  assert.deepEqual(calls, [
    ['position', 0x1234n, -1n, 0, 0, 0, 0, 0x653],
    ['position', 0x1234n, -2n, 0, 0, 0, 0, 0x653],
  ]);
});

test('minimized window restoration accepts ShowWindow zero return and never activates', () => {
  let iconic = true;
  const { display, handle, calls } = setup({
    isIconic: () => Number(iconic),
    showWindow: (_, command) => { assert.equal(command, 4); iconic = false; return 0; },
  });
  display.show(handle, true);
  assert.equal(calls.length, 1);
});

test('native failures are surfaced and cannot report a successful display', () => {
  const failed = setup({ setWindowPos: () => 0 });
  assert.throws(() => failed.display.show(failed.handle, true), /Win32 5/);
  const hidden = setup({ isWindowVisible: () => 0 });
  assert.throws(() => hidden.display.show(hidden.handle, true), /did not display/);
});

test('invalid, destroyed or foreign process windows are rejected without manipulation', () => {
  const { display, calls } = setup();
  assert.throws(() => display.show(Buffer.alloc(3), true), /Invalid/);
  assert.throws(() => display.show(Buffer.alloc(8), true), /no longer exists/);
  const gone = setup({ isWindow: () => 0 });
  assert.throws(() => gone.display.show(gone.handle, true), /no longer exists/);
  const foreign = setup({
    getWindowThreadProcessId: (_, owner) => { owner.writeUInt32LE(process.pid + 1); return 1; },
  });
  assert.throws(() => foreign.display.show(foreign.handle, true), /outside PinTask/);
  assert.deepEqual(calls, []);
  assert.deepEqual(foreign.calls, []);
});
