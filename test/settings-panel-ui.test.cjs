'use strict';

const assert = require('node:assert/strict');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInThisContext } = require('node:vm');
const { buildSync } = require('esbuild');
const { jsx } = require('react/jsx-runtime');

const bundle = buildSync({ entryPoints: [join(__dirname, '..', 'ui', 'settings-panel.tsx')], bundle: true, format: 'cjs',
  platform: 'node', jsx: 'automatic', external: ['react', 'react/jsx-runtime'], write: false }).outputFiles[0].text;
const load = runInThisContext(`(function(module, require, window, document, navigator) { ${bundle}\n})`);
const tick = () => new Promise(setImmediate);
const deferred = () => {
  let resolve;
  const promise = new Promise(complete => { resolve = complete; });
  return { promise, resolve };
};
const defaults = {
  density: 'compact',
  autoOpenCapturedPin: true,
  mouse: { drag: true, doubleClickClose: true, wheelZoom: true, wheelStepPercent: 5 },
  pin: { toolbar: 'none', alwaysOnTop: true, closeKey: 'Escape', shadow: false, thumbnailWidth: 64, thumbnailHeight: 64, borderWidth: 2 },
  shortcuts: { capture: 'CommandOrControl+Alt+Shift+P', toggleMain: 'CommandOrControl+Alt+Shift+M',
    togglePins: 'F10', closePin: null, togglePinMode: null, reopenPin: null,
    switchPinScope: 'CommandOrControl+Alt+Shift+G', previousPinImage: 'ArrowLeft', nextPinImage: 'ArrowRight' },
};
const settings = (requested = defaults, unavailable = [], shadowed = []) => {
  const closeKeys = [...new Set([requested.pin.closeKey, requested.shortcuts.closePin])].filter(key =>
    key && !shadowed.some(conflict => conflict.action === 'closePin' && conflict.accelerator === key));
  const active = Object.fromEntries(Object.entries(requested.shortcuts).map(([id, value]) =>
    [id, unavailable.includes(id) ? null : value]));
  active.closePin = closeKeys[0] ?? null;
  return { requested, unavailable, shadowed, configWarning: null,
    active, focusedShortcuts: { closeKeys, modeKey: active.togglePinMode,
      previousImageKey: active.previousPinImage, nextImageKey: active.nextPinImage } };
};

function text(value) {
  if (Array.isArray(value)) return value.map(text).join('');
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  return value?.props ? text(value.props.children) : '';
}

function panel({ start, stop, apply, read, platform = 'Win32', initial = settings() } = {}) {
  const hooks = [], refs = new Set(), listeners = new Map(), calls = [], controls = new Map();
  const body = {};
  const document = { body, activeElement: body, hasFocus: () => true, getElementById: id => controls.get(id) };
  let cursor, nodes, layout, effects, changed, mounted = true, state = initial;
  const useEffect = queue => (callback, deps) => {
    const index = cursor++, previous = hooks[index];
    if (previous && deps && deps.every((item, i) => Object.is(item, previous.deps[i]))) return;
    queue().push(() => { previous?.cleanup?.(); hooks[index] = { deps, cleanup: callback() }; });
  };
  const react = {
    useState(initial) {
      const slot = hooks[cursor++] ??= { value: initial };
      return [slot.value, update => {
        assert.ok(mounted, 'no state updates after unmount');
        slot.value = typeof update === 'function' ? update(slot.value) : update;
        changed = true;
      }];
    },
    useRef(initial) { return hooks[cursor++] ??= { current: initial }; },
    useLayoutEffect: useEffect(() => layout),
    useEffect: useEffect(() => effects),
  };
  const window = {
    addEventListener(name, callback) { listeners.set(name, callback); },
    removeEventListener(name) { listeners.delete(name); },
    pinTask: {
      async setSettingsEditing(active) { calls.push(['editing', active]); },
      async setShortcutRecording(active) {
        calls.push(['recording', active]);
        return (active ? start?.() : stop?.()) ?? true;
      },
      async readSettings() { return read ? read() : state; },
      async applySettings(payload) {
        calls.push(['apply', payload]);
        if (apply) return apply(payload, state);
        state = settings(payload);
        return { kind: 'applied', state };
      },
      async resetSettings() {
        calls.push(['reset']);
        state = settings();
        return { kind: 'applied', state };
      },
    },
  };
  const mod = { exports: {} };
  load(mod, id => id === 'react' ? react : require(id), window, document, { platform });
  const props = { locked: false, onClose() { calls.push(['close']); }, onDensity() {}, onNotice() {},
    globalTools: jsx('section', { id: 'tool-global' }), pinTools: jsx('section', { id: 'tool-pin' }),
    dataTools: jsx('section', { id: 'tool-data' }) };
  function focus(control) {
    const previous = document.activeElement;
    if (previous === control) return;
    document.activeElement = control;
    if (previous.node) {
      const previousGroup = previous.node.ancestors.find(node => node.props.className === 'shortcut-recorder');
      const group = { contains: target => !!target?.node?.ancestors.some(node => node === previousGroup) };
      previousGroup?.props.onBlur?.({ currentTarget: group, target: previous, relatedTarget: control });
    }
    control.node?.props.onFocus?.();
  }
  function render() {
    do {
      changed = false;
      cursor = 0; layout = []; effects = []; nodes = [];
      const live = new Set();
      for (const ref of refs) ref.current = null;
      const visit = (value, ancestors = []) => {
        if (Array.isArray(value)) return value.forEach(child => visit(child, ancestors));
        if (!value?.props) return;
        if (typeof value.type === 'function') return visit(value.type(value.props), ancestors);
        const node = { ...value, ancestors };
        nodes.push(node);
        const ref = node.props.ref;
        if (ref || node.props.id || node.type === 'button') {
          const key = node.props.id ?? (ref || `${ancestors.length}:${text(node)}`);
          const control = controls.get(key) ?? { focus() { focus(this); } };
          control.node = node;
          node.control = control;
          controls.set(key, control); live.add(key);
          if (ref) { refs.add(ref); ref.current = control; }
        }
        visit(node.props.children, [...ancestors, node]);
      };
      visit(mod.exports.SettingsPanel(props));
      for (const [key, control] of controls) {
        if (!live.has(key)) {
          if (document.activeElement === control) document.activeElement = body;
          controls.delete(key);
        }
      }
      layout.forEach(callback => callback());
      effects.forEach(callback => callback());
    } while (changed);
  }
  const node = id => nodes.find(item => item.props.id === id);
  const button = label => nodes.find(item => item.type === 'button' && text(item) === label);
  const keydown = (target, key, props = {}) => {
    const event = { key, nativeEvent: {}, getModifierState: () => false,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, ...props };
    target.props.onKeyDown(event);
    render();
    return event;
  };
  return { props, calls, document, render, node, button, keydown,
    back: () => nodes.find(item => item.props['data-settings-back'] !== undefined),
    buttons: label => nodes.filter(item => item.type === 'button' && text(item) === label),
    async settle() { render(); await tick(); render(); },
    click(target) { assert.ok(target && !target.props.disabled); target.control.focus(); target.props.onClick(); render(); },
    windowBlur() { listeners.get('blur')(); render(); },
    unmount() { mounted = false; hooks.forEach(slot => slot.cleanup?.()); },
  };
}

test('AC-34 the icon can close settings during initial read but respects the operation lock', async () => {
  const read = deferred();
  const ui = panel({ read: () => read.promise });
  await ui.settle();
  assert.equal(ui.node('density'), undefined);
  const back = ui.back();
  assert.equal(back.props['aria-label'], '返回工作台');
  assert.equal(back.props.type, 'button');
  assert.equal(text(back), '');
  assert.equal(ui.document.activeElement, back.control);
  assert.ok(!back.ancestors.includes(ui.node('settings-scroll-body')));
  ui.props.locked = true;
  ui.render();
  assert.equal(ui.back().props.disabled, true);
  ui.props.locked = false;
  ui.render();
  ui.click(ui.back());
  assert.deepEqual(ui.calls, [['editing', true], ['close']]);
  ui.unmount();
  read.resolve(settings());
  await tick();
  assert.deepEqual(ui.calls, [['editing', true], ['close'], ['editing', false]]);
});

test('AC-32 the caption limit is a draft applied through the fixed settings footer', async () => {
  const ui = panel();
  await ui.settle();
  const field = ui.node('pin-title-max-length');
  assert.deepEqual([field.props.min, field.props.max, field.props.value], [1, 64, 24]);
  field.props.onChange({ target: { valueAsNumber: 8 } });
  ui.render();
  assert.ok(ui.node('settings-apply-bar'));
  assert.equal(ui.calls.some(([kind]) => kind === 'apply'), false);
  ui.click(ui.button('应用设置'));
  await ui.settle();
  assert.equal(ui.calls.find(([kind]) => kind === 'apply')[1].pin.titleMaxLength, 8);
  assert.equal(ui.node('settings-apply-bar'), undefined);
});

test('PT-027 tabs group settings and tools, navigate with roving focus, and keep drafts', async () => {
  const ui = panel();
  await ui.settle();
  assert.deepEqual(ui.calls, [['editing', true]]);
  for (const [id, child] of [['global', 'density'], ['pin', 'pin-close-key'], ['data', 'tool-data']]) {
    const tab = ui.node(`settings-tab-${id}`);
    const pane = ui.node(tab.props['aria-controls']);
    assert.equal(tab.props.role, 'tab');
    assert.equal(pane.props['aria-labelledby'], tab.props.id);
    assert.ok(ui.node(child).ancestors.includes(pane));
    assert.ok(ui.node(`tool-${id}`).ancestors.includes(pane));
    assert.equal(pane.props.hidden, id !== 'global');
  }
  const global = ui.node('settings-pane-global'), pin = ui.node('settings-pane-pin');
  for (const action of ['togglePins', 'reopenPin', 'switchPinScope']) {
    assert.ok(ui.node(`assigned-${action}`).ancestors.includes(global));
  }
  assert.equal(text(ui.node('pin-shortcuts-heading')), '仅活动贴图');
  for (const action of ['togglePinMode', 'previousPinImage', 'nextPinImage']) {
    assert.ok(ui.node(`assigned-${action}`).ancestors.includes(pin));
  }
  assert.equal(text(ui.node('pin-close-key-label')), '关闭活动贴图');
  assert.equal(ui.node('assigned-closePin'), undefined);
  ui.node('density').props.onChange({ target: { value: 'comfortable' } });
  assert.ok(ui.keydown(ui.node('settings-tab-global'), 'ArrowRight').defaultPrevented);
  assert.equal(ui.document.activeElement, ui.node('settings-tab-pin').control);
  assert.equal(ui.node('settings-tab-pin').props.tabIndex, 0);
  ui.keydown(ui.node('settings-tab-pin'), 'End');
  assert.equal(ui.node('settings-pane-data').props.hidden, false);
  ui.keydown(ui.node('settings-tab-data'), 'ArrowRight');
  assert.equal(ui.node('density').props.value, 'comfortable');
  ui.keydown(ui.node('settings-tab-global'), 'ArrowLeft');
  ui.keydown(ui.node('settings-tab-data'), 'Home');
  assert.equal(ui.node('settings-tab-global').props['aria-selected'], true);
  ui.props.dataRequest = 4;
  ui.render();
  assert.equal(ui.node('settings-pane-data').props.hidden, false);
});

test('AC-27 global capture pin checkbox reflects saved values, supports undo and resets to enabled', async () => {
  const ui = panel();
  await ui.settle();
  const checkbox = () => ui.node('auto-open-captured-pin');
  const global = ui.node('settings-pane-global');
  assert.ok(checkbox().ancestors.includes(global));
  assert.equal(checkbox().props.type, 'checkbox');
  assert.equal(checkbox().props.checked, true);
  assert.equal(ui.button('应用设置'), undefined);
  const toggle = checked => {
    checkbox().props.onChange({ target: { checked } });
    ui.render();
  };
  toggle(false);
  assert.equal(ui.button('应用设置').props.disabled, false);
  ui.click(ui.button('撤销未应用修改'));
  assert.equal(checkbox().props.checked, true);
  toggle(false);
  ui.click(ui.button('应用设置'));
  await ui.settle();
  assert.equal(ui.calls.at(-1)[1].autoOpenCapturedPin, false);
  assert.equal(checkbox().props.checked, false);
  assert.equal(ui.button('应用设置'), undefined);
  ui.click(ui.button('恢复默认…'));
  ui.click(ui.button('确认恢复默认'));
  await ui.settle();
  assert.deepEqual(ui.calls.at(-1), ['reset']);
  assert.equal(checkbox().props.checked, true);

  const reopened = panel({ initial: settings({ ...defaults, autoOpenCapturedPin: false }) });
  await reopened.settle();
  assert.equal(reopened.node('auto-open-captured-pin').props.checked, false);
});

test('PT-027 waits to capture and restore, and confirmation only commits the binding', async () => {
  const start = deferred(), stop = deferred();
  const ui = panel({ start: () => start.promise, stop: () => stop.promise });
  await ui.settle();
  ui.node('density').props.onChange({ target: { value: 'comfortable' } });
  ui.node('auto-open-captured-pin').props.onChange({ target: { checked: false } });
  ui.click(ui.node('assigned-capture-edit'));
  const recorder = () => ui.node('assigned-capture-recording');
  assert.equal(ui.document.activeElement, recorder().control);
  assert.equal(recorder().props.readOnly, true);
  assert.equal(ui.keydown(recorder(), 'F8').defaultPrevented, true);
  assert.equal(recorder().props.value, '');
  start.resolve(true);
  await ui.settle();
  ui.keydown(recorder(), 'F12');
  assert.match(text(ui.node('assigned-capture-error')), /Windows.*F12/);
  ui.keydown(recorder(), 'F2');
  assert.match(text(ui.node('assigned-capture-error')), /F2.*改名/);
  ui.keydown(recorder(), 'g');
  assert.equal(recorder().props.value, 'G');
  assert.match(text(ui.node('assigned-capture-warning')), /单个字母或数字.*拦截其他应用/);
  ui.keydown(recorder(), '6');
  assert.equal(recorder().props.value, '6');
  assert.ok(ui.keydown(recorder(), 'F24').stopped);
  assert.equal(recorder().props.value, 'F24');
  for (const event of [{ repeat: true }, { nativeEvent: { isComposing: true } }, { keyCode: 229 },
    { getModifierState: modifier => modifier === 'AltGraph' }]) ui.keydown(recorder(), 'X', event);
  assert.equal(recorder().props.value, 'F24');
  assert.ok(!ui.keydown(recorder(), 'Tab', { shiftKey: true }).defaultPrevented);
  ui.keydown(recorder(), '!', { code: 'Digit1', ctrlKey: true, altKey: true, shiftKey: true });
  assert.equal(recorder().props.value, 'Ctrl+Alt+Shift+1');
  ui.click(ui.button('确认'));
  await ui.settle();
  assert.deepEqual(ui.calls, [['editing', true], ['recording', true], ['recording', false]]);
  stop.resolve(true);
  await ui.settle();
  assert.deepEqual(ui.calls.at(-1), ['apply', { ...defaults, shortcuts: { ...defaults.shortcuts, capture: 'CommandOrControl+Alt+Shift+1' } }]);
  assert.equal(ui.node('density').props.value, 'comfortable');
  assert.equal(ui.node('auto-open-captured-pin').props.checked, false, 'Shortcut save preserves the uncommitted checkbox draft');
  assert.equal(text(ui.node('assigned-capture')), 'Ctrl+Alt+Shift+1');
  assert.equal(ui.document.activeElement, ui.node('assigned-capture-edit').control);
  ui.click(ui.button('应用设置'));
  await ui.settle();
  assert.equal(ui.calls.at(-1)[1].density, 'comfortable');
  assert.equal(ui.calls.at(-1)[1].autoOpenCapturedPin, false);
  assert.equal(ui.calls.at(-1)[1].shortcuts.capture, 'CommandOrControl+Alt+Shift+1');
});

test('AC-28 keeps a single Apply bar outside the scroll body while drafts cross tabs and saves fail', async () => {
  const pending = deferred();
  let attempts = 0;
  const ui = panel({ apply: (payload, state) => {
    if (++attempts === 1) return pending.promise.then(() => ({ kind: 'invalid-settings', state }));
    if (attempts === 2) return { kind: 'write-failed', state };
    return { kind: 'applied', state: settings(payload) };
  } });
  await ui.settle();
  assert.equal(ui.node('settings-apply-bar'), undefined);
  ui.node('density').props.onChange({ target: { value: 'comfortable' } });
  ui.click(ui.node('settings-tab-pin'));
  ui.node('wheel-step').props.onChange({ target: { valueAsNumber: 51 } });
  ui.click(ui.node('settings-tab-data'));
  const checkBar = () => {
    const body = ui.node('settings-scroll-body'), bar = ui.node('settings-apply-bar');
    assert.equal(body.ancestors.at(-1), bar.ancestors.at(-1));
    assert.ok(ui.node('tool-data').ancestors.includes(body));
    assert.equal(ui.buttons('应用设置').length, 1);
    assert.ok(ui.button('应用设置').ancestors.includes(bar));
    assert.ok(!ui.button('应用设置').ancestors.includes(body));
    return bar;
  };
  checkBar();
  ui.click(ui.button('应用设置'));
  await ui.settle();
  assert.equal(ui.button('正在应用…').props.disabled, true);
  assert.equal(ui.button('撤销未应用修改').props.disabled, true);
  pending.resolve();
  await ui.settle();
  assert.match(text(checkBar()), /设置无效/);
  assert.equal(ui.node('wheel-step').props.value, 51);
  ui.click(ui.node('settings-tab-pin'));
  ui.node('wheel-step').props.onChange({ target: { valueAsNumber: 9 } });
  ui.render();
  ui.click(ui.button('应用设置'));
  await ui.settle();
  assert.match(text(checkBar()), /无法写入/);
  assert.equal(ui.node('density').props.value, 'comfortable');
  ui.click(ui.button('应用设置'));
  await ui.settle();
  assert.equal(ui.node('settings-apply-bar'), undefined);
  assert.equal(ui.calls.at(-1)[1].density, 'comfortable');
  assert.equal(ui.calls.at(-1)[1].mouse.wheelStepPercent, 9);
});

test('AC-29 records focused arrows, confirms separately, and unbinds explicitly', async () => {
  const ui = panel();
  await ui.settle();
  assert.equal(text(ui.node('assigned-switchPinScope')), 'Ctrl+Alt+Shift+G');
  ui.click(ui.node('assigned-switchPinScope-edit'));
  await ui.settle();
  ui.keydown(ui.node('assigned-switchPinScope-recording'), 'ArrowLeft');
  assert.equal(ui.button('确认').props.disabled, true);
  assert.equal(ui.node('settings-apply-bar'), undefined);
  ui.click(ui.button('取消'));
  ui.click(ui.node('settings-tab-pin'));
  assert.equal(text(ui.node('assigned-previousPinImage')), 'ArrowLeft');
  assert.equal(text(ui.node('assigned-nextPinImage')), 'ArrowRight');
  ui.click(ui.node('assigned-nextPinImage-edit'));
  await ui.settle();
  const recorder = () => ui.node('assigned-nextPinImage-recording');
  ui.keydown(recorder(), 'F2');
  assert.match(text(ui.node('assigned-nextPinImage-error')), /F2.*改名/);
  ui.keydown(recorder(), 'F10', { shiftKey: true });
  assert.match(text(ui.node('assigned-nextPinImage-error')), /不能占用.*Shift\+F10/);
  ui.keydown(recorder(), 'ArrowDown', { altKey: true });
  assert.equal(recorder().props.value, 'Alt+ArrowDown');
  ui.click(ui.button('确认'));
  await ui.settle();
  assert.deepEqual(ui.calls.at(-1), ['apply', { ...defaults, shortcuts: { ...defaults.shortcuts, nextPinImage: 'Alt+ArrowDown' } }]);
  assert.equal(ui.node('settings-apply-bar'), undefined);
  ui.click(ui.node('assigned-nextPinImage-edit'));
  await ui.settle();
  ui.click(ui.button('解绑'));
  await ui.settle();
  assert.equal(ui.calls.at(-1)[1].shortcuts.nextPinImage, null);
  assert.equal(text(ui.node('assigned-nextPinImage')), '未绑定');
});

test('PT-027 handles duplicate, occupied and write-failed bindings by row', async () => {
  const ui = panel({ apply: (payload, state) => payload.shortcuts.capture === 'F9'
    ? { kind: 'shortcut-unavailable', action: 'capture', state } : { kind: 'write-failed', state } });
  await ui.settle();
  for (const [key, message] of [['F10', /已用于/], ['F9', /无法注册/], ['F8', /无法写入/]]) {
    if (ui.node('assigned-capture-edit')) ui.click(ui.node('assigned-capture-edit'));
    else ui.node('assigned-capture-recording').control.focus();
    await ui.settle();
    ui.keydown(ui.node('assigned-capture-recording'), key);
    ui.click(ui.button('确认'));
    await ui.settle();
    assert.match(text(ui.node('assigned-capture-error')), message);
    assert.equal(text(ui.node('assigned-capture')), 'Ctrl+Alt+Shift+P');
  }
  assert.equal(ui.calls.filter(([name]) => name === 'apply').length, 2);
});

test('PT-027 records local Escape and chords, reserves bare F2, and only unbinds explicitly', async () => {
  const ui = panel();
  await ui.settle();
  ui.click(ui.node('settings-tab-pin'));
  const edit = () => ui.click(ui.node('pin-close-key-edit'));
  const recorder = () => ui.node('pin-close-key-recording');
  edit();
  await ui.settle();
  ui.keydown(recorder(), 'F2');
  assert.match(text(ui.node('pin-close-key-error')), /F2.*改名/);
  ui.keydown(recorder(), 'Escape');
  assert.equal(recorder().props.value, 'Escape');
  ui.click(ui.button('取消'));
  await ui.settle();
  assert.ok(!ui.calls.some(([name]) => name === 'apply'));
  assert.equal(ui.document.activeElement, ui.node('pin-close-key-edit').control);
  edit();
  await ui.settle();
  ui.node('pin-shadow').props.onChange({ target: { checked: true } });
  ui.keydown(recorder(), 'F2', { altKey: true });
  ui.click(ui.button('确认'));
  await ui.settle();
  assert.deepEqual(ui.calls.at(-1), ['apply', { ...defaults, pin: { ...defaults.pin, closeKey: 'Alt+F2' } }]);
  assert.equal(ui.node('pin-shadow').props.checked, true);
  edit();
  await ui.settle();
  ui.click(ui.button('解绑'));
  await ui.settle();
  assert.equal(ui.calls.at(-1)[1].pin.closeKey, null);
  assert.equal(text(ui.node('pin-close-key')), '未绑定');
});

test('PT-027 shows the old close key as primary when alone, and clears both storage fields on unbind', async () => {
  const requested = { ...defaults, pin: { ...defaults.pin, closeKey: null }, shortcuts: { ...defaults.shortcuts, closePin: 'F7' } };
  const ui = panel({ initial: settings(requested) });
  await ui.settle();
  ui.click(ui.node('settings-tab-pin'));
  assert.equal(text(ui.node('pin-close-key')), 'F7');
  assert.equal(text(ui.node('pin-close-key-status')).trim(), '生效：F7');
  ui.click(ui.node('pin-close-key-edit'));
  await ui.settle();
  ui.click(ui.button('解绑'));
  await ui.settle();
  assert.equal(ui.calls.at(-1)[1].pin.closeKey, null);
  assert.equal(ui.calls.at(-1)[1].shortcuts.closePin, null);
});

test('PT-027 reports a shadowed close key and confirms only one unified binding', async () => {
  const requested = { ...defaults, pin: { ...defaults.pin, closeKey: 'F10' },
    shortcuts: { ...defaults.shortcuts, closePin: 'Escape' } };
  const conflict = { accelerator: 'F10', action: 'closePin', winner: 'togglePins' };
  const ui = panel({ initial: settings(requested, [], [conflict]) });
  await ui.settle();
  ui.click(ui.node('settings-tab-pin'));
  assert.match(text(ui.node('pin-close-key')), /F10旧绑定：Escape/);
  assert.match(text(ui.node('pin-close-key-status')), /生效：Escape.*F10.*显示／隐藏已打开的贴图/);
  ui.click(ui.node('pin-close-key-edit'));
  await ui.settle();
  ui.keydown(ui.node('pin-close-key-recording'), 'F12');
  ui.click(ui.button('确认'));
  await ui.settle();
  assert.equal(ui.calls.at(-1)[1].pin.closeKey, 'F12');
  assert.equal(ui.calls.at(-1)[1].shortcuts.closePin, null);
  assert.equal(text(ui.node('pin-close-key')), 'F12');
});

test('PT-027 mode records local-only keys and shows cross-scope binding conflicts', async () => {
  const ui = panel({ apply: (_payload, state) => ({ kind: 'shortcut-conflict',
    conflict: { accelerator: 'F10', action: 'togglePinMode', winner: 'togglePins' }, state }) });
  await ui.settle();
  ui.click(ui.node('settings-tab-pin'));
  ui.click(ui.node('assigned-togglePinMode-edit'));
  await ui.settle();
  const recorder = () => ui.node('assigned-togglePinMode-recording');
  ui.keydown(recorder(), 'Delete', { altKey: true });
  assert.equal(recorder().props.value, 'Alt+Delete');
  assert.equal(ui.node('assigned-togglePinMode-warning'), undefined);
  ui.keydown(recorder(), 'F10');
  ui.click(ui.button('确认'));
  await ui.settle();
  assert.match(text(ui.node('assigned-togglePinMode-error')), /F10.*显示／隐藏已打开的贴图.*冲突/);
  assert.equal(text(ui.node('assigned-togglePinMode')), '未绑定');
});

test('PT-027 releases on focus or tab loss, and serializes late starts past cancellation and unmount', async () => {
  let start = deferred();
  const ui = panel({ start: () => start.promise });
  await ui.settle();
  ui.click(ui.node('assigned-capture-edit'));
  await ui.settle();
  ui.click(ui.node('settings-tab-pin'));
  ui.click(ui.node('assigned-togglePinMode-edit'));
  await ui.settle();
  assert.deepEqual(ui.calls.slice(1), [['recording', true]]);
  const next = deferred();
  start.resolve(true);
  start = next;
  await ui.settle();
  assert.deepEqual(ui.calls.slice(1), [['recording', true], ['recording', false], ['recording', true]]);
  ui.windowBlur();
  assert.equal(ui.node('assigned-togglePinMode-recording'), undefined);
  next.resolve(true);
  await ui.settle();
  assert.deepEqual(ui.calls.at(-1), ['recording', false]);
  start = deferred();
  ui.click(ui.node('assigned-togglePinMode-edit'));
  await ui.settle();
  ui.unmount();
  start.resolve(true);
  await tick();
  assert.deepEqual(ui.calls.slice(-3), [['recording', true], ['editing', false], ['recording', false]]);
});

test('PT-027 refuses to save if the stop was not acknowledged', async () => {
  const ui = panel({ stop: () => false });
  await ui.settle();
  ui.click(ui.node('assigned-capture-edit'));
  await ui.settle();
  ui.keydown(ui.node('assigned-capture-recording'), 'F8');
  ui.click(ui.button('确认'));
  await ui.settle();
  assert.match(text(ui.node('assigned-capture-error')), /未应用/);
  assert.ok(!ui.calls.some(([name]) => name === 'apply'));
});

test('PT-027 does not enable recording when the main process declines suspension', async () => {
  const ui = panel({ start: () => false });
  await ui.settle();
  ui.click(ui.node('assigned-capture-edit'));
  await ui.settle();
  assert.equal(ui.node('assigned-capture-recording'), undefined);
  assert.match(text(ui.node('assigned-capture-error')), /无法开始录制/);
  assert.equal(ui.document.activeElement, ui.node('assigned-capture-edit').control);
  assert.deepEqual(ui.calls, [['editing', true], ['recording', true], ['recording', false]]);
});

test('PT-027 Tab can reach recorder actions without leaving global registrations suspended', async () => {
  const ui = panel();
  await ui.settle();
  ui.click(ui.node('assigned-capture-edit'));
  await ui.settle();
  ui.keydown(ui.node('assigned-capture-recording'), 'F8');
  ui.button('确认').control.focus();
  await ui.settle();
  assert.deepEqual(ui.calls.slice(1), [['recording', true], ['recording', false]]);
  assert.equal(ui.node('assigned-capture-recording').props.value, 'F8');
  ui.node('density').control.focus();
  await ui.settle();
  assert.equal(ui.node('assigned-capture-recording'), undefined);
  assert.equal(ui.document.activeElement, ui.node('density').control);
  assert.ok(!ui.calls.some(([name]) => name === 'apply'));
});
