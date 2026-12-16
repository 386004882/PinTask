'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { SettingsService, settingsDisk } = require('../dist/settings');
const presentationDefaults = { shadow: false, thumbnailWidth: 64, thumbnailHeight: 64, borderWidth: 2, titleMaxLength: 24 };

const capture = 'CommandOrControl+Alt+Shift+P';
const togglePins = 'CommandOrControl+Alt+Shift+O';
const toggleMain = 'CommandOrControl+Alt+Shift+M';
const togglePinMode = 'CommandOrControl+Alt+Shift+R';
const reopenPin = 'CommandOrControl+Alt+Shift+U';
const replacement = 'CommandOrControl+Alt+K';
const switchPinScope = 'CommandOrControl+Alt+Shift+G';
const pinShortcutDefaults = { switchPinScope, previousPinImage: 'ArrowLeft', nextPinImage: 'ArrowRight' };
const imageKeys = { previousImageKey: 'ArrowLeft', nextImageKey: 'ArrowRight' };

function legacyPin({ shadow, thumbnailWidth, thumbnailHeight, borderWidth, titleMaxLength, ...pin }) { return pin; }
function originalFields({ autoOpenCapturedPin, shortcuts: { switchPinScope, previousPinImage, nextPinImage, ...shortcuts },
  pin: { titleMaxLength, ...pin }, ...settings }) {
  return { ...settings, shortcuts, pin };
}
function persistedFields(settings) {
  return { ...originalFields(settings), ...(settings.autoOpenCapturedPin ? {} : { autoOpenCapturedPin: false }) };
}

function harness(t, blocked = [], allowNative = true, { platform = 'win32', suppressDispatch, refuseRelease = [], scopeHandler = true, scopeLifecycle } = {}) {
  const root = mkdtempSync(join('test', '.pintask-settings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'desktop.json');
  function start() {
    const registered = new Map(), safe = new Map(), calls = [];
    const registrar = registry => ({
      register(key, callback) {
        if (registered.has(key) || safe.has(key) || blocked.includes(key)) return false;
        registry.set(key, callback);
        return true;
      },
      unregister(key) { return !refuseRelease.includes(key) && registry.delete(key); },
    });
    const service = new SettingsService(settingsDisk(path, platform), registrar(registered), {
      capture: () => calls.push('capture'),
      togglePins: () => calls.push('togglePins'),
      toggleMain: () => calls.push('toggleMain'),
      reopenPin: () => calls.push('reopenPin'),
      ...(scopeHandler && { switchPinScope: accelerator => {
        calls.push('switchPinScope');
        scopeLifecycle?.push(accelerator);
      }, cancelPinScope: () => scopeLifecycle?.push('cancel') }),
    }, platform, allowNative ? registrar(safe) : undefined, suppressDispatch);
    service.start();
    const shortcuts = patch => ({ ...service.state.requested, shortcuts: { ...service.state.requested.shortcuts, ...patch } });
    return { service, registered, safe, calls, shortcuts };
  }
  return { path, ...start(), start };
}

test('PT-027 global singles and local chords normalize without changing the v4 format', t => {
  const { service, registered, safe, shortcuts, start, path } = harness(t);
  const draft = { ...shortcuts({ capture: ' f1 ', closePin: 'f24', togglePins: ' 7 ', reopenPin: 'u' }),
    pin: { ...service.pinPreferences.pin, closeKey: ' shift + ctrl + alt + backspace ' } };
  assert.equal(service.apply(draft).kind, 'applied');
  const effective = service.state;
  assert.ok(registered.has('F1'));
  assert.ok(registered.has('7'));
  assert.deepEqual([...safe.keys()], [switchPinScope, 'U']);
  assert.deepEqual(effective.focusedShortcuts, { closeKeys: ['CommandOrControl+Alt+Shift+Backspace', 'F24'], modeKey: togglePinMode, ...imageKeys });
  assert.equal(effective.requested.pin.closeKey, 'CommandOrControl+Alt+Shift+Backspace');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { version: 4, settings: originalFields(effective.requested) });
  assert.deepEqual(start().service.state, effective);
  for (const bad of ['F2', 'F12', 'Ctrl+Shift+F12', 'Alt+F1', 'Ctrl+F1', 'Alt+Shift+F1', 'F25']) {
    assert.equal(service.apply(shortcuts({ capture: bad })).kind, 'invalid-settings', bad);
    assert.deepEqual(service.state, effective);
  }
  const collision = service.apply(shortcuts({ capture: 'F24' }));
  assert.equal(collision.kind, 'shortcut-conflict');
  assert.deepEqual(collision.conflict, { accelerator: 'F24', action: 'closePin', winner: 'capture' });
  assert.deepEqual(service.state, effective);
  for (const bad of ['Alt', 'F2', 'Ctrl+Ctrl+F1', 'Meta+P', 'Shift+Enter']) {
    assert.equal(service.apply({ ...effective.requested,
      pin: { ...effective.requested.pin, closeKey: bad } }).kind, 'invalid-settings', bad);
  }
  for (const valid of ['A', '5', 'Escape', 'Backspace', 'Delete', 'F12', 'Shift+F2', 'Alt+Delete', 'Ctrl+Z']) {
    assert.equal(service.apply({ ...effective.requested,
      pin: { ...effective.requested.pin, closeKey: valid } }).kind, 'applied', valid);
  }
  const mac = harness(t, [], false, { platform: 'darwin' });
  assert.equal(mac.service.apply({ ...mac.shortcuts({ capture: 'F12' }),
    pin: { ...mac.service.pinPreferences.pin, closeKey: 'Cmd+Escape' } }).kind, 'applied');
  assert.equal(mac.service.state.requested.pin.closeKey, 'CommandOrControl+Escape');
});

test('PT-027 restores both backends, preserves old conflicts and reports keys taken during recording', t => {
  const occupied = [toggleMain];
  const { service, registered, safe, calls, path, shortcuts } = harness(t, occupied);
  assert.equal(service.apply(shortcuts({ closePin: 'F1' })).kind, 'applied');
  const before = service.state, config = readFileSync(path);
  const oldCapture = registered.get(capture), oldReopen = safe.get(reopenPin);
  assert.equal(service.setShortcutRecording(true), true);
  assert.equal(registered.size, 0);
  assert.equal(safe.size, 0);
  assert.equal(service.focusedShortcuts, null);
  assert.deepEqual(service.state, before);
  oldCapture(); oldReopen();
  assert.deepEqual(calls, []);
  assert.equal(service.apply(shortcuts({ capture: replacement })).kind, 'invalid-settings');
  assert.equal(service.reset().kind, 'invalid-settings');

  occupied.splice(0, 1, capture);
  assert.equal(service.setShortcutRecording(false), true);
  assert.equal(service.isShortcutRecording, false);
  assert.deepEqual(service.state.unavailable, ['capture', 'toggleMain']);
  assert.deepEqual(service.state.requested, before.requested);
  assert.deepEqual(service.state.focusedShortcuts.closeKeys, ['Escape', 'F1']);
  assert.deepEqual(readFileSync(path), config);
  assert.equal(registered.has(toggleMain), false, 'do not change pre-existing conflict status on cancel');
  oldReopen();
  safe.get(reopenPin)();
  assert.deepEqual(calls, ['reopenPin']);
  assert.ok(service.focusedShortcuts.closeKeys.includes('F1'));
});

test('PT-027 unsuccessful release refuses recording and restores the released subset', t => {
  const { service, registered, safe, calls } = harness(t, [], true, { refuseRelease: [reopenPin] });
  const before = service.state;
  const native = safe.get(reopenPin);
  assert.equal(service.setShortcutRecording(true), false);
  assert.equal(service.isShortcutRecording, false);
  assert.deepEqual(service.state, before);
  assert.equal(safe.get(reopenPin), native);
  registered.get(capture)();
  assert.deepEqual(calls, ['capture']);
});

test('PT-027 a failed global unregister remains visible as a blocker for the new focused key', t => {
  const refuseRelease = [reopenPin];
  const { service, safe, calls } = harness(t, [], true, { refuseRelease });
  const requested = service.state.requested;
  const result = service.apply({ ...requested,
    shortcuts: { ...requested.shortcuts, reopenPin: null, togglePinMode: reopenPin } });
  assert.equal(result.kind, 'applied');
  assert.equal(result.state.active.reopenPin, null);
  assert.equal(result.state.active.togglePinMode, null);
  assert.deepEqual(result.state.shadowed, [{ accelerator: reopenPin, action: 'togglePinMode', winner: 'reopenPin' }]);
  safe.get(reopenPin)();
  assert.deepEqual(calls, [], 'an unassigned callback cannot dispatch');
  refuseRelease.length = 0;
  assert.equal(service.setShortcutRecording(true), true);
  assert.equal(service.setShortcutRecording(false), true);
  assert.equal(service.state.active.togglePinMode, reopenPin);
  assert.equal(safe.has(reopenPin), false);
});

test('settings swap live bindings without releasing them and reload a successful change', t => {
  const { service, registered, calls, start, shortcuts } = harness(t);
  const captureDispatch = registered.get(capture);
  assert.equal(service.apply(shortcuts({ capture: 'shift+alt+ctrl+o', togglePins: capture, toggleMain: null })).kind, 'applied');
  assert.equal(registered.get(capture), captureDispatch);
  captureDispatch();
  registered.get(togglePins)();
  assert.deepEqual(calls, ['togglePins', 'capture']);
  assert.equal(registered.has(toggleMain), false);
  assert.deepEqual(start().service.state, service.state);
});

test('unsafe shortcuts, duplicate physical keys, and missing or unrelated fields do not change bindings', t => {
  const { service, registered, safe, shortcuts } = harness(t);
  const previous = service.state;
  const { togglePinMode: _mode, ...prior } = previous.requested.shortcuts;
  const { reopenPin: _reopen, ...withoutReopen } = previous.requested.shortcuts;
  for (const draft of [
    shortcuts({ capture: 'Escape' }),
    shortcuts({ capture: 'Alt+Shift+Ctrl+O' }),
    shortcuts({ capture: 'Ctrl+P' }),
    shortcuts({ togglePinMode: 'Ctrl+Alt+Enter' }),
    shortcuts({ togglePinMode: 'F2' }),
    shortcuts({ togglePinMode: { accelerator: replacement } }),
    shortcuts({ reopenPin: 'Ctrl+U' }),
    shortcuts({ extraAction: null }),
    { ...previous.requested, shortcuts: prior },
    { ...previous.requested, shortcuts: withoutReopen },
    { ...shortcuts({}), dataDirectory: 'invalid' },
  ]) {
    assert.equal(service.apply(draft).kind, 'invalid-settings');
    assert.deepEqual(service.state, previous);
    assert.equal(registered.size, 3);
    assert.deepEqual([...safe.keys()], [reopenPin, switchPinScope]);
  }
});

test('F2 is reserved for renaming and a legacy F2 close key is disabled without rewriting settings', t => {
  const { service, start, path } = harness(t);
  const before = service.state.requested;
  assert.equal(service.apply({ ...before, pin: { ...before.pin, closeKey: 'F2' } }).kind, 'invalid-settings');
  assert.deepEqual(service.state.requested, before);
  const { reopenPin: _reopen, ...shortcuts } = originalFields(before).shortcuts;
  const old = { ...originalFields(before), shortcuts, pin: { ...legacyPin(before.pin), closeKey: 'F2' } };
  const bytes = JSON.stringify({ version: 3, settings: old });
  writeFileSync(path, bytes, 'utf8');
  const restored = start().service.state;
  assert.equal(restored.configWarning, null);
  assert.deepEqual(restored.requested, { ...before, shortcuts: { ...shortcuts, reopenPin: null, ...pinShortcutDefaults },
    pin: { ...before.pin, closeKey: null } });
  assert.equal(readFileSync(path, 'utf8'), bytes);
});

test('partial shortcut registration failures roll back every new key, leaving old routes usable', t => {
  const { service, registered, calls, shortcuts } = harness(t, ['CommandOrControl+Alt+J']);
  const result = service.apply(shortcuts({ capture: replacement, togglePins: 'Ctrl+Alt+J' }));
  assert.equal(result.kind, 'shortcut-unavailable');
  assert.equal(result.action, 'togglePins');
  assert.equal(registered.has(replacement), false);
  registered.get(capture)();
  assert.deepEqual(calls, ['capture']);
});

test('persistence failures leave effective bindings intact', t => {
  const { service, registered, path, safe, shortcuts } = harness(t);
  mkdirSync(path); // Cannot atomically replace an existing directory with a file.
  const before = service.state;
  assert.equal(service.apply({ ...shortcuts({ capture: replacement, closePin: 'Ctrl+Alt+B', togglePinMode: 'Ctrl+Alt+R' }),
    autoOpenCapturedPin: false,
    pin: { ...before.requested.pin, toolbar: 'compact' } }).kind, 'write-failed');
  assert.deepEqual(service.state, before);
  assert.equal(registered.has(replacement), false);
  assert.deepEqual([...safe.keys()], [reopenPin, switchPinScope]);
});

test('startup reports partial registration and falls back to the last saved valid config without changing disk', t => {
  const { service, path, start, shortcuts } = harness(t, [toggleMain]);
  assert.deepEqual(service.state.unavailable, ['toggleMain']);
  assert.equal(service.state.active.toggleMain, null);
  assert.equal(service.apply(shortcuts({ toggleMain: null })).kind, 'applied');
  assert.equal(service.apply(shortcuts({ capture: replacement })).kind, 'applied');
  writeFileSync(path, 'corrupted', 'utf8');
  const recovered = start().service.state;
  assert.equal(recovered.configWarning, 'recovered-previous');
  assert.equal(recovered.active.capture, capture);
  assert.equal(readFileSync(path, 'utf8'), 'corrupted');
});

test('PT-012 version 1 loads without rewrite; applying preferences preserves shortcuts in version 4', t => {
  const { path, start } = harness(t);
  const legacy = JSON.stringify({ version: 1, settings: {
    shortcuts: { capture: replacement, togglePins: null, toggleMain },
  } });
  writeFileSync(path, legacy);
  const { service } = start();
  const initial = service.state;
  assert.equal(initial.configWarning, null);
  assert.equal(readFileSync(path, 'utf8'), legacy);
  assert.deepEqual(initial.requested.shortcuts, {
    capture: replacement, togglePins: null, toggleMain, closePin: null, togglePinMode: null, reopenPin: null, ...pinShortcutDefaults,
  });
  assert.deepEqual(service.pinPreferences, {
    pin: { toolbar: 'none', alwaysOnTop: true, closeKey: 'Escape', ...presentationDefaults },
    mouse: { drag: true, doubleClickClose: true, wheelZoom: true, wheelStepPercent: 5 },
  });
  assert.equal(service.apply({ ...initial.requested,
    pin: { ...initial.requested.pin, toolbar: 'compact', alwaysOnTop: false, closeKey: 'F10' },
    mouse: { drag: false, doubleClickClose: false, wheelZoom: false, wheelStepPercent: 50 },
  }).kind, 'applied');
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).version, 4);
  assert.deepEqual(start().service.state, service.state);
  assert.deepEqual(start().service.state.requested.shortcuts, initial.requested.shortcuts);
});

test('PT-015 version 2 retains pin preferences, then persists and recovers the versioned workbench density', t => {
  const { path, start } = harness(t);
  const prior = {
    shortcuts: { capture: replacement, togglePins: null, toggleMain, closePin: 'Ctrl+Alt+B' },
    pin: { toolbar: 'compact', alwaysOnTop: false, closeKey: 'F10' },
    mouse: { drag: false, doubleClickClose: false, wheelZoom: false, wheelStepPercent: 50 },
  };
  const v2 = JSON.stringify({ version: 2, settings: prior });
  writeFileSync(path, v2);
  const { service } = start();
  const { requested } = service.state;
  assert.equal(requested.density, 'compact');
  assert.equal(requested.shortcuts.togglePinMode, null);
  assert.equal(requested.shortcuts.reopenPin, null);
  assert.deepEqual(service.pinPreferences, { pin: { ...prior.pin, ...presentationDefaults }, mouse: prior.mouse });
  assert.equal(readFileSync(path, 'utf8'), v2);
  assert.equal(service.apply({ ...requested, density: 'huge' }).kind, 'invalid-settings');
  assert.equal(service.apply({ ...requested, density: 'comfortable' }).kind, 'applied');
  assert.equal(start().service.state.requested.density, 'comfortable');
  assert.equal(service.reset().state.requested.density, 'compact');
  writeFileSync(path, 'broken');
  const recovered = start().service.state;
  assert.equal(recovered.configWarning, 'recovered-previous');
  assert.equal(recovered.requested.density, 'comfortable');
});

test('prior v3 fixtures preserve an existing R binding without claiming it or rewriting settings', t => {
  const { path, start, service } = harness(t);
  const { togglePinMode: _mode, reopenPin: _reopen, ...shortcuts } = originalFields(service.state.requested).shortcuts;
  const prior = { ...originalFields(service.state.requested), shortcuts: { ...shortcuts, capture: togglePinMode },
    pin: legacyPin(service.state.requested.pin) };
  const serialized = JSON.stringify({ version: 3, settings: prior });
  writeFileSync(path, serialized);
  const { service: loaded } = start();
  assert.equal(loaded.state.configWarning, null);
  assert.equal(loaded.state.active.capture, togglePinMode);
  assert.equal(loaded.state.requested.shortcuts.togglePinMode, null);
  assert.deepEqual(loaded.pinPreferences.pin, { ...prior.pin, ...presentationDefaults });
  assert.equal(readFileSync(path, 'utf8'), serialized);
  for (const patch of [
    { unknownAction: null }, { togglePinMode: false }, { togglePinMode: 'Ctrl+Alt+Shift+R' },
  ]) {
    const malformed = JSON.stringify({ version: 3, settings: { ...prior, shortcuts: { ...prior.shortcuts, ...patch } } });
    writeFileSync(path, malformed);
    assert.equal(start().service.state.configWarning, 'using-defaults');
    assert.equal(readFileSync(path, 'utf8'), malformed);
  }
});

test('PT-026 v4 persists viewport limits, shadow and border width; reset restores defaults', t => {
  const { service, start, path } = harness(t);
  const before = service.state.requested;
  assert.deepEqual(before.pin, { toolbar: 'none', alwaysOnTop: true, closeKey: 'Escape', ...presentationDefaults });
  const pin = { ...before.pin, shadow: true, thumbnailWidth: 32, thumbnailHeight: 1000, borderWidth: 6 };
  const mouse = { ...before.mouse, wheelStepPercent: 10 };
  const result = service.apply({ ...before, pin, mouse });
  assert.equal(result.kind, 'applied');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { version: 4, settings: originalFields({ ...before, pin, mouse }) });
  const restarted = start().service;
  assert.deepEqual(restarted.pinPreferences.pin, pin);
  assert.deepEqual(restarted.pinPreferences.mouse, mouse);
  assert.equal(restarted.reset().kind, 'applied');
  assert.deepEqual(start().service.state.requested, before);
});

test('AC-32 old v4 bytes are unmodified; Apply persists integer pin title limits, reset omits the default', t => {
  const { service, start, path } = harness(t);
  const bytes = JSON.stringify({ version: 4, settings: originalFields(service.state.requested) });
  writeFileSync(path, bytes);
  const loaded = start().service;
  assert.equal(loaded.state.configWarning, null);
  assert.equal(loaded.pinPreferences.pin.titleMaxLength, 24);
  assert.equal(readFileSync(path, 'utf8'), bytes);
  for (const titleMaxLength of [0, 65, 1.5, '24', NaN, null]) {
    const before = loaded.state.requested;
    assert.equal(loaded.apply({ ...before, pin: { ...before.pin, titleMaxLength } }).kind, 'invalid-settings');
    assert.equal(readFileSync(path, 'utf8'), bytes);
  }
  for (const titleMaxLength of [1, 64]) {
    const before = loaded.state.requested;
    assert.equal(loaded.apply({ ...before, pin: { ...before.pin, titleMaxLength } }).kind, 'applied');
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(saved.version, 4);
    assert.equal(saved.settings.pin.titleMaxLength, titleMaxLength);
    assert.equal(start().service.pinPreferences.pin.titleMaxLength, titleMaxLength);
  }
  assert.equal(loaded.reset().kind, 'applied');
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(path, 'utf8')).settings.pin, 'titleMaxLength'), false);
  assert.equal(start().service.pinPreferences.pin.titleMaxLength, 24);
});

test('PT-026 original v4 settings and recovery retain preferences, with no rewrite before Apply', t => {
  const { path, start, service } = harness(t);
  const { requested } = service.state;
  const { borderWidth: _borderWidth, ...pin } = originalFields(requested).pin;
  const { reopenPin: _reopen, ...shortcuts } = originalFields(requested).shortcuts;
  const prior = { ...originalFields(requested), shortcuts, density: 'comfortable', mouse: { ...requested.mouse, wheelStepPercent: 10 },
    pin: { ...pin, shadow: true, thumbnailWidth: 280, thumbnailHeight: 200 } };
  const bytes = JSON.stringify({ version: 4, settings: prior });
  writeFileSync(path, bytes);
  const loaded = start().service;
  assert.equal(loaded.state.configWarning, null);
  assert.deepEqual(loaded.state.requested, { ...prior, autoOpenCapturedPin: true, shortcuts: { ...shortcuts, reopenPin, ...pinShortcutDefaults },
    pin: { ...prior.pin, borderWidth: 2, titleMaxLength: 24 } });
  assert.equal(readFileSync(path, 'utf8'), bytes);
  assert.equal(loaded.apply(prior).kind, 'invalid-settings');
  assert.equal(readFileSync(path, 'utf8'), bytes);
  writeFileSync(`${path}.previous`, bytes);
  writeFileSync(path, 'broken');
  const recovered = start().service;
  assert.equal(recovered.state.configWarning, 'recovered-previous');
  assert.deepEqual(recovered.state.requested, loaded.state.requested);
  assert.equal(readFileSync(path, 'utf8'), 'broken');
  assert.equal(readFileSync(`${path}.previous`, 'utf8'), bytes);
});

test('AC-27 old v4 defaults to auto-open without rewriting and present values must be boolean', t => {
  const { service, start, path } = harness(t);
  const before = service.state.requested;
  assert.equal(service.autoOpenCapturedPin, true);
  const original = originalFields(before);
  for (const settings of [original, { ...original, autoOpenCapturedPin: true }]) {
    const bytes = JSON.stringify({ version: 4, settings });
    writeFileSync(path, bytes);
    const loaded = start().service;
    assert.equal(loaded.state.configWarning, null);
    assert.deepEqual(loaded.state.requested, before);
    assert.equal(readFileSync(path, 'utf8'), bytes);
  }
  for (const value of ['false', 0, null, {}, []]) {
    const settings = { ...original, autoOpenCapturedPin: value };
    const malformed = JSON.stringify({ version: 4, settings });
    writeFileSync(path, malformed);
    assert.equal(start().service.state.configWarning, 'using-defaults');
    assert.equal(service.apply(settings).kind, 'invalid-settings');
    assert.equal(readFileSync(path, 'utf8'), malformed);
  }
  assert.equal(service.apply({ ...before, autoOpenCapturedPin: undefined }).kind, 'invalid-settings');
  assert.equal(service.apply(original).kind, 'invalid-settings');
});

test('AC-27 v4 persists opt-out through other saves and resets to a default omitted from disk', t => {
  const { service, start, path, shortcuts } = harness(t);
  assert.equal(service.apply({ ...service.state.requested, autoOpenCapturedPin: false }).kind, 'applied');
  assert.equal(service.autoOpenCapturedPin, false);
  assert.equal(service.apply({ ...service.state.requested, density: 'comfortable' }).kind, 'applied');
  assert.equal(service.apply(shortcuts({ capture: replacement })).kind, 'applied');
  const disabled = service.state.requested;
  assert.equal(disabled.autoOpenCapturedPin, false);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { version: 4, settings: persistedFields(disabled) });
  const restarted = start().service;
  assert.deepEqual(restarted.state.requested, disabled);
  assert.equal(restarted.reset().kind, 'applied');
  assert.equal(restarted.autoOpenCapturedPin, true);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { version: 4, settings: originalFields(restarted.state.requested) });
  assert.deepEqual(JSON.parse(readFileSync(`${path}.previous`, 'utf8')), { version: 4, settings: persistedFields(disabled) });
  writeFileSync(path, 'broken');
  const recovered = start().service;
  assert.equal(recovered.state.configWarning, 'recovered-previous');
  assert.deepEqual(recovered.state.requested, disabled);
});

test('PT-026 Apply and v4 files reject missing, extra, or invalid presentation fields', t => {
  const { service, path, start } = harness(t);
  const before = service.state.requested;
  assert.equal(service.apply(before).kind, 'applied');
  const bytes = readFileSync(path, 'utf8');
  const { thumbnailHeight: _height, ...withoutHeight } = before.pin;
  const { thumbnailWidth: _width, ...withoutWidth } = before.pin;
  const { shadow: _shadow, ...withoutShadow } = before.pin;
  const { borderWidth: _border, ...withoutBorder } = before.pin;
  for (const pin of [withoutHeight, withoutWidth, withoutShadow, withoutBorder, { ...before.pin, shadow: 1 },
    { ...before.pin, thumbnailZoom: 1 },
    ...['thumbnailWidth', 'thumbnailHeight'].flatMap(field => [31, 1001, 200.5, '200', NaN, Infinity].map(value =>
      ({ ...before.pin, [field]: value }))),
    ...[0, 7, 2.5, '2', null, NaN, Infinity].map(borderWidth => ({ ...before.pin, borderWidth })),
  ]) {
    const invalid = { ...before, pin };
    assert.equal(service.apply(invalid).kind, 'invalid-settings');
    assert.deepEqual(service.state.requested, before);
    assert.equal(readFileSync(path, 'utf8'), bytes);
    const malformed = JSON.stringify({ version: 4, settings: invalid });
    writeFileSync(path, malformed);
    assert.equal(start().service.state.configWarning, 'using-defaults');
    assert.equal(readFileSync(path, 'utf8'), malformed);
    writeFileSync(path, bytes);
  }
});

test('a pre-existing registration conflict does not block unrelated settings but retry reports failure', t => {
  const blocked = [toggleMain];
  const { service, registered } = harness(t, blocked);
  const result = service.apply({ ...service.state.requested, density: 'balanced' });
  assert.equal(result.kind, 'applied');
  assert.deepEqual(result.state.unavailable, ['toggleMain']);
  assert.equal(service.apply(result.state.requested).kind, 'shortcut-unavailable');
  blocked.length = 0;
  assert.equal(service.apply(result.state.requested).kind, 'applied');
  assert.equal(registered.has(toggleMain), true);
});

test('pin settings validate strict types and local close does not use either registrar', t => {
  const { service, registered, safe, calls, shortcuts } = harness(t);
  const before = service.state;
  for (const draft of [
    shortcuts({ closePin: 'Tab' }),
    { ...before.requested, pin: { ...before.requested.pin, closeKey: 'Ctrl+Tab' } },
    { ...before.requested, pin: { ...before.requested.pin, toolbar: 'large' } },
    ...[0, 51, 10.1, '10', NaN].map(wheelStepPercent => ({
      ...before.requested, mouse: { ...before.requested.mouse, wheelStepPercent },
    })),
    { ...before.requested, mouse: { ...before.requested.mouse, doubleClickClose: 1 } },
  ]) {
    assert.equal(service.apply(draft).kind, 'invalid-settings');
    assert.deepEqual(service.state, before);
  }
  assert.equal(service.apply(shortcuts({ closePin: 'Ctrl+Alt+K' })).kind, 'applied');
  assert.equal(registered.has(replacement), false);
  assert.equal(safe.has(replacement), false);
  assert.deepEqual(calls, []);
  assert.equal(service.apply(shortcuts({ capture: replacement, closePin: capture })).kind, 'applied');
  assert.deepEqual(service.focusedShortcuts.closeKeys, ['Escape', capture]);
  assert.equal(registered.has(capture), false);
  assert.ok(registered.has(replacement));
  service.stop();
  assert.equal(safe.size, 0);
  assert.equal(registered.size, 0);
});

test('focused close and mode remain available without native registration', t => {
  const { service, registered, shortcuts } = harness(t, [], false);
  assert.deepEqual(service.state.unavailable, ['reopenPin', 'switchPinScope']);
  assert.equal(service.state.active.togglePinMode, togglePinMode);
  assert.equal(service.apply(shortcuts({ closePin: replacement, togglePinMode: 'Alt+Delete' })).kind, 'applied');
  assert.deepEqual(service.focusedShortcuts, { closeKeys: ['Escape', replacement], modeKey: 'Alt+Delete', ...imageKeys });
  assert.equal(registered.has(replacement), false);
});

test('pin mode keeps its Windows default, can be edited without registration, and can be reset', t => {
  const { service, registered, safe, shortcuts, start } = harness(t);
  assert.equal(service.state.requested.shortcuts.togglePinMode, togglePinMode);
  assert.equal(service.state.active.togglePinMode, togglePinMode);
  assert.equal(registered.has(togglePinMode), false);
  assert.deepEqual([...safe.keys()], [reopenPin, switchPinScope]);
  assert.equal(service.apply(shortcuts({ closePin: 'Ctrl+Alt+K' })).kind, 'applied');
  assert.equal(service.apply(shortcuts({ closePin: togglePinMode, togglePinMode: replacement })).kind, 'applied');
  assert.equal(safe.has(togglePinMode), false);
  assert.deepEqual(service.focusedShortcuts.closeKeys, ['Escape', togglePinMode]);
  assert.equal(start().service.state.active.togglePinMode, replacement);

  assert.equal(service.apply(shortcuts({ togglePinMode: null })).kind, 'applied');
  assert.equal(safe.has(replacement), false);
  assert.equal(start().service.state.requested.shortcuts.togglePinMode, null);
  const reset = service.reset();
  assert.equal(reset.kind, 'applied');
  assert.equal(reset.state.active.togglePinMode, togglePinMode);
  assert.equal(reset.state.active.closePin, 'Escape');
});

test('another app occupying a shortcut does not prevent configuring it as a focused key', t => {
  const blocked = [togglePinMode];
  const { start, service: first, shortcuts } = harness(t, blocked);
  assert.equal(first.apply(shortcuts({ closePin: replacement })).kind, 'applied');
  const { service, registered, safe, calls } = start();
  assert.equal(service.state.requested.shortcuts.togglePinMode, togglePinMode);
  assert.equal(service.state.active.togglePinMode, togglePinMode);
  assert.deepEqual(service.state.unavailable, []);
  assert.deepEqual([...registered.keys()], [capture, togglePins, toggleMain]);
  for (const dispatch of registered.values()) dispatch();
  safe.get(switchPinScope)();
  assert.deepEqual(calls, ['capture', 'togglePins', 'toggleMain', 'switchPinScope']);
  const changed = service.apply({ ...service.state.requested, density: 'balanced' });
  assert.equal(changed.kind, 'applied');
  assert.deepEqual(changed.state.unavailable, []);
  assert.equal(service.apply(changed.state.requested).kind, 'applied');
  assert.equal(service.state.requested.density, 'balanced');
  assert.deepEqual([...safe.keys()], [reopenPin, switchPinScope]);
});

test('reopen registration failure rolls back global additions and pending focused edits', t => {
  const blocked = 'CommandOrControl+Alt+J';
  const close = 'CommandOrControl+Alt+B';
  const { service, registered, safe, shortcuts, calls, path } = harness(t, [blocked]);
  assert.equal(service.apply(shortcuts({ closePin: close })).kind, 'applied');
  const before = service.state;
  const config = readFileSync(path, 'utf8');
  const result = service.apply(shortcuts({ capture: replacement, closePin: 'Ctrl+Alt+C', togglePinMode: 'D', reopenPin: blocked }));
  assert.equal(result.kind, 'shortcut-unavailable');
  assert.equal(result.action, 'reopenPin');
  assert.deepEqual(result.state, before);
  assert.deepEqual([...registered.keys()], [capture, togglePins, toggleMain]);
  assert.deepEqual([...safe.keys()], [reopenPin, switchPinScope]);
  assert.equal(readFileSync(path, 'utf8'), config);
  safe.get(reopenPin)();
  assert.deepEqual(calls, ['reopenPin']);
});

test('reopen never falls back to a repeating registrar when native registration is unavailable', t => {
  const { service, registered, shortcuts } = harness(t, [], false);
  assert.equal(service.state.requested.shortcuts.togglePinMode, togglePinMode);
  assert.deepEqual(service.state.unavailable, ['reopenPin', 'switchPinScope']);
  assert.equal(service.apply(shortcuts({ reopenPin: replacement })).action, 'reopenPin');
  assert.deepEqual([...registered.keys()], [capture, togglePins, toggleMain]);
});

test('pin mode remains unbound by default outside Windows but supports local configuration', t => {
  const { service, safe, registered, shortcuts } = harness(t, [], true, { platform: 'linux' });
  assert.equal(service.state.requested.shortcuts.togglePinMode, null);
  assert.deepEqual(service.state.unavailable, []);
  assert.equal(service.apply(shortcuts({ togglePinMode })).state.active.togglePinMode, togglePinMode);
  assert.equal(service.reset().state.requested.shortcuts.togglePinMode, null);
  assert.equal(safe.size, 0);
  assert.equal(registered.has(togglePinMode), false);
});

test('old v4 gives reopen the Windows default only if that profile has no equivalent binding', t => {
  const { service, path, start } = harness(t);
  const requested = originalFields(service.state.requested);
  const { reopenPin: _new, ...shortcuts } = requested.shortcuts;
  const old = { ...requested, shortcuts, pin: { ...requested.pin, borderWidth: 5 } };
  for (const action of [null, ...Object.keys(shortcuts)]) {
    const bytes = JSON.stringify({ version: 4, settings: { ...originalFields(old), shortcuts: {
      ...shortcuts, ...(action && { [action]: 'shift+alt+ctrl+u' }),
    } } });
    writeFileSync(path, bytes);
    const { service: loaded, registered, safe } = start();
    assert.equal(loaded.state.configWarning, null);
    assert.equal(loaded.state.requested.pin.borderWidth, 5);
    assert.equal(loaded.state.requested.shortcuts.reopenPin, action ? null : reopenPin);
    if (action === 'closePin') assert.deepEqual(loaded.state.focusedShortcuts.closeKeys, ['Escape', reopenPin]);
    else if (action) assert.equal(loaded.state.active[action], reopenPin);
    else {
      assert.equal(loaded.state.active.reopenPin, reopenPin);
      assert.equal(registered.has(reopenPin), false);
      assert.equal(safe.has(reopenPin), true);
    }
    assert.equal(readFileSync(path, 'utf8'), bytes);
  }
});

test('reopen registration is non-repeating, configurable, and preserves explicit unbinding', t => {
  const { service, path, start, registered, safe, calls, shortcuts } = harness(t, [replacement]);
  assert.equal(service.state.active.reopenPin, reopenPin);
  safe.get(reopenPin)();
  assert.deepEqual(calls, ['reopenPin']);
  const before = service.state;
  assert.equal(service.apply(shortcuts({ capture: 'Ctrl+Alt+L', reopenPin: replacement })).action, 'reopenPin');
  assert.equal(registered.has('CommandOrControl+Alt+L'), false);
  assert.deepEqual(service.state, before);
  const newKey = 'CommandOrControl+Alt+L';
  assert.equal(service.apply(shortcuts({ reopenPin: 'Ctrl+Alt+L' })).kind, 'applied');
  assert.equal(registered.has(newKey), false);
  assert.equal(safe.has(reopenPin), false);
  safe.get(newKey)();
  assert.deepEqual(calls, ['reopenPin', 'reopenPin']);
  assert.equal(service.apply(shortcuts({ reopenPin: null })).kind, 'applied');
  assert.equal(start().service.state.requested.shortcuts.reopenPin, null);
  assert.equal(start().safe.has(reopenPin), false);
  writeFileSync(path, 'broken');
  const recovered = start().service.state;
  assert.equal(recovered.configWarning, 'recovered-previous');
  assert.equal(recovered.active.reopenPin, newKey);
  assert.equal(service.reset().state.active.reopenPin, reopenPin);
});

test('reopen never uses the repeating registrar or claims a default outside Windows', t => {
  const { service, registered } = harness(t, [reopenPin]);
  assert.equal(service.state.requested.shortcuts.reopenPin, reopenPin);
  assert.equal(service.state.active.reopenPin, null);
  assert.deepEqual(service.state.unavailable, ['reopenPin']);
  assert.equal(service.apply({ ...service.state.requested, density: 'balanced' }).kind, 'applied');
  assert.equal(service.apply(service.state.requested).action, 'reopenPin');
  assert.equal(registered.has(reopenPin), false);

  const linux = harness(t, [], true, { platform: 'linux' });
  const requested = originalFields(linux.service.state.requested);
  const { reopenPin: _new, ...shortcuts } = requested.shortcuts;
  writeFileSync(linux.path, JSON.stringify({ version: 4, settings: { ...originalFields(requested), shortcuts } }));
  assert.equal(linux.start().service.state.requested.shortcuts.reopenPin, null);
  assert.equal(linux.service.apply(linux.shortcuts({ reopenPin })).action, 'reopenPin');
  assert.equal(linux.safe.size, 0);
});

test('AC-32 registers scope natively on Windows and persists only changed shortcut overrides in v4', t => {
  const { service, registered, safe, calls, path, start, shortcuts } = harness(t);
  assert.deepEqual(service.focusedShortcuts, { closeKeys: ['Escape'], modeKey: togglePinMode, ...imageKeys });
  assert.equal(service.state.active.switchPinScope, switchPinScope);
  const oldScope = safe.get(switchPinScope);
  oldScope();
  assert.deepEqual(calls, ['switchPinScope']);
  const key = 'CommandOrControl+Alt+L';
  const edited = service.apply(shortcuts({ switchPinScope: 'alt+ctrl+l', previousPinImage: 'alt+arrowup', nextPinImage: null }));
  assert.equal(edited.kind, 'applied');
  assert.equal(edited.state.focusedShortcuts.previousImageKey, 'Alt+ArrowUp');
  assert.equal(edited.state.focusedShortcuts.nextImageKey, null);
  for (const local of ['ArrowLeft', 'ArrowRight', 'Alt+ArrowUp']) {
    assert.ok(!registered.has(local) && !safe.has(local));
  }
  assert.ok(!registered.has(key) && !safe.has(switchPinScope));
  oldScope();
  safe.get(key)();
  assert.deepEqual(calls, ['switchPinScope', 'switchPinScope']);
  assert.equal(service.apply({ ...service.state.requested, density: 'comfortable' }).kind, 'applied');
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(stored.version, 4);
  assert.deepEqual(stored.settings.shortcuts, {
    ...originalFields(service.state.requested).shortcuts, switchPinScope: key, previousPinImage: 'Alt+ArrowUp', nextPinImage: null,
  });
  assert.deepEqual(start().service.state, service.state);
  assert.equal(service.apply(shortcuts({ switchPinScope: null })).kind, 'applied');
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).settings.shortcuts.switchPinScope, null);
  assert.equal(start().service.state.active.switchPinScope, null);
  assert.equal(service.reset().kind, 'applied');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).settings, originalFields(service.state.requested));
  assert.deepEqual(start().service.state, service.state);
});

test('AC-29 collision projection preserves existing local bindings and rejects newly conflicting chords', t => {
  const { service, shortcuts, start, path } = harness(t);
  const before = service.state;
  for (const [patch, action, winner, accelerator] of [
    [{ previousPinImage: 'arrowright' }, 'nextPinImage', 'previousPinImage', 'ArrowRight'],
    [{ previousPinImage: togglePinMode }, 'previousPinImage', 'togglePinMode', togglePinMode],
    [{ nextPinImage: switchPinScope }, 'nextPinImage', 'switchPinScope', switchPinScope],
    [{ previousPinImage: 'f9', switchPinScope: 'F9' }, 'previousPinImage', 'switchPinScope', 'F9'],
  ]) {
    const result = service.apply(shortcuts(patch));
    assert.equal(result.kind, 'shortcut-conflict');
    assert.deepEqual(result.conflict, { action, winner, accelerator });
    assert.deepEqual(result.state, before);
  }
  for (const patch of [{ previousPinImage: 'F2' }, { nextPinImage: 'Tab' }, { nextPinImage: 'Alt+Escape' },
    { previousPinImage: 'Shift+F10' }, { switchPinScope: 'ArrowLeft' },
    { switchPinScope: capture }, { previousPinImage: undefined }]) {
    assert.equal(service.apply(shortcuts(patch)).kind, 'invalid-settings');
  }
  assert.equal(service.apply(shortcuts({ nextPinImage: 'Alt+F2' })).state.active.nextPinImage, 'Alt+F2');

  const legacy = originalFields(before.requested);
  const oldSettings = { ...legacy, pin: { ...legacy.pin, closeKey: switchPinScope },
    shortcuts: { ...legacy.shortcuts, closePin: 'F9' } };
  const bytes = JSON.stringify({ version: 4, settings: oldSettings });
  writeFileSync(path, bytes);
  const { service: loaded, registered, shortcuts: edit } = start();
  assert.equal(loaded.state.configWarning, null);
  assert.equal(readFileSync(path, 'utf8'), bytes);
  assert.equal(loaded.state.requested.shortcuts.switchPinScope, null);
  assert.equal(registered.has(switchPinScope), false);
  assert.deepEqual(loaded.focusedShortcuts.closeKeys, [switchPinScope, 'F9']);
  assert.deepEqual(loaded.apply(edit({ nextPinImage: 'F9' })).conflict,
    { accelerator: 'F9', action: 'nextPinImage', winner: 'closePin' });
  const updated = loaded.apply(edit({ nextPinImage: 'ArrowDown' }));
  assert.equal(updated.kind, 'applied');
  assert.equal(updated.state.active.nextPinImage, 'ArrowDown');
  assert.deepEqual(start().service.state, updated.state);
});

test('AC-29 a failed global scope registration rolls back pending shortcut changes', t => {
  const { service, registered, safe, shortcuts, path } = harness(t, ['F11']);
  assert.equal(service.apply(service.state.requested).kind, 'applied');
  const before = service.state, config = readFileSync(path, 'utf8');
  const failed = service.apply(shortcuts({ switchPinScope: 'F11', capture: 'F10', nextPinImage: 'ArrowDown' }));
  assert.equal(failed.kind, 'shortcut-unavailable');
  assert.equal(failed.action, 'switchPinScope');
  assert.deepEqual(failed.state, before);
  assert.equal(registered.has('F10'), false);
  assert.equal(safe.has(switchPinScope), true);
  assert.equal(readFileSync(path, 'utf8'), config);
});

test('AC-32 routes the effective chord to Windows scope and cancels on recording, rebind and shutdown', t => {
  const scopeLifecycle = [];
  const { service, registered, safe, shortcuts } = harness(t, ['F11'], true, { scopeLifecycle });
  const old = safe.get(switchPinScope);
  old();
  assert.equal(service.setShortcutRecording(true), true);
  old();
  assert.equal(safe.has(switchPinScope), false);
  assert.equal(service.setShortcutRecording(false), true);
  safe.get(switchPinScope)();
  assert.equal(service.apply(shortcuts({ switchPinScope: 'F11' })).kind, 'shortcut-unavailable');
  assert.equal(service.apply(shortcuts({ switchPinScope: 'J' })).kind, 'applied');
  old();
  assert.equal(registered.has('J'), false);
  const current = safe.get('J');
  current();
  service.stop();
  current();
  assert.deepEqual(scopeLifecycle, [switchPinScope, 'cancel', switchPinScope, 'cancel', 'J', 'cancel']);
});

test('AC-32 non-Windows routes scope to the unchanged Electron fallback', t => {
  const scopeLifecycle = [];
  const { service, registered, safe } = harness(t, [], false, { platform: 'linux', scopeLifecycle });
  assert.equal(service.state.active.switchPinScope, switchPinScope);
  registered.get(switchPinScope)();
  assert.equal(safe.size, 0);
  assert.deepEqual(scopeLifecycle, [switchPinScope]);
});

test('AC-33 Windows Settings foreground still permits scope switching except during shortcut recording', t => {
  const { service, registered, safe, calls } = harness(t, [], true, { suppressDispatch: () => true });
  registered.get(capture)();
  safe.get(reopenPin)();
  const queuedScope = safe.get(switchPinScope);
  queuedScope();
  assert.equal(service.setShortcutRecording(true), true);
  queuedScope();
  assert.equal(service.setShortcutRecording(false), true);
  safe.get(switchPinScope)();
  assert.deepEqual(calls, ['switchPinScope', 'switchPinScope']);
});

test('AC-29 a fixture without the new handler does not capture the key or block other settings', t => {
  const { service, registered } = harness(t, [], true, { scopeHandler: false });
  assert.equal(service.state.requested.shortcuts.switchPinScope, switchPinScope);
  assert.equal(service.state.active.switchPinScope, null);
  assert.equal(registered.has(switchPinScope), false);
  assert.equal(service.apply({ ...service.state.requested, density: 'balanced' }).kind, 'applied');
  assert.equal(service.reset().kind, 'applied');
  assert.equal(registered.has(switchPinScope), false);
});
