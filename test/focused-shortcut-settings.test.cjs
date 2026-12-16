'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { SettingsService, settingsDisk } = require('../dist/settings');
const scopeKey = 'CommandOrControl+Alt+Shift+G';
const imageKeys = { previousImageKey: 'ArrowLeft', nextImageKey: 'ArrowRight' };

function fixture(t, changes, blocked = []) {
  const dir = mkdtempSync(join('test', '.focused-shortcuts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'desktop.json');
  const keys = new Map(), native = new Map();
  const registrar = registry => ({
    register(key, callback) {
      if (blocked.includes(key)) return false;
      assert.ok(!keys.has(key) && !native.has(key));
      registry.set(key, callback);
      return true;
    },
    unregister: key => registry.delete(key),
  });
  const service = new SettingsService(settingsDisk(path, 'win32'), registrar(keys),
    { capture() {}, togglePins() {}, toggleMain() {}, reopenPin() {}, switchPinScope() {} }, 'win32', registrar(native));
  const settings = { shortcuts: {
    capture: 'CommandOrControl+Alt+Shift+P', togglePins: 'F10', toggleMain: 'F11',
    closePin: 'CommandOrControl+Alt+B', togglePinMode: 'CommandOrControl+Alt+Shift+R', reopenPin: 'CommandOrControl+Alt+Shift+U',
  }, pin: { toolbar: 'none', alwaysOnTop: true, closeKey: 'Escape', shadow: true,
    thumbnailWidth: 80, thumbnailHeight: 70, borderWidth: 3 },
  mouse: { drag: false, doubleClickClose: false, wheelZoom: true, wheelStepPercent: 6 }, density: 'comfortable' };
  changes(settings);
  const bytes = JSON.stringify({ version: 4, settings });
  writeFileSync(path, bytes);
  service.start();
  assert.equal(service.state.configWarning, null);
  assert.deepEqual(service.state.requested, { ...settings, autoOpenCapturedPin: true, pin: { ...settings.pin, titleMaxLength: 24 }, shortcuts: {
    ...settings.shortcuts, switchPinScope: scopeKey, previousPinImage: 'ArrowLeft', nextPinImage: 'ArrowRight',
  } });
  assert.equal(readFileSync(path, 'utf8'), bytes, 'loading old v4 must not rewrite it');
  return { path, service, legacySettings: settings, settings: service.state.requested, keys, native };
}

test('old v4 preserves a global-over-local collision and a usable second close key', t => {
  const blocked = [];
  const { service, settings, legacySettings, path } = fixture(t, s => { s.pin.closeKey = 'F10'; }, blocked);
  const alias = settings.shortcuts.closePin;
  assert.deepEqual(service.focusedShortcuts.closeKeys, [alias]);
  assert.deepEqual(service.state.shadowed, [{ accelerator: 'F10', action: 'closePin', winner: 'togglePins' }]);
  assert.equal(service.apply({ ...settings, density: 'balanced' }).kind, 'applied');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).settings, { ...legacySettings, density: 'balanced' });

  assert.equal(service.setShortcutRecording(true), true);
  blocked.push('F10');
  assert.equal(service.setShortcutRecording(false), true);
  assert.deepEqual(service.focusedShortcuts.closeKeys, ['F10', alias]);
  assert.deepEqual(service.state.unavailable, ['togglePins']);
  blocked.length = 0;
  assert.equal(service.apply(service.state.requested).kind, 'applied');
  assert.deepEqual(service.focusedShortcuts.closeKeys, [alias]);

  const next = { ...service.state.requested, shortcuts: { ...settings.shortcuts, togglePins: 'Q' },
    pin: { ...settings.pin, closeKey: 'Q' } };
  assert.deepEqual(service.apply(next).conflict, { accelerator: 'Q', action: 'closePin', winner: 'togglePins' });
});

test('old v4 retains mode priority over a matching primary close key, with the alias still usable', t => {
  const { service, settings, keys, native } = fixture(t, s => { s.pin.closeKey = s.shortcuts.togglePinMode; });
  const mode = settings.pin.closeKey, alias = settings.shortcuts.closePin;
  assert.deepEqual(service.focusedShortcuts, { closeKeys: [alias], modeKey: mode, ...imageKeys });
  assert.deepEqual(service.state.shadowed, [{ accelerator: mode, action: 'closePin', winner: 'togglePinMode' }]);
  for (const key of [mode, alias]) assert.ok(!keys.has(key) && !native.has(key));
  assert.equal(service.apply({ ...settings, density: 'compact' }).kind, 'applied');
  const settingsWithConflict = { ...settings, shortcuts: { ...settings.shortcuts, togglePinMode: alias } };
  assert.deepEqual(service.apply(settingsWithConflict).conflict, { accelerator: alias, action: 'closePin', winner: 'togglePinMode' });
  const result = service.apply({ ...settings, shortcuts: { ...settings.shortcuts, togglePinMode: 'Shift+1' } });
  assert.equal(result.kind, 'applied');
  assert.deepEqual(service.focusedShortcuts, { closeKeys: [mode, alias], modeKey: 'Shift+1', ...imageKeys });
});

test('old v4 reserved shortcuts load intact but never intercept F2 or use Windows global F12', t => {
  const { service, settings, keys, native } = fixture(t, s => {
    s.shortcuts.capture = 'F2';
    s.shortcuts.reopenPin = 'CommandOrControl+Shift+F12';
    s.pin.closeKey = s.shortcuts.closePin;
  });
  assert.deepEqual([...keys.keys()], ['F10', 'F11']);
  assert.deepEqual([...native.keys()], [scopeKey]);
  assert.deepEqual(service.focusedShortcuts.closeKeys, [settings.pin.closeKey], 'identical close keys are deduplicated');
  assert.deepEqual(service.state.unavailable, ['capture', 'reopenPin']);
  assert.equal(service.apply({ ...settings, density: 'compact' }).kind, 'applied');
  assert.deepEqual(service.state.requested.shortcuts, settings.shortcuts);
});
