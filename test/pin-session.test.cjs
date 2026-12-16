'use strict';

const assert = require('node:assert/strict');
const { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync,
  rmSync, statSync, utimesSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { PinSession } = require('../dist/pin-session');

const key = 'a'.repeat(64), other = 'b'.repeat(64);
const pin = (id, visibleRequested = true) => ({ id, visibleRequested });
const disk = (profile, binding = key) => join(profile, `pin-session-v01-${binding}.json`);

function fixture(t) {
  const profile = mkdtempSync(join(__dirname, '.pin-session-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  return { profile, session: new PinSession(profile, key) };
}

test('AC-33 snapshot captures ID and independent intent; first read and unchanged saves leave disk alone', t => {
  const { profile, session } = fixture(t);
  const opened = [pin('visible'), pin('hidden', false)];
  assert.deepEqual(session.load(), []);
  session.save([]);
  assert.deepEqual(readdirSync(profile), []);
  session.save(opened);
  const path = disk(profile);
  const previous = new Date('2024-01-01T00:00:00Z');
  utimesSync(path, previous, previous);
  const restarted = new PinSession(profile, key);
  assert.deepEqual(restarted.load(), opened);
  restarted.save(opened);
  assert.equal(statSync(path).mtimeMs, previous.getTime());
  restarted.save([pin('hidden', false)]);
  assert.deepEqual(new PinSession(profile, key).load(), [pin('hidden', false)]);
  assert.deepEqual(readdirSync(profile), [`pin-session-v01-${key}.json`]);
  restarted.save([]);
  assert.equal(existsSync(path), false);
});

test('AC-33 binds to one dataset; validates key/format/size, ignores abandoned writes and rejects linked metadata', t => {
  const { profile, session } = fixture(t);
  session.save([pin('same-id', false)]);
  const path = disk(profile);
  writeFileSync(`${path}.interrupted.tmp`, '{"partial":');
  assert.deepEqual(new PinSession(profile, key).load(), [pin('same-id', false)]);
  assert.deepEqual(new PinSession(profile, other).load(), []);
  assert.throws(() => new PinSession(profile, '..\\somewhere'), /binding/);
  const original = readFileSync(path);
  writeFileSync(disk(profile, other), original);
  assert.throws(() => new PinSession(profile, other).load(), /Invalid/);
  const malformed = [
    '{', JSON.stringify({ version: 2, binding: key, pins: [] }),
    JSON.stringify({ version: 1, binding: key, pins: [pin('duplicate'), pin('duplicate', false)] }),
    JSON.stringify({ version: 1, binding: key, pins: [pin('bad\0id')] }),
    JSON.stringify({ version: 1, binding: key, pins: [{ id: 'missing-bool' }] }),
    JSON.stringify({ version: 1, binding: key, pins: Array.from({ length: 129 }, (_, i) => pin(String(i))) }),
    ' '.repeat(128 * 1024 + 1),
  ];
  for (const body of malformed) {
    writeFileSync(path, body);
    assert.throws(() => new PinSession(profile, key).load());
  }
  writeFileSync(path, original);
  linkSync(path, join(profile, 'hardlink'));
  assert.throws(() => new PinSession(profile, key).load(), /Unsafe/);
  session.clear();
  assert.deepEqual(readFileSync(join(profile, 'hardlink')), original);
  assert.deepEqual(new PinSession(profile, key).load(), []);
});

test('AC-33 bounds generated snapshots and retries after failed publication without using staging files', t => {
  const { profile, session } = fixture(t);
  const original = [pin('previous')];
  session.save(original);
  const path = disk(profile);
  renameSync(path, `${path}.old`);
  mkdirSync(path); // Force an atomic rename failure without changing the previous file's bytes.
  const many = Array.from({ length: 130 }, (_, i) => pin(String(i), false));
  assert.throws(() => session.save(many));
  assert.deepEqual(readdirSync(profile).sort(), readdirSync(profile).filter(name => !name.endsWith('.tmp')).sort());
  rmSync(path, { recursive: true });
  renameSync(`${path}.old`, path);
  assert.deepEqual(new PinSession(profile, key).load(), original);
  session.save(many);
  assert.deepEqual(new PinSession(profile, key).load(), many.slice(0, 128));
});

const layout = {
  attachmentId: 'selected-image',
  position: { x: -824, y: 96 },
  mode: 'thumbnail',
  zoom: 1.2,
  thumbnail: { zoom: 0.8, crop: { x: 0.25, y: 0.4, width: 0.5, height: 0.6 },
    size: { width: 143.5 }, fullOffset: { x: -26, y: 15 } },
  dock: { displayId: -5, edge: 'left', collapsed: true },
};

test('AC-33 adds optional layout to the same v1 file and does not serialize transient fields', t => {
  const { profile, session } = fixture(t);
  const expected = [pin('legacy'), { ...pin('thumb', false), layout }];
  session.save([expected[0], { ...expected[1], layout: { ...layout, active: true, focus: 'thumb', scope: 'today',
    dock: { ...layout.dock, revealingStrip: true } } }]);
  const data = JSON.parse(readFileSync(disk(profile), 'utf8'));
  assert.deepEqual(data, { version: 1, binding: key, pins: expected });
  const restarted = new PinSession(profile, key);
  assert.deepEqual(restarted.load(), [pin('legacy'), pin('thumb', false)]);
  assert.deepEqual(restarted.loadWithLayout(), expected);
  const previous = new Date('2024-01-01T00:00:00Z');
  utimesSync(disk(profile), previous, previous);
  restarted.save(expected);
  assert.equal(statSync(disk(profile)).mtimeMs, previous.getTime());
});

test('AC-33 invalid optional layout drops only invalid fields and retains hidden membership', t => {
  const { profile, session } = fixture(t);
  const path = disk(profile);
  writeFileSync(path, JSON.stringify({
    version: 1, binding: key, pins: [
      { ...pin('hidden', false), layout: {
        attachmentId: '\0', position: { x: 1e12, y: 10 }, mode: 'thumbnail', zoom: 5,
        thumbnail: { zoom: 0, crop: { x: 0.9, y: 0, width: 0.5, height: 1 },
          size: { width: -1, height: 123 }, fullOffset: { x: 1.25, y: 10 } },
        dock: { displayId: 3, edge: 'diagonal', collapsed: true },
      } },
      { ...pin('legacy'), layout: ['unknown'] },
    ],
  }).replace('"zoom":5', '"zoom":1e999'));
  assert.deepEqual(session.loadWithLayout(), [
    { ...pin('hidden', false), layout: { mode: 'thumbnail', thumbnail: { size: { height: 123 } } } },
    pin('legacy'),
  ]);
});

test('AC-33 the byte cap never sacrifices v1 membership to optional layout', t => {
  const { profile, session } = fixture(t);
  const pins = Array.from({ length: 128 }, (_, index) => ({
    ...pin('\x01'.repeat(125) + String(index).padStart(3, '0'), false),
    layout: { ...layout, attachmentId: '\x02'.repeat(128) },
  }));
  session.save(pins);
  assert.ok(statSync(disk(profile)).size <= 128 * 1024);
  const read = new PinSession(profile, key).loadWithLayout();
  assert.deepEqual(read.map(({ id, visibleRequested }) => ({ id, visibleRequested })),
    pins.map(({ id, visibleRequested }) => ({ id, visibleRequested })));
  assert.deepEqual(read[0], pins[0]);
  assert.equal(read.at(-1).layout, undefined);
});

test('AC-33 restores a supported strip while hidden and keeps an expanded dock when the native strip is rejected', async () => {
  const { EventEmitter } = require('node:events');
  const Module = require('node:module');
  const display = { id: 44, bounds: { x: 0, y: 0, width: 1000, height: 800 } };
  display.workArea = display.bounds;
  let refuseStrip = false;
  const windows = [];
  class Window extends EventEmitter {
    constructor({ x, y, width, height, resizable }) {
      super();
      this.bounds = { x, y, width, height };
      this.resizable = resizable;
      this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, send() {} });
      windows.push(this);
    }
    isDestroyed() { return false; }
    isFocused() { return false; }
    isMinimized() { return false; }
    isVisible() { return false; }
    isResizable() { return this.resizable; }
    isAlwaysOnTop() { return false; }
    getBounds() { return this.bounds; }
    setBounds(bounds) { this.bounds = refuseStrip && bounds.height === 22 ? { ...bounds, height: 39 } : bounds; }
    setAspectRatio() {}
    setResizable(resizable) { this.resizable = resizable; }
    setMinimumSize() {}
    setShape() {}
    setVisibleOnAllWorkspaces() {}
    async loadFile() {}
    showInactive() { assert.fail('A restored hidden pin must not show'); }
  }
  const original = Module._load;
  let PinWindows;
  try {
    Module._load = function (request, ...args) {
      if (request === 'electron') return { BrowserWindow: Window, screen: {
        getPrimaryDisplay: () => display, getAllDisplays: () => [display],
        getDisplayNearestPoint: () => display, getCursorScreenPoint: () => ({ x: 500, y: 400 }),
      } };
      return original.call(this, request, ...args);
    };
    ({ PinWindows } = require('../dist/pins'));
  } finally { Module._load = original; }
  for (const refused of [false, true]) {
    refuseStrip = refused;
    const core = new PinWindows(() => {}, () => ({ pin: { toolbar: 'none', titleMaxLength: 24 } }),
      () => {}, () => {}, () => null, { list: () => ['attachment'],
        read: () => ({ width: 600, height: 450, png: Buffer.from([1]) }) });
    await core.open({ id: 'hidden' }, 'Synthetic title', false, {
      mode: 'full', zoom: 0.75, position: { x: 300, y: 140 }, dock: { displayId: display.id, edge: 'left', collapsed: true },
    });
    const win = windows.at(-1);
    const state = core.state(win.webContents);
    assert.equal(state.edge, 'left');
    assert.equal(state.collapsed, !refused);
    assert.equal(state.active, false);
    assert.equal(win.getBounds().x, 0);
    assert.equal(win.getBounds().height === 22, !refused);
    assert.equal(core.openSnapshot(true)[0].layout.dock.collapsed, !refused);
    assert.equal(core.openSnapshot(true)[0].visibleRequested, false);
  }
});
