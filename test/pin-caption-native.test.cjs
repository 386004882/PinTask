'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');

if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const { test } = require('node:test');
  test('AC-32 native Windows HWND contains its whole caption and excludes blank image wings', {
    skip: process.platform !== 'win32' || process.env.PINTASK_TEST_NATIVE_CAPTION !== '1',
  }, () => {
    const profile = mkdtempSync(join(__dirname, '.caption-profile-'));
    try {
      const { error, status, stdout, stderr } = spawnSync(require('electron'), [__filename, profile],
        { encoding: 'utf8', timeout: 30_000 });
      assert.ifError(error);
      assert.equal(status, 0, `${stdout}\n${stderr}`);
      assert.match(stdout, /Native caption test passed/);
    } finally { rmSync(profile, { force: true, recursive: true }); }
  });
} else {
  const { app, BrowserWindow, ipcMain, nativeImage, screen } = require('electron');
  const { PinWindows } = require('../dist/pins');
  const { pinCaption } = require('../dist/pin-caption');
  const { placePinDock } = require('../dist/pin-dock-geometry');
  app.setPath('userData', process.argv[2]);
  app.whenReady().then(async () => {
    const prefs = { pin: { toolbar: 'none', titleMaxLength: 64, borderWidth: 2, alwaysOnTop: true,
      thumbnailWidth: 32, thumbnailHeight: 32 },
    mouse: { drag: true, wheelZoom: true, wheelStepPercent: 10 } };
    const bitmap = (id, width, height) => ({ id, width, height,
      png: nativeImage.createFromBitmap(Buffer.alloc(width * height * 4, 255), { width, height }).toPNG() });
    const record = bitmap('synthetic', 32, 180);
    const second = bitmap('wide', 300, 180);
    const core = new PinWindows(() => {}, () => prefs, () => {}, () => {}, () => null, {
      list: () => [record.id, second.id], read: (_, id) => id === record.id ? record : second,
    });
    core.show = () => {}; // Never activate a real desktop window or access the normal profile.
    const title = `${'示例貼圖'.repeat(17)}👩‍👩‍👧‍👦e\u0301`;
    ipcMain.handle('pintask:read-pin-state', ({ sender }) => core.state(sender));
    ipcMain.handle('pintask:read-pin-image', ({ sender }, revision) => core.image(sender, revision));
    for (const channel of ['pintask:report-metrics', 'pintask:control-pin']) ipcMain.handle(channel, () => {});
    await core.open(record, title);
    const [window] = BrowserWindow.getAllWindows();
    const wc = window.webContents;
    const state = () => core.state(wc);
    const sample = async (label, contentWidth) => {
      let out;
      const current = () => {
        const { imageShell, effectInset } = state();
        return out.label === label && out.contentWidth === window.getContentBounds().width &&
          Math.abs(out.picture.width - contentWidth) < .1 &&
          (!contentWidth || Math.abs(out.picture.left - imageShell.left - effectInset) < .1);
      };
      for (let attempt = 0; attempt < 100; attempt++) {
        out = await wc.executeJavaScript(`(() => {
          const text = document.getElementById('pin-title-text'), input = document.getElementById('pin-title-input');
          const title = document.getElementById('pin-title'), picture = document.getElementById('pin-viewport');
          const style = getComputedStyle(text);
          const rect = node => { const { left, top, width, height, right } = node.getBoundingClientRect();
            return { left, top, width, height, right }; };
          return { label: text.textContent, name: text.getAttribute('aria-label'),
            stroke: style.webkitTextStrokeColor, ink: style.color, background: getComputedStyle(title).backgroundColor,
            inputStroke: getComputedStyle(input).webkitTextStrokeWidth, text: rect(text), title: rect(title),
            picture: rect(picture), contentWidth: innerWidth };
        })()`);
        if (current()) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.ok(current(), JSON.stringify({ out, native: window.getContentBounds(), state: state() }));
      assert.equal(out.name, title);
      assert.equal(out.ink, 'rgb(0, 0, 0)');
      assert.equal(out.stroke, 'rgb(255, 255, 255)');
      assert.equal(out.background, 'rgba(0, 0, 0, 0)');
      assert.equal(out.inputStroke, '0px');
      assert.ok(out.text.left > 0 && out.text.right < out.contentWidth, JSON.stringify(out));
      assert.ok(out.text.left >= out.title.left && out.text.right <= out.title.right, JSON.stringify(out));
      return out;
    };
    const hwnd = window.getNativeWindowHandle().readBigUInt64LE();
    const { load } = require('koffi');
    const system = (...path) => join(process.env.SystemRoot, 'System32', ...path);
    const user = load(system('user32.dll')), gdi = load(system('gdi32.dll'));
    const createRegion = gdi.func('uintptr_t __stdcall CreateRectRgn(int, int, int, int)');
    const deleteRegion = gdi.func('int __stdcall DeleteObject(uintptr_t)');
    const getRegion = user.func('int __stdcall GetWindowRgn(uintptr_t, uintptr_t)');
    const pointInRegion = gdi.func('int __stdcall PtInRegion(uintptr_t, int, int)');
    function checkRegion(out) {
      const rgn = createRegion(0, 0, 0, 0);
      try {
        assert.equal(getRegion(hwnd, rgn), 3, 'native Win32 region must be nonrectangular');
        const scale = screen.getDisplayMatching(window.getBounds()).scaleFactor;
        const inside = (x, y) => pointInRegion(rgn, Math.round(x * scale), Math.round(y * scale));
        const leftWing = out.picture.left > 18;
        const captionX = leftWing ? out.text.left + 5 : out.text.right - 5;
        assert.equal(inside(captionX, out.text.top + 6), 1);
        assert.equal(inside(captionX, out.picture.top + 8), 0);
        assert.equal(inside(out.picture.left + 14, out.picture.top + 8), 1);
      } finally { deleteRegion(rgn); }
    }

    const truncated = pinCaption(title, 64).text;
    const full = await sample(truncated, 32);
    checkRegion(full);
    const imageOrigin = window.getBounds().x + full.picture.left;
    core.toggleMode(core.entries.get(record.id), { x: .5, y: .5 });
    const thumb = await sample(truncated, 32);
    checkRegion(thumb);
    assert.equal(window.getBounds().x + thumb.picture.left, imageOrigin);
    const entry = core.entries.get(record.id);
    const display = screen.getDisplayMatching(window.getBounds());
    const previousBounds = core.expandedBounds(entry);
    entry.dock = placePinDock(display, [display], previousBounds, 'left', true, [], entry.captionWidth);
    assert.ok(entry.dock);
    // Apply the collapsed layout without blur/activation on this hidden fixture.
    entry.collapsed = true;
    core.applyDockBounds(entry, display.workArea);
    const strip = await sample(truncated, 0);
    assert.equal(strip.title.height, 22);
    assert.equal(strip.contentWidth, window.getBounds().width);
    core.layout(entry, previousBounds, display.workArea, true);
    assert.equal(entry.collapsed, false);
    const crop = state().crop;
    const previous = { ...prefs, pin: { ...prefs.pin } };
    prefs.pin.titleMaxLength = 1;
    core.preferencesChanged(previous);
    const single = await sample('示...', 32);
    assert.equal(window.getBounds().x + single.picture.left, imageOrigin);
    assert.deepEqual(state().crop, crop);
    core.toggleMode(core.entries.get(record.id));
    const restored = await sample('示...', 32);
    assert.equal(window.getBounds().x + restored.picture.left, imageOrigin);
    core.stepImage(core.entries.get(record.id), 1);
    await sample('示...', 300);
    console.log('Native caption test passed');
    app.exit(0);
  }).catch(error => { console.error(error); app.exit(1); });
}
