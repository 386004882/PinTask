'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { crc32, deflateSync } = require('node:zlib');
const { DataLocation } = require('../dist/data-location');
const { PinSession } = require('../dist/pin-session');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAYAAACZgbYnAAAAEklEQVR4nGNgZGL+z8DCyvYfAAdcAhQ9irYfAAAAAElFTkSuQmCC', 'base64');
const phase = process.argv.find(arg => arg.startsWith('--pin-test-phase='))?.split('=')[1];
const pin = (id, visibleRequested) => ({ id, visibleRequested });
const members = pins => pins.map(({ id, visibleRequested }) => ({ id, visibleRequested }));

function solidPng(width, height, pixel) {
  const chunk = (type, bytes) => {
    const result = Buffer.alloc(bytes.length + 12);
    result.writeUInt32BE(bytes.length);
    result.write(type, 4);
    bytes.copy(result, 8);
    result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
    return result;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const row = Buffer.alloc(1 + width * 4);
  row.fill(Buffer.from(pixel), 1);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array(height).fill(row)))), chunk('IEND', Buffer.alloc(0))]);
}

if (!process.versions.electron) {
  verifyRestarts();
} else {
  const { app, BrowserWindow, dialog, globalShortcut, screen } = require('electron');
  const profile = app.commandLine.getSwitchValue('user-data-dir');
  const scratch = join(profile, '..');
  assert.match(scratch, /[\\/]\.pt029-pin-session-[^\\/]+$/);
  assert.ok(['seed', 'crash', 'restore', 'after-restore'].includes(phase));
  app.setPath('appData', scratch);
  app.setPath('sessionData', profile);
  const fail = error => { console.error(error); app.exit(1); };
  dialog.showErrorBox = (_title, message) => fail(new Error(message));
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [join(scratch, 'backup.sqlite')] });
  dialog.showMessageBox = async () => ({ response: 1 });
  globalShortcut.register = () => { throw new Error('Test must not register global hotkeys'); };
  require('../dist/windows-pin-shortcut').WindowsPinShortcut.create = async () => ({
    register() { throw new Error('Test must not register native hotkeys'); }, unregister() {},
  });
  require('../dist/resident').ResidentDesktop.prototype.start = () => {};
  require('../dist/desktop').readClipboardScreenshot = () => assert.fail('Test must not read the clipboard');
  let point;
  // Test monitor loss and hover/drag geometry without moving the real cursor or changing display settings.
  app.whenReady().then(() => {
    const display = screen.getPrimaryDisplay();
    screen.getAllDisplays = () => [display];
    point = { x: display.workArea.x + Math.floor(display.workArea.width / 2),
      y: display.workArea.y + Math.floor(display.workArea.height / 2) };
    screen.getCursorScreenPoint = () => point;
  }).catch(fail);
  const shows = new Map(), closed = new Set(), windows = new Map(), stripAccepted = new Map();
  app.on('browser-window-created', (_event, window) => {
    const id = window.getTitle().split(' · ')[1];
    if (!id) {
      window.show = () => {}; // Keep the real workbench out of the foreground.
      once(window.webContents, 'did-finish-load').then(() =>
        verifyPhase(app, BrowserWindow, screen, window, shows, closed, windows, stripAccepted, profile,
          next => { point = next; })).catch(fail);
      return;
    }
    shows.set(id, 0);
    windows.set(id, window);
    window.focus = () => {};
    if (id === 'hidden') {
      const setBounds = window.setBounds.bind(window);
      window.setBounds = bounds => {
        setBounds(bounds);
        if (bounds.height !== require('../dist/pin-caption').pinTitleHeight) return;
        const actual = window.getBounds();
        stripAccepted.set(id, ['x', 'y', 'width', 'height'].every(key => Math.abs(actual[key] - bounds[key]) <= 1));
      };
    }
    window.on('show', () => shows.set(id, shows.get(id) + 1));
    window.on('closed', () => closed.add(id));
  });
  require('../dist/main');
}

function verifyRestarts() {
  const { spawnSync } = require('node:child_process');
  const scratch = mkdtempSync(join(__dirname, '.pt029-pin-session-'));
  const profile = join(scratch, 'profile');
  mkdirSync(profile);
  const location = new DataLocation(profile);
  function withDataset(fn) {
    const db = location.open();
    try { return fn(db, new PinSession(profile, location.checkedActivePinSessionKey())); }
    finally { location.close(); }
  }
  function run(stage, exitCode) {
    const env = { ...process.env, APPDATA: scratch, LOCALAPPDATA: scratch, TMP: scratch, TEMP: scratch };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawnSync(require('electron'), [`--user-data-dir=${profile}`, '--disable-background-networking',
      '--disable-component-update', __filename, `--pin-test-phase=${stage}`],
    { env, windowsHide: true, encoding: 'utf8', timeout: 45_000 });
    if (child.error) throw child.error;
    assert.equal(child.status, exitCode, `${stage}: ${child.stdout}\n${child.stderr}`);
    assert.match(child.stdout, /\{"pid":\d+,"epoch":"[^"]+"}/);
    assert.doesNotMatch(child.stderr, /could not (?:read|save|restore)|Test must not/);
    const result = JSON.parse(child.stdout.match(/\{"pid":\d+,"epoch":"[^"]+"}/)[0]);
    const strip = child.stdout.match(/native collapsed strip accepted: (true|false)/)?.[1];
    console.log(`${stage}: Electron PID ${result.pid}, exit ${exitCode}${strip ? `, native collapsed strip accepted: ${strip}` : ''}`);
    return result;
  }
  try {
    const { settingsDisk } = require('../dist/settings');
    const settings = settingsDisk(join(profile, 'desktop-v03-r6.json'), process.platform);
    const defaults = settings.load().settings;
    settings.save({ ...defaults, pin: { ...defaults.pin, alwaysOnTop: false, toolbar: 'none' },
      shortcuts: Object.fromEntries(Object.keys(defaults.shortcuts).map(action => [action, null])) });
    withDataset(db => {
      for (const id of ['visible', 'hidden', 'offscreen', 'closed', 'recycled', 'no-image']) {
        const large = ['visible', 'hidden', 'offscreen'].includes(id);
        const width = id === 'hidden' ? 32 : large ? 600 : 1;
        const height = id === 'hidden' ? 180 : large ? 450 : 2;
        db.save({ id, width, height, createdAt: '2026-01-01T00:00:00.000Z',
          png: large ? solidPng(width, height, [20, 30, 40, 255]) : png });
      }
      db.updateTask('hidden', { title: '示例貼圖'.repeat(17), notes: '', sourceUrl: '' });
      const { epoch, snapshot } = db.readEditor('visible');
      assert.equal(db.writeEditor({ epoch, taskId: 'visible', operation: 'patch', mutationId: randomUUID(), version: 1,
        expected: { lifecycle_revision: snapshot.revisions.lifecycle_revision, attachments_revision: snapshot.revisions.attachments_revision },
        patch: { attachments: [{ id: snapshot.attachments[0].id },
          { id: 'chosen', png: solidPng(600, 450, [60, 70, 80, 255]) }] },
      }).kind, 'committed');
      db.exportBackup(join(scratch, 'backup.sqlite'));
    });
    const first = run('seed', 0);
    withDataset((db, session) => {
      const opened = session.loadWithLayout();
      assert.deepEqual(members(opened), [pin('visible', true), pin('hidden', false)], 'normal quit keeps the final open list');
      const evidence = JSON.parse(readFileSync(join(scratch, 'layout-evidence.json'), 'utf8'));
      const [, hidden] = opened;
      assert.equal(opened[0].layout.attachmentId, 'chosen');
      assert.equal(opened[0].layout.mode, 'thumbnail');
      assert.equal(opened[0].layout.thumbnail.size.width, evidence.thumbnailWidth);
      assert.deepEqual(opened[0].layout.thumbnail.crop, evidence.crop, 'quit flushes the last crop');
      const { epoch: visibleEpoch, snapshot: visible } = db.readEditor('visible');
      assert.equal(db.writeEditor({ epoch: visibleEpoch, taskId: 'visible', operation: 'patch', mutationId: randomUUID(), version: 1,
        expected: { lifecycle_revision: visible.revisions.lifecycle_revision, attachments_revision: visible.revisions.attachments_revision },
        patch: { attachments: [{ id: 'new-first', png }, { id: 'chosen' }, { id: visible.attachments[0].id }] },
      }).kind, 'committed');
      assert.equal(db.changeRecycle('recycle', db.taskTarget('recycled')).kind, 'recycled');
      db.updateTask('no-image', { title: 'Text only', notes: '', sourceUrl: '' });
      const { epoch, snapshot } = db.readEditor('no-image');
      assert.equal(db.writeEditor({ epoch, taskId: 'no-image', operation: 'patch', mutationId: randomUUID(), version: 1,
        expected: { lifecycle_revision: snapshot.revisions.lifecycle_revision, attachments_revision: snapshot.revisions.attachments_revision },
        patch: { attachments: [] },
      }).kind, 'committed');
      const { display, edge } = evidence;
      hidden.layout.dock = { displayId: display.id, edge, collapsed: true };
      session.save([...opened,
        { ...pin('offscreen', true), layout: { mode: 'full', zoom: 4, position: { x: 999999, y: -999999 },
          attachmentId: 'removed', dock: { displayId: -99999, edge: 'left', collapsed: true } } },
        pin('recycled', true), pin('no-image', true), pin('missing', true)]);
    });
    const crashed = run('crash', 37);
    withDataset((_db, session) => assert.deepEqual(members(session.load()), [pin('hidden', false)]));
    const restored = run('restore', 0);
    withDataset((db, session) => {
      assert.deepEqual(session.load(), []);
      assert.equal(db.hasCapture('recycled'), true, 'restore really replaced contents in place');
    });
    const final = run('after-restore', 0);
    assert.equal(new Set([first.epoch, crashed.epoch, restored.epoch, final.epoch]).size, 4);
    console.log('AC-33 layout, debounce/quit flush, hidden intent, stale IDs, abrupt exit and dataset restore passed');
  } finally { rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
}

async function verifyPhase(app, BrowserWindow, screen, main, shows, closed, windows, stripAccepted, profile, setCursor) {
  const execute = code => main.webContents.executeJavaScript(code);
  const call = (name, ...args) => execute(`window.pinTask[${JSON.stringify(name)}](...${JSON.stringify(args)})`);
  const state = () => call('readState');
  const pinCall = (id, name, ...args) => windows.get(id).webContents.executeJavaScript(
    `window.pinTask[${JSON.stringify(name)}](...${JSON.stringify(args)})`);
  const readPin = id => pinCall(id, 'readPinState');
  const display = screen.getPrimaryDisplay();
  const area = display.workArea;
  const evidencePath = join(profile, '..', 'layout-evidence.json');
  async function expectPins(expected) {
    for (let i = 0; i < 100; i++) {
      const snapshot = await state();
      if (JSON.stringify(snapshot.pinStatuses) === JSON.stringify(expected) &&
          BrowserWindow.getAllWindows().every(w => !w.webContents.isLoadingMainFrame())) {
        await delay(150);
        assert.deepEqual((await state()).pinStatuses, expected);
        return;
      }
      await delay(50);
    }
    assert.deepEqual((await state()).pinStatuses, expected);
    assert.fail('Pin renderers did not settle');
  }
  assert.equal((await state()).status, 'ready');
  const { epoch } = await call('readTaskEditor', 'visible');
  if (phase === 'seed') {
    for (const id of ['visible', 'hidden', 'closed']) await call('toggleTaskPin', id);
    await pinCall('hidden', 'controlPin', 'toggle-mode');
    await call('toggleTaskPinVisibility', 'hidden');
    await call('toggleTaskPin', 'closed');
    await expectPins({ visible: 'visible', hidden: 'hidden' });
    assert.ok(closed.has('closed'));
    const path = join(profile, (await require('node:fs/promises').readdir(profile))
      .find(name => /^pin-session-v01-[0-9a-f]{64}\.json$/.test(name)));
    const readSaved = () => JSON.parse(readFileSync(path, 'utf8')).pins[0].layout;
    const win = windows.get('visible');
    const before = readSaved();
    await pinCall('visible', 'controlPin', 'next-image');
    await pinCall('visible', 'controlPin', 'zoom-out');
    await pinCall('visible', 'controlPin', 'zoom-out');
    const fullZoom = (await readPin('visible')).zoom;
    await pinCall('visible', 'controlPin', 'toggle-mode');
    const rect = win.getContentBounds();
    const thumb = await readPin('visible');
    const x = rect.x + thumb.effectInset + thumb.imageShell.left;
    const y = rect.y + Math.floor(rect.height / 2);
    setCursor({ x, y });
    win.webContents.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left', modifiers: [] });
    const token = await pinCall('visible', 'beginPinDrag');
    assert.ok(token, 'synthetic thumbnail resize started');
    setCursor({ x: x + 24, y });
    await pinCall('visible', 'endPinDrag', token, true);
    assert.deepEqual(readSaved(), before, 'a burst of presentation edits is not written synchronously');
    for (let i = 0; i < 40 && readSaved().attachmentId !== 'chosen'; i++) await delay(50);
    const saved = readSaved();
    assert.equal(saved.attachmentId, 'chosen');
    assert.equal(saved.mode, 'thumbnail');
    assert.ok(saved.thumbnail.size.width > 0);
    const edge = [
      ['left', area.x === display.bounds.x], ['top', area.y === display.bounds.y],
      ['right', area.x + area.width === display.bounds.x + display.bounds.width],
      ['bottom', area.y + area.height === display.bounds.y + display.bounds.height],
    ].find(([, exposed]) => exposed)?.[0];
    assert.ok(edge);
    const beforePan = (await readPin('visible')).crop;
    await pinCall('visible', 'editPinCrop', { kind: 'pan', dx: -0.27, dy: 0.13 });
    const final = await readPin('visible');
    assert.notDeepEqual(final.crop, beforePan);
    writeFileSync(evidencePath, JSON.stringify({ bounds: win.getBounds(), crop: final.crop,
      thumbnailWidth: saved.thumbnail.size.width, zoom: final.zoom, fullZoom, display, edge }));
  } else if (phase === 'crash') {
    await expectPins({ visible: 'visible', hidden: 'hidden', offscreen: 'visible' });
    assert.deepEqual([...shows], [['visible', 1], ['hidden', 0], ['offscreen', 1]], 'hidden and stale pins never show');
    const visible = windows.get('visible');
    const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
    const image = await readPin('visible');
    assert.equal(image.imageCount, 3);
    assert.equal(image.imageIndex, 1, 'the saved attachment follows its ID, not its old index');
    assert.equal(image.mode, 'thumbnail');
    assert.deepEqual(image.crop, evidence.crop);
    assert.equal(image.zoom, evidence.zoom);
    assert.deepEqual(visible.getBounds(), evidence.bounds);
    assert.equal(image.active, false);
    await pinCall('visible', 'controlPin', 'toggle-mode');
    assert.equal((await readPin('visible')).zoom, evidence.fullZoom, 'return to the zoomed full view');
    const hidden = await readPin('hidden');
    assert.equal(hidden.edge, evidence.edge);
    assert.ok(stripAccepted.has('hidden'), 'the saved collapsed strip was applied to the native window');
    assert.equal(hidden.collapsed, stripAccepted.get('hidden'),
      'collapse only when current native bounds accept the strip; otherwise keep the expanded dock');
    console.log(`native collapsed strip accepted: ${hidden.collapsed}`);
    const offscreen = await readPin('offscreen');
    assert.equal(offscreen.imageIndex, 0, 'fall back to the current first attachment');
    assert.equal(offscreen.edge, null, 'missing dock display restores as a normal window');
    assert.equal(offscreen.collapsed, false);
    const box = windows.get('offscreen').getBounds();
    assert.ok(box.x >= area.x && box.y >= area.y &&
      box.x + box.width <= area.x + area.width && box.y + box.height <= area.y + area.height, 'restore fits the current work area');
    await call('toggleTaskPin', 'visible');
    await call('toggleTaskPin', 'offscreen');
    console.log(JSON.stringify({ pid: process.pid, epoch }));
    app.on('before-quit', () => assert.fail('Abrupt exit must not run normal quit handlers'));
    app.exit(37);
    return;
  } else if (phase === 'restore') {
    await expectPins({ hidden: 'hidden' });
    assert.deepEqual([...shows], [['hidden', 0]]);
    const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
    assert.equal((await readPin('hidden')).edge, evidence.edge);
    assert.equal((await call('restoreBackup')).kind, 'restored');
    await expectPins({});
    assert.notEqual((await call('readTaskEditor', 'visible')).epoch, epoch);
  } else {
    await expectPins({});
    assert.equal(shows.size, 0);
  }
  console.log(JSON.stringify({ pid: process.pid, epoch }));
  await call('quitApp');
}
