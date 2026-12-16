'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { WindowsPinShortcut } = require('../dist/windows-pin-shortcut');

test('Windows native registrar dispatches independent no-repeat global hotkeys on the owned HWND', () => {
  let hook;
  const calls = [];
  const handle = Buffer.alloc(8);
  handle.writeBigUInt64LE(1234n);
  const registrar = new WindowsPinShortcut({
    getNativeWindowHandle: () => handle, isDestroyed: () => false,
    hookWindowMessage(message, callback) { assert.equal(message, 0x312); hook = callback; },
  }, {
    register(...args) { calls.push(['register', ...args]); return args.at(-1) !== 0x41; },
    unregister(...args) { calls.push(['unregister', ...args]); return 1; },
  });
  const invoked = [];
  const dispatch = () => { invoked.push('first'); };
  const reopen = 'CommandOrControl+Alt+Shift+U';
  assert.equal(registrar.register('Escape', dispatch), false);
  assert.equal(registrar.register('CommandOrControl+Alt+A', dispatch), false);
  assert.equal(registrar.register('CommandOrControl+Alt+Shift+F10', dispatch), true);
  assert.equal(registrar.register(reopen, () => invoked.push('reopen')), true);
  assert.deepEqual(calls, [
    ['register', 1234n, 0x5000, 0x4003, 0x41],
    ['register', 1234n, 0x5001, 0x4007, 0x79],
    ['register', 1234n, 0x5002, 0x4007, 0x55],
  ]);
  const message = id => { const param = Buffer.alloc(8); param.writeBigUInt64LE(BigInt(id)); hook(param); };
  message(0x5000);
  assert.deepEqual(invoked, []);
  message(0x5001);
  message(0x5002);
  assert.deepEqual(invoked, ['first', 'reopen']);
  registrar.unregister('CommandOrControl+Alt+Shift+F10');
  assert.deepEqual(calls.at(-1), ['unregister', 1234n, 0x5001]);
  message(0x5001);
  message(0x5002);
  assert.deepEqual(invoked, ['first', 'reopen', 'reopen']);
  registrar.unregister(reopen);
  assert.deepEqual(calls.at(-1), ['unregister', 1234n, 0x5002]);
  message(0x5002);
  assert.deepEqual(invoked, ['first', 'reopen', 'reopen']);
});

test('PT-027 Windows global bare alphanumerics and functions are no-repeat, excluding reserved keys', () => {
  let hook;
  let allowRelease = false;
  const calls = [];
  const registrar = new WindowsPinShortcut({
    getNativeWindowHandle: () => Buffer.from([1, 0, 0, 0]), isDestroyed: () => false,
    hookWindowMessage(_message, callback) { hook = callback; },
  }, {
    register(...args) { calls.push(args); return 1; },
    unregister() { return Number(allowRelease); },
  });
  let fired = 0;
  const dispatch = () => { fired++; };
  for (const bad of ['F2', 'F12', 'CommandOrControl+Alt+F12', 'F25', 'Shift+F1', 'CommandOrControl+F1', 'Alt+Shift+F1']) {
    assert.equal(registrar.register(bad, dispatch), false, bad);
  }
  assert.equal(registrar.register('F1', dispatch), true);
  assert.equal(registrar.register('F24', dispatch), true);
  assert.equal(registrar.register('1', dispatch), true);
  assert.equal(registrar.register('A', dispatch), true);
  assert.deepEqual(calls, [[1n, 0x5000, 0x4000, 0x70], [1n, 0x5001, 0x4000, 0x87],
    [1n, 0x5002, 0x4000, 0x31], [1n, 0x5003, 0x4000, 0x41]]);
  const message = Buffer.from([0, 0x50, 0, 0]);
  assert.equal(registrar.unregister('F1'), false);
  hook(message);
  assert.equal(fired, 1);
  allowRelease = true;
  assert.equal(registrar.unregister('F1'), true);
  hook(message);
  assert.equal(fired, 1);
});

test('AC-32 samples only registered scope virtual keys, using the high bit and the input desktop', () => {
  const calls = [], values = new Map();
  let desktop = true;
  const registrar = new WindowsPinShortcut({
    getNativeWindowHandle: () => Buffer.from([1, 0, 0, 0]), isDestroyed: () => false,
    hookWindowMessage() {},
  }, {
    register: (hwnd, id, flags, vk) => {
      calls.push([hwnd, id, flags, vk]);
      return 1;
    },
    unregister: () => 1,
    getAsyncKeyState(key) { calls.push(key); return values.get(key) ?? 0; },
    isInputDesktop: () => desktop,
  });
  const binding = 'CommandOrControl+Alt+Shift+G';
  assert.equal(registrar.scopeKeysDown(binding), null);
  assert.equal(registrar.register(binding, () => {}), true);
  assert.equal(registrar.register('J', () => {}), true);
  assert.deepEqual(calls.splice(0), [[1n, 0x5000, 0x4007, 0x47], [1n, 0x5001, 0x4000, 0x4a]],
    'the default and a bare key register with MOD_NOREPEAT without sampling keys');
  values.set(0x47, 1); // low bit alone is not physical down
  values.set(0x4a, -32768); // another binding must not affect scope
  assert.equal(registrar.scopeKeysDown(binding), false);
  assert.deepEqual(calls.splice(0), [0x47, 0x11, 0x12, 0x10]);
  values.set(0x10, -32768);
  assert.equal(registrar.scopeKeysDown(binding), true);
  assert.deepEqual(calls.splice(0), [0x47, 0x11, 0x12, 0x10]);
  assert.equal(registrar.scopeKeysDown('J'), true);
  assert.deepEqual(calls.splice(0), [0x4a]);
  desktop = false;
  assert.equal(registrar.scopeKeysDown('J'), null);
  assert.deepEqual(calls, []);
  registrar.unregister(binding);
  desktop = true;
  assert.equal(registrar.scopeKeysDown(binding), null);
  assert.deepEqual(calls, []);
});
