'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { crc32, deflateSync } = require('node:zlib');
const vm = require('node:vm');
const protocol = require('../dist/protocol');
const { datasetName } = require('../dist/data-location');
const { projectOrderFile } = require('../dist/project-order');

async function mainHarness(t, options = {}) {
  const directory = mkdtempSync(join('test', '.history-ipc-'));
  const handlers = new Map();
  const notifications = [];
  const diagnostics = [];
  const windows = [];
  const paths = [];
  const appIds = [];
  const removedSwitches = [];
  const registered = new Map();
  const safeRegistered = new Map();
  const nativeShows = [];
  const hints = [];
  const menus = [];
  const closedNotifications = [];
  const externalRequests = [];
  const openedDirectories = [], paused = [], relaunches = [], directoryDialogs = [];
  let cursor = { x: 100, y: 100 };
  let requestTraySettings;
  let reminderChecks = 0;
  let displays = [
    { id: 1, workArea: { x: 0, y: 0, width: 1200, height: 900 } },
    { id: 2, workArea: { x: -1100, y: -100, width: 1100, height: 800 } },
  ];
  const profile = options.manualProfile ? resolve(directory, options.manualProfile === true ? 'manual' : options.manualProfile) : '';
  await options.prepare?.(profile || resolve(directory, 'PinTask-v03-R6'), resolve(directory));
  const legacy = join(profile || resolve(directory, 'PinTask-v03'), 'pintask-v03.sqlite');
  if (options.seedLegacy) {
    mkdirSync(resolve(legacy, '..'), { recursive: true });
    writeFileSync(legacy, 'legacy sentinel');
  }
  let quits = 0;
  const app = new EventEmitter();
  Object.assign(app, {
    commandLine: { getSwitchValue: () => profile, removeSwitch: name => removedSwitches.push(name) },
    getPath: name => paths.find(([key]) => key === name)?.[1] ?? resolve(directory),
    setPath: (name, path) => paths.push([name, path]),
    setAppUserModelId: id => appIds.push(id),
    requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(),
    quit: () => { quits++; },
    relaunch: (...args) => {
      if (options.failRelaunch) throw new Error('synthetic relaunch unavailable');
      relaunches.push(args);
    },
  });
  class FakeWindow extends EventEmitter {
    constructor(options = {}) {
      super();
      this.options = options;
      this.hidden = options.show === false;
      this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
      this.webContents = new EventEmitter();
      Object.assign(this.webContents, {
        mainFrame: {},
        send: (...args) => notifications.push(args),
        isLoadingMainFrame: () => !!this.loadingMainFrame,
        setWindowOpenHandler() {},
      });
      windows.push(this);
    }
    async loadFile() {
      if (this.options.transparent) await options.pinLoad?.(this);
      this.emit('ready-to-show');
    }
    removeMenu() { this.menuRemoved = true; }
    hide() { if (!this.hidden) { this.hidden = true; this.blur(); this.emit('hide'); } }
    show() { this.showInactive(); this.focus(); }
    showInactive() {
      if (this.hidden) { this.hidden = false; this.emit('show'); }
      this.restore();
    }
    minimize() { if (!this.minimized) { this.minimized = true; this.blur(); this.emit('minimize'); } }
    restore() { if (this.minimized) { this.minimized = false; this.emit('restore'); } }
    maximize() { if (!this.maximized) { this.maximized = true; this.emit('maximize'); } }
    unmaximize() { if (this.maximized) { this.maximized = false; this.emit('unmaximize'); } }
    isMaximized() { return !!this.maximized; }
    getNativeWindowHandle() { return this; }
    setAspectRatio(aspect, extra) { this.aspect = { aspect, extra }; }
    setMinimumSize(width, height) { this.minimum = { width, height }; }
    setResizable(value) { this.options.resizable = value; }
    setAlwaysOnTop(value) { this.options.alwaysOnTop = value; }
    isAlwaysOnTop() { return this.options.alwaysOnTop; }
    getBounds() { return { ...this.bounds }; }
    getContentBounds() { return this.getBounds(); }
    getNormalBounds() { return this.getBounds(); }
    setBounds(bounds) { this.bounds = { ...bounds }; this.emit('resize'); }
    setPosition(x, y) { Object.assign(this.bounds, { x, y }); }
    close() {
      let prevented = false;
      this.emit('close', { preventDefault() { prevented = true; } });
      if (!prevented) this.destroy();
    }
    destroy() { if (!this.destroyed) { this.blur(); this.destroyed = true; this.emit('closed'); } }
    isVisible() { return !this.hidden; }
    focus() {
      if (this.focused || this.hidden || this.minimized || this.destroyed) return;
      for (const window of windows) window.blur();
      this.focused = true;
      this.emit('focus');
    }
    blur() {
      if (!this.focused) return;
      this.focused = false;
      this.emit('blur');
    }
    isFocused() { return !!this.focused; }
    isMinimized() { return !!this.minimized; }
    isDestroyed() { return !!this.destroyed; }
  }
  class FakePins {
    async initialize() {}
    async open() {}
    summary() { return []; }
    openSnapshot() { return []; }
    closeAll() {}
    closeTask() {}
    updateTitle() {}
    refreshTaskImage() {}
    preferencesChanged() {}
    cancelScopeSwitch() {}
  }
  const screen = new EventEmitter();
  Object.assign(screen, {
    getPrimaryDisplay: () => displays[0],
    getAllDisplays: () => displays,
    getCursorScreenPoint: () => ({ ...cursor }),
    getDisplayNearestPoint: point => point.x < 0 && displays[1] ? displays[1] : displays[0],
    getDisplayMatching: bounds => bounds.x + bounds.width / 2 < 0 && displays[1] ? displays[1] : displays[0],
  });
  const electron = {
    app, BrowserWindow: FakeWindow,
    ipcMain: { handle: (name, handler) => {
      assert.equal(handlers.has(name), false);
      handlers.set(name, handler);
    } },
    screen,
    Menu: { buildFromTemplate(items) {
      return {
        items,
        popup({ window, callback }) { this.window = window; this.dismiss = callback; menus.push(this); },
        closePopup() { this.dismiss(); },
      };
    } },
    globalShortcut: {
      register(accelerator, callback) {
        if (registered.has(accelerator) || options.occupied?.includes(accelerator)) return false;
        registered.set(accelerator, callback);
        return true;
      },
      unregister: accelerator => registered.delete(accelerator),
      unregisterAll: () => registered.clear(),
    },
    dialog: {
      showErrorBox: (...args) => diagnostics.push(args),
      showMessageBox: async (_window, settings) => ({
        response: settings.title === '打开来源链接' && options.sourceConfirm ? await options.sourceConfirm() :
          settings.buttons.includes('放弃修改并退出') ? options.confirmQuit ?? 0 :
          settings.title === '确认更换数据库目录' ? options.confirmMove ?? 0 :
          settings.title === '明确使用以前的数据库' ? options.confirmPrevious ?? 0 : options.confirmRestore ?? 0,
      }),
      showOpenDialog: async (_window, settings) => {
        directoryDialogs.push(settings.properties);
        return options.openDialog ?? { canceled: true, filePaths: [] };
      },
      showSaveDialog: async () => options.saveDialog ?? { canceled: true },
    },
    shell: { openExternal: async url => externalRequests.push(url), openPath: async folder => { openedDirectories.push(folder); return ''; } },
  };
  function mockedPins() {
    const exports = {};
    vm.runInNewContext(readFileSync(resolve('dist', 'pins.js'), 'utf8'), {
      exports, __dirname: resolve('dist'), process, Buffer, console,
      performance, setTimeout, clearTimeout,
      require: name => {
        if (name === 'electron') return electron;
        if (name === './windows-pin-display') return { WindowsPinDisplay: {
          async create() { return { show: (window, top) => nativeShows.push({ window, top }) }; },
        } };
        return name.startsWith('./') ? require(resolve('dist', name)) : require(name);
      },
    });
    return exports;
  }
  const entry = resolve('dist', 'main.js');
  vm.runInNewContext(readFileSync(entry, 'utf8'), {
    exports: {}, __dirname: resolve('dist'), process, Buffer,
    console: { error: (...args) => diagnostics.push(args) },
    require: name => {
      if (name === 'electron') return electron;
      if (name === './pins') return options.realPins ? mockedPins() : { PinWindows: FakePins };
      if (name === './windows-pin-shortcut') return { WindowsPinShortcut: { async create() { return {
        register(key, dispatch) {
          if (safeRegistered.has(key) || registered.has(key)) return false;
          safeRegistered.set(key, dispatch);
          return true;
        },
        unregister: key => safeRegistered.delete(key),
      }; } } };
      if (name === './resident') return { ResidentDesktop: class {
        constructor(_store, _window, _quit, _select, _changed, openSettings) { requestTraySettings = openSettings; }
        state = { trayAvailable: options.trayAvailable ?? true, notificationAvailable: true, warning: '' };
        start() {}
        stop() {}
        check() { reminderChecks++; }
        reset() {}
        closeTask(id) { closedNotifications.push(id); }
         setPaused(value) { paused.push(value); }
         settleDeliveries() { return options.settleDeliveries?.() ?? Promise.resolve(); }
        show() { windows[0]?.show(); windows[0]?.focus(); }
        hint(text) { hints.push(text); }
      } };
      if (name === './desktop') return {
        readClipboardScreenshot: () => {
          if (Object.hasOwn(options, 'screenshot')) return options.screenshot;
          throw new Error('Clipboard must not be used by unit tests');
        },
      };
      if (name === 'node:timers' && options.timers) return options.timers;
      return name.startsWith('./') ? require(resolve('dist', name)) : require(name);
    },
  }, { filename: entry });
  await new Promise(resolve => setImmediate(resolve));
  t.after(() => {
    app.emit('will-quit');
    rmSync(directory, { recursive: true, force: true });
  });
  if (!options.expectStartupError) assert.deepEqual(diagnostics, []);
  assert.equal(windows.length, options.expectProfileRejection ? 0 : 1, 'Only mocked windows may be constructed');
  if (windows.length) assert.deepEqual(notifications.shift(), [protocol.mainVisibilityChanged, true]);
  const contents = windows[0]?.webContents;
  const source = { sender: contents, senderFrame: contents?.mainFrame };
  return {
    handlers, notifications, source, windows, paths, appIds, removedSwitches, registered, lifecycle: app, screen, nativeShows, menus, hints, safeRegistered,
    closedNotifications, externalRequests, openedDirectories, paused, relaunches, diagnostics, directoryDialogs,
    traySettings: () => requestTraySettings(),
    setCursor: point => { cursor = point; },
    unplug: () => { displays = displays.slice(0, 1); screen.emit('display-removed'); },
    database: join(app.getPath('userData'), datasetName),
    profile, legacy, appData: resolve(directory),
    get quits() { return quits; },
    get reminderChecks() { return reminderChecks; },
    invoke: (channel, ...args) => {
      const handler = handlers.get(channel);
      assert.equal(typeof handler, 'function');
      return handler(source, ...args);
    },
  };
}

test('classification IPC is main-window-only, reports receipts, and does not permit dropped-file navigation', async t => {
  const app = await mainHarness(t);
  const [window] = app.windows;
  assert.equal(window.options.webPreferences.navigateOnDragDrop, false);
  let blocked = false;
  window.webContents.emit('will-navigate', { preventDefault: () => { blocked = true; } });
  assert.equal(blocked, true);

  const destination = app.invoke('pintask:create-project', 'Destination', 'blue');
  const task = app.invoke(protocol.createTextTask, { title: 'Synthetic task', notes: '', sourceUrl: '' });
  const { epoch, snapshot } = app.invoke(protocol.readTaskEditor, task.id);
  const request = { operation: 'move', epoch, taskId: task.id, mutationId: randomUUID(),
    expected: { lifecycle_revision: snapshot.revisions.lifecycle_revision, classification_revision: snapshot.revisions.classification_revision },
    target: { kind: 'project', projectId: destination.id }, previous: { kind: 'project', projectId: null } };
  assert.throws(() => app.handlers.get(protocol.classifyTask)({ ...app.source, senderFrame: {} }, request), /Invalid prototype/);
  assert.throws(() => app.invoke(protocol.classifyTask, request, 'extra'), /unavailable/);
  const before = app.invoke(protocol.readPrototypeState).taskRevision;
  const reminderChecks = app.reminderChecks;
  const oldTarget = { kind: 'inbox', inInbox: true };
  assert.equal(app.invoke(protocol.classifyTask, { ...request, target: oldTarget }).kind, 'invalid-command');
  const { taskId, expected } = request;
  assert.equal(app.invoke(protocol.writeTaskEditor, {
    epoch, taskId, expected, version: 1, patch: {}, mutationId: randomUUID(), operation: 'move',
  }).kind, 'invalid-command');
  const moved = app.invoke(protocol.classifyTask, request);
  assert.equal(moved.head.plan.projectId, destination.id);
  assert.equal(moved.mutationId, request.mutationId);
  assert.equal(app.invoke(protocol.classifyTask, request).replayed, true);
  assert.equal(app.invoke(protocol.readPrototypeState).taskRevision, before + 1);
  const undone = app.invoke(protocol.classifyTask, { operation: 'undo', mutationId: randomUUID(), move: moved.undo });
  assert.equal(undone.head.plan.projectId, null);
  assert.equal(app.invoke(protocol.readPrototypeState).taskRevision, before + 2);
  assert.equal(app.reminderChecks, reminderChecks);
});

test('PT-028 hierarchy IPC requires the workbench main frame and publishes only committed changes', async t => {
  const app = await mainHarness(t);
  const task = title => app.invoke(protocol.createTextTask, { title, notes: '', sourceUrl: '' });
  const parent = task('Synthetic parent');
  const child = task('Synthetic child');
  const { epoch, snapshot } = app.invoke(protocol.readTaskEditor, parent.id);
  const command = { epoch, taskId: child.id, expected: { lifecycle: 0, relation: 0 },
    parent: { taskId: parent.id, epoch, lifecycle: snapshot.revisions.lifecycle_revision } };
  const untrusted = { ...app.source, senderFrame: {} };
  assert.throws(() => app.handlers.get(protocol.readTaskChildren)(untrusted, parent.id), /Invalid prototype/);
  assert.throws(() => app.handlers.get(protocol.setTaskParent)(untrusted, command), /Invalid prototype/);
  assert.throws(() => app.invoke(protocol.readTaskChildren, parent.id, 'extra'), /Invalid task ID/);
  assert.throws(() => app.invoke(protocol.readTaskChildren, ''), /Invalid task id/);
  assert.throws(() => app.invoke(protocol.setTaskParent, command, 'extra'), /unavailable/);
  const revision = () => app.invoke(protocol.readPrototypeState).taskRevision;
  const before = revision();
  const reminderChecks = app.reminderChecks;
  const moved = app.invoke(protocol.setTaskParent, command);
  assert.equal(moved.kind, 'committed');
  assert.equal(moved.head.relation.parentId, parent.id);
  assert.equal(revision(), before + 1);
  assert.equal(app.invoke(protocol.setTaskParent, command).kind, 'stale-relation');
  assert.equal(app.invoke(protocol.setTaskParent, { ...command, expected: { lifecycle: 0, relation: 1 } }).kind, 'unchanged');
  assert.equal(revision(), before + 1);
  assert.deepEqual(app.invoke(protocol.readTaskChildren, parent.id).map(item => item.id), [child.id]);
  assert.equal(app.invoke(protocol.readTaskEditor, parent.id).snapshot.relation.childCount, 1);
  assert.equal(app.invoke(protocol.setTaskParent, moved.undo).kind, 'committed');
  assert.deepEqual(app.invoke(protocol.readTaskChildren, parent.id), []);
  assert.equal(revision(), before + 2);
  assert.equal(app.reminderChecks, reminderChecks);
});

test('AC-30 dashboard IPC accepts only the workbench main frame and valid years without publishing changes', async t => {
  const app = await mainHarness(t);
  for (const source of [
    { sender: {}, senderFrame: app.source.senderFrame },
    { sender: app.source.sender, senderFrame: {} },
  ]) {
    assert.throws(() => app.handlers.get(protocol.readDashboard)(source, 2026), /Invalid prototype request source/);
  }
  for (const args of [[], [2026, null], [NaN], [Infinity], [-1], [0], [10000], [2026.1], ['2026'], [null], [{}]]) {
    assert.throws(() => app.invoke(protocol.readDashboard, ...args), /Invalid dashboard (request|year)/);
  }
  for (const year of [1, 9999]) {
    assert.deepEqual(app.invoke(protocol.readDashboard, year), {
      year, total: 0, days: [], years: [], projects: [], averageDurationMs: null, longestDurationMs: null,
    });
  }
  const task = app.invoke(protocol.createTextTask, { title: 'Synthetic dashboard IPC', notes: '', sourceUrl: '' });
  app.invoke(protocol.completeTask, task.id);
  const page = app.invoke('pintask:read-project-history', { text: '', fromDate: '', toDate: '' }, null, null, 'tasks');
  const year = new Date(page.items[0].completedAt).getFullYear();
  app.notifications.length = 0;
  assert.equal(app.invoke(protocol.readDashboard, year).total, 1);
  assert.equal(app.invoke(protocol.readPrototypeState).taskRevision, 2);
  assert.deepEqual(app.notifications, []);
});

test('AC-30 dashboard preload invokes only its fixed channel and requests fail if the database is unavailable', async t => {
  const calls = [];
  let exposed;
  vm.runInNewContext(readFileSync(resolve('dist', 'preload.js'), 'utf8'), {
    exports: {},
    require(name) {
      assert.equal(name, 'electron');
      return {
        contextBridge: { exposeInMainWorld(key, api) { if (key === 'pinTask') exposed = api; } },
        ipcRenderer: { invoke: async (...args) => { calls.push(args); } },
      };
    },
  });
  await exposed.readDashboard(2026);
  assert.deepEqual(calls, [[protocol.readDashboard, 2026]]);

  const app = await mainHarness(t, { expectStartupError: true, prepare(profile) {
    mkdirSync(profile);
    writeFileSync(join(profile, datasetName), 'synthetic invalid SQLite file');
  } });
  assert.equal(app.invoke(protocol.readPrototypeState).status, 'storage-error');
  assert.throws(() => app.invoke(protocol.readDashboard, 2026), /Local capture storage unavailable/);
  assert.deepEqual(app.notifications, []);
});

test('settings navigation shares one event and suppresses global actions in the foreground editor', async t => {
  const app = await mainHarness(t, { realPins: true });
  const capture = 'CommandOrControl+Alt+Shift+P';
  const [window] = app.windows;
  assert.throws(() => app.handlers.get(protocol.requestSettings)({ ...app.source, senderFrame: {} }), /Invalid prototype/);
  assert.throws(() => app.handlers.get(protocol.setSettingsEditing)({ ...app.source, senderFrame: {} }, true), /Invalid prototype/);
  assert.throws(() => app.invoke(protocol.setSettingsEditing, 'true'), /Invalid settings/);
  window.hide();
  app.traySettings();
  app.invoke(protocol.requestSettings);
  assert.equal(window.isVisible(), true);
  assert.equal(window.isFocused(), true);
  assert.deepEqual(app.notifications.filter(([name]) => name === protocol.settingsRequested),
    [[protocol.settingsRequested], [protocol.settingsRequested]]);
  app.invoke(protocol.setSettingsEditing, true);
  app.registered.get(capture)();
  assert.equal(app.invoke(protocol.readPrototypeState).captureSequence, 0);
  app.invoke(protocol.setSettingsEditing, false);
  app.registered.get(capture)();
  assert.equal(app.invoke(protocol.readPrototypeState).captureSequence, 1);
});

test('PT-027 recording releases both registrars only for an authorized foreground workbench', async t => {
  const occupied = ['CommandOrControl+Alt+Shift+M'];
  const app = await mainHarness(t, { occupied });
  const [window] = app.windows;
  const record = active => app.invoke(protocol.setShortcutRecording, active);
  const initial = app.invoke(protocol.readSettings);
  const capture = initial.active.capture;
  const native = initial.active.reopenPin;
  const oldCapture = app.registered.get(capture);
  const oldNative = app.safeRegistered.get(native);
  const draft = { ...initial.requested, shortcuts: { ...initial.requested.shortcuts, capture: 'K' } };
  const handler = app.handlers.get(protocol.setShortcutRecording);
  assert.throws(() => handler({ ...app.source, sender: {} }, true), /Invalid prototype/);
  assert.throws(() => handler({ ...app.source, senderFrame: {} }, true), /Invalid prototype/);
  assert.throws(() => app.invoke(protocol.setShortcutRecording, true, false), /Invalid shortcut recording/);
  assert.throws(() => record('true'), /Invalid shortcut recording/);
  window.blur();
  assert.equal(record(true), false);
  assert.equal(app.registered.get(capture), oldCapture);
  window.focus();
  app.invoke(protocol.setSettingsEditing, true);
  window.loadingMainFrame = true;
  assert.equal(record(true), false);
  window.loadingMainFrame = false;
  assert.equal(record(true), true);
  assert.equal(record(true), true);
  assert.equal(app.registered.size, 0);
  assert.equal(app.safeRegistered.size, 0);
  oldCapture();
  oldNative?.();
  assert.equal(app.invoke(protocol.readPrototypeState).captureSequence, 0);
  assert.deepEqual(app.hints, []);
  assert.deepEqual(app.invoke(protocol.readSettings), initial);
  assert.equal(app.invoke(protocol.applySettings, draft).kind, 'invalid-settings');
  assert.equal(app.invoke(protocol.resetSettings).kind, 'invalid-settings');
  assert.equal(record(false), true);
  assert.equal(record(false), true);
  assert.deepEqual(app.invoke(protocol.readSettings), initial);
  app.registered.get(capture)();
  assert.equal(app.invoke(protocol.readPrototypeState).captureSequence, 0, 'editing still suppresses dispatch');
  assert.equal(app.invoke(protocol.applySettings, draft).kind, 'applied');
  app.invoke(protocol.setSettingsEditing, false);
  oldCapture();
  oldNative?.();
  assert.equal(app.invoke(protocol.readPrototypeState).captureSequence, 0, 'stale registrations cannot dispatch');
  assert.deepEqual(app.hints, []);
  assert.equal(app.invoke(protocol.readSettings).active.capture, 'K');
  assert.equal(app.registered.has(capture), false);
  assert.ok(app.registered.has('K'));
});

test('PT-027 recording restores registrations on workbench lifecycle changes and unmount', async t => {
  const app = await mainHarness(t);
  const [window] = app.windows;
  const record = active => app.invoke(protocol.setShortcutRecording, active);
  const initial = app.invoke(protocol.readSettings);
  for (const stop of [
    () => window.blur(),
    () => window.hide(),
    () => window.minimize(),
    () => app.invoke(protocol.setSettingsEditing, false),
    () => window.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true }),
    () => window.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }),
    () => window.webContents.emit('render-process-gone'),
    () => window.emit('close', { preventDefault() {} }),
  ]) {
    window.show();
    app.invoke(protocol.setSettingsEditing, true);
    assert.equal(record(true), true);
    // Child frame navigation is not a change to the workbench document.
    window.webContents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
    assert.equal(app.registered.size, 0);
    stop();
    assert.ok(app.registered.has(initial.active.capture));
    if (initial.active.reopenPin) assert.ok(app.safeRegistered.has(initial.active.reopenPin));
    assert.deepEqual(app.invoke(protocol.readSettings), initial);
  }
});

test('history and transition IPC reject foreign windows, child frames and malformed calls before writes', async t => {
  const app = await mainHarness(t);
  const query = { title: '', fromDate: '', toDate: '' };
  for (const [channel, args] of [
    [protocol.readHistory, [query, null]],
    [protocol.completeTask, ['synthetic-task']],
    [protocol.reopenTask, ['synthetic-task']],
  ]) {
    for (const source of [
      { sender: {}, senderFrame: app.source.senderFrame },
      { sender: app.source.sender, senderFrame: {} },
    ]) {
      assert.throws(() => app.handlers.get(channel)(source, ...args), /Invalid prototype request source/);
    }
  }
  for (const channel of [protocol.completeTask, protocol.reopenTask]) {
    for (const args of [[], [null], [''], ['x'.repeat(129)], ['task', 'extra']]) {
      assert.throws(() => app.invoke(channel, ...args), /Invalid task /);
    }
  }
  for (const args of [
    [], [query], [query, null, 'extra'], [query, undefined],
    [null, null], [{ ...query, projectId: 'not-in-PT005' }, null],
    [{ ...query, fromDate: '2026-02-30' }, null],
  ]) assert.throws(() => app.invoke(protocol.readHistory, ...args), /Invalid /);
  assert.equal(app.invoke(protocol.readPrototypeState).taskRevision, 0);
  assert.equal(app.invoke(protocol.readHistory, query, null).total, 0);
  assert.deepEqual(app.notifications, [], 'Rejected requests cannot broadcast success');
});

test('real task IPC commits completion and reopen with independent revisions and latest-only displayed history', async t => {
  const app = await mainHarness(t);
  const draft = { title: 'Synthetic action', notes: 'Keep notes', sourceUrl: '' };
  const task = app.invoke(protocol.createTextTask, draft);
  const query = { title: 'Synthetic', fromDate: '', toDate: '' };
  const completed = app.invoke(protocol.completeTask, task.id);
  const first = app.invoke(protocol.readHistory, query, null).items[0];
  assert.deepEqual(completed, { ...task, status: 'done' });
  assert.equal(app.invoke(protocol.readTasks, 'all', null).total, 0);
  assert.equal(app.invoke(protocol.readPrototypeState).taskRevision, 2);
  assert.throws(() => app.invoke(protocol.completeTask, task.id));
  assert.equal(app.invoke(protocol.readPrototypeState).taskRevision, 2);
  assert.deepEqual(app.invoke(protocol.reopenTask, task.id), task);
  assert.equal(app.invoke(protocol.readTasks, 'all', null).total, 1);
  assert.equal(app.invoke(protocol.readHistory, query, null).total, 0);
  app.invoke(protocol.completeTask, task.id);
  const second = app.invoke(protocol.readHistory, query, null);
  assert.equal(second.total, 1);
  assert.equal(second.items[0].status, 'done');
  assert.notEqual(second.items[0].eventId, first.eventId);
  const state = app.invoke(protocol.readPrototypeState);
  assert.equal(state.taskRevision, 4);
  assert.equal(state.captureSequence, 0);
  assert.equal(state.status, 'ready', 'Task state changes must not impersonate successful image captures');
  assert.equal(app.notifications.length, 4);
  assert.ok(app.notifications.every(([channel]) => channel === protocol.prototypeStateChanged));
});

test('preload exposes explicit typed history calls without adding a generic IPC bridge', async () => {
  const calls = [];
  let exposed;
  vm.runInNewContext(readFileSync(resolve('dist', 'preload.js'), 'utf8'), {
    exports: {},
    require: name => {
      assert.equal(name, 'electron');
      return {
        contextBridge: { exposeInMainWorld: (name, api) => {
          assert.equal(name, 'pinTask');
          exposed = api;
        } },
        ipcRenderer: { invoke: (...args) => {
          calls.push(args);
          return Promise.resolve(args[0] === protocol.setShortcutRecording ? true : undefined);
        } },
      };
    },
  });
  const query = { title: 'test', fromDate: '', toDate: '' };
  await exposed.readHistory(query, null);
  await exposed.readProjectHistory(query, null, null);
  await exposed.readProjectHistory(query, '', 'subtasks\0event\0task', 'subtasks');
  await exposed.completeTask('synthetic');
  await exposed.reopenTask('synthetic');
  assert.equal(await exposed.setShortcutRecording(true), true);
  assert.equal(await exposed.setShortcutRecording(false), true);
  assert.deepEqual(calls, [
    [protocol.readHistory, query, null],
    ['pintask:read-project-history', query, null, null],
    ['pintask:read-project-history', query, '', 'subtasks\0event\0task', 'subtasks'],
    [protocol.completeTask, 'synthetic'],
    [protocol.reopenTask, 'synthetic'],
    [protocol.setShortcutRecording, true],
    [protocol.setShortcutRecording, false],
  ]);
  for (const key of ['invoke', 'send', 'ipcRenderer', 'require', 'readFile', 'writeFile']) {
    assert.equal(key in exposed, false);
  }
});

test('failed transitions cannot increment task revisions or emit successful state-change notifications', async t => {
  const app = await mainHarness(t);
  const task = app.invoke(protocol.createTextTask, { title: 'Atomic IPC action', notes: '', sourceUrl: '' });
  const database = new DatabaseSync(app.database);
  try {
    database.exec(`CREATE TRIGGER fail_completion BEFORE UPDATE OF status ON tasks
      BEGIN SELECT RAISE(ABORT, 'synthetic transition failure'); END`);
    const before = app.invoke(protocol.readPrototypeState).taskRevision;
    const count = app.notifications.length;
    assert.throws(() => app.invoke(protocol.completeTask, task.id), /synthetic transition failure/);
    assert.equal(app.invoke(protocol.readTask, task.id).status, 'todo');
    assert.equal(app.invoke(protocol.readPrototypeState).taskRevision, before);
    assert.equal(app.notifications.length, count);
    assert.equal(app.invoke(protocol.readHistory, { title: '', fromDate: '', toDate: '' }, null).total, 0);
  } finally { database.close(); }
});

test('POC channels remain main-window/frame restricted and reject malformed metadata without writes', async t => {
  const app = await mainHarness(t);
  const plan = { projectId: null, priority: 'normal', dueAt: null, followUpAt: null,
    dueReminder: false, followUpReminder: false, focusDate: null };
  const draft = { title: 'Synthetic POC task', notes: '', sourceUrl: '' };
  const valid = [
    ['read-projects', []], ['create-project', ['Synthetic', 'green']], ['rename-project', ['task', 'Synthetic', null]],
    ['delete-project', ['task']], ['read-task-plan', ['task']], ['save-planned-task', [null, draft, plan]],
    ['read-task-page', [{ view: 'all', projectId: null }, null]],
    ['read-project-history', [{ title: '', fromDate: '', toDate: '' }, null, null]],
    ['read-project-history', [{ title: '', fromDate: '', toDate: '' }, null, null, 'subtasks']],
    ['read-today', []], ['set-waiting', ['task', true]], ['export-backup', []],
    ['restore-backup', []], ['hide-window', []], ['quit-app', []],
  ];
  for (const [suffix, args] of valid) {
    const handler = app.handlers.get(`pintask:${suffix}`);
    for (const source of [{ sender: {}, senderFrame: app.source.senderFrame },
      { sender: app.source.sender, senderFrame: {} }]) {
      assert.throws(() => handler(source, ...args), /Invalid prototype request source/);
    }
  }
  for (const [suffix, args] of [
    ['read-projects', ['extra']], ['create-project', ['']], ['rename-project', ['task']],
    ['create-project', ['Synthetic', 'purple']], ['create-project', ['Synthetic', undefined]],
    ['rename-project', [randomUUID(), 'Synthetic', {}]], ['read-task-page', [{ view: 'inbox', projectId: null }, null]],
    ['delete-project', ['task', 'extra']], ['read-task-plan', [null]],
    ['save-planned-task', [null, draft, { ...plan, extra: true }]],
    ['save-planned-task', [null, draft, { ...plan, priority: 'urgent' }]],
    ['save-planned-task', [null, draft, { ...plan, dueReminder: true }]],
    ['read-task-page', [{ view: 'all', projectId: null, extra: true }, null]],
    ['read-project-history', [{ title: '', fromDate: '', toDate: '' }, undefined, null]],
    ['read-project-history', [{ title: '', fromDate: '', toDate: '' }, null, null, 'all']],
    ['read-project-history', [{ title: '', fromDate: '', toDate: '' }, null, null, undefined]],
    ['read-project-history', [{ title: '', fromDate: '', toDate: '' }, null, null, 'tasks', 'extra']],
    ['read-project-history', [{ title: '', fromDate: '', toDate: '' }, null, {}, 'subtasks']],
    ['read-today', [null]], ['set-waiting', ['task', 1]],
    ['export-backup', ['arbitrary-path']], ['restore-backup', ['arbitrary-path']],
  ]) assert.throws(() => app.invoke(`pintask:${suffix}`, ...args));
  assert.equal(app.invoke(protocol.readPrototypeState).taskRevision, 0);
  assert.deepEqual(app.notifications, []);
  assert.deepEqual(app.invoke('pintask:read-projects'), []);
});

test('POC atomic task planning, project filtering, global Today and waiting IPC are fully wired', async t => {
  const app = await mainHarness(t);
  const a = app.invoke('pintask:create-project', 'Project A', null);
  const b = app.invoke('pintask:create-project', 'Project B', 'green');
  assert.deepEqual(app.invoke('pintask:read-projects'), [a, b]);
  const recolored = app.invoke('pintask:rename-project', b.id, 'Project B renamed', 'gold');
  assert.deepEqual(recolored, { id: b.id, name: 'Project B renamed', color: 'gold' });
  assert.throws(() => app.invoke('pintask:rename-project', b.id, 'Rejected', 'GOLD'), /Invalid project color/);
  assert.deepEqual(app.invoke('pintask:read-projects'), [a, recolored]);
  const today = new Date();
  const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const plan = { projectId: b.id, priority: 'high', dueAt: '2020-01-01T00:00:00.000Z',
    followUpAt: '2020-01-01T00:00:00.000Z', dueReminder: false, followUpReminder: false, focusDate: date };
  const task = app.invoke('pintask:save-planned-task', null,
    { title: 'Other project urgent task', notes: 'Synthetic', sourceUrl: '' }, plan);
  assert.deepEqual(app.invoke('pintask:read-task-plan', task.id), plan);
  assert.equal(app.invoke('pintask:read-task-page', { view: 'all', projectId: a.id }, null).total, 0);
  assert.equal(app.invoke('pintask:read-task-page', { view: 'all', projectId: b.id }, null).total, 1);
  const board = app.invoke('pintask:read-today');
  for (const group of ['due', 'followUp', 'focus']) assert.equal(board[group][0].id, task.id);
  assert.equal(app.invoke('pintask:set-waiting', task.id, true).status, 'waiting');
  assert.equal(app.invoke('pintask:set-waiting', task.id, false).status, 'todo');
  app.invoke(protocol.completeTask, task.id);
  assert.throws(() => app.invoke('pintask:set-waiting', task.id, true));
  assert.equal(app.invoke('pintask:read-today').due.length, 0);
  assert.equal(app.invoke('pintask:read-project-history', { title: '', fromDate: '', toDate: '' }, b.id, null).total, 1);
  app.invoke(protocol.setTaskDraftDirty, true);
  assert.throws(() => app.invoke('pintask:delete-project', b.id), /Save or discard/);
  app.invoke(protocol.setTaskDraftDirty, false);
  app.invoke('pintask:delete-project', b.id);
  assert.equal(app.invoke('pintask:read-task-plan', task.id).projectId, null);
  assert.equal(app.invoke('pintask:read-project-history', { title: '', fromDate: '', toDate: '' }, '', null).total, 1);
  assert.equal(app.invoke(protocol.readPrototypeState).captureSequence, 0);
});

test('AC-28 project history IPC splits category results without changing legacy history or revision', async t => {
  const app = await mainHarness(t);
  const create = title => app.invoke(protocol.createTextTask, { title, notes: '', sourceUrl: '' }).id;
  const parent = create('Parent');
  const child = create('Child');
  const { epoch, snapshot } = app.invoke(protocol.readTaskEditor, child);
  const parentSnapshot = app.invoke(protocol.readTaskEditor, parent).snapshot;
  assert.equal(app.invoke(protocol.setTaskParent, { epoch, taskId: child,
    expected: { lifecycle: snapshot.revisions.lifecycle_revision, relation: snapshot.relation.revision },
    parent: { epoch, taskId: parent, lifecycle: parentSnapshot.revisions.lifecycle_revision } }).kind, 'committed');
  app.invoke(protocol.completeTask, parent);
  const revision = app.invoke(protocol.readPrototypeState).taskRevision;
  const notifications = app.notifications.length;
  const read = (...args) => app.invoke('pintask:read-project-history', { text: '', fromDate: '', toDate: '' }, null, null, ...args);
  const legacy = read();
  assert.deepEqual(legacy.items.map(row => row.id), [parent]);
  assert.deepEqual(read('tasks'), legacy);
  assert.deepEqual(read('subtasks').items.map(({ id, status, eventId, completedAt, archivedWithParent }) =>
    [id, status, eventId, completedAt, archivedWithParent]),
    [[child, 'todo', legacy.items[0].eventId, legacy.items[0].completedAt, true]]);
  assert.equal(app.invoke(protocol.readPrototypeState).taskRevision, revision);
  assert.equal(app.notifications.length, notifications);
});

test('native backup cancellation, guarded dirty restore and tray-close preserve live task drafts', async t => {
  const app = await mainHarness(t);
  const task = app.invoke(protocol.createTextTask, { title: 'Retain current data', notes: '', sourceUrl: '' });
  assert.equal((await app.invoke('pintask:export-backup')).kind, 'cancelled');
  assert.equal((await app.invoke('pintask:restore-backup')).kind, 'cancelled');
  assert.equal(app.invoke(protocol.readTask, task.id).title, task.title);
  assert.equal(app.invoke(protocol.readPrototypeState).taskRevision, 1);
  app.invoke(protocol.setTaskDraftDirty, true);
  await assert.rejects(app.invoke('pintask:restore-backup'), /Save or discard/);
  let prevented = false;
  app.windows[0].emit('close', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(app.windows[0].hidden, true);
  app.invoke('pintask:quit-app');
  const token = app.notifications.find(([channel]) => channel === protocol.editorQuitRequested)[1];
  app.invoke(protocol.acknowledgeEditorQuit, token, 'blocked');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.quits, 0, 'Declining explicit dirty quit does not terminate the application');
  assert.ok(app.notifications.some(([channel, id]) => channel === protocol.editorQuitCancelled && id === token));
});

test('editor IPC drains via independent acknowledgement after a real SQLite write', async t => {
  const app = await mainHarness(t, { trayAvailable: false });
  const { epoch } = app.invoke(protocol.readTaskEditor, null);
  const taskId = randomUUID();
  const command = { epoch, taskId, mutationId: randomUUID(), version: 1, operation: 'create',
    patch: { content: { title: 'Quit drain', notes: '', sourceUrl: '' } }, expected: {} };
  app.invoke(protocol.setTaskDraftDirty, true);
  const prevent = () => ({ prevented: false, preventDefault() { this.prevented = true; } });
  const close = prevent();
  app.windows[0].emit('close', close);
  assert.equal(close.prevented, true);
  const before = prevent();
  app.lifecycle.emit('before-quit', before);
  assert.equal(before.prevented, true);
  const requests = app.notifications.filter(([channel]) => channel === protocol.editorQuitRequested);
  assert.equal(requests.length, 1, 'repeated close shares the same drain');
  const token = requests[0][1];
  assert.throws(() => app.handlers.get(protocol.writeTaskEditor)({ ...app.source, senderFrame: {} }, command), /source/);
  assert.throws(() => app.handlers.get(protocol.acknowledgeEditorQuit)({ ...app.source, senderFrame: {} }, token, 'drained'), /source/);
  app.invoke(protocol.acknowledgeEditorQuit, randomUUID(), 'drained');
  assert.equal(app.quits, 0);
  assert.equal(app.invoke(protocol.writeTaskEditor, command).kind, 'committed');
  assert.equal(app.invoke(protocol.writeTaskEditor, command).replayed, true);
  assert.equal(app.invoke(protocol.readPrototypeState).taskRevision, 1);
  assert.equal(app.invoke(protocol.readTaskEditor, taskId).snapshot.task.title, 'Quit drain');
  app.invoke(protocol.setTaskDraftDirty, false);
  app.invoke(protocol.acknowledgeEditorQuit, token, 'drained');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.quits, 1);
});

test('quit timeout retains the window and ignores late acknowledgement unless discard was confirmed', async t => {
  for (const confirmQuit of [0, 1]) {
    let expire;
    const app = await mainHarness(t, { confirmQuit, timers: {
      setTimeout(callback, ms) { assert.equal(ms, 6000); expire = callback; return 1; },
      clearTimeout() {},
    } });
    app.invoke('pintask:quit-app');
    const [, token] = app.notifications.find(([channel]) => channel === protocol.editorQuitRequested);
    expire();
    app.invoke(protocol.acknowledgeEditorQuit, token, 'drained');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.quits, confirmQuit);
    assert.equal(app.notifications.some(([channel]) => channel === protocol.editorQuitCancelled), confirmQuit === 0);
  }
});

test('POC preload exposes only fixed planning, backup, exit and validated task-request subscriptions', async () => {
  const calls = [];
  const listeners = new Map();
  let api;
  vm.runInNewContext(readFileSync(resolve('dist', 'preload.js'), 'utf8'), {
    exports: {},
    require: name => {
      assert.equal(name, 'electron');
      return {
        contextBridge: { exposeInMainWorld: (_name, exposed) => { api = exposed; } },
        ipcRenderer: {
          invoke: (...args) => { calls.push(args); return Promise.resolve(); },
          on: (name, handler) => listeners.set(name, handler),
          removeListener: (name, handler) => { if (listeners.get(name) === handler) listeners.delete(name); },
        },
      };
    },
  });
  await api.readProjects(); await api.readToday(); await api.readTaskPlan('synthetic');
  await api.readTaskPage({ view: 'all', projectId: null }, null);
  await api.setWaiting('synthetic', true); await api.exportBackup(); await api.restoreBackup();
  await api.hideWindow(); await api.quitApp();
  const moveRequest = { operation: 'move' };
  await api.classifyTask(moveRequest);
  assert.equal(calls.at(-1)[1], moveRequest);
  await api.readRecyclePage(null); await api.readRecycledTask('synthetic', false);
  await api.changeRecycle('restore', {}); await api.readDataStats();
  await api.openDataDirectory(); await api.moveDataDirectory(); await api.retryDataDirectory();
  await api.usePreviousDataDirectory(); await api.restartDataDirectory();
  assert.deepEqual(calls.map(call => call[0]), [
    'pintask:read-projects', 'pintask:read-today', 'pintask:read-task-plan', 'pintask:read-task-page',
    'pintask:set-waiting', 'pintask:export-backup', 'pintask:restore-backup', 'pintask:hide-window', 'pintask:quit-app',
    'pintask:classify-task', 'pintask:read-recycle-page', 'pintask:read-recycled-task', 'pintask:change-recycle', 'pintask:read-data-stats',
    'pintask:open-data-directory', 'pintask:move-data-directory', 'pintask:retry-data-directory',
    'pintask:use-previous-data-directory', 'pintask:restart-data-directory',
  ]);
  const selected = [];
  await api.readMainWindowMaximized();
  await api.controlMainWindow('close');
  assert.deepEqual(calls.slice(-2), [[protocol.readMainWindowMaximized], [protocol.controlMainWindow, 'close']]);
  const maximized = [];
  const removeMaximized = api.onMainWindowMaximizedChanged(value => maximized.push(value));
  const onMaximized = listeners.get(protocol.mainWindowMaximizedChanged);
  onMaximized({}, 'true');
  onMaximized({}, true);
  onMaximized({}, false);
  assert.deepEqual(maximized, [true, false]);
  removeMaximized();
  assert.equal(listeners.has(protocol.mainWindowMaximizedChanged), false);
  assert.equal(api.readInbox, undefined);
  assert.equal(api.moveTaskOut, undefined);
  await api.createProject('Green', 'green');
  await api.renameProject('id', 'No color', null);
  assert.deepEqual(calls.slice(-2), [['pintask:create-project', 'Green', 'green'], ['pintask:rename-project', 'id', 'No color', null]]);
  const order = [randomUUID(), randomUUID()];
  await api.reorderProjects(order);
  await api.toggleTaskPin('synthetic');
  await api.toggleTaskPinVisibility('synthetic');
  await api.openPin('synthetic');
  assert.deepEqual(calls.slice(-4), [[protocol.reorderProjects, order], [protocol.toggleTaskPin, 'synthetic'],
    [protocol.toggleTaskPinVisibility, 'synthetic'], [protocol.openPin, 'synthetic']]);
  const dispose = api.onTaskRequested((id, target) => selected.push([id, target.taskId, target.epoch, target.lifecycle]));
  const listener = listeners.get(protocol.taskRequested);
  const epoch = randomUUID();
  for (const id of [undefined, null, '', 123, 'x'.repeat(129)]) listener({}, id, epoch, 0);
  listener({}, 'synthetic-task');
  listener({}, 'synthetic-task', epoch, -1);
  listener({}, 'synthetic-task', epoch, 0);
  assert.deepEqual(selected, [['synthetic-task', 'synthetic-task', epoch, 0]]);
  dispose();
  assert.equal(listeners.has(protocol.taskRequested), false);
  const edit = { kind: 'save', title: 'Synthetic' };
  await api.editPinTitle(edit);
  assert.deepEqual(calls.at(-1), [protocol.editPinTitle, edit]);
  let pinRequests = 0;
  const unsubscribePinTitle = api.onPinTitleEditRequested((...args) => {
    assert.deepEqual(args, []);
    pinRequests++;
  });
  listeners.get(protocol.pinTitleEditRequested)({}, 'never forwarded');
  assert.equal(pinRequests, 1);
  unsubscribePinTitle();
  assert.equal(listeners.has(protocol.pinTitleEditRequested), false);
  for (const key of ['invoke', 'send', 'readFile', 'writeFile', 'sqlite', 'require']) assert.equal(key in api, false);
});

test('project order IPC returns authoritative projects and rejects stale, malformed, unauthorized or failed writes', async t => {
  const app = await mainHarness(t);
  const a = app.invoke('pintask:create-project', 'First', null);
  const b = app.invoke('pintask:create-project', 'Second', 'gold');
  const read = () => app.invoke('pintask:read-projects');
  const reorder = (...args) => app.invoke(protocol.reorderProjects, ...args);
  const check = () => app.invoke(protocol.readPrototypeState).taskRevision;
  assert.deepEqual(read(), [a, b]);
  const filename = join(resolve(app.database, '..'), projectOrderFile);
  const start = check();
  for (const args of [[], [null], [[]], [[a.id]], [[a.id, a.id]], [[a.id, randomUUID()]], [[a.id, 123]], [[a.id, b.id], true]]) {
    assert.throws(() => reorder(...args), /project order|project id/i);
  }
  for (const source of [{ ...app.source, senderFrame: {} }, { sender: {}, senderFrame: {} }]) {
    assert.throws(() => app.handlers.get(protocol.reorderProjects)(source, [b.id, a.id]), /Invalid prototype/);
  }
  assert.equal(check(), start);
  assert.equal(existsSync(filename), false);
  assert.deepEqual(reorder([b.id, a.id]), [b, a]);
  assert.deepEqual(read(), [b, a]);
  assert.equal(check(), start + 1);
  const c = app.invoke('pintask:create-project', 'AAA new', 'red');
  const renamed = app.invoke('pintask:rename-project', a.id, 'Renamed', 'blue');
  assert.deepEqual(read(), [b, renamed, c]);
  assert.throws(() => reorder([b.id, a.id]), /every current project/);
  assert.equal(app.invoke('pintask:delete-project', b.id), undefined);
  assert.deepEqual(read(), [renamed, c]);
  const revision = check();
  const notifications = app.notifications.length;
  const persisted = readFileSync(filename);
  renameSync(filename, `${filename}.saved`);
  mkdirSync(filename);
  assert.throws(() => reorder([c.id, a.id]), /Could not save project order/);
  assert.deepEqual(read(), [renamed, c]);
  assert.equal(check(), revision);
  assert.equal(app.notifications.length, notifications);
  rmSync(filename, { recursive: true });
  renameSync(`${filename}.saved`, filename);
  assert.deepEqual(readFileSync(filename), persisted);
  assert.deepEqual(reorder([c.id, a.id]), [c, renamed]);
});

test('native POC backup IPC exports, rejects incompatible recovery and replaces only after confirmation', async t => {
  const options = { confirmRestore: 1 };
  const app = await mainHarness(t, options);
  const first = app.invoke(protocol.createTextTask, { title: 'Backup task', notes: 'Synthetic', sourceUrl: '' });
  const filename = `${app.database}.export.sqlite`;
  assert.equal(app.invoke(protocol.readDataStats).lastBackupAt, null);
  options.saveDialog = { canceled: false, filePath: filename };
  const exporting = app.invoke('pintask:export-backup');
  assert.throws(() => app.invoke(protocol.createTextTask, { title: 'During backup', notes: '', sourceUrl: '' }),
    /backup operation in progress/);
  assert.equal((await exporting).kind, 'exported');
  assert.ok(Number.isFinite(Date.parse(app.invoke(protocol.readDataStats).lastBackupAt)));
  const second = app.invoke(protocol.createTextTask, { title: 'After export', notes: '', sourceUrl: '' });
  options.openDialog = { canceled: false, filePaths: [filename] };
  let backup = new DatabaseSync(filename);
  backup.exec('PRAGMA user_version = 5'); backup.close();
  const legacyBytes = readFileSync(filename);
  await assert.rejects(app.invoke('pintask:restore-backup'), /unsupported version 5/);
  assert.deepEqual(readFileSync(filename), legacyBytes);
  assert.equal(app.invoke(protocol.readTasks, 'all', null).total, 2);
  assert.equal(app.invoke(protocol.readPrototypeState).taskRevision, 2);
  backup = new DatabaseSync(filename);
  backup.exec('PRAGMA user_version = 6'); backup.close();
  await assert.rejects(app.invoke('pintask:restore-backup'), /unsupported version 6/);
  backup = new DatabaseSync(filename);
  backup.exec('PRAGMA user_version = 7'); backup.close();
  await assert.rejects(app.invoke('pintask:restore-backup'), /unsupported version 7/);
  assert.equal(app.invoke(protocol.readTasks, 'all', null).total, 2);
  backup = new DatabaseSync(filename);
  backup.exec('PRAGMA user_version = 8'); backup.close();
  assert.equal((await app.invoke('pintask:restore-backup')).kind, 'restored');
  assert.deepEqual(app.invoke(protocol.readTask, first.id), first);
  assert.throws(() => app.invoke(protocol.readTask, second.id), /Task not found/);
  assert.equal(app.invoke(protocol.readPrototypeState).taskRevision, 3);
});

test('PT-019 main uses a native directory prompt, drains drafts, freezes writes and retries a failed relaunch', async t => {
  let release;
  const settle = new Promise(resolve => { release = resolve; });
  const options = { manualProfile: true, confirmMove: 1, settleDeliveries: () => settle, prepare(profile, root) {
    this.target = join(root, 'move-target');
    mkdirSync(this.target);
    this.openDialog = { canceled: false, filePaths: [this.target] };
  } };
  const app = await mainHarness(t, options);
  const id = app.invoke(protocol.createTextTask, { title: 'Before move', notes: '', sourceUrl: '' }).id;
  const state = () => app.invoke(protocol.readPrototypeState).dataLocation;
  await app.invoke(protocol.openDataDirectory);
  assert.deepEqual(app.openedDirectories, [app.profile]);
  await assert.rejects(app.invoke(protocol.moveDataDirectory, options.target), /Invalid request arguments/);
  for (const name of [protocol.moveDataDirectory, protocol.usePreviousDataDirectory, protocol.openDataDirectory]) {
    await assert.rejects(app.handlers.get(name)({ sender: {}, senderFrame: {} }), /Invalid prototype request source/);
  }
  app.invoke(protocol.setTaskDraftDirty, true);
  let operation = app.invoke(protocol.moveDataDirectory);
  await new Promise(resolve => setImmediate(resolve));
  let token = app.notifications.findLast(([name]) => name === protocol.editorQuitRequested)[1];
  assert.equal(app.directoryDialogs.at(-1)[0], 'openDirectory');
  app.invoke(protocol.acknowledgeEditorQuit, token, 'drained');
  assert.equal((await operation).kind, 'failed');
  assert.equal(existsSync(join(options.target, datasetName)), false);
  assert.deepEqual(app.paused, []);
  operation = app.invoke(protocol.moveDataDirectory);
  await new Promise(resolve => setImmediate(resolve));
  token = app.notifications.findLast(([name]) => name === protocol.editorQuitRequested)[1];
  app.invoke(protocol.updateTask, id, { title: 'Saved during draft drain', notes: '', sourceUrl: '' });
  app.invoke(protocol.setTaskDraftDirty, false);
  app.invoke(protocol.acknowledgeEditorQuit, token, 'drained');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state().phase, 'working');
  assert.deepEqual(app.paused, [true]);
  assert.throws(() => app.invoke(protocol.updateTask, id, { title: 'Blocked', notes: '', sourceUrl: '' }), /切换期间/);
  assert.throws(() => app.invoke(protocol.resetSettings), /路径操作/);
  await assert.rejects(app.invoke('pintask:export-backup'), /切换期间/);
  let prevented = false;
  app.lifecycle.emit('before-quit', { preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  const sequence = app.invoke(protocol.readPrototypeState).captureSequence;
  const capture = app.registered.get(app.invoke(protocol.readSettings).active.capture);
  assert.equal(typeof capture, 'function');
  capture();
  assert.equal(app.invoke(protocol.readPrototypeState).captureSequence, sequence);
  release();
  assert.equal((await operation).kind, 'restart-required');
  assert.equal(state().selected, options.target);
  assert.equal(state().effective, app.profile);
  options.failRelaunch = true;
  assert.throws(() => app.invoke(protocol.restartDataDirectory), /重试/);
  assert.equal(app.quits, 0);
  assert.equal(state().phase, 'restart-required');
  assert.throws(() => app.invoke(protocol.createTextTask, { title: 'Blocked', notes: '', sourceUrl: '' }), /切换期间/);
  options.failRelaunch = false;
  app.invoke(protocol.restartDataDirectory);
  assert.deepEqual(app.relaunches, [[]], 'keep Electron default original arguments');
  assert.equal(app.quits, 1);
  const db = new DatabaseSync(join(options.target, datasetName), { readOnly: true });
  try { assert.equal(db.prepare('SELECT title FROM tasks WHERE id = ?').get(id).title, 'Saved during draft drain'); }
  finally { db.close(); }
});

test('PT-019 main refuses an offline selection, offers retry, and confirms explicit previous-path recovery', async t => {
  const options = { expectStartupError: true, confirmPrevious: 0 };
  // Seed the durable pointer with a real synthetic copy before loading the mocked main.
  const setup = async (profile, root) => {
    const { DataLocation } = require('../dist/data-location');
    const { PinSession } = require('../dist/pin-session');
    const target = join(root, 'selected');
    const absent = join(root, 'offline');
    mkdirSync(profile); mkdirSync(target);
    const location = new DataLocation(profile);
    try {
      const database = location.open();
      database.save({ id: 'same-task', ...syntheticPin, createdAt: '2026-01-01T00:00:00.000Z' });
      options.sourceKey = location.checkedActivePinSessionKey();
      new PinSession(profile, options.sourceKey).save([{ id: 'same-task', visibleRequested: false }]);
      await location.move(location.preflight(target), async () => {}, () => {});
    } finally { location.close(); }
    try {
      assert.ok(location.open().hasCapture('same-task'));
      options.targetKey = location.checkedActivePinSessionKey();
      assert.notEqual(options.sourceKey, options.targetKey);
      assert.deepEqual(new PinSession(profile, options.targetKey).load(), [], 'migration copy does not inherit source pins');
    } finally { location.close(); }
    renameSync(target, absent);
    Object.assign(options, { target, absent });
  };
  options.prepare = setup;
  const app = await mainHarness(t, options);
  const state = () => app.invoke(protocol.readPrototypeState).dataLocation;
  assert.equal(state().effective, null);
  assert.equal(state().selected, options.target);
  assert.equal(app.invoke(protocol.readDataStats), null);
  assert.equal(app.invoke(protocol.retryDataDirectory).kind, 'failed');
  assert.equal(existsSync(options.target), false);
  assert.equal((await app.invoke(protocol.usePreviousDataDirectory)).kind, 'cancelled');
  assert.equal(state().selected, options.target);
  options.confirmPrevious = 1;
  assert.equal((await app.invoke(protocol.usePreviousDataDirectory)).kind, 'restart-required');
  assert.equal(state().selected, app.paths[0][1]);
  assert.equal(state().previous, options.target);
  assert.equal(existsSync(options.absent), true);
  app.invoke(protocol.restartDataDirectory);
  assert.equal(app.quits, 1);
  const { DataLocation } = require('../dist/data-location');
  const { PinSession } = require('../dist/pin-session');
  const previous = new DataLocation(state().selected);
  try {
    previous.open();
    assert.equal(previous.checkedActivePinSessionKey(), options.sourceKey);
    assert.deepEqual(new PinSession(state().selected, options.sourceKey).load(), [{ id: 'same-task', visibleRequested: false }]);
  } finally { previous.close(); }
});

test('PT-019 main can retry after the same selected disk comes back without restarting or using the default database', async t => {
  const options = { expectStartupError: true, realPins: true, async prepare(profile, root) {
    const { DataLocation } = require('../dist/data-location');
    const { PinSession } = require('../dist/pin-session');
    this.target = join(root, 'selected');
    this.absent = join(root, 'offline');
    mkdirSync(profile); mkdirSync(this.target);
    const location = new DataLocation(profile);
    try {
      const database = location.open();
      database.save({ id: 'retry-pin', ...syntheticPin, createdAt: '2026-01-01T00:00:00.000Z' });
      database.updateTask('retry-pin', { title: 'Reconnected', notes: '', sourceUrl: '' });
      await location.move(location.preflight(this.target), async () => {}, () => {});
    } finally { location.close(); }
    try {
      location.open();
      new PinSession(profile, location.checkedActivePinSessionKey()).save([{ id: 'retry-pin', visibleRequested: false }]);
    } finally { location.close(); }
    renameSync(this.target, this.absent);
  } };
  const app = await mainHarness(t, options);
  assert.equal(app.invoke(protocol.readPrototypeState).status, 'storage-error');
  assert.equal(app.windows.length, 1, 'offline selected DB does not open pin windows');
  renameSync(options.absent, options.target);
  assert.equal(app.invoke(protocol.retryDataDirectory).kind, 'opened');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.invoke(protocol.readPrototypeState).dataLocation.effective, options.target);
  assert.deepEqual({ ...app.invoke(protocol.readPrototypeState).pinStatuses }, { 'retry-pin': 'hidden' });
  assert.equal(app.nativeShows.length, 0);
  assert.equal(app.invoke(protocol.readTasks, 'all', null).items[0].title, 'Reconnected');
  assert.equal(app.quits, 0);
});

test('AC-33 cancelled or failed in-place restore preserves the open-pin snapshot, but successful restore invalidates it', async t => {
  const options = { confirmRestore: 0, realPins: true, prepare(profile) {
    const { DataLocation } = require('../dist/data-location');
    mkdirSync(profile);
    const location = new DataLocation(profile);
    try {
      const database = location.open();
      database.save({ id: 'restored-pin', ...syntheticPin, createdAt: '2026-01-01T00:00:00.000Z' });
      this.binding = location.checkedActivePinSessionKey();
      this.backup = join(profile, 'fixture-backup.sqlite');
      database.exportBackup(this.backup);
    } finally { location.close(); }
  } };
  const app = await mainHarness(t, options);
  const { PinSession } = require('../dist/pin-session');
  await app.invoke(protocol.toggleTaskPin, 'restored-pin');
  await app.invoke(protocol.toggleTaskPinVisibility, 'restored-pin');
  const snapshot = () => new PinSession(join(app.appData, 'PinTask-v03-R6'), options.binding).load();
  options.openDialog = { canceled: false, filePaths: [options.backup] };
  assert.equal((await app.invoke('pintask:restore-backup')).kind, 'cancelled');
  assert.deepEqual(snapshot(), [{ id: 'restored-pin', visibleRequested: false }]);
  options.confirmRestore = 1;
  options.openDialog.filePaths = [`${options.backup}.missing`];
  await assert.rejects(app.invoke('pintask:restore-backup'));
  assert.deepEqual(snapshot(), [{ id: 'restored-pin', visibleRequested: false }]);
  const epoch = app.invoke(protocol.readTaskEditor, 'restored-pin').epoch;
  assert.equal(app.windows.at(-1).isDestroyed(), false);
  options.openDialog.filePaths = [options.backup];
  assert.equal((await app.invoke('pintask:restore-backup')).kind, 'restored');
  assert.equal(app.windows.at(-1).isDestroyed(), true);
  assert.deepEqual(snapshot(), []);
  assert.notEqual(app.invoke(protocol.readTaskEditor, 'restored-pin').epoch, epoch);
});

test('v0.3.5 uses a distinct default profile, desktop settings and fresh database', async t => {
  const standard = await mainHarness(t, { seedLegacy: true });
  const profile = join(standard.appData, 'PinTask-v03-R6');
  assert.deepEqual(standard.paths, [['userData', profile]]);
  assert.deepEqual(standard.appIds, process.platform === 'win32' ? ['local.pintask.v03.r6'] : []);
  assert.equal(readFileSync(standard.legacy, 'utf8'), 'legacy sentinel');
  assert.equal(standard.invoke(protocol.resetSettings).kind, 'applied');
  assert.ok(existsSync(join(profile, 'desktop-v03-r6.json')));
  const overridden = await mainHarness(t, { manualProfile: true });
  assert.deepEqual(overridden.paths, [['userData', overridden.profile]]);
  assert.equal(overridden.database, join(overridden.profile, 'pintask-v03-r6.sqlite'));
});

test('v0.3.5 rejects old profile names or legacy selector metadata before using the profile', async t => {
  const rejection = { expectStartupError: true, expectProfileRejection: true };
  const named = await mainHarness(t, { ...rejection, manualProfile: join('PinTask-v02', 'nested') });
  assert.deepEqual(named.paths, []);
  assert.deepEqual(named.removedSwitches, ['user-data-dir']);
  assert.equal(named.quits, 1);
  assert.equal(existsSync(join(named.appData, 'PinTask-v02')), false);
  const r2 = await mainHarness(t, { ...rejection, manualProfile: join('PinTask-v02-R2', 'nested') });
  assert.deepEqual(r2.paths, []);
  assert.equal(r2.quits, 1);
  assert.equal(existsSync(join(r2.appData, 'PinTask-v02-R2')), false);
  const r3 = await mainHarness(t, { ...rejection, manualProfile: join('PinTask-v02-R3', 'nested') });
  assert.deepEqual(r3.paths, []);
  assert.equal(r3.quits, 1);
  assert.equal(existsSync(join(r3.appData, 'PinTask-v02-R3')), false);
  const v03 = await mainHarness(t, { ...rejection, manualProfile: join('PinTask-v03', 'nested') });
  assert.deepEqual(v03.paths, []);
  assert.equal(v03.quits, 1);
  assert.equal(existsSync(join(v03.appData, 'PinTask-v03')), false);
  const v03r2 = await mainHarness(t, { ...rejection, manualProfile: join('PinTask-v03-R2', 'nested') });
  assert.deepEqual(v03r2.paths, []);
  assert.equal(v03r2.quits, 1);
  assert.equal(existsSync(join(v03r2.appData, 'PinTask-v03-R2')), false);
  const v03r3 = await mainHarness(t, { ...rejection, manualProfile: join('PinTask-v03-R3', 'nested') });
  assert.deepEqual(v03r3.paths, []);
  assert.equal(v03r3.quits, 1);
  assert.equal(existsSync(join(v03r3.appData, 'PinTask-v03-R3')), false);
  const v03r4 = await mainHarness(t, { ...rejection, manualProfile: join('PinTask-v03-R4', 'nested') });
  assert.deepEqual(v03r4.paths, []);
  assert.deepEqual(v03r4.removedSwitches, ['user-data-dir']);
  assert.equal(v03r4.quits, 1);
  assert.equal(existsSync(join(v03r4.appData, 'PinTask-v03-R4')), false);
  const v03r5 = await mainHarness(t, { ...rejection, manualProfile: join('PinTask-v03-R5', 'nested') });
  assert.deepEqual(v03r5.paths, []);
  assert.deepEqual(v03r5.removedSwitches, ['user-data-dir']);
  assert.equal(v03r5.quits, 1);
  assert.equal(existsSync(join(v03r5.appData, 'PinTask-v03-R5')), false);
  const withMetadata = await mainHarness(t, { ...rejection, manualProfile: true, prepare(profile) {
    const selector = join(profile, '.pintask-location-v1');
    mkdirSync(selector, { recursive: true });
    writeFileSync(join(selector, 'data-location-v1.sqlite'), 'selector sentinel');
  } });
  assert.deepEqual(withMetadata.paths, []);
  assert.equal(withMetadata.quits, 1);
  assert.deepEqual(readdirSync(withMetadata.profile), ['.pintask-location-v1']);
  assert.equal(readFileSync(join(withMetadata.profile, '.pintask-location-v1', 'data-location-v1.sqlite'), 'utf8'), 'selector sentinel');
});

test('AC-31 main window uses Windows-only hidden chrome without removing resize or exposing Inbox IPC', async t => {
  const app = await mainHarness(t);
  assert.equal(app.windows[0].menuRemoved, process.platform === 'win32' ? true : undefined);
  assert.notEqual(app.windows[0].options.frame, false);
  assert.notEqual(app.windows[0].options.autoHideMenuBar, true);
  assert.equal(app.windows[0].options.title, 'PinTask');
  assert.equal(app.windows[0].options.titleBarStyle, process.platform === 'win32' ? 'hidden' : undefined);
  assert.equal(app.windows[0].options.thickFrame, process.platform === 'win32' ? true : undefined);
  assert.notEqual(app.windows[0].options.resizable, false);
  assert.equal(app.invoke(protocol.readMainWindowMaximized), process.platform === 'win32' ? false : null);
  assert.equal(protocol.readInbox, undefined);
  assert.equal(protocol.moveTaskOut, undefined);
  assert.equal(app.handlers.has('pintask:read-inbox'), false);
  assert.equal(app.handlers.has('pintask:move-task-out'), false);
  assert.throws(() => app.invoke(protocol.readTasks, 'inbox', null), /Invalid task view/);
});

test('AC-31 control IPC is main-window main-frame only and follows native maximize/minimize state', async t => {
  const app = await mainHarness(t);
  const [main] = app.windows;
  const control = app.handlers.get(protocol.controlMainWindow);
  for (const [channel, args] of [[protocol.readMainWindowMaximized, []], [protocol.controlMainWindow, ['close']]]) {
    const handler = app.handlers.get(channel);
    for (const source of [{ ...app.source, senderFrame: {} }, { ...app.source, senderFrame: null },
      { sender: { mainFrame: app.source.senderFrame }, senderFrame: app.source.senderFrame }]) {
      assert.throws(() => handler(source, ...args), /request source/);
    }
    app.source.senderFrame.detached = true;
    try { assert.throws(() => handler(app.source, ...args), /request source/); }
    finally { delete app.source.senderFrame.detached; }
  }
  assert.throws(() => app.invoke(protocol.readMainWindowMaximized, false));
  if (process.platform !== 'win32') {
    assert.throws(() => control(app.source, 'close'), /unavailable/);
    assert.equal(main.isVisible(), true);
    return;
  }
  for (const args of [[], ['quit'], [{ action: 'close' }], ['close', null]]) {
    assert.throws(() => control(app.source, ...args), /Invalid window control request/);
  }
  const lastMaximized = () => app.notifications.filter(([channel]) => channel === protocol.mainWindowMaximizedChanged).at(-1)?.[1];
  main.maximize(); // System/native maximize, not a renderer request.
  assert.equal(lastMaximized(), true);
  control(app.source, 'toggle-maximized');
  assert.equal(lastMaximized(), false);
  assert.equal(app.invoke(protocol.readMainWindowMaximized), false);
  control(app.source, 'toggle-maximized');
  assert.equal(lastMaximized(), true);
  control(app.source, 'minimize');
  assert.equal(main.isMinimized(), true);
  assert.equal(app.invoke(protocol.readPrototypeState).mainVisible, false);
  main.restore();
  assert.equal(lastMaximized(), true);
  assert.equal(app.invoke(protocol.readPrototypeState).mainVisible, true);
  main.destroy();
  assert.throws(() => control(app.source, 'close'), /request source/);
});

test('AC-31 custom close retains tray drafts, honors data alerts, and drains without a tray',
  { skip: process.platform !== 'win32' }, async t => {
    const tray = await mainHarness(t);
    tray.invoke(protocol.setTaskDraftDirty, true);
    tray.invoke(protocol.controlMainWindow, 'close');
    assert.equal(tray.windows[0].isVisible(), false);
    assert.equal(tray.windows[0].isDestroyed(), false);
    assert.equal(tray.quits, 0);
    assert.deepEqual(tray.notifications.at(-1), [protocol.mainVisibilityChanged, false]);
    tray.windows[0].show();
    await assert.rejects(tray.invoke('pintask:export-backup'), /Save or discard/);

    let finishDialog;
    const saveDialog = new Promise(resolve => { finishDialog = resolve; });
    const noTray = await mainHarness(t, { trayAvailable: false, saveDialog });
    const backup = noTray.invoke('pintask:export-backup');
    noTray.invoke(protocol.controlMainWindow, 'close');
    assert.deepEqual(noTray.diagnostics.at(-1), ['PinTask', '本地数据操作正在进行，请等待结束后关闭。']);
    assert.equal(noTray.windows[0].isVisible(), true);
    finishDialog({ canceled: true, filePath: '' });
    assert.equal((await backup).kind, 'cancelled');

    noTray.invoke(protocol.setTaskDraftDirty, true);
    noTray.invoke(protocol.controlMainWindow, 'close');
    noTray.invoke(protocol.controlMainWindow, 'close');
    const requests = noTray.notifications.filter(([channel]) => channel === protocol.editorQuitRequested);
    assert.equal(requests.length, 1);
    assert.equal(noTray.quits, 0);
    noTray.invoke(protocol.acknowledgeEditorQuit, requests[0][1], 'blocked');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(noTray.quits, 0);
    assert.equal(noTray.windows[0].isVisible(), true);
    assert.ok(noTray.notifications.some(([channel, token]) => channel === protocol.editorQuitCancelled && token === requests[0][1]));
  });

test('workbench visibility is reported independently of capture and task state', async t => {
  const app = await mainHarness(t);
  const [main] = app.windows;
  const visible = () => app.invoke(protocol.readPrototypeState).mainVisible;
  assert.equal(visible(), true);
  main.hide();
  assert.equal(visible(), false);
  assert.deepEqual(app.notifications.at(-1), [protocol.mainVisibilityChanged, false]);
  main.show();
  assert.deepEqual(app.notifications.at(-1), [protocol.mainVisibilityChanged, true]);
  main.minimized = true;
  main.emit('minimize');
  assert.equal(visible(), false);
  assert.deepEqual(app.notifications.at(-1), [protocol.mainVisibilityChanged, false]);
  main.minimized = false;
  main.emit('restore');
  assert.equal(visible(), true);
  assert.deepEqual(app.notifications.at(-1), [protocol.mainVisibilityChanged, true]);
});

test('settings IPC rejects non-main frames, updates actual shortcut labels, and resets bindings', async t => {
  const occupied = 'CommandOrControl+Alt+J';
  const app = await mainHarness(t, { occupied: [occupied] });
  const initial = app.invoke(protocol.readSettings);
  const draft = { ...initial.requested, shortcuts: { ...initial.requested.shortcuts, capture: occupied } };
  assert.throws(() => app.handlers.get(protocol.applySettings)({ ...app.source, senderFrame: {} }, draft), /Invalid prototype request source/);
  assert.equal(app.invoke(protocol.applySettings, draft).kind, 'shortcut-unavailable');
  assert.deepEqual(app.invoke(protocol.readSettings), initial);
  draft.shortcuts.capture = 'CommandOrControl+Alt+K';
  assert.equal(app.invoke(protocol.applySettings, draft).kind, 'applied');
  assert.match(app.invoke(protocol.readPrototypeState).shortcut, /Alt \+ K$/);
  app.registered.get(initial.active.toggleMain)();
  assert.equal(app.windows[0].hidden, true);
  app.registered.get(initial.active.toggleMain)();
  assert.equal(app.windows[0].hidden, false);
  assert.equal(app.invoke(protocol.resetSettings).kind, 'applied');
  assert.deepEqual(app.invoke(protocol.readSettings), initial);
});

const syntheticPin = { png: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAYAAACZgbYnAAAAEklEQVR4nGNgZGL+z8DCyvYfAAdcAhQ9irYfAAAAAElFTkSuQmCC', 'base64'), width: 1, height: 2 };
const pinSource = pin => ({ sender: pin.webContents, senderFrame: pin.webContents.mainFrame });
const pinPress = pin => pin.webContents.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' });
async function openSyntheticPin(app, force = false) {
  // Keep the existing manual-open scenarios independent of the capture preference.
  const { requested, active } = app.invoke(protocol.readSettings);
  if (requested.autoOpenCapturedPin) {
    assert.equal(app.invoke(protocol.applySettings, { ...requested, autoOpenCapturedPin: false }).kind, 'applied');
  }
  app.registered.get(active.capture)();
  const state = app.invoke(protocol.readPrototypeState);
  if (force) app.invoke(protocol.forceCapture, state.duplicateCapture.token);
  const { id } = app.invoke(protocol.readPrototypeState).latest;
  await app.invoke(protocol.openPin, id);
  return { id, pin: app.windows.at(-1) };
}
const inside = pin => ({ x: pin.bounds.x + 100, y: pin.bounds.y + 100 });
const pinCall = (app, pin, channel, ...args) => app.handlers.get(channel)(pinSource(pin), ...args);
const reopenOnWindows = { skip: process.platform !== 'win32' };
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
function reopenShortcut(app) {
  const { active } = app.invoke(protocol.readSettings);
  assert.equal(app.registered.has(active.reopenPin), false);
  const dispatch = app.safeRegistered.get(active.reopenPin);
  assert.equal(typeof dispatch, 'function');
  return dispatch;
}

test('PT-026 reopen consumes only the most recent user close and uses the current image and title', reopenOnWindows, async t => {
  const app = await mainHarness(t, { realPins: true, screenshot: syntheticPin });
  const reopen = reopenShortcut(app);
  reopen();
  assert.equal(app.windows.length, 1, 'No candidate on startup');
  const older = await openSyntheticPin(app);
  const recent = await openSyntheticPin(app, true);
  pinCall(app, older.pin, protocol.controlPin, 'double-click-close');
  await app.invoke(protocol.toggleTaskPin, recent.id);
  assert.ok(older.pin.isDestroyed() && recent.pin.isDestroyed());

  const { epoch, snapshot } = app.invoke(protocol.readTaskEditor, recent.id);
  const image = { id: randomUUID(), png: syntheticRgbaPin(12, 8).png };
  const { lifecycle_revision, attachments_revision } = snapshot.revisions;
  assert.equal(app.invoke(protocol.writeTaskEditor, {
    epoch, taskId: recent.id, operation: 'patch', mutationId: randomUUID(), version: 1,
    expected: { lifecycle_revision, attachments_revision }, patch: { attachments: [image] },
  }).kind, 'committed');
  app.invoke(protocol.updateTask, recent.id, { title: 'Updated while closed', notes: '', sourceUrl: '' });
  const revision = app.invoke(protocol.readPrototypeState).taskRevision;
  const before = app.invoke(protocol.readTaskEditor, recent.id);

  app.invoke(protocol.setSettingsEditing, true);
  reopen();
  assert.equal(app.windows.length, 3, 'Foreground settings suppress dispatch');
  app.windows[0].hide();
  assert.equal(app.windows.some(window => window.isFocused()), false);
  reopen();
  reopen();
  await nextTurn();
  assert.equal(app.windows.length, 4);
  const reopened = app.windows[3];
  assert.equal(reopened.isFocused(), false);
  assert.equal(pinCall(app, reopened, protocol.readPinState).title, 'Updated while closed');
  assert.equal(pinCall(app, reopened, protocol.readPinImage),
    app.invoke(protocol.readTaskAttachment, recent.id, image.id).dataUrl);
  assert.deepEqual({ ...app.invoke(protocol.readPrototypeState).pinStatuses }, { [recent.id]: 'visible' });
  reopened.hide();
  reopen();
  assert.equal(reopened.isVisible(), false, 'An already-open hidden window is not shown');
  assert.equal(app.windows.length, 4, 'There is no fallback to older closes');
  assert.equal(app.invoke(protocol.readPrototypeState).taskRevision, revision);
  assert.deepEqual(app.invoke(protocol.readTaskEditor, recent.id), before);
});

test('PT-026 hide, crash, bulk close, recycle and attachment invalidation are not reopen candidates', reopenOnWindows, async t => {
  const app = await mainHarness(t, { realPins: true, screenshot: syntheticPin });
  const reopen = reopenShortcut(app);
  const first = await openSyntheticPin(app);
  const second = await openSyntheticPin(app, true);
  const run = (channel, ...args) => app.invoke(channel, ...args);
  const read = id => run(protocol.readTaskEditor, id);
  const recycle = id => {
    const { epoch, snapshot } = read(id);
    return run(protocol.changeRecycle, 'recycle', { taskId: id, epoch, lifecycle: snapshot.revisions.lifecycle_revision });
  };
  await run(protocol.toggleTaskPinVisibility, first.id);
  reopen();
  assert.equal(first.pin.isVisible(), false);
  pinCall(app, second.pin, protocol.controlPin, 'menu');
  app.menus.at(-1).items.find(item => item.label === '关闭所有贴图（不改变任务）').click();
  assert.ok(first.pin.isDestroyed() && second.pin.isDestroyed());
  reopen();
  assert.equal(app.windows.length, 3);

  await run(protocol.openPin, first.id);
  pinCall(app, app.windows.at(-1), protocol.controlPin, 'close');
  await run(protocol.openPin, first.id);
  const reopened = app.windows.at(-1);
  await run(protocol.toggleTaskPinVisibility, first.id);
  reopen();
  assert.equal(reopened.isVisible(), false, 'A manually opened pin supersedes the closed record');
  reopened.webContents.emit('render-process-gone', {}, { reason: 'synthetic crash' });
  assert.equal(reopened.isDestroyed(), true);
  reopen();
  assert.equal(app.windows.length, 5);

  for (const id of [first.id, second.id]) {
    await run(protocol.openPin, id);
    pinCall(app, app.windows.at(-1), protocol.controlPin, 'close');
  }
  const deleted = recycle(second.id);
  assert.equal(deleted.kind, 'recycled');
  assert.equal(run(protocol.changeRecycle, 'restore', deleted.target).kind, 'restored');
  reopen();
  assert.equal(app.windows.length, 7, 'A recycled and restored task does not revive its old close record');

  await run(protocol.openPin, first.id);
  const { epoch, snapshot } = read(first.id);
  const { lifecycle_revision, attachments_revision } = snapshot.revisions;
  const patch = {
    epoch, taskId: first.id, operation: 'patch', mutationId: randomUUID(), version: 1,
    expected: { lifecycle_revision, attachments_revision },
    patch: { attachments: [{ id: randomUUID(), png: syntheticRgbaPin(12, 8).png }] },
  };
  assert.equal(run(protocol.writeTaskEditor, patch).kind, 'committed');
  const updated = app.windows.at(-1);
  assert.equal(updated.isDestroyed(), false, 'Attachment replacement keeps the old window');
  const revision = pinCall(app, updated, protocol.readPinState).imageRevision;
  assert.equal(pinCall(app, updated, protocol.readPinImage, revision),
    run(protocol.readTaskAttachment, first.id, patch.patch.attachments[0].id).dataUrl);
  reopen();
  assert.equal(app.windows.length, 8);
  await run(protocol.openPin, second.id);
  assert.equal(recycle(second.id).kind, 'recycled');
  assert.equal(app.windows.at(-1).isDestroyed(), true);
  reopen();
  assert.equal(app.windows.length, 9);
});

test('PT-026 reopen ignores an in-flight load and keeps a newer individual close', reopenOnWindows, async t => {
  let release;
  const options = { realPins: true, screenshot: syntheticPin };
  const app = await mainHarness(t, options);
  const first = await openSyntheticPin(app);
  const second = await openSyntheticPin(app, true);
  const reopen = reopenShortcut(app);
  pinCall(app, first.pin, protocol.controlPin, 'close');
  options.pinLoad = () => new Promise(resolve => { release = resolve; });
  reopen();
  await nextTurn();
  assert.equal(app.windows.length, 4);
  assert.equal(app.windows.at(-1).isVisible(), false);
  pinCall(app, second.pin, protocol.controlPin, 'close');
  reopen();
  assert.equal(app.windows.length, 4);
  options.pinLoad = undefined;
  release();
  await nextTurn();
  reopen();
  await nextTurn();
  assert.equal(app.windows.length, 5);
  assert.deepEqual({ ...app.invoke(protocol.readPrototypeState).pinStatuses }, {
    [first.id]: 'visible', [second.id]: 'visible',
  });
});

test('PT-026 reopen is gated during data operations and quit, and a restored epoch loses its candidate', reopenOnWindows, async t => {
  const options = { realPins: true, screenshot: syntheticPin, confirmRestore: 1 };
  const app = await mainHarness(t, options);
  const { id, pin } = await openSyntheticPin(app);
  const reopen = reopenShortcut(app);
  const close = window => pinCall(app, window, protocol.controlPin, 'close');
  close(pin);
  const moving = app.invoke(protocol.moveDataDirectory);
  reopen();
  assert.equal(app.windows.length, 2);
  assert.equal((await moving).kind, 'cancelled');

  const filePath = `${app.database}.export.sqlite`;
  options.saveDialog = { canceled: false, filePath };
  const exporting = app.invoke('pintask:export-backup');
  reopen();
  assert.equal(app.windows.length, 2);
  assert.equal((await exporting).kind, 'exported');
  reopen();
  await nextTurn();
  assert.equal(app.windows.length, 3, 'The same candidate remains after a cancelled move and successful export');
  close(app.windows.at(-1));

  options.openDialog = { canceled: false, filePaths: [filePath] };
  const before = app.invoke(protocol.readTaskEditor, id).epoch;
  const restoring = app.invoke('pintask:restore-backup');
  reopen();
  assert.equal(app.windows.length, 3);
  assert.equal((await restoring).kind, 'restored');
  assert.notEqual(app.invoke(protocol.readTaskEditor, id).epoch, before);
  reopen();
  assert.equal(app.windows.length, 3, 'The restored task with the same ID is not a candidate');

  await app.invoke(protocol.openPin, id);
  close(app.windows.at(-1));
  app.invoke('pintask:quit-app');
  reopen();
  assert.equal(app.windows.length, 4);
  const request = app.notifications.findLast(([name]) => name === protocol.editorQuitRequested);
  app.invoke(protocol.acknowledgeEditorQuit, request[1], 'drained');
  await nextTurn();
  assert.equal(app.quits, 1);
  reopen();
  assert.equal(app.windows.length, 4);
});

test('PT-026 task pin lifetime and visibility are independent without mutating tasks', async t => {
  const app = await mainHarness(t, { realPins: true, screenshot: syntheticRgbaPin(640, 400) });
  const { id, pin } = await openSyntheticPin(app);
  const other = await openSyntheticPin(app, true);
  const state = () => app.invoke(protocol.readPrototypeState);
  const toggle = (...args) => app.invoke(protocol.toggleTaskPin, ...args);
  const visibility = (...args) => app.invoke(protocol.toggleTaskPinVisibility, ...args);
  const statuses = () => ({ ...state().pinStatuses });
  const text = app.invoke(protocol.createTextTask, { title: 'No attachment', notes: '', sourceUrl: '' });
  const revision = state().taskRevision;
  assert.deepEqual(statuses(), { [id]: 'visible', [other.id]: 'visible' });
  for (const channel of [protocol.toggleTaskPin, protocol.toggleTaskPinVisibility]) {
    for (const args of [[], [null], [''], ['x'.repeat(129)], [id, 'extra']]) {
      await assert.rejects(app.invoke(channel, ...args), /Invalid task/i);
    }
    for (const missing of [text.id, randomUUID()]) await assert.rejects(app.invoke(channel, missing), /not found/);
    await assert.rejects(pinCall(app, pin, channel, id), /Invalid prototype/);
    const handle = app.handlers.get(channel);
    await assert.rejects(handle({ ...app.source, senderFrame: {} }, id), /Invalid prototype/);
    app.source.senderFrame.detached = true;
    try { await assert.rejects(handle(app.source, id), /Invalid prototype/); }
    finally { delete app.source.senderFrame.detached; }
  }
  const backingUp = app.invoke('pintask:export-backup');
  await assert.rejects(visibility(id), /Task pin operation unavailable/);
  assert.equal((await backingUp).kind, 'cancelled');
  const changed = async (action, expected, otherExpected = 'visible') => {
    app.notifications.length = 0;
    await action();
    assert.ok(app.notifications.some(([channel]) => channel === protocol.prototypeStateChanged));
    assert.deepEqual(statuses(), { ...(expected ? { [id]: expected } : {}), [other.id]: otherExpected });
  };
  await changed(() => pin.hide(), 'hidden');
  await changed(() => pin.showInactive(), 'visible');
  await changed(() => pin.minimize(), 'hidden');
  await changed(() => pin.restore(), 'visible');
  await changed(() => pin.minimize(), 'hidden');
  await changed(() => visibility(id), 'visible');
  const pinState = () => pinCall(app, pin, protocol.readPinState);
  app.setCursor(inside(pin));
  pinCall(app, pin, protocol.zoomPinWheel, 2);
  pinCall(app, pin, protocol.controlPin, 'toggle-mode');
  const thumbnail = pinState();
  assert.equal(thumbnail.mode, 'thumbnail');
  await changed(() => visibility(id), 'hidden');
  await changed(() => visibility(id), 'visible');
  assert.deepEqual(pinState().crop, thumbnail.crop);
  assert.equal(pinState().zoom, thumbnail.zoom);
  assert.equal(pinState().mode, thumbnail.mode);
  assert.equal(pin.isFocused(), false, 'Reveal does not activate the pin');
  await changed(() => app.invoke(protocol.controlPins, 'hide'), 'hidden', 'hidden');
  await changed(() => app.invoke(protocol.openPin, id), 'visible', 'hidden');
  assert.equal(app.windows.length, 3, 'Reveal reuses the same pin window');
  await changed(() => app.invoke(protocol.controlPins, 'show'), 'visible');
  await app.invoke(protocol.openPin, id);
  assert.equal(pin.isDestroyed(), false, 'The existing open-only action never closes a pin');
  await changed(() => visibility(id), 'hidden');
  await changed(() => toggle(id), undefined);
  assert.equal(pin.isDestroyed(), true, 'Toggling lifetime closes a hidden pin');
  await assert.rejects(visibility(id), /Pin window is no longer open/);
  assert.equal(app.windows.length, 3, 'Toggling visibility never reopens a closed pin');
  assert.deepEqual(statuses(), { [other.id]: 'visible' });
  await changed(() => toggle(id), 'visible');
  const reopened = app.windows.at(-1);
  assert.notEqual(reopened, pin);
  await changed(() => toggle(id), undefined);
  assert.equal(reopened.isDestroyed(), true, 'Toggling lifetime closes a visible pin');
  assert.equal(state().taskRevision, revision);
  assert.equal(app.invoke(protocol.readTask, id).status, 'todo');
});

test('recycle IPC drains drafts, closes one pin, redirects duplicates and rejects stale source confirmation', async t => {
  let answer;
  const app = await mainHarness(t, { realPins: true, screenshot: syntheticPin,
    sourceConfirm: () => new Promise(resolve => { answer = resolve; }) });
  const first = await openSyntheticPin(app);
  const second = await openSyntheticPin(app, true);
  const run = (channel, ...args) => app.invoke(channel, ...args);
  const target = id => {
    const { epoch, snapshot } = run(protocol.readTaskEditor, id);
    return { taskId: id, epoch, lifecycle: snapshot.revisions.lifecycle_revision };
  };
  run(protocol.updateTask, second.id, { title: 'Synthetic', notes: '', sourceUrl: 'https://example.invalid/' });
  const command = target(second.id);
  assert.throws(() => pinCall(app, second.pin, protocol.readRecyclePage, null), /Invalid prototype/);
  assert.throws(() => pinCall(app, second.pin, protocol.readDataStats), /Invalid prototype/);
  assert.throws(() => pinCall(app, second.pin, protocol.readRecycledTask, second.id, true), /Invalid prototype/);
  assert.throws(() => pinCall(app, second.pin, protocol.changeRecycle, 'recycle', command), /Invalid prototype/);
  run(protocol.setTaskDraftDirty, true);
  assert.throws(() => run(protocol.changeRecycle, 'recycle', command), /unavailable/);
  run(protocol.setTaskDraftDirty, false);
  const opening = run(protocol.openTaskSource, second.id);
  const deleted = run(protocol.changeRecycle, 'recycle', command);
  assert.equal(deleted.kind, 'recycled');
  assert.equal(second.pin.destroyed, true);
  assert.equal(first.pin.destroyed, undefined);
  assert.deepEqual(app.closedNotifications, [second.id]);
  assert.equal(run(protocol.readPrototypeState).latest.id, first.id);
  assert.deepEqual({ ...run(protocol.readPrototypeState).pinStatuses }, { [first.id]: 'visible' });
  assert.throws(() => pinCall(app, second.pin, protocol.readPinImage), /Invalid pin request/);
  assert.throws(() => run(protocol.readCaptureImage, second.id), /not found/);
  await assert.rejects(run(protocol.openPin, second.id), /not found/);
  await assert.rejects(run(protocol.toggleTaskPin, second.id), /not found/);
  await assert.rejects(run(protocol.toggleTaskPinVisibility, second.id), /not found/);
  await assert.rejects(run(protocol.openTaskSource, second.id), /not found/);
  assert.equal(run(protocol.readRecyclePage, null).items[0].id, second.id);
  assert.equal(run(protocol.readRecycledTask, second.id, false).image, null);
  assert.equal(run(protocol.readRecycledTask, second.id, true).image.id, second.id);
  const stats = run(protocol.readDataStats);
  assert.equal(stats.activeTasks, 1);
  assert.equal(stats.recycledAttachmentBytes, syntheticPin.png.length);
  app.registered.get(run(protocol.readSettings).active.capture)();
  const duplicate = run(protocol.readPrototypeState).duplicateCapture;
  assert.equal(duplicate.id, second.id);
  assert.equal(duplicate.recycled, true);
  run(protocol.forceCapture, duplicate.token);
  assert.equal(run(protocol.readRecycledTask, second.id, false).item.id, second.id);
  assert.notEqual(run(protocol.readPrototypeState).latest.id, second.id);
  assert.equal(run(protocol.changeRecycle, 'restore', deleted.target).kind, 'restored');
  assert.equal(run(protocol.changeRecycle, 'recycle', command).kind, 'stale-lifecycle');
  assert.equal(second.pin.destroyed, true, 'restoration never reopens a pin');
  answer(1);
  await assert.rejects(opening, /changed/);
  assert.deepEqual(app.externalRequests, []);
});

function syntheticRgbaPin(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 6;
  const chunk = (tag, data) => {
    const body = Buffer.concat([Buffer.from(tag), data]);
    const length = Buffer.alloc(4), crc = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  return { width, height, png: Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(height * (width * 4 + 1)))), chunk('IEND', Buffer.alloc(0)),
  ]) };
}

test('AC-26 committed reorder preserves the selected ID; reopening uses the first saved image without activation', async t => {
  const app = await mainHarness(t, { realPins: true, screenshot: syntheticPin });
  const target = await openSyntheticPin(app);
  const other = await openSyntheticPin(app, true);
  const { epoch, snapshot } = app.invoke(protocol.readTaskEditor, target.id);
  const first = { id: snapshot.attachments[0].id };
  const second = { id: randomUUID(), png: syntheticRgbaPin(12, 8).png };
  const state = () => pinCall(app, target.pin, protocol.readPinState);
  const pixels = (version = state().imageRevision) => pinCall(app, target.pin, protocol.readPinImage, version);
  const controls = action => pinCall(app, target.pin, protocol.controlPin, action);
  const write = (version, previous, attachments) => app.invoke(protocol.writeTaskEditor, {
    epoch, taskId: target.id, operation: 'patch', mutationId: randomUUID(), version,
    expected: { lifecycle_revision: previous.lifecycle_revision, attachments_revision: previous.attachments_revision },
    patch: { attachments },
  });
  const added = write(1, snapshot.revisions, [first, second]);
  assert.equal(added.kind, 'committed');
  assert.equal(target.pin.isDestroyed(), false, 'An unchanged first image keeps its existing pin');
  assert.equal(state().imageCount, 2);
  assert.equal(state().imageIndex, 0);
  const initialRevision = state().imageRevision;
  const stale = write(2, snapshot.revisions, [{ id: second.id }, first]);
  assert.equal(stale.kind, 'stale-groups');
  assert.equal(target.pin.isDestroyed(), false, 'A failed reorder does not touch window state');
  const reordered = write(3, added.revisions, [{ id: second.id }, first]);
  assert.equal(reordered.kind, 'committed');
  assert.equal(target.pin.isDestroyed(), false);
  assert.equal(state().imageIndex, 1);
  assert.equal(state().imageRevision, initialRevision);
  assert.equal(pixels(), app.invoke(protocol.readTaskAttachment, target.id, first.id).dataUrl);
  controls('next-image');
  assert.equal(state().imageIndex, 1, 'No wrap at the end');
  controls('previous-image');
  assert.equal(state().imageIndex, 0);
  const requested = app.invoke(protocol.readTaskAttachment, target.id, second.id);
  assert.equal(pixels(), requested.dataUrl);
  assert.equal(pixels(initialRevision), null);
  assert.throws(() => pixels(-1), /Invalid pin image request/);
  assert.equal(write(4, reordered.revisions, [first, { id: second.id }]).kind, 'committed');
  assert.equal(state().imageIndex, 1);
  assert.equal(other.pin.isDestroyed(), false);
  assert.deepEqual({ ...app.invoke(protocol.readPrototypeState).pinStatuses }, {
    [target.id]: 'visible', [other.id]: 'visible',
  });
  controls('close');
  await app.invoke(protocol.openPin, target.id);
  const reopened = app.windows.at(-1);
  assert.equal(pinCall(app, reopened, protocol.readPinImage), app.invoke(protocol.readTaskAttachment, target.id, first.id).dataUrl);
  assert.equal(reopened.isFocused(), false);
});

test('real pin IPC owns drag tokens, moves in trusted screen DIP, and clamps after leaving a display', async t => {
  const app = await mainHarness(t, { realPins: true, screenshot: syntheticRgbaPin(320, 240) });
  const { pin } = await openSyntheticPin(app);
  assert.equal(pin.menuRemoved, undefined);
  const { pin: other } = await openSyntheticPin(app, true);
  assert.equal(pin.options.transparent, true);
  assert.equal(pin.options.resizable, process.platform !== 'win32');
  if (process.platform !== 'win32') assert.equal(pin.aspect.extra.height, 0);
  assert.ok(app.nativeShows.every(({ window }) => !window.focused));
  const start = pin.getBounds(), point = inside(pin);
  app.setCursor(point);
  assert.equal(pinCall(app, pin, protocol.beginPinDrag), null, 'A renderer cannot manufacture a press');
  pin.focus();
  pinPress(pin);
  const token = pinCall(app, pin, protocol.beginPinDrag);
  assert.match(token, /^[a-f0-9-]{36}$/);
  assert.throws(() => app.invoke(protocol.beginPinDrag), /Invalid pin request source/);
  assert.throws(() => app.handlers.get(protocol.beginPinDrag)({ ...pinSource(pin), senderFrame: {} }), /Invalid pin request frame/);
  assert.throws(() => pinCall(app, pin, protocol.beginPinDrag, 100, 100), /Invalid pin drag start/);
  assert.throws(() => pinCall(app, pin, protocol.updatePinDrag, token, { x: 1 }), /Invalid pin drag update/);
  assert.throws(() => pinCall(app, pin, protocol.endPinDrag, token, 'true'), /Invalid pin drag end/);
  for (const steps of [0, NaN, 5, 1.5, '2']) assert.throws(() => pinCall(app, pin, protocol.zoomPinWheel, steps), /Invalid pin wheel/);
  assert.equal(pinCall(app, other, protocol.updatePinDrag, token), false);
  app.setCursor({ x: point.x + 2, y: point.y + 2 });
  assert.equal(pinCall(app, pin, protocol.updatePinDrag, token), true);
  assert.deepEqual(pin.getBounds(), start);
  app.setCursor({ x: -850, y: 120 });
  assert.equal(pinCall(app, pin, protocol.updatePinDrag, token), true);
  assert.equal(pin.bounds.x, -950);
  pinCall(app, pin, protocol.endPinDrag, token, true);
  assert.equal(pinCall(app, pin, protocol.updatePinDrag, token), false);
  app.unplug();
  assert.equal(pin.bounds.x, 0);
  app.setCursor(inside(pin));
  pinPress(pin);
  const next = pinCall(app, pin, protocol.beginPinDrag);
  assert.match(next, /^[a-f0-9-]{36}$/);
  pin.blur();
  assert.equal(pinCall(app, pin, protocol.updatePinDrag, next), false);
  app.setCursor(inside(pin));
  pinPress(pin);
  const edge = pinCall(app, pin, protocol.beginPinDrag);
  let prevented = false;
  pin.emit('will-resize', { preventDefault() { prevented = true; } });
  assert.equal(prevented, process.platform === 'win32');
  assert.equal(pinCall(app, pin, protocol.updatePinDrag, edge), process.platform === 'win32');
  pinCall(app, pin, protocol.endPinDrag, edge, false);
});

test('owned wheel IPC zooms around the native cursor, reverses a step and ignores menu/drag/hidden windows', async t => {
  const app = await mainHarness(t, { realPins: true, screenshot: syntheticRgbaPin(500, 300) });
  const { pin } = await openSyntheticPin(app);
  const initial = pin.getBounds();
  const { effectInset } = pinCall(app, pin, protocol.readPinState);
  app.setCursor({ x: initial.x + effectInset + 100, y: initial.y + effectInset + 100 });
  assert.equal(pinCall(app, pin, protocol.zoomPinWheel, 1), 1.05);
  assert.deepEqual(pin.getBounds(), { x: initial.x - 5, y: initial.y - 5,
    width: initial.width + 25, height: initial.height + 15 });
  assert.equal(pinCall(app, pin, protocol.readPinState).zoom, 1.05);
  assert.equal(pinCall(app, pin, protocol.zoomPinWheel, -1), 1);
  assert.deepEqual(pin.getBounds(), initial);
  pinPress(pin);
  const token = pinCall(app, pin, protocol.beginPinDrag);
  assert.equal(pinCall(app, pin, protocol.zoomPinWheel, 1), null);
  assert.deepEqual(pin.getBounds(), initial);
  pinCall(app, pin, protocol.endPinDrag, token, false);
  pinCall(app, pin, protocol.controlPin, 'menu');
  assert.equal(pinCall(app, pin, protocol.zoomPinWheel, 1), null);
  assert.deepEqual(pin.getBounds(), initial);
  app.menus.at(-1).dismiss();
  pin.hide();
  assert.equal(pinCall(app, pin, protocol.zoomPinWheel, 1), null);
  assert.deepEqual(pin.getBounds(), initial);
});

test('pin native menu, settings subset and local/global close only affect pin windows', async t => {
  const app = await mainHarness(t, { realPins: true, screenshot: syntheticPin });
  const { pin, id } = await openSyntheticPin(app);
  const { pin: other } = await openSyntheticPin(app, true);
  const base = app.invoke(protocol.readSettings).requested;
  const next = { ...base, shortcuts: { ...base.shortcuts, closePin: 'Ctrl+Alt+B' },
    pin: { toolbar: 'compact', alwaysOnTop: false, closeKey: 'F10', shadow: false, thumbnailWidth: 280,
      thumbnailHeight: 200, borderWidth: 4, titleMaxLength: 12 },
    mouse: { drag: false, doubleClickClose: false, wheelZoom: false, wheelStepPercent: 7 } };
  assert.equal(app.invoke(protocol.applySettings, next).kind, 'applied');
  const state = pinCall(app, pin, protocol.readPinState);
  assert.deepEqual(state.preferences, { pin: next.pin, mouse: next.mouse });
  assert.equal(pinCall(app, other, protocol.readPinState).preferences.pin.titleMaxLength, 12);
  assert.equal(state.alwaysOnTop, false);
  if (process.platform !== 'win32') assert.equal(pin.aspect.extra.height, 32);
  else assert.equal(state.imageResize, true);
  assert.throws(() => pinCall(app, pin, protocol.readSettings), /Invalid prototype request source/);
  pinCall(app, pin, protocol.controlPin, 'double-click-close');
  assert.equal(pin.destroyed, undefined);
  app.setCursor(inside(pin));
  assert.equal(pinCall(app, pin, protocol.beginPinDrag), null);
  const old = pin.getBounds();
  pinCall(app, pin, protocol.zoomPinWheel, 4);
  assert.deepEqual(pin.getBounds(), old);

  pinCall(app, pin, protocol.controlPin, 'menu');
  const menu = app.menus.at(-1);
  assert.equal(menu.window, pin);
  const command = label => menu.items.find(item => item.label === label);
  assert.equal(command('置顶').checked, false);
  const percent = Math.round(pinCall(app, pin, protocol.readPinState).zoom * 100);
  assert.ok(command(`重置缩放（当前缩放：${percent}%）`) &&
    command('适应当前屏幕') && command('关闭所有贴图（不改变任务）'));
  command('置顶').click();
  assert.equal(pin.isAlwaysOnTop(), true);
  command('在主窗口查看任务').click();
  const { epoch, snapshot } = app.invoke(protocol.readTaskEditor, id);
  assert.deepEqual(app.notifications.at(-1), [protocol.taskRequested, id, epoch, snapshot.revisions.lifecycle_revision]);
  command('隐藏当前贴图').click();
  assert.equal(pin.isVisible(), false);
  pinCall(app, other, protocol.controlPin, 'menu');
  app.menus.at(-1).items.find(item => item.label === '显示所有已打开贴图').click();
  assert.equal(pin.isVisible(), true);
  app.menus.at(-1).dismiss();

  const emitKey = (target, key, extra = {}) => {
    let prevented = false;
    target.webContents.emit('before-input-event', { preventDefault() { prevented = true; } },
      { type: 'keyDown', key, ...extra });
    return prevented;
  };
  const legacyClose = target => emitKey(target, 'b', { control: true, alt: true });
  assert.equal(app.safeRegistered.has('CommandOrControl+Alt+B'), false);
  assert.equal(app.registered.has('CommandOrControl+Alt+B'), false);
  app.setCursor(inside(other));
  assert.equal(legacyClose(other), false);
  assert.equal(other.destroyed, undefined, 'Neither pointer nor prior menu interaction can replace native focus');
  other.focus();
  assert.equal(legacyClose(other), true);
  assert.equal(other.destroyed, true);
  assert.equal(pin.destroyed, undefined);
  assert.deepEqual(app.hints, []);
  let prevented = 0;
  pin.focus();
  const input = (key, extra = {}) => pin.webContents.emit('before-input-event',
    { preventDefault: () => { prevented++; } }, { type: 'keyDown', key, ...extra });
  input('Escape'); input('F10', { isAutoRepeat: true }); input('F10', { shift: true });
  assert.equal(prevented, 0);
  input('F10');
  assert.equal(prevented, 1);
  assert.equal(pin.destroyed, true);
  assert.equal(app.invoke(protocol.readTasks, 'all', null).total, 2);
  assert.equal(app.invoke(protocol.readCaptureImage, id).width, 1);
});

test('duplicate capture does not add a task and only the main window can explicitly override once without auto-opening', async t => {
  const app = await mainHarness(t, { realPins: true, screenshot: syntheticPin });
  const capture = app.registered.get(app.invoke(protocol.readSettings).active.capture);
  capture();
  const first = app.invoke(protocol.readPrototypeState);
  assert.equal(first.status, 'saved');
  capture();
  const duplicate = app.invoke(protocol.readPrototypeState);
  assert.equal(duplicate.status, 'duplicate');
  assert.equal(duplicate.duplicateCapture.id, first.latest.id);
  assert.equal(app.invoke(protocol.readTasks, 'all', null).total, 1);
  const { token } = duplicate.duplicateCapture;
  assert.throws(() => app.handlers.get(protocol.forceCapture)({ ...app.source, senderFrame: {} }, token), /Invalid prototype request source/);
  assert.throws(() => app.invoke(protocol.forceCapture, 'wrong-token'), /已失效/);
  app.invoke(protocol.forceCapture, token);
  assert.throws(() => app.invoke(protocol.forceCapture, token), /已失效/);
  assert.equal(app.invoke(protocol.readTasks, 'all', null).total, 2);
  capture();
  assert.equal(app.invoke(protocol.readPrototypeState).duplicateCapture.id, token);
  await nextTurn();
  assert.equal(app.windows.length, 2, 'Only the initial shortcut capture opens a pin');
  assert.deepEqual({ ...app.invoke(protocol.readPrototypeState).pinStatuses }, { [first.latest.id]: 'visible' });
});

test('AC-27 shortcut auto-open shares one in-flight pin with manual open and preserves focus and newer state', async t => {
  let release;
  const app = await mainHarness(t, { realPins: true, screenshot: syntheticPin,
    pinLoad: () => new Promise(resolve => { release = resolve; }) });
  const [main] = app.windows;
  const state = () => app.invoke(protocol.readPrototypeState);
  const { requested, active } = app.invoke(protocol.readSettings);
  assert.equal(requested.autoOpenCapturedPin, true);
  const capture = app.registered.get(active.capture);
  capture();
  const { status, latest, captureSequence } = state();
  assert.equal(status, 'saved');
  assert.equal(captureSequence, 1);
  assert.equal(app.invoke(protocol.readTasks, 'all', null).total, 1);
  const manual = app.invoke(protocol.openPin, latest.id);
  capture();
  await nextTurn();
  assert.equal(app.windows.length, 2, 'Manual open and repeated capture cannot create another window');
  assert.equal(state().status, 'duplicate');
  assert.equal(state().duplicateCapture.id, latest.id);
  assert.equal(app.windows[1].isVisible(), false);
  app.notifications.length = 0;
  release();
  await manual;
  assert.equal(state().status, 'duplicate', 'Finishing a pin load cannot overwrite a newer capture attempt');
  assert.equal(state().captureSequence, 2);
  assert.deepEqual({ ...state().pinStatuses }, { [latest.id]: 'visible' });
  assert.ok(app.notifications.some(([channel]) => channel === protocol.prototypeStateChanged));
  assert.equal(main.isFocused(), true);
  assert.equal(app.windows[1].isFocused(), false);
  if (process.platform === 'win32') assert.equal(app.nativeShows.length, 1);
  assert.deepEqual(app.diagnostics, []);
});

test('AC-27 disabling auto-open saves new captures normally and leaves existing and manual pins alone', async t => {
  const options = { realPins: true, screenshot: syntheticPin };
  const app = await mainHarness(t, options);
  const state = () => app.invoke(protocol.readPrototypeState);
  const { requested, active } = app.invoke(protocol.readSettings);
  const capture = app.registered.get(active.capture);
  capture();
  await nextTurn();
  const original = state().latest.id;
  const pin = app.windows[1];
  const bounds = pin.getBounds();
  assert.equal(app.invoke(protocol.applySettings, { ...requested, autoOpenCapturedPin: false }).kind, 'applied');
  assert.deepEqual({ ...state().pinStatuses }, { [original]: 'visible' });
  assert.deepEqual(pin.getBounds(), bounds);
  options.screenshot = syntheticRgbaPin(2, 2);
  capture();
  await nextTurn();
  assert.equal(state().status, 'saved');
  assert.notEqual(state().latest.id, original);
  assert.equal(app.invoke(protocol.readTasks, 'all', null).total, 2);
  assert.deepEqual({ ...state().pinStatuses }, { [original]: 'visible' });
  assert.equal(app.windows.length, 2);
  await app.invoke(protocol.openPin, state().latest.id);
  assert.deepEqual({ ...state().pinStatuses }, { [original]: 'visible', [state().latest.id]: 'visible' });
  assert.equal(app.windows.length, 3);
  assert.deepEqual(app.diagnostics, []);
});

test('AC-27 shortcut with no image, clipboard error or failed save never opens a pin', async t => {
  const options = { realPins: true, screenshot: null };
  const app = await mainHarness(t, options);
  const state = () => app.invoke(protocol.readPrototypeState);
  const capture = app.registered.get(app.invoke(protocol.readSettings).active.capture);
  capture();
  assert.equal(state().status, 'no-image');
  delete options.screenshot;
  capture();
  assert.equal(state().status, 'clipboard-error');
  options.screenshot = { ...syntheticPin, width: 2 }; // The PNG metadata check fails during save.
  capture();
  assert.equal(state().status, 'save-error');
  assert.equal(state().captureSequence, 3);
  assert.equal(state().latest, null);
  assert.equal(app.invoke(protocol.readTasks, 'all', null).total, 0);
  await nextTurn();
  assert.equal(app.windows.length, 1);
});

test('AC-27 a pin load failure is logged without undoing a successful shortcut capture', async t => {
  const failure = new Error('synthetic pin load failure');
  const options = { realPins: true, screenshot: syntheticPin, pinLoad: async () => { throw failure; } };
  const app = await mainHarness(t, options);
  const state = () => app.invoke(protocol.readPrototypeState);
  const capture = app.registered.get(app.invoke(protocol.readSettings).active.capture);
  capture();
  const { id } = state().latest;
  await nextTurn();
  assert.equal(state().status, 'saved');
  assert.equal(state().captureSequence, 1);
  assert.equal(state().latest.id, id);
  assert.equal(app.invoke(protocol.readCaptureImage, id).width, syntheticPin.width);
  assert.deepEqual({ ...state().pinStatuses }, {});
  assert.equal(app.windows[1].isDestroyed(), true);
  assert.deepEqual(app.diagnostics, [['PinTask could not open the saved capture as a pin', id, failure]]);
  delete options.pinLoad;
  await app.invoke(protocol.openPin, id);
  assert.equal(state().pinStatuses[id], 'visible');
});

test('PT-024 a committed title updates an existing pin without replacing it', async t => {
  const app = await mainHarness(t, { realPins: true, screenshot: syntheticRgbaPin(480, 280) });
  const { id, pin } = await openSyntheticPin(app);
  const state = () => pinCall(app, pin, protocol.readPinState);
  const { epoch, snapshot } = app.invoke(protocol.readTaskEditor, id);
  const title = 'Pin <reference>';
  assert.equal(state().title, '');
  const result = app.invoke(protocol.writeTaskEditor, {
    taskId: id, epoch, mutationId: randomUUID(), version: 1, operation: 'patch',
    expected: { lifecycle_revision: snapshot.revisions.lifecycle_revision, content_revision: snapshot.revisions.content_revision },
    patch: { content: { title, notes: '', sourceUrl: '' } },
  });
  assert.equal(result.kind, 'committed');
  assert.equal(state().title, title);
  assert.equal(pin.isDestroyed(), false);
  assert.equal(pin.isFocused(), false);
  assert.equal(app.windows.length, 2);
});

test('PT-025 F2 title save is focused-pin-only and updates the same task without changing its content or image', async t => {
  const app = await mainHarness(t, { realPins: true, screenshot: syntheticRgbaPin(480, 280) });
  const { id, pin } = await openSyntheticPin(app);
  const edit = command => pinCall(app, pin, protocol.editPinTitle, command);
  const original = { title: 'Original', notes: 'Keep the notes', sourceUrl: 'https://example.com/reference' };
  app.invoke(protocol.updateTask, id, original);
  const read = () => app.invoke(protocol.readTaskEditor, id);
  const state = () => pinCall(app, pin, protocol.readPinState);
  assert.equal(app.invoke(protocol.editPinTitle, { kind: 'begin' }).kind, 'failed');
  assert.equal(edit({ kind: 'begin' }).kind, 'failed');
  assert.throws(() => app.handlers.get(protocol.editPinTitle)({ sender: pin.webContents, senderFrame: {} }, { kind: 'begin' }), /frame/);
  const input = (key, extra = {}) => {
    let prevented = false;
    pin.webContents.emit('before-input-event', { preventDefault: () => { prevented = true; } },
      { type: 'keyDown', key, ...extra });
    return prevented;
  };
  const requests = () => app.notifications.filter(([channel]) => channel === protocol.pinTitleEditRequested).length;
  input('F2');
  assert.equal(requests(), 0);
  pin.focus();
  input('F2', { isAutoRepeat: true });
  assert.equal(requests(), 0);
  assert.equal(input('F2'), true);
  assert.equal(requests(), 1);
  input('Escape');
  assert.equal(pin.isDestroyed(), false, 'Escape cannot close the pin while F2 is reaching the renderer');
  assert.equal(edit({ kind: 'begin' }).title, 'Original');
  input('Escape');
  assert.equal(pin.isDestroyed(), false);
  assert.equal(edit({ kind: 'cancel' }).kind, 'cancelled');
  assert.equal(read().snapshot.task.title, 'Original');
  input('F2');
  assert.equal(edit({ kind: 'begin' }).kind, 'editing');
  assert.throws(() => edit({ kind: 'save', title: 'Cannot target another task', taskId: id }), /pin title operation/);
  assert.equal(edit({ kind: 'save', title: 'multi\nline' }).kind, 'failed');
  const before = read();
  const mainRevision = app.invoke(protocol.readPrototypeState).taskRevision;
  const savedTitle = `${'核对原图'.repeat(7)}👩‍👩‍👧‍👦e\u0301`;
  assert.equal(edit({ kind: 'save', title: `  ${savedTitle}  ` }).title, savedTitle);
  const after = read().snapshot;
  assert.equal(after.task.title, savedTitle);
  assert.equal(after.task.notes, original.notes);
  assert.equal(after.task.sourceUrl, original.sourceUrl);
  assert.deepEqual(after.attachments, before.snapshot.attachments);
  assert.equal(state().title, savedTitle);
  assert.equal(state().caption.text, `${'核对原图'.repeat(6)}...`);
  assert.equal(app.invoke(protocol.readPrototypeState).taskRevision, mainRevision + 1);
  assert.equal(edit({ kind: 'save', title: 'Repeated' }).kind, 'failed');
  input('F2');
  assert.deepEqual({ ...edit({ kind: 'begin' }) }, { kind: 'editing', title: savedTitle });
  assert.equal(edit({ kind: 'save', title: '' }).kind, 'saved');
  assert.equal(state().title, '');
});

test('PT-025 stale drafts and unavailable pins cannot overwrite task content', async t => {
  const app = await mainHarness(t, { realPins: true, screenshot: syntheticRgbaPin(480, 280) });
  const { id, pin } = await openSyntheticPin(app);
  const edit = (kind, title) => pinCall(app, pin, protocol.editPinTitle, kind === 'save' ? { kind, title } : { kind });
  const begin = () => {
    pin.focus();
    pin.webContents.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'F2' });
    assert.equal(edit('begin').kind, 'editing');
  };
  begin();
  app.invoke(protocol.updateTask, id, { title: 'Workbench', notes: 'Newer notes', sourceUrl: '' });
  assert.equal(edit('save', 'Stale').kind, 'failed');
  assert.equal(app.invoke(protocol.readTask, id).notes, 'Newer notes');
  assert.equal(app.invoke(protocol.readTask, id).title, 'Workbench');
  edit('cancel');
  begin();
  pin.hide();
  assert.equal(edit('save', 'Hidden').kind, 'failed');
  pin.showInactive();
  assert.equal(edit('save', 'Shown without new edit').kind, 'failed');
  begin();
  const { epoch, snapshot } = app.invoke(protocol.readTaskEditor, id);
  assert.equal(app.invoke(protocol.changeRecycle, 'recycle', {
    taskId: id, epoch, lifecycle: snapshot.revisions.lifecycle_revision,
  }).kind, 'recycled');
  assert.equal(pin.isDestroyed(), true);
  assert.equal(edit('save', 'Recycled').kind, 'failed');
});

test('PT-026 crop IPC is pin-owned and recenters a fixed-scale viewport', async t => {
  const app = await mainHarness(t, { realPins: true, screenshot: syntheticRgbaPin(640, 400) });
  const { pin } = await openSyntheticPin(app);
  const operation = { kind: 'select', x: 0.1, y: 0.15, width: 0.7, height: 0.65 };
  const edit = (...args) => pinCall(app, pin, protocol.editPinCrop, ...args);
  assert.throws(() => app.invoke(protocol.editPinCrop, operation), /Invalid pin request source/);
  assert.throws(() => app.handlers.get(protocol.editPinCrop)({ ...pinSource(pin), senderFrame: {} }, operation), /Invalid pin request frame/);
  for (const invalid of [
    { ...operation, x: Infinity }, { ...operation, x: -0.1 }, { ...operation, height: 0 },
    { ...operation, width: 1 }, { ...operation, extra: true }, { kind: 'pan', dx: NaN, dy: 0 },
  ]) assert.throws(() => edit(invalid), /Invalid pin crop/);
  const state = () => pinCall(app, pin, protocol.readPinState);
  const original = pinCall(app, pin, protocol.readPinImage);
  pinCall(app, pin, protocol.controlPin, 'toggle-mode');
  assert.equal(state().mode, 'thumbnail');
  const before = state();
  edit(operation);
  const after = state();
  assert.notDeepEqual({ x: after.crop.x, y: after.crop.y }, { x: before.crop.x, y: before.crop.y });
  assert.equal(after.crop.width, before.crop.width);
  assert.equal(after.crop.height, before.crop.height);
  assert.equal(after.zoom, before.zoom);
  pinCall(app, pin, protocol.controlPin, 'toggle-mode');
  assert.equal(state().mode, 'full');
  assert.equal(pinCall(app, pin, protocol.readPinImage), original);
});

test('PT-027 mode uses only focused native pin input, with no pointer or past-focus fallback', async t => {
  const app = await mainHarness(t, { realPins: true, screenshot: syntheticRgbaPin(320, 240) });
  const { pin: first } = await openSyntheticPin(app);
  const { pin: second } = await openSyntheticPin(app, true);
  first.setPosition(40, 60);
  second.setPosition(600, 60);
  const mode = pin => pinCall(app, pin, protocol.readPinState).mode;
  const requested = app.invoke(protocol.readSettings).requested;
  const key = 'CommandOrControl+Alt+Shift+R';
  assert.equal(app.invoke(protocol.applySettings, { ...requested,
    shortcuts: { ...requested.shortcuts, togglePinMode: key } }).kind, 'applied');
  assert.equal(app.invoke(protocol.readSettings).active.togglePinMode, key);
  assert.ok(!app.safeRegistered.has(key) && !app.registered.has(key));
  const shortcut = (target, extra = {}) => {
    let prevented = false;
    target.webContents.emit('before-input-event', { preventDefault() { prevented = true; } }, {
      type: 'keyDown', key: 'R', alt: true, shift: true, control: process.platform !== 'darwin',
      meta: process.platform === 'darwin', ...extra });
    return prevented;
  };
  app.setCursor(inside(second));
  assert.equal(shortcut(second), false);
  assert.equal(mode(first), 'full');
  assert.equal(mode(second), 'full');
  first.focus();
  assert.equal(shortcut(second), false, 'input from another pin is not routed to the focused pin');
  for (const extra of [{ type: 'keyUp' }, { alt: false }, { isAutoRepeat: true }, { isComposing: true },
    { modifiers: ['altgr'] }, { key: 'Process' }]) assert.equal(shortcut(first, extra), false);
  pinCall(app, first, protocol.controlPin, 'menu');
  assert.equal(shortcut(first), false);
  app.menus.at(-1).dismiss();
  assert.equal(shortcut(first), true);
  assert.equal(mode(first), 'thumbnail');
  assert.equal(mode(second), 'full');
  app.windows[0].focus();
  assert.equal(shortcut(first), false);
  assert.equal(mode(first), 'thumbnail');
  assert.equal(mode(second), 'full');
  second.focus();
  assert.equal(shortcut(second), true);
  assert.equal(mode(second), 'thumbnail');
  second.hide();
  app.setCursor(inside(first));
  assert.equal(shortcut(second), false);
  assert.equal(mode(first), 'thumbnail');
  assert.equal(mode(second), 'thumbnail');
  assert.deepEqual(app.hints, []);
  assert.equal(first.isFocused(), false);
  assert.equal(second.isFocused(), false);
});
