'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const [source, mode] = process.argv.slice(2);
  assert.equal(process.platform, 'win32');
  assert.ok(source && (!mode || mode === '--expect-missing'), 'Pass a v0.1 package directory');
  const scratch = fs.mkdtempSync(resolve('.pt029-scope-package-'));
  try {
    const copy = join(scratch, 'portable');
    const profile = join(scratch, 'profile');
    assert.ok(!resolve(source).toLowerCase().startsWith(`${scratch.toLowerCase()}\\`));
    fs.cpSync(resolve(source), copy, { recursive: true });
    const payload = join(copy, 'resources', 'app');
    const manifest = join(payload, 'package.json');
    const metadata = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    assert.equal(metadata.name, 'pintask-v01');
    assert.equal(metadata.main, 'dist/main.js');
    const entry = 'verify-pt029-scope-package.cjs';
    fs.copyFileSync(__filename, join(payload, entry));
    fs.writeFileSync(manifest, JSON.stringify({ ...metadata, main: entry }));
    for (const dir of [profile, join(scratch, 'appdata'), join(scratch, 'localappdata')]) fs.mkdirSync(dir);
    const env = { ...process.env, APPDATA: join(scratch, 'appdata'), LOCALAPPDATA: join(scratch, 'localappdata'),
      TMP: scratch, TEMP: scratch };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawnSync(join(copy, 'PinTask.exe'), [
      `--user-data-dir=${profile}`, '--disable-background-networking', '--disable-component-update',
      '--enable-logging=stderr', ...(mode ? [mode] : []),
    ], { cwd: scratch, env, stdio: 'inherit', timeout: 60_000 });
    const result = join(profile, 'result.txt');
    if (fs.existsSync(result)) process.stdout.write(fs.readFileSync(result));
    if (child.error) throw child.error;
    assert.ok(fs.existsSync(result), 'Packaged harness produced no result');
    assert.equal(child.status, 0);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
} else {
  run();
}

function run() {
  const { app, BrowserWindow, nativeImage } = require('electron');
  const { WindowsPinShortcut } = require('./dist/windows-pin-shortcut');
  const { SettingsService, settingsDisk } = require('./dist/settings');
  const { PinWindows } = require('./dist/pins');
  const { ResidentDesktop } = require('./dist/resident');
  const expectMissing = process.argv.includes('--expect-missing');
  const profile = app.commandLine.getSwitchValue('user-data-dir');
  assert.equal(profile, join(process.cwd(), 'profile'));
  assert.ok(app.isPackaged);
  const config = settingsDisk(join(profile, 'desktop-v03-r6.json'), 'win32');
  const startup = config.load().settings;
  assert.equal(startup.shortcuts.switchPinScope, 'CommandOrControl+Alt+Shift+G');
  const chord = 'CommandOrControl+Alt+Shift+F23', bare = 'F24';
  config.save({ ...startup, shortcuts: { ...startup.shortcuts,
    capture: null, toggleMain: null, togglePins: null, reopenPin: null, switchPinScope: chord } });
  if (!expectMissing) {
    const { datasetName } = require('./dist/data-location');
    const { SqliteCaptureStore } = require('./dist/storage');
    const db = new SqliteCaptureStore(join(profile, datasetName));
    try {
      const png = nativeImage.createFromBitmap(Buffer.alloc(32 * 32 * 4, 255), { width: 32, height: 32 }).toPNG();
      for (const id of ['scope-visible', 'scope-manual', 'scope-closed']) {
        db.saveCapture({ id, png, width: 32, height: 32, createdAt: new Date().toISOString() }, true);
      }
      const { id: projectId } = db.createProject('合成项目');
      db.createProject('空项目');
      const draft = title => ({ title, notes: '', sourceUrl: '' });
      const plan = db.getTaskPlan('scope-visible');
      const dueAt = '2020-01-01T00:00:00.000Z';
      db.savePlannedTask('scope-closed', draft('Closed pin'), { ...plan, projectId });
      db.savePlannedTask('scope-manual', draft('Hidden pin'), { ...plan, dueAt });
      db.savePlannedTask(null, draft('Today without image'), { ...plan, dueAt });
      const completed = db.savePlannedTask(null, draft('Completed without image'), { ...plan, projectId });
      db.completeTask(completed.id);
    } finally { db.close(); }
  }

  const log = [];
  const note = string => log.push(string);
  const downs = new Set(), samples = [], registrations = [], deliveries = [], commits = [], hints = [], failures = [];
  const { load } = require('koffi');
  const user32 = load(join(process.env.SystemRoot, 'System32', 'user32.dll'));
  const post = user32.func('int32_t __stdcall PostMessageW(uintptr_t hwnd, uint32_t msg, uintptr_t wp, intptr_t lp)');
  const foreground = user32.func('uintptr_t __stdcall GetForegroundWindow()');
  const registerHotKey = user32.func('int32_t __stdcall RegisterHotKey(uintptr_t hwnd, int id, uint32_t flags, uint32_t vk)');
  const unregisterHotKey = user32.func('int32_t __stdcall UnregisterHotKey(uintptr_t hwnd, int id)');
  let inputDesktop = true, workbench, service, native;
  const create = WindowsPinShortcut.create;
  WindowsPinShortcut.create = async window => {
    workbench = window;
    const hook = window.hookWindowMessage.bind(window);
    window.hookWindowMessage = (msg, receive) => hook(msg, (wp, lp) => {
      deliveries.push([Number(word(wp)), Number(word(lp))]);
      receive(wp, lp);
    });
    native = await create(window);
    const api = native.api;
    const register = api.register;
    const activeDesktop = api.isInputDesktop;
    api.register = (hwnd, id, flags, vk) => {
      assert.equal(hwnd, word(window.getNativeWindowHandle()));
      assert.ok((vk === 0x86 && flags === 0x4007) || (vk === 0x87 && flags === 0x4000),
        'Only the designated test bindings may be registered');
      const ok = register(hwnd, id, flags, vk);
      registrations.push({ hwnd, id, flags, vk, ok });
      note(`RegisterHotKey id=${id} flags=0x${flags.toString(16)} vk=0x${vk.toString(16)} ok=${ok}`);
      return ok;
    };
    api.getAsyncKeyState = vk => { samples.push(vk); return downs.has(vk) ? -32768 : 0; };
    api.isInputDesktop = () => inputDesktop && activeDesktop();
    return native;
  };
  const start = SettingsService.prototype.start;
  SettingsService.prototype.start = function () {
    start.call(this);
    service = this;
  };
  const select = PinWindows.prototype.selectScope;
  PinWindows.prototype.selectScope = function (scope) {
    select.call(this, scope);
    commits.push(scope.kind);
  };
  ResidentDesktop.prototype.hint = function (message) { hints.push(message); };
  app.on('browser-window-created', (_event, window) => {
    window.webContents.on('did-fail-load', (_evt, code, desc, url, mainFrame) => {
      if (mainFrame) failures.push({ code, desc, url });
    });
  });

  const word = buffer => buffer.length === 8 ? buffer.readBigUInt64LE() : BigInt(buffer.readUInt32LE());
  const popup = () => BrowserWindow.getAllWindows().find(win => win.getTitle() === '切换项目贴图');
  const selection = async () => {
    const view = popup();
    return view?.isVisible() ? view.webContents.executeJavaScript(
      'document.querySelector("[aria-selected=true] .scope-label")?.textContent') : null;
  };
  const assertCounts = async () => {
    const state = await popup().webContents.executeJavaScript(`({
      rows: [...document.querySelectorAll('[role=option]')].map(row =>
        [row.querySelector('.scope-label').textContent, row.querySelector('.scope-count').textContent]),
      hintPresent: document.body.textContent.includes('松开全部按键后应用'),
    })`);
    assert.equal(state.hintPresent, false);
    assert.deepEqual(state.rows, [
      ['全部', '(2 / 5)'], ['今日关注', '(1 / 2)'], ['未归类', '(2 / 3)'],
      ['合成项目', '(0 / 2)'], ['空项目', '(0 / 0)'],
    ]);
  };
  const wait = async (label, predicate) => {
    const until = performance.now() + 5_000;
    while (performance.now() < until) {
      if (await predicate()) return;
      await delay(15);
    }
    throw new Error(`Timed out: ${label}; deliveries=${JSON.stringify(deliveries)}, failures=${JSON.stringify(failures)}, hints=${hints}`);
  };
  const focusOwnedWindow = async window => {
    const hwnd = word(window.getNativeWindowHandle());
    window.show();
    window.focus();
    await wait(`synthetic HWND ${hwnd} Electron focus`, () => window.isFocused());
    // Automated sessions may deny SetForegroundWindow. Check the actual Win32
    // foreground separately for stability, rather than assuming Electron owns it.
    let actual;
    await wait('Win32 foreground has settled after fixture setup', async () => {
      actual = BigInt(foreground());
      await delay(250);
      return actual !== 0n && actual === BigInt(foreground());
    });
    note(`Electron focus set on synthetic HWND; owns Win32 foreground: ${actual === hwnd}`);
    return actual;
  };
  const press = async (binding, expected) => {
    const { hwnd, id, flags, vk, ok } = registrations.findLast(item => item.vk === (binding === chord ? 0x86 : 0x87));
    assert.equal(ok, 1);
    const count = deliveries.length;
    const lp = (vk << 16) | (flags & 7);
    const started = performance.now();
    assert.equal(post(hwnd, 0x0312, id, lp), 1);
    await wait('Electron hook received WM_HOTKEY', () => deliveries.length > count);
    assert.deepEqual(deliveries.at(-1), [id, lp]);
    if (expected) {
      await wait(`visible selection ${expected}`, async () => await selection() === expected);
      assert.equal(popup().isFocusable(), false);
      assert.equal(popup().isFocused(), false);
      assert.notEqual(BigInt(foreground()), word(popup().getNativeWindowHandle()));
      note(`Visible selection ${expected}: ${Math.round(performance.now() - started)} ms after PostMessageW`);
    }
  };
  const execute = async () => {
    await wait('startup shortcut registration and workbench', () => service &&
      workbench.webContents.getURL().startsWith('file:') && !workbench.webContents.isLoadingMainFrame());
    assert.equal(workbench.webContents.getURL().startsWith('file:'), true);
    assert.equal(service.state.active.switchPinScope, chord);
    assert.equal(native.api.isInputDesktop(), true);
    note(`Electron ${process.versions.electron}, configured accelerator ${chord}, accessible input desktop`);
    downs.add(0x86).add(0x11).add(0x12).add(0x10);
    if (expectMissing) {
      await press(chord);
      await wait('packaged preview load failure', () => failures.some(({ code }) => code === -6));
      assert.equal(popup()?.isVisible() ?? false, false);
      assert.deepEqual(commits, []);
      note(`WM_HOTKEY delivered; failed file load: ${JSON.stringify(failures)}`);
      return;
    }

    const pins = () => workbench.webContents.executeJavaScript('window.pinTask.readState().then(s => s.pinStatuses)');
    await workbench.webContents.executeJavaScript(`(async () => {
      for (const id of ['scope-visible', 'scope-manual', 'scope-closed']) await window.pinTask.openPin(id);
      await window.pinTask.toggleTaskPinVisibility('scope-manual');
      await window.pinTask.toggleTaskPin('scope-closed');
    })()`);
    const inAllOrUnclassified = { 'scope-visible': 'visible', 'scope-manual': 'hidden' };
    assert.deepEqual(await pins(), inAllOrUnclassified);

    const settingsForeground = await focusOwnedWindow(workbench);
    await workbench.webContents.executeJavaScript('window.pinTask.setSettingsEditing(true)');
    await press(chord, '今日关注');
    assert.equal(BigInt(foreground()), settingsForeground);
    assert.equal(workbench.isFocused(), true);
    await assertCounts();
    downs.delete(0x86);
    await delay(180);
    assert.deepEqual(commits, []);
    downs.add(0x86);
    await press(chord, '未归类');
    downs.delete(0x11);
    downs.delete(0x12);
    downs.delete(0x10);
    await delay(180);
    assert.deepEqual(commits, []);
    downs.delete(0x86);
    await wait('all keys released commit latest scope', () => commits.length === 1);
    assert.deepEqual(commits, ['unclassified']);
    assert.deepEqual(await pins(), inAllOrUnclassified);
    assert.equal(popup(), undefined);
    assert.equal(BigInt(foreground()), settingsForeground);
    note('Electron-focused Settings: two explicit WM_HOTKEY messages advanced preview; neither partial release committed');

    assert.equal(await workbench.webContents.executeJavaScript('window.pinTask.setShortcutRecording(true)'), true);
    const count = samples.length;
    await press(chord);
    await delay(155);
    assert.equal(popup(), undefined);
    assert.equal(samples.length, count);
    assert.equal(await workbench.webContents.executeJavaScript('window.pinTask.setShortcutRecording(false)'), true);
    const background = new BrowserWindow({ title: 'Synthetic foreground', show: false });
    const backgroundHwnd = word(background.getNativeWindowHandle());
    const applyBare = () => service.apply({ ...service.state.requested, shortcuts: {
      ...service.state.requested.shortcuts, switchPinScope: bare } });
    assert.equal(registerHotKey(backgroundHwnd, 0x5033, 0x4000, 0x87), 1);
    try {
      const conflict = applyBare();
      assert.equal(conflict.kind, 'shortcut-unavailable');
      assert.equal(conflict.action, 'switchPinScope');
      assert.equal(conflict.state.active.switchPinScope, chord);
    } finally {
      assert.equal(unregisterHotKey(backgroundHwnd, 0x5033), 1);
    }
    assert.equal(applyBare().kind, 'applied');
    assert.equal(service.state.active.switchPinScope, bare);
    note('A conflicting real registration failed without losing the active chord; retry succeeded after release');
    workbench.blur();
    const otherForeground = await focusOwnedWindow(background);
    assert.equal(workbench.isFocused(), false);
    assert.equal(workbench.isVisible(), true);

    downs.add(0x87);
    await press(bare, '合成项目');
    await press(bare, '空项目');
    await press(bare, '全部');
    await delay(180);
    assert.deepEqual(commits, ['unclassified']);
    downs.delete(0x87);
    await wait('bare key released while workbench is behind another window', () => commits.length === 2);
    assert.deepEqual(commits, ['unclassified', 'all']);
    assert.deepEqual(await pins(), inAllOrUnclassified);
    assert.equal(BigInt(foreground()), otherForeground);

    workbench.hide();
    await press(bare, '今日关注'); // Quick tap: state is already all-up when dispatched.
    await wait('quick tap commits while workbench is hidden', () => commits.length === 3);
    assert.deepEqual(commits, ['unclassified', 'all', 'today']);
    assert.deepEqual(await pins(), { 'scope-visible': 'hidden', 'scope-manual': 'hidden' });
    assert.equal(workbench.isVisible(), false);
    assert.equal(BigInt(foreground()), otherForeground);
    note('Visible-background and hidden workbench: bare hold and quick tap committed without activating PinTask, reopening a closed pin or revealing a manually hidden pin');

    downs.add(0x87);
    await press(bare, '未归类');
    await assertCounts(); // Both windows are hidden, but those filtered by Today still count.
    const hintCount = hints.length;
    inputDesktop = false;
    await wait('desktop lost cancels preview', () => !popup());
    downs.clear();
    await delay(160);
    assert.equal(commits.length, 3);
    assert.equal(hints.length, hintCount + 1);
    assert.ok(samples.includes(0x11) && samples.includes(0x12) && samples.includes(0x10));
    assert.equal(BigInt(foreground()), otherForeground);
    note('Unavailable desktop cancelled without applying; physical keys and clipboard were not used');
  };

  require('./dist/main');
  const finish = (status, error) => {
    service?.stop();
    fs.writeFileSync(join(profile, 'result.txt'), `${log.join('\n')}\n${error ? `${error.stack}\n` : ''}`);
    for (const window of BrowserWindow.getAllWindows()) if (window !== workbench && !window.isDestroyed()) window.destroy();
    app.exit(status);
  };
  app.whenReady().then(execute).then(() => finish(0), error => finish(1, error));
}
