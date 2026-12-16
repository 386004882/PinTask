'use strict';

const assert = require('node:assert/strict');
const { mkdirSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const fixture = process.argv.find(arg => arg.startsWith('--fixture='))?.slice(10);
if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const scratch = join(__dirname, `.pt029-scope-${process.pid}`);
  const profile = join(scratch, 'profile');
  mkdirSync(profile, { recursive: true });
  try {
    const env = { ...process.env, TMP: scratch, TEMP: scratch };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawnSync(require('electron'), [`--user-data-dir=${profile}`, '--disable-background-networking',
      '--disable-component-update', __filename, `--fixture=${profile}`],
    { env, windowsHide: true, stdio: 'inherit', timeout: 25_000 });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally { rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
} else {
  const { app, BrowserWindow } = require('electron');
  assert.ok(fixture);
  app.setPath('userData', fixture);
  app.setPath('sessionData', fixture);
  app.whenReady().then(() => verify(BrowserWindow)).then(() => app.exit(0), error => {
    console.error(error);
    app.exit(1);
  });
}

async function verify(BrowserWindow) {
  const { openScopePreview } = require('../dist/pin-scope-preview');
  const { WindowsPinShortcut } = require('../dist/windows-pin-shortcut');
  let reveals = 0, cancels = 0;
  const preview = openScopePreview(() => { cancels++; }, window => {
    assert.equal(window.isVisible(), false);
    reveals++;
  });
  const [window] = BrowserWindow.getAllWindows();
  const logs = [];
  window.webContents.on('console-message', ({ level, message }) => {
    if (level === 'error' || level === 'warning') logs.push(message);
  });
  const fakeLabel = '<img src=x onerror="alert(1)"> & ' + '很长的合成项目标签'.repeat(8);
  const labels = ['全部', '今日关注', '未归类', fakeLabel, ...Array.from({ length: 28 }, (_, i) => `合成项目 ${i}`)];
  const rows = labels.map((label, i) => ({ label, opened: i, total: 1000 + i }));
  const update = (index, nextRows = rows) => {
    const painted = new Promise(resolve => preview.update(nextRows, index, resolve));
    return Promise.race([painted, delay(8_000).then(() => { throw new Error('Scope preview did not acknowledge'); })]);
  };
  try {
    assert.equal(window.isFocusable(), false);
    assert.equal(window.isAlwaysOnTop(), true);
    const prefs = window.webContents.getLastWebPreferences();
    assert.equal(prefs.sandbox, true);
    assert.equal(prefs.contextIsolation, true);
    assert.equal(prefs.nodeIntegration, false);
    preview.update(rows, 0, () => assert.fail('superseded preview must not acknowledge'));
    await update(labels.length - 1);
    const dom = () => window.webContents.executeJavaScript(`(() => {
      const list = document.getElementById('scopes');
      const row = list.querySelector('[aria-selected=true]');
      const listRect = list.getBoundingClientRect(), rowRect = row.getBoundingClientRect();
      return {
        labels: [...list.querySelectorAll('.scope-label')].map(child => child.textContent),
        counts: [...list.querySelectorAll('.scope-count')].map(child => child.textContent),
        countEdges: [...list.querySelectorAll('.scope-count')].map(child => child.getBoundingClientRect().right),
        selected: row.querySelector('.scope-label').textContent,
        accessible: row.getAttribute('aria-label'),
        clipped: row.firstChild.scrollWidth > row.firstChild.clientWidth,
        countVisible: row.lastChild.getBoundingClientRect().right <= rowRect.right,
        hint: document.body.textContent.includes('松开全部按键后应用'),
        visible: rowRect.top >= listRect.top && rowRect.bottom <= listRect.bottom,
        background: getComputedStyle(row).backgroundColor, images: document.images.length,
        node: typeof require, csp: document.querySelector('meta[http-equiv]').content,
      };
    })()`);
    const first = await dom();
    assert.deepEqual(first.labels, labels);
    assert.deepEqual(first.counts, rows.map(({ opened, total }) => `(${opened} / ${total})`));
    assert.equal(new Set(first.countEdges).size, 1, 'count columns are right-aligned');
    assert.equal(first.hint, false);
    assert.equal(first.selected, labels.at(-1));
    assert.equal(first.visible, true);
    assert.equal(first.background, 'rgb(34, 34, 34)');
    assert.equal(first.images, 0);
    assert.equal(first.node, 'undefined');
    assert.match(first.csp, /default-src 'none'/);
    await update(1);
    const second = await dom();
    assert.equal(second.selected, '今日关注');
    assert.equal(second.visible, true);
    const changed = rows.map((row, i) => i === 3 ? { ...row, opened: 123 } : row);
    await update(3, changed);
    const third = await dom();
    assert.equal(third.selected, fakeLabel);
    assert.equal(third.accessible, `${fakeLabel}，已打开贴图 123，任务总数 1003`);
    assert.equal(third.counts[3], '(123 / 1003)');
    assert.equal(third.clipped, true);
    assert.equal(third.visible, true);
    assert.equal(third.countVisible, true);
    preview.update([{ label: 'Malformed', opened: -1, total: 0 }], 0,
      () => assert.fail('invalid payload must not acknowledge'));
    await delay(120);
    assert.equal((await dom()).selected, fakeLabel);
    assert.deepEqual(logs, []);
    assert.equal(reveals, 1);
    assert.equal(window.isVisible(), false);
    assert.equal(window.isFocused(), false);
    if (process.platform === 'win32') {
      // Resolve the production FFI functions against a hidden HWND, but do not
      // register a global shortcut or read any physical key state.
      const native = await WindowsPinShortcut.create(window);
      assert.equal(native.scopeKeysDown('J'), null);
      const inputDesktop = native.api.isInputDesktop();
      assert.equal(typeof inputDesktop, 'boolean');
      console.log(`AC-32 accessible input desktop: ${inputDesktop}`);
    }
    console.log(`AC-32 hidden scope renderer and native FFI loaded in Electron ${process.versions.electron}`);
  } finally { preview.close(); }
  assert.equal(window.isDestroyed(), true);
  assert.equal(cancels, 0);
}
