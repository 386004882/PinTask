'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise(complete => { resolve = complete; });
  return { promise, resolve };
};

async function harness(overrides = {}) {
  const calls = [];
  class Target {
    handlers = new Map();
    attributes = new Map();
    style = { setProperty(name, value) { this[name] = value; } };
    dataset = {};
    value = '';
    classList = Object.assign(new Set(), { remove(...names) { names.forEach(name => this.delete(name)); } });
    set innerHTML(value) { assert.fail(`Pin renderer assigned innerHTML: ${value}`); }
    toggleAttribute(name, enabled) { if (enabled) this.setAttribute(name, ''); else this.removeAttribute(name); }
    setAttribute(name, value) { this.attributes.set(name, value); }
    removeAttribute(name) { this.attributes.delete(name); }
    addEventListener(name, handler) { this.handlers.set(name, handler); }
    fire(name, params = {}) {
      const event = { preventDefault() { this.prevented = true; }, ...params };
      this.handlers.get(name)?.(event);
      return event;
    }
    setPointerCapture(id) { this.captured = id; }
    hasPointerCapture(id) { return this.captured === id; }
    releasePointerCapture() { this.captured = null; }
    focus() { document.activeElement = this; }
    blur() { if (document.activeElement === this) document.activeElement = document.body; }
    select() { this.selected = true; }
  }
  const nodes = new Map([
    'pin-image', 'pin-viewport', 'pin-wheel-zoom', 'pin-selection', 'pin-title', 'pin-title-text', 'pin-title-input',
    'pin-title-error', 'zoom', 'toolbar',
    'pin-surface', 'pin-error', 'zoom-in', 'zoom-out', 'pin-menu', 'close',
    'pin-images', 'pin-image-previous', 'pin-image-next',
  ].map(id => [id, new Target()]));
  const surface = nodes.get('pin-surface');
  nodes.get('pin-title-text').getBoundingClientRect = () => ({ width: overrides.captionWidth ?? 200 });
  const viewport = nodes.get('pin-viewport');
  const image = nodes.get('pin-image');
  image.decode = overrides.decode ? () => overrides.decode(image) : async () => {};
  const body = new Target();
  const root = new Target();
  const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
  let size = [200, 140];
  let state = {
    zoom: 1.1, title: '', mode: 'full', crop: { x: 0, y: 0, width: 1, height: 1 }, edge: null, collapsed: false,
    active: false, effectInset: 0, imageRevision: 1, imageIndex: 0, imageCount: 1,
    preferences: {
      mouse: { drag: true, doubleClickClose: true, wheelZoom: true, wheelStepPercent: 10, ...overrides.mouse },
      pin: { toolbar: overrides.toolbar ?? 'none', closeKey: 'Escape', shadow: false,
        thumbnailWidth: 280, thumbnailHeight: 200, borderWidth: 2, ...overrides.pin },
    },
    ...overrides.state,
  };
  surface.getBoundingClientRect = () => {
    const inset = parseFloat(body.style['--pin-effect-inset']) || 0;
    const toolbarHeight = nodes.get('toolbar').hidden ? 0 : 32;
    const captionHeight = nodes.get('pin-title').hidden ? 0 : 22;
    return surface.hidden ? rect(0, 0, 0, 0) : rect(inset, inset + toolbarHeight, Math.max(0, size[0] - inset * 2),
      Math.max(0, size[1] - inset * 2 - toolbarHeight - captionHeight));
  };
  viewport.getBoundingClientRect = () => {
    if (viewport.hidden) return rect(0, 0, 0, 0);
    const surfaceBox = surface.getBoundingClientRect();
    const [left, top, width, height] = ['left', 'top', 'width', 'height'].map(key => parseFloat(viewport.style[key]));
    return rect(surfaceBox.left + left, surfaceBox.top + top, width, height);
  };
  const document = Object.assign(new Target(), { getElementById: id => nodes.get(id), body, documentElement: root });
  const run = (name, value) => async (...args) => { calls.push([name, ...args]); return value; };
  let notify, resize, beginTitle;
  const window = Object.assign(new Target(), { pinTask: {
    readPinState: async () => state,
    readPinImage: overrides.readImage ?? (async () => 'synthetic'), onPinStateChanged(callback) { notify = callback; },
    onPinTitleEditRequested(callback) { beginTitle = callback; },
    beginPinDrag: run('begin', overrides.dragToken === undefined ? 'token' : overrides.dragToken),
    updatePinDrag: run('update', true),
    endPinDrag: run('end', overrides.endDrag), controlPin: run('control'),
    async zoomPinWheel(steps) {
      calls.push(['wheel', steps]);
      return overrides.wheel ? overrides.wheel(steps) : null;
    },
    editPinCrop: run('crop'),
    async editPinTitle(edit) {
      calls.push(['title', { ...edit }]);
      if (overrides.editTitle) return overrides.editTitle(edit);
      if (edit.kind === 'begin') return { kind: 'editing', title: state.title };
      if (edit.kind === 'cancel') return { kind: 'cancelled' };
      state = { ...state, title: edit.title };
      return { kind: 'saved', title: edit.title };
    },
  } });
  const frames = new Map();
  const timers = new Map();
  let time = 0, frame = 0, timer = 0;
  vm.runInNewContext(readFileSync(join('ui', 'pin.js'), 'utf8'), {
    document, window, console, performance: { now: () => time },
    ResizeObserver: class { constructor(callback) { resize = callback; } observe() {} },
    requestAnimationFrame: callback => { frames.set(++frame, callback); return frame; },
    cancelAnimationFrame: id => frames.delete(id),
    setTimeout: (callback, delay) => { timers.set(++timer, { callback, at: time + delay }); return timer; },
    clearTimeout: id => timers.delete(id),
  });
  [image.naturalWidth, image.naturalHeight] = overrides.image ?? [400, 200];
  await flush();
  return {
    nodes, calls, surface, window, document, root, body, viewport, image,
    beginTitle,
    key: (key, params) => document.fire('keydown', { key, ...params }),
    setState: async (patch, revision) => { state = { ...state, ...patch }; await notify(revision); },
    setPinPreferences: async patch => {
      state = { ...state, preferences: { ...state.preferences, pin: { ...state.preferences.pin, ...patch } } };
      await notify();
    },
    resize: (width, height) => { size = [width, height]; resize(); },
    advance(ms) {
      const end = time + ms;
      for (const [id, { at, callback }] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (at > end) break;
        if (!timers.delete(id)) continue;
        time = at;
        callback();
      }
      time = end;
    },
    frame: async () => { for (const [id, callback] of frames) { frames.delete(id); callback(); } await flush(); },
    pointer: (name, params = {}, target = surface) => target.fire(`pointer${name}`, {
      pointerId: 1, button: 0, buttons: name === 'up' ? 0 : 1, isPrimary: true,
      pointerType: 'mouse', clientX: 10, clientY: 10, ...params,
    }),
  };
}

test('AC-26 arrows are full-mode only, bounded, and do not start drags or steal the context menu', async () => {
  const pin = await harness({ state: { imageCount: 2, title: 'Synthetic title' } });
  const nav = pin.nodes.get('pin-images');
  const previous = pin.nodes.get('pin-image-previous'), next = pin.nodes.get('pin-image-next');
  assert.equal(nav.hidden, false);
  assert.equal(previous.disabled, true);
  pin.pointer('down', { target: next });
  assert.equal(pin.surface.captured, undefined);
  previous.fire('click');
  next.fire('click');
  pin.surface.fire('click', { target: next, detail: 1 });
  pin.surface.fire('dblclick', { target: next, button: 0 });
  await flush();
  assert.deepEqual(pin.calls, [['control', 'next-image']]);

  pin.pointer('down', { target: next, button: 2, buttons: 2 });
  pin.pointer('up', { button: 2 });
  await flush();
  assert.deepEqual(pin.calls.pop(), ['control', 'menu']);

  await pin.setState({ imageIndex: 1 });
  assert.equal(next.disabled, true);
  assert.equal(previous.disabled, false);
  previous.fire('click', { detail: 0 }); // Native button activation from the keyboard.
  await flush();
  assert.deepEqual(pin.calls.pop(), ['control', 'previous-image']);
  previous.focus();
  await pin.setState({ mode: 'thumbnail' });
  assert.equal(nav.hidden, true);
  assert.equal(pin.document.activeElement, pin.surface, 'focus immediately leaves the hidden nav');
  previous.fire('click', { detail: 0 });
  await flush();
  assert.deepEqual(pin.calls, [['control', 'next-image']]);
  await pin.setState({ mode: 'full' });
  assert.equal(nav.hidden, false);
  await pin.beginTitle();
  assert.equal(nav.hidden, true);
  previous.fire('click');
  await flush();
  assert.deepEqual(pin.calls, [['control', 'next-image'], ['title', { kind: 'begin' }]]);
  pin.key('Escape');
  await flush();
  previous.focus();
  await pin.setState({ collapsed: true });
  assert.equal(nav.hidden, true);
  assert.notEqual(pin.document.activeElement, previous);
  await pin.setState({ collapsed: false, imageCount: 1, imageIndex: 0 });
  assert.equal(nav.hidden, true);
});

test('AC-26 old bytes and decodes cannot paint against a newer crop or aspect', async () => {
  const lateRead = deferred(), lateDecode = deferred();
  const pin = await harness({
    state: { imageCount: 3 },
    readImage: async revision => revision === 2 ? lateRead.promise : `image-${revision}`,
    decode: image => image.src === 'image-3' ? lateDecode.promise : Promise.resolve(),
  });
  assert.equal(pin.image.src, 'image-1');
  assert.equal(pin.viewport.hidden, false);
  const transition = pin.setState({ imageRevision: 2, imageIndex: 1 }, 2);
  pin.resize(150, 210);
  assert.equal(pin.viewport.hidden, true, 'the revision notification blanks old pixels immediately');
  await transition;
  await pin.setState({ imageRevision: 3, imageIndex: 2 }, 3);
  lateRead.resolve('image-2');
  await flush();
  assert.equal(pin.image.src, 'image-3');
  assert.equal(pin.viewport.hidden, true, 'the new revision waits for its own decode');
  await pin.setState({ imageRevision: 4, imageIndex: 0 }, 4);
  await flush();
  lateDecode.resolve();
  await flush();
  assert.equal(pin.image.src, 'image-4');
  assert.equal(pin.viewport.hidden, false);
});

test('image surface drag threshold and capture never convert a drag into a double-click', async () => {
  const pin = await harness();
  const { pointer, surface, calls } = pin;
  assert.equal(pin.nodes.get('toolbar').hidden, true);
  pointer('down');
  assert.equal(surface.captured, 1);
  pointer('move', { clientX: 13 });
  await pin.frame();
  assert.deepEqual(calls, [['begin']]);
  pointer('move', { clientX: 20 });
  pointer('move', { clientX: 25 });
  await pin.frame();
  assert.equal(surface.fire('wheel', { deltaY: 100 }).prevented, undefined);
  assert.equal(pin.document.fire('contextmenu').prevented, true);
  pointer('up', { clientX: 25 });
  surface.fire('click', { detail: 1 });
  pointer('down'); pointer('up');
  surface.fire('click', { detail: 2 }); surface.fire('dblclick', { button: 0 });
  await flush();
  assert.deepEqual(calls, [['begin'], ['update', 'token'], ['begin'], ['end', 'token', true], ['end', 'token', false]]);
});

test('renderer uses native double-click classification only for consecutive clean clicks and honors opt-out', async () => {
  for (const doubleClickClose of [true, false]) {
    const { pointer, surface, calls, nodes } = await harness({ toolbar: 'compact', mouse: { drag: false, doubleClickClose } });
    assert.equal(nodes.get('toolbar').hidden, false);
    assert.equal(nodes.get('zoom').textContent, '110%');
    for (const detail of [1, 2]) {
      pointer('down'); pointer('up'); surface.fire('click', { detail });
    }
    surface.fire('dblclick', { button: 0 });
    await flush();
    assert.deepEqual(calls, doubleClickClose ? [['control', 'double-click-close']] : []);
  }
});

test('image resize can start at a Windows native grip even with movement disabled', async () => {
  const pin = await harness({ state: { imageResize: true }, mouse: { drag: false } });
  const grip = gripAt(pin, gripRegions[3]);
  const moved = { clientX: grip.clientX + 30, clientY: grip.clientY };
  assert.equal(pin.body.attributes.has('data-image-resize'), true);
  pin.pointer('down', grip);
  assert.equal(pin.surface.attributes.get('data-pin-resize'), 'ew');
  pin.pointer('move', moved);
  await pin.frame();
  assert.equal(pin.surface.classList.has('dragging'), false);
  pin.pointer('up', moved);
  await flush();
  assert.equal(pin.surface.attributes.has('data-pin-resize'), false);
  assert.deepEqual(pin.calls, [['begin'], ['update', 'token'], ['end', 'token', true]]);
  const rejected = await harness({ state: { imageResize: true }, mouse: { drag: false }, dragToken: null });
  rejected.pointer('down', grip);
  rejected.pointer('up', grip);
  await flush();
  assert.deepEqual(rejected.calls, [['begin']]);
});

test('pointer capture loss cancels the native drag and a right click requests one menu', async () => {
  const pin = await harness();
  pin.pointer('down');
  pin.pointer('move', { clientY: 40 });
  await pin.frame();
  pin.surface.fire('lostpointercapture', { pointerId: 1 });
  pin.pointer('down', { button: 2, buttons: 2 });
  assert.equal(pin.document.fire('contextmenu').prevented, true);
  pin.pointer('up', { button: 2 });
  assert.equal(pin.document.fire('contextmenu').prevented, true);
  await flush();
  assert.deepEqual(pin.calls, [['begin'], ['update', 'token'], ['end', 'token', false], ['control', 'menu']]);
});

test('wheel normalizes units, accumulates small deltas, caps bursts and ignores disabled or pinch events', async () => {
  const { surface, calls, advance } = await harness();
  for (const deltaY of [30, 30, 39]) surface.fire('wheel', { deltaY });
  assert.deepEqual(calls, []);
  surface.fire('wheel', { deltaY: 1 });
  surface.fire('wheel', { deltaY: -2.5, deltaMode: 1 });
  surface.fire('wheel', { deltaY: -1, deltaMode: 2 });
  surface.fire('wheel', { deltaY: 5000 });
  surface.fire('wheel', { deltaY: 90 });
  advance(351);
  surface.fire('wheel', { deltaY: 10 });
  assert.equal(surface.fire('wheel', { deltaY: 100, ctrlKey: true }).prevented, true);
  assert.deepEqual(calls, [['wheel', -1], ['wheel', 1], ['wheel', 1], ['wheel', -4]]);
  const disabled = await harness({ mouse: { wheelZoom: false } });
  disabled.surface.fire('wheel', { deltaY: 100 });
  assert.deepEqual(disabled.calls, []);
});

test('only accepted wheel zoom shows native actual scale, placed on the fitted image without moving the toolbar', async () => {
  const results = [null, 0.8149, 0.861];
  const pin = await harness({ toolbar: 'compact', state: { title: 'Synthetic', effectInset: 10 },
    image: [301, 101], wheel: () => results.shift() });
  const { surface, nodes, calls, viewport } = pin;
  const badge = nodes.get('pin-wheel-zoom');
  const fitted = viewport.getBoundingClientRect();
  assert.ok(fitted.top > surface.getBoundingClientRect().top); // The badge belongs to the image, not the letterbox.
  nodes.get('zoom-in').fire('click');
  assert.deepEqual(calls, [['control', 'zoom-in']]);
  assert.equal(badge.hidden, true);
  surface.fire('wheel', { deltaY: 100 });
  await flush();
  assert.equal(badge.hidden, true);
  surface.fire('wheel', { deltaY: -100 });
  await flush();
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, '81%');
  assert.equal(nodes.get('zoom').textContent, '110%');
  assert.deepEqual(viewport.getBoundingClientRect(), fitted);
  await pin.setState({ zoom: 0.8149 });
  assert.equal(nodes.get('zoom').textContent, '81%');
  assert.equal(badge.hidden, false);
  pin.advance(1999);
  assert.equal(badge.hidden, false);
  surface.fire('wheel', { deltaY: -100 });
  await flush();
  assert.equal(badge.textContent, '86%');
  pin.advance(1999);
  assert.equal(badge.hidden, false);
  pin.advance(1);
  assert.equal(badge.hidden, true);
  assert.deepEqual(viewport.getBoundingClientRect(), fitted);
});

test('out-of-order wheel replies never roll back or restart the newest accepted readout', async () => {
  const replies = Array.from({ length: 4 }, deferred);
  const queue = [...replies];
  const pin = await harness({ wheel: () => queue.shift().promise });
  const badge = pin.nodes.get('pin-wheel-zoom');
  for (const _ of replies) pin.surface.fire('wheel', { deltaY: 100 });
  replies[2].resolve(null);
  await flush();
  assert.equal(badge.hidden, true);
  replies[1].resolve(0.94);
  await flush();
  assert.equal(badge.textContent, '94%');
  assert.equal(badge.hidden, false);
  pin.advance(1700);
  replies[0].resolve(0.98);
  replies[3].resolve(null);
  await flush();
  assert.equal(badge.textContent, '94%');
  pin.advance(300);
  assert.equal(badge.hidden, true);
});

test('mode, collapse, hide and close discard visible feedback and invalidate pending wheel replies', async () => {
  const transitions = {
    thumbnail: async pin => { await pin.setState(thumbnail); await pin.setState({ mode: 'full' }); },
    collapse: async pin => {
      await pin.setState({ collapsed: true, edge: 'right', effectInset: 0 });
      await pin.setState({ collapsed: false, effectInset: 10 });
    },
    visibility: async pin => {
      pin.document.hidden = true;
      pin.document.fire('visibilitychange');
      assert.equal(pin.surface.fire('wheel', { deltaY: 100 }).prevented, undefined);
      pin.document.hidden = false;
      pin.document.fire('visibilitychange');
      await flush();
    },
    close: async pin => { pin.nodes.get('close').fire('click'); await flush(); },
    pagehide: pin => pin.window.fire('pagehide'),
  };
  for (const [name, transition] of Object.entries(transitions)) {
    const late = deferred();
    const replies = [0.83, late.promise];
    const pin = await harness({ wheel: () => replies.shift() });
    const badge = pin.nodes.get('pin-wheel-zoom');
    pin.surface.fire('wheel', { deltaY: 100 });
    await flush();
    assert.equal(badge.hidden, false, name);
    pin.surface.fire('wheel', { deltaY: 100 });
    await transition(pin);
    assert.equal(badge.hidden, true, name);
    late.resolve(0.79);
    await flush();
    assert.equal(badge.hidden, true, name);
  }
});

const thumbnail = { mode: 'thumbnail', crop: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 } };
const approximately = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≠ ${expected}`);
const right = (pin, name, clientX, clientY, target) => pin.pointer(name, {
  clientX, clientY, target, button: name === 'move' ? -1 : 2, buttons: name === 'up' ? 0 : 2,
});
const pinCss = readFileSync(join('ui', 'pin.css'), 'utf8');
const cssRule = selector => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = pinCss.match(new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, 'm'));
  assert.ok(match, `Missing CSS rule: ${selector}`);
  return match[1];
};
const gripRegions = [
  [-1, -1, 'nwse'], [0, -1, 'ns'], [1, -1, 'nesw'], [-1, 0, 'ew'],
  [1, 0, 'ew'], [-1, 1, 'nesw'], [0, 1, 'ns'], [1, 1, 'nwse'],
];
const gripAt = (pin, [x, y, pinResize]) => {
  const box = pin.viewport.getBoundingClientRect();
  return { target: { dataset: { pinResize } },
    clientX: x < 0 ? box.left + 1 : x > 0 ? box.right - 1 : box.left + box.width / 2,
    clientY: y < 0 ? box.top + 1 : y > 0 ? box.bottom - 1 : box.top + box.height / 2 };
};
const thumbnailCorner = (pin, index = 0) => gripAt(pin, gripRegions[[0, 2, 5, 7][index]]);

test('title updates as plain text and collapsed state hides all but the edge strip', async () => {
  const { setState, nodes, body, surface, image, viewport } = await harness({ toolbar: 'compact' });
  const title = nodes.get('pin-title');
  const text = nodes.get('pin-title-text');
  const toolbar = nodes.get('toolbar');
  assert.equal(title.hidden, true);
  assert.equal(image.src, 'synthetic');
  const label = '<img src=x onerror=alert(1)>';
  await setState({ title: label });
  assert.equal(text.textContent, label);
  assert.equal(title.hidden, false);
  assert.equal(surface.getBoundingClientRect().top, 32);
  for (const edge of ['left', 'right', 'top', 'bottom']) {
    await setState({ edge, collapsed: true });
    assert.equal(body.attributes.has('data-collapsed'), true);
    assert.equal(body.dataset.edge, edge);
    for (const node of [toolbar, surface, viewport]) assert.equal(node.hidden, true);
    assert.equal(title.hidden, false);
    assert.equal(title.style.transform, '');
    assert.equal(text.hidden, false);
  }
  await setState({ title: '' });
  assert.equal(title.hidden, false);
  assert.equal(text.hidden, true);
  assert.equal(text.textContent, '');
  await setState({ collapsed: false, edge: null });
  assert.equal(title.hidden, true);
  for (const node of [toolbar, surface, viewport]) assert.equal(node.hidden, false);
});

test('renderer styles leave window padding clear and use horizontal, single-line captions on every edge', () => {
  for (const selector of [':root', 'body', 'main', '#toolbar', '#pin-title']) {
    assert.match(cssRule(selector), /background: transparent/);
  }
  assert.match(cssRule('main'), /outline: none/);
  const label = cssRule('#pin-title-text');
  assert.match(label, /white-space: nowrap/);
  assert.match(label, /color: #000;.*-webkit-text-stroke: 1\.6px #fff/s);
  assert.doesNotMatch(label, /text-overflow|overflow: hidden/);
  assert.doesNotMatch(cssRule('#pin-title-input'), /text-stroke|text-shadow/);
  const collapsed = cssRule('body[data-collapsed] #pin-title');
  assert.match(collapsed, /writing-mode: horizontal-tb/);
  assert.doesNotMatch(collapsed, /box-shadow|background/);
  assert.doesNotMatch(pinCss, /vertical-rl|vertical-lr/);
});

test('AC-32 the caption and its accessible name are separate, and editing saves the full text', async () => {
  const full = `${'测试'.repeat(16)}👩‍👩‍👧‍👦e\u0301`;
  const caption = { text: `${'测试'.repeat(12)}...`, left: 0, width: 400 };
  const pin = await harness({ state: { title: full, caption } });
  const text = pin.nodes.get('pin-title-text'), input = pin.nodes.get('pin-title-input');
  assert.equal(text.textContent, caption.text);
  assert.equal(text.attributes.get('aria-label'), full);
  for (const detail of [1, 2]) titleClick(pin, detail);
  pin.nodes.get('pin-title').fire('dblclick', { button: 0, target: text });
  await flush();
  assert.equal(text.hidden, true);
  assert.equal(input.value, full);
  await pin.setState({ caption: { text: '测...', left: 0, width: 40 } });
  assert.equal(input.value, full, 'live preference changes do not replace the input');
  pin.key('Enter');
  await flush();
  assert.deepEqual(pin.calls.filter(call => call[0] === 'title'),
    [['title', { kind: 'begin' }], ['title', { kind: 'save', title: full }]]);
  await pin.setState({ mode: 'thumbnail', edge: 'left', collapsed: true,
    caption: { text: '测...', left: 0, width: 150 } });
  assert.equal(text.textContent, '测...');
  assert.equal(text.attributes.get('aria-label'), full);
});

test('PT-026 focus is independent of shadow and border width does not change the fitted viewport', async () => {
  const pin = await harness({ state: { ...thumbnail, title: 'Synthetic', effectInset: 10 }, toolbar: 'compact' });
  pin.resize(224, 198);
  const has = flag => pin.body.attributes.has(`data-${flag}`);
  const noShadow = pin.viewport.getBoundingClientRect();
  assert.equal(has('thumbnail'), true);
  assert.equal(has('active'), false);
  assert.equal(has('shadow'), false);
  assert.equal(pin.body.style['--pin-effect-inset'], '10px');
  assert.equal(pin.surface.getBoundingClientRect().left, 10);
  assert.equal(pin.body.style['--pin-border-width'], '2px');
  await pin.setState({ active: true });
  await pin.setPinPreferences({ borderWidth: 6 });
  assert.equal(has('active'), true);
  assert.equal(has('thumbnail'), true);
  assert.equal(has('shadow'), false);
  assert.equal(pin.body.style['--pin-border-width'], '6px');
  assert.deepEqual(pin.viewport.getBoundingClientRect(), noShadow);
  await pin.setState({ mode: 'full' });
  assert.equal(has('active'), true);
  assert.equal(has('thumbnail'), false);
  assert.equal(has('shadow'), false);
  assert.equal(pin.body.style['--pin-border-width'], '6px');
  await pin.setState({ mode: 'thumbnail' });
  await pin.setPinPreferences({ shadow: true, borderWidth: 1 });
  assert.equal(has('active'), true);
  assert.equal(has('thumbnail'), true);
  assert.equal(has('shadow'), true);
  assert.equal(pin.body.style['--pin-border-width'], '1px');
  const painted = pin.viewport.getBoundingClientRect();
  assert.deepEqual(painted, noShadow);
  const captionOffset = parseFloat(pin.nodes.get('pin-title').style.transform.slice('translateY('.length));
  approximately(pin.surface.getBoundingClientRect().bottom + captionOffset, painted.bottom);
  await pin.setState({ active: false });
  assert.equal(has('active'), false);
  assert.equal(has('shadow'), true);
  assert.deepEqual(pin.viewport.getBoundingClientRect(), painted);
  await pin.setPinPreferences({ shadow: false });
  assert.equal(has('shadow'), false);
  assert.deepEqual(pin.viewport.getBoundingClientRect(), painted);
  await pin.setPinPreferences({ shadow: true });
  await pin.setState({ collapsed: true, edge: 'right', effectInset: 0 });
  for (const effect of ['active', 'thumbnail', 'shadow', 'image-resize']) assert.equal(has(effect), false);
  assert.equal(pin.body.style['--pin-effect-inset'], '0px');
  assert.equal(pin.nodes.get('pin-title').hidden, false);
});

test('PT-026 configurable outline and external shadows never fill the transparent image', () => {
  const viewport = cssRule('#pin-viewport');
  const ordinary = cssRule('body[data-shadow] #pin-viewport');
  const active = cssRule('body[data-active] #pin-viewport');
  const outline = cssRule('#pin-viewport::after');
  assert.match(cssRule('#pin-crop'), /overflow: hidden/);
  assert.match(viewport, /box-shadow: var\(--pin-focus-shadow, 0 0 transparent\), var\(--pin-ordinary-shadow, 0 0 transparent\)/);
  assert.match(ordinary, /--pin-ordinary-shadow:/);
  assert.match(active, /--pin-focus-shadow: 0 0 calc\(/);
  for (const rule of [viewport, ordinary, active, cssRule('#pin-crop'), outline]) {
    assert.doesNotMatch(rule, /background|filter|box-shadow:\s*inset/);
  }
  assert.doesNotMatch(active, /(^|\s)inset(\s|;)/);
  assert.match(cssRule('body[data-thumbnail] #pin-viewport::after'), /border: var\(--pin-border-width\) dashed/);
  assert.match(cssRule('body[data-active]:not([data-thumbnail]) #pin-viewport::after'), /border: var\(--pin-border-width\) solid/);
  assert.match(cssRule('#pin-selection'), /border: var\(--pin-border-width\) solid/);
});

test('PT-026 eight grips follow the fitted image with native capped bands and no center hit target', () => {
  const html = readFileSync(join('ui', 'pin.html'), 'utf8');
  const grips = [...html.matchAll(/<i data-pin-resize="(\w+)"><\/i>/g)].map(([, direction]) => direction);
  assert.deepEqual(grips, gripRegions.map(region => region[2]));
  assert.match(cssRule('#pin-viewport'), /pointer-events: none/);
  const grid = cssRule('#pin-grips');
  const band = /min\(var\(--pin-grip-band\), 25%\)/g;
  assert.equal([...grid.matchAll(band)].length, 4);
  assert.match(grid, /position: absolute; inset: 0/);
  assert.match(cssRule('#pin-viewport'), /--pin-grip-band: 6px/);
  assert.match(cssRule('body[data-thumbnail] #pin-viewport'), /--pin-grip-band: 12px/);
  assert.match(cssRule('#pin-images'), /inset: min\(var\(--pin-grip-band\), 25%\)/);
  assert.match(cssRule('body[data-thumbnail] #pin-grips > i, body[data-image-resize] #pin-grips > i'), /pointer-events: auto/);
  assert.match(cssRule('#pin-grips > :nth-child(5)'), /grid-column: 3/);
  for (const direction of ['nwse', 'nesw', 'ns', 'ew']) {
    assert.ok(cssRule(`[data-pin-resize="${direction}"]`).includes(`cursor: ${direction}-resize`));
  }
  const thumbnailMark = cssRule('body[data-thumbnail] #pin-corners > i');
  assert.match(thumbnailMark, /width: min\(8px, 20%\); height: min\(8px, 20%\)/);
  assert.match(thumbnailMark, /--pin-corner-stroke: min\(var\(--pin-border-width\), 2px\)/);
  for (const [index, [y, x]] of [['top', 'left'], ['top', 'right'], ['bottom', 'left'], ['bottom', 'right']].entries()) {
    const position = cssRule(`#pin-corners > :nth-child(${index + 1})`);
    assert.ok(position.includes(`${y}: 0;`) && position.includes(`${x}: 0;`));
  }
});

test('wheel readout is a hidden-by-default passive overlay inside the image viewport', () => {
  const html = readFileSync(join('ui', 'pin.html'), 'utf8');
  assert.match(html, /id="pin-viewport"[^>]*>\s*<div id="pin-crop">[\s\S]*<output id="pin-wheel-zoom"[^>]*hidden><\/output>\s*<\/div>/);
  const badge = cssRule('#pin-wheel-zoom');
  assert.match(badge, /position: absolute/);
  assert.match(badge, /top: 4px; left: 4px/);
  assert.match(badge, /pointer-events: none/);
});

test('PT-026 thumbnail obeys the native scale when the shell rounds a fractional crop outward', async () => {
  const pin = await harness({ image: [101, 51], state: { mode: 'thumbnail', zoom: 0.6135 } });
  pin.resize(62, 32);
  const fitted = pin.viewport.getBoundingClientRect();
  approximately(fitted.width, 101 * 0.6135);
  approximately(fitted.height, 51 * 0.6135);
  approximately(fitted.left, (62 - fitted.width) / 2);
  approximately(fitted.top, (32 - fitted.height) / 2);
});

test('PT-026 thumbnail suppresses zoom and asks native whether a plain middle press may move it', async () => {
  const pin = await harness({ toolbar: 'compact', state: { ...thumbnail, imageResize: false },
    mouse: { drag: false }, dragToken: null });
  const zoomIn = pin.nodes.get('zoom-in');
  const zoomOut = pin.nodes.get('zoom-out');
  assert.equal(zoomIn.hidden, true);
  assert.equal(zoomOut.hidden, true);
  zoomIn.fire('click'); zoomOut.fire('click');
  pin.surface.fire('wheel', { deltaY: 100 });
  pin.pointer('down', { clientX: 100, clientY: 75 });
  pin.pointer('move', { clientX: 120, clientY: 75 });
  await pin.frame();
  assert.equal(pin.surface.classList.has('dragging'), false);
  pin.pointer('up', { clientX: 120, clientY: 75 });
  await flush();
  assert.deepEqual(pin.calls, [['begin']]);
  await pin.setState({ mode: 'full' });
  assert.equal(zoomIn.hidden, false);
  zoomIn.fire('click');
  pin.surface.fire('wheel', { deltaY: 100 });
  assert.deepEqual(pin.calls, [['begin'], ['control', 'zoom-in'], ['wheel', -1]]);

  const movable = await harness({ state: thumbnail });
  movable.pointer('down', { clientX: 100, clientY: 70 });
  movable.pointer('move', { clientX: 120, clientY: 70 });
  await movable.frame();
  assert.equal(movable.surface.classList.has('dragging'), true);
  movable.pointer('up', { clientX: 120, clientY: 70 });
  await flush();
  assert.deepEqual(movable.calls, [['begin'], ['update', 'token'], ['end', 'token', true]]);
});

test('PT-026 corner resize with movement disabled continues through native viewport and crop updates', async () => {
  const pin = await harness({ state: { ...thumbnail, imageResize: false }, mouse: { drag: false } });
  pin.resize(220, 110);
  const corner = thumbnailCorner(pin, 3);
  approximately(pin.viewport.getBoundingClientRect().width, 220);
  pin.pointer('down', corner);
  assert.equal(pin.surface.attributes.get('data-pin-resize'), 'nwse');
  pin.pointer('move', { clientX: corner.clientX + 20, clientY: corner.clientY - 10 });
  await pin.frame();
  pin.resize(264, 99);
  await pin.setState({ crop: { ...thumbnail.crop, width: 0.6, height: 0.45 } });
  const fitted = pin.viewport.getBoundingClientRect();
  approximately(fitted.width, 264);
  approximately(fitted.height, 99);
  assert.equal(pin.surface.captured, 1);
  assert.equal(pin.surface.classList.has('dragging'), false);
  pin.pointer('move', { clientX: corner.clientX + 40, clientY: corner.clientY - 10 });
  await pin.frame();
  pin.pointer('up', { clientX: corner.clientX + 40, clientY: corner.clientY - 10 });
  await flush();
  assert.equal(pin.surface.attributes.has('data-pin-resize'), false);
  assert.deepEqual(pin.calls, [['begin'], ['update', 'token'], ['update', 'token'], ['end', 'token', true]]);
});

test('PT-026 changing mode releases corner capture and cancels a late native drag token', async () => {
  const token = deferred();
  const pin = await harness({ state: thumbnail, mouse: { drag: false }, dragToken: token.promise });
  const corner = thumbnailCorner(pin);
  pin.pointer('down', corner);
  pin.pointer('move', { clientX: corner.clientX + 10, clientY: corner.clientY + 10 });
  await pin.frame();
  await pin.setState({ mode: 'full' });
  assert.equal(pin.surface.captured, null);
  assert.equal(pin.surface.attributes.has('data-pin-resize'), false);
  token.resolve('late');
  await flush();
  assert.deepEqual(pin.calls, [['begin'], ['end', 'late', false]]);
});

test('PT-026 no edge or corner press can double-click close in either resize mode, but clean center presses can', async () => {
  for (const state of [thumbnail, { imageResize: true }]) {
    // A native refusal still isn't a clean click. Use a 32 DIP visible image with a thick outline.
    const side = state.mode === 'thumbnail' ? 64 : 32;
    const pin = await harness({ image: [side, side], state: { ...state, zoom: 1, effectInset: 10 },
      pin: { borderWidth: 6 }, mouse: { drag: false }, dragToken: null });
    pin.resize(52, 52);
    assert.equal(pin.viewport.getBoundingClientRect().width, 32);
    const center = { clientX: 26, clientY: 26 };
    const click = (detail, location) => {
      pin.pointer('down', location);
      assert.equal(pin.surface.attributes.get('data-pin-resize'), location.target?.dataset.pinResize);
      // Capture retargets up/click to the surface, even with no movement.
      pin.pointer('up', { clientX: location.clientX, clientY: location.clientY });
      assert.equal(pin.surface.attributes.has('data-pin-resize'), false);
      pin.surface.fire('click', { detail });
    };
    const dblclick = (first, second) => {
      click(1, first); click(2, second);
      pin.surface.fire('dblclick', { button: 0 });
    };
    for (const region of gripRegions) {
      const grip = gripAt(pin, region);
      dblclick(grip, grip);
      dblclick(center, grip);
      dblclick(grip, center);
    }
    await flush();
    assert.equal(pin.calls.some(([kind]) => kind === 'control'), false);
    dblclick(center, center);
    await flush();
    assert.deepEqual(pin.calls.filter(([kind]) => kind === 'control'), [['control', 'double-click-close']]);
  }
});

test('caption starts at the fitted image bottom with or without letterbox space across aspects and zooms', async () => {
  for (const image of [[801, 113], [113, 801], [301, 301]]) {
    const pin = await harness({ image, toolbar: 'compact' });
    const title = pin.nodes.get('pin-title');
    for (const [width, imageHeight] of [[84, 72], [160, 240], [400, 130]]) {
      for (const crop of [{ x: 0, y: 0, width: 1, height: 1 }, { x: 0.15, y: 0.2, width: 0.8, height: 0.25 }]) {
        await pin.setState({ title: '', collapsed: false, crop, mode: crop.width === 1 ? 'full' : 'thumbnail' });
        pin.resize(width, imageHeight + 32);
        assert.equal(title.hidden, true);
        const untitled = pin.viewport.getBoundingClientRect();
        pin.resize(width, imageHeight + 54); // Native adds back the caption row at the same zoom.
        await pin.setState({ title: 'Synthetic' });
        const titled = pin.viewport.getBoundingClientRect();
        assert.deepEqual(titled, untitled);
        const offset = title.style.transform ? parseFloat(title.style.transform.slice('translateY('.length)) : 0;
        approximately(pin.surface.getBoundingClientRect().bottom + offset, titled.bottom);
        approximately(titled.width / titled.height, image[0] * crop.width / (image[1] * crop.height));
        assert.ok(titled.width <= width + 1e-9 && titled.height <= imageHeight + 1e-9);
      }
    }
  }
});

test('inline rename waits for native approval and uses the actual saved title even when hidden in presentation', async () => {
  const begin = deferred();
  const { key, beginTitle, calls, nodes, setState, document, surface } = await harness({
    editTitle: edit => edit.kind === 'begin' ? begin.promise : { kind: 'cancelled' },
  });
  const input = nodes.get('pin-title-input');
  const caption = nodes.get('pin-title');
  const text = nodes.get('pin-title-text');
  key('F2');
  assert.deepEqual(calls, []); // F2 is owned by native, never emulated by an arbitrary DOM key event.
  const pending = beginTitle();
  await beginTitle();
  assert.deepEqual(calls, [['title', { kind: 'begin' }]]);
  assert.equal(caption.hidden, true);
  assert.equal(input.hidden, true);
  begin.resolve({ kind: 'editing', title: 'Hidden saved title' });
  await pending;
  assert.equal(input.value, 'Hidden saved title');
  assert.equal(caption.hidden, false);
  assert.equal(input.hidden, false);
  assert.equal(text.hidden, true);
  assert.equal(document.activeElement, input);
  assert.equal(input.selected, true);
  input.value = 'Unsaved';
  await setState({ title: 'Updated elsewhere', zoom: 2 });
  assert.equal(input.value, 'Unsaved');
  assert.equal(key('Escape').prevented, true);
  await flush();
  assert.deepEqual(calls, [['title', { kind: 'begin' }], ['title', { kind: 'cancel' }]]);
  assert.equal(input.hidden, true);
  assert.equal(input.value, '');
  assert.equal(text.hidden, false);
  assert.equal(text.textContent, 'Updated elsewhere');
  assert.equal(document.activeElement, surface);
  const refused = await harness({ editTitle: () => ({ kind: 'failed', message: 'Not available' }) });
  await refused.beginTitle();
  assert.equal(refused.nodes.get('pin-title-input').hidden, true);
  assert.equal(refused.nodes.get('pin-error').textContent, 'Not available');
  assert.equal(refused.nodes.get('pin-title').hidden, true);
});

test('Enter commits once outside IME composition and saving an empty action title removes the row', async () => {
  const pin = await harness({ state: { title: 'Old title' } });
  const input = pin.nodes.get('pin-title-input');
  await pin.beginTitle();
  assert.equal(input.value, 'Old title');
  input.value = '';
  input.fire('compositionstart');
  assert.equal(pin.key('Enter').prevented, undefined);
  assert.equal(pin.key('Escape').prevented, undefined);
  input.fire('compositionend');
  assert.equal(pin.key('Enter', { isComposing: true }).prevented, undefined);
  assert.equal(pin.key('Enter', { keyCode: 229 }).prevented, undefined);
  assert.equal(pin.key('Enter', { repeat: true }).prevented, true);
  assert.deepEqual(pin.calls, [['title', { kind: 'begin' }]]);
  assert.equal(pin.key('Enter').prevented, true);
  assert.equal(input.readOnly, true);
  pin.key('Enter');
  pin.key('Escape');
  await flush();
  assert.deepEqual(pin.calls, [['title', { kind: 'begin' }], ['title', { kind: 'save', title: '' }]]);
  assert.equal(input.hidden, true);
  assert.equal(pin.nodes.get('pin-title').hidden, true);
});

test('rename failures keep the typed value and allow another explicit attempt', async () => {
  let attempts = 0;
  const pin = await harness({ editTitle(edit) {
    if (edit.kind === 'begin') return { kind: 'editing', title: '' };
    if (edit.kind === 'cancel') return { kind: 'cancelled' };
    if (++attempts === 1) return { kind: 'failed', message: '<strong>Try again</strong>' };
    throw new Error('synthetic IPC failure');
  } });
  const input = pin.nodes.get('pin-title-input');
  const alert = pin.nodes.get('pin-title-error');
  await pin.beginTitle();
  assert.equal(input.value, '');
  input.value = 'Keep my edit';
  pin.key('Enter');
  await flush();
  assert.equal(input.value, 'Keep my edit');
  assert.equal(input.hidden, false);
  assert.equal(input.readOnly, false);
  assert.equal(alert.textContent, '<strong>Try again</strong>');
  assert.equal(input.attributes.get('aria-invalid'), 'true');
  input.fire('input');
  assert.equal(alert.hidden, true);
  assert.equal(input.attributes.has('aria-invalid'), false);
  pin.key('Enter');
  await flush();
  assert.equal(input.value, 'Keep my edit');
  assert.equal(alert.hidden, false);
  pin.key('Escape');
  await flush();
  assert.equal(input.value, '');
  assert.equal(alert.hidden, true);
  assert.equal(pin.calls.filter(([, edit]) => edit.kind === 'save').length, 2);
});

test('rename cancels an existing crop preview and never captures editor or photo gestures', async () => {
  const pin = await harness({ state: thumbnail });
  right(pin, 'down', 50, 50);
  right(pin, 'move', 100, 80);
  assert.equal(pin.nodes.get('pin-selection').hidden, false);
  await pin.beginTitle();
  assert.equal(pin.nodes.get('pin-selection').hidden, true);
  assert.equal(pin.surface.captured, null);
  right(pin, 'up', 100, 80);
  for (const target of [pin.surface, pin.nodes.get('pin-title')]) {
    pin.pointer('down', { shiftKey: true }, target);
    pin.pointer('move', { clientX: 70, clientY: 70 }, target);
    pin.pointer('up', {}, target);
    pin.pointer('down', { button: 2, buttons: 2 }, target);
    pin.pointer('up', { button: 2 }, target);
    assert.notEqual(target.captured, 1);
  }
  pin.surface.fire('wheel', { deltaY: 100 });
  pin.surface.fire('dblclick', { button: 0 });
  pin.key('ContextMenu');
  await flush();
  assert.deepEqual(pin.calls, [['title', { kind: 'begin' }]]);
  pin.key('Escape');
  await flush();
  pin.surface.fire('wheel', { deltaY: 100 });
  assert.deepEqual(pin.calls.slice(1), [['title', { kind: 'cancel' }]]);
  await pin.setState({ mode: 'full' });
  pin.surface.fire('wheel', { deltaY: 100 });
  assert.deepEqual(pin.calls.slice(1), [['title', { kind: 'cancel' }], ['wheel', -1]]);
});

test('hidden, blurred, collapsed and closed pins never attach a late editor or retain a draft', async () => {
  for (const transition of [
    pin => { pin.document.hidden = true; pin.document.fire('visibilitychange'); },
    pin => pin.window.fire('blur'),
    pin => pin.setState({ collapsed: true, edge: 'right' }),
    pin => pin.window.fire('pagehide'),
  ]) {
    const begin = deferred();
    const pin = await harness({
      editTitle: edit => edit.kind === 'begin' ? begin.promise : { kind: 'cancelled' },
    });
    const pending = pin.beginTitle();
    await transition(pin);
    begin.resolve({ kind: 'editing', title: 'Stale title' });
    await pending;
    const input = pin.nodes.get('pin-title-input');
    assert.equal(input.hidden, true);
    assert.equal(input.value, '');
    assert.notEqual(pin.document.activeElement, input);
  }
  const save = deferred();
  const pin = await harness({
    editTitle: edit => edit.kind === 'save' ? save.promise
      : edit.kind === 'begin' ? { kind: 'editing', title: 'Latest title' } : { kind: 'cancelled' },
  });
  await pin.beginTitle();
  const input = pin.nodes.get('pin-title-input');
  input.value = 'Stale draft';
  pin.key('Enter');
  pin.document.hidden = true;
  pin.document.fire('visibilitychange');
  assert.equal(input.value, '');
  assert.equal(input.hidden, true);
  pin.document.hidden = false;
  pin.document.fire('visibilitychange');
  await pin.beginTitle();
  save.resolve({ kind: 'failed', message: 'Late failure' });
  await flush();
  assert.equal(input.value, 'Latest title');
  assert.equal(input.hidden, false);
  assert.equal(input.readOnly, false);
  assert.equal(pin.nodes.get('pin-title-error').hidden, true);
});

test('the explicit close button clears the editor and sends only one native close', async () => {
  const pin = await harness({ toolbar: 'compact' });
  await pin.beginTitle();
  const input = pin.nodes.get('pin-title-input');
  input.value = 'Discard on close';
  const close = pin.nodes.get('close');
  close.fire('click');
  close.fire('click');
  assert.equal(input.value, '');
  assert.equal(input.hidden, true);
  await flush();
  assert.deepEqual(pin.calls, [['title', { kind: 'begin' }], ['title', { kind: 'cancel' }], ['control', 'close']]);
});

test('a double-click queued behind drag cleanup cannot close a pin after a rename transition', async () => {
  const cleanup = deferred();
  const pin = await harness({ endDrag: cleanup.promise });
  for (const detail of [1, 2]) {
    pin.pointer('down'); pin.pointer('up'); pin.surface.fire('click', { detail });
  }
  pin.surface.fire('dblclick', { button: 0 });
  await pin.beginTitle();
  pin.key('Escape');
  await flush();
  cleanup.resolve();
  await flush();
  assert.equal(pin.calls.some(([action]) => action === 'control'), false);
});

const titleClick = (pin, detail, name = 'pin-title-text') => {
  const caption = pin.nodes.get('pin-title');
  const target = pin.nodes.get(name);
  pin.pointer('down', { target }, caption);
  pin.pointer('up', { target }, caption);
  caption.fire('click', { detail, target });
};

test('PT-026 title double-click waits for drag cleanup and uses native rename, never close', async () => {
  const cleanup = deferred();
  const pin = await harness({ state: { title: 'Synthetic' }, endDrag: cleanup.promise });
  const caption = pin.nodes.get('pin-title');
  const text = pin.nodes.get('pin-title-text');
  const input = pin.nodes.get('pin-title-input');
  pin.pointer('down', { target: text }, caption);
  assert.equal(text.captured, 1);
  pin.pointer('up', { target: text }, caption);
  caption.fire('click', { detail: 1, target: text });
  titleClick(pin, 2);
  caption.fire('dblclick', { button: 0, target: text });
  await flush();
  assert.equal(input.hidden, true);
  assert.equal(pin.calls.some(([kind]) => kind === 'title'), false);
  cleanup.resolve();
  await flush();
  assert.deepEqual(pin.calls.filter(([kind]) => kind === 'title' || kind === 'control'), [['title', { kind: 'begin' }]]);
  assert.equal(pin.document.activeElement, input);
  assert.equal(input.value, 'Synthetic');
  for (const detail of [1, 2]) titleClick(pin, detail, 'pin-title-input');
  caption.fire('dblclick', { button: 0, target: input });
  await flush();
  assert.equal(pin.calls.filter(([kind]) => kind === 'title').length, 1);
});

test('PT-026 collapsed tabs, title padding and drag gestures cannot rename; title right-click remains a menu', async () => {
  const pin = await harness({ state: { title: 'Synthetic', edge: 'right', collapsed: true } });
  const caption = pin.nodes.get('pin-title');
  const text = pin.nodes.get('pin-title-text');
  for (const detail of [1, 2]) titleClick(pin, detail);
  caption.fire('dblclick', { button: 0, target: text });
  await pin.setState({ collapsed: false, edge: null });
  for (const detail of [1, 2]) titleClick(pin, detail, 'pin-title');
  caption.fire('dblclick', { button: 0, target: caption });
  pin.pointer('down', { target: text }, caption);
  pin.pointer('move', { target: text, clientX: 42 }, caption);
  await pin.frame();
  pin.pointer('up', { target: text, clientX: 42 }, caption);
  caption.fire('click', { detail: 1, target: text });
  titleClick(pin, 2);
  caption.fire('dblclick', { button: 0, target: text });
  pin.pointer('down', { target: text, button: 2, buttons: 2 }, caption);
  pin.pointer('up', { target: text, button: 2 }, caption);
  await flush();
  assert.equal(pin.calls.some(([kind]) => kind === 'title'), false);
  assert.ok(pin.calls.some(([kind]) => kind === 'update'));
  assert.deepEqual(pin.calls.filter(([kind]) => kind === 'control'), [['control', 'menu']]);
});

test('thumbnail selection clips a reversed drag to the same fitted odd-aspect viewport the preview paints', async () => {
  const pin = await harness({ image: [347, 113], toolbar: 'compact',
    state: { ...thumbnail, title: 'Synthetic', zoom: 200 / (347 * thumbnail.crop.width) } });
  pin.resize(200, 140); // 86 DIP available for the image
  const box = pin.viewport.getBoundingClientRect();
  const mark = pin.nodes.get('pin-selection');
  approximately(box.width, 200);
  approximately(box.height, 200 * 113 / 347);
  approximately(box.top, 32 + (86 - box.height) / 2);
  approximately(parseFloat(pin.image.style.width), 200);
  approximately(parseFloat(pin.image.style.left), -50);
  right(pin, 'down', 150, box.top + box.height * 0.625);
  assert.equal(pin.document.fire('contextmenu', { button: 2 }).prevented, true);
  right(pin, 'move', -20, box.top + box.height * 0.125);
  assert.equal(mark.hidden, false);
  for (const [key, value] of [['left', 0], ['top', 12.5], ['width', 75], ['height', 50]]) {
    approximately(parseFloat(mark.style[key]), value);
  }
  assert.deepEqual(pin.calls, []);
  right(pin, 'up', -20, box.top + box.height * 0.125);
  assert.equal(pin.document.fire('contextmenu', { button: 2 }).prevented, true);
  assert.equal(mark.hidden, true);
  await flush();
  assert.equal(pin.calls.length, 1);
  const [[call, edit]] = pin.calls;
  assert.equal(call, 'crop');
  assert.equal(edit.kind, 'select');
  for (const [key, value] of [['x', 0], ['y', 0.125], ['width', 0.75], ['height', 0.5]]) approximately(edit[key], value);
});

test('plain right-click opens a menu in either mode; full and letterbox drags select nothing', async () => {
  const pin = await harness(); // full mode is also refused by the backend crop guard
  right(pin, 'down', 50, 40);
  right(pin, 'move', 100, 90);
  right(pin, 'up', 100, 90);
  assert.equal(pin.document.fire('contextmenu', { button: 2 }).prevented, true);
  right(pin, 'down', 50, 40);
  right(pin, 'up', 50, 40);
  await pin.setState(thumbnail);
  right(pin, 'down', 20, 5); // padding above the fitted image
  right(pin, 'up', 50, 50);
  right(pin, 'down', 90, 40);
  right(pin, 'up', 91, 41);
  await flush();
  assert.deepEqual(pin.calls, [['control', 'menu'], ['control', 'menu']]);
});

test('Shift-left at a thumbnail corner pans instead of resizing and does not count toward double-click close', async () => {
  const pin = await harness({ state: thumbnail, mouse: { drag: false }, dragToken: null });
  const corner = thumbnailCorner(pin);
  const end = { clientX: corner.clientX + 50, clientY: corner.clientY + 25 };
  pin.pointer('down', { ...corner, shiftKey: true });
  pin.pointer('move', end);
  assert.equal(pin.surface.classList.has('panning'), true);
  approximately(parseFloat(pin.image.style.left), -25);
  approximately(parseFloat(pin.image.style.top), -25);
  await pin.frame();
  assert.deepEqual(pin.calls, []);
  pin.pointer('up', end);
  pin.surface.fire('click', { detail: 1 });
  pin.pointer('down'); pin.pointer('up');
  pin.surface.fire('click', { detail: 2 });
  pin.surface.fire('dblclick', { button: 0 });
  await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(pin.calls)), [['crop', { kind: 'pan', dx: 0.25, dy: 0.25 }], ['begin']]);
  assert.equal(pin.surface.classList.has('panning'), false);
});

test('right-drag at a thumbnail corner still selects the crop instead of resizing', async () => {
  const pin = await harness({ state: thumbnail });
  const { clientX, clientY, target } = thumbnailCorner(pin);
  right(pin, 'down', clientX, clientY, target);
  right(pin, 'move', clientX + 50, clientY + 25);
  assert.equal(pin.surface.classList.has('selecting'), true);
  assert.equal(pin.nodes.get('pin-selection').hidden, false);
  right(pin, 'up', clientX + 50, clientY + 25);
  await flush();
  assert.deepEqual(pin.calls.map(([kind, edit]) => [kind, edit?.kind]), [['crop', 'select']]);
});

test('capture loss, viewport resize, hide and state changes discard a pending crop gesture', async () => {
  const pin = await harness({ state: thumbnail });
  for (const cancel of [
    () => pin.surface.fire('lostpointercapture', { pointerId: 1 }),
    () => pin.resize(220, 140),
    () => { pin.document.hidden = true; pin.document.fire('visibilitychange'); pin.document.hidden = false; },
    () => pin.setState({ crop: { ...thumbnail.crop, x: 0.1 } }),
  ]) {
    right(pin, 'down', 50, 50);
    right(pin, 'move', 100, 80);
    assert.equal(pin.nodes.get('pin-selection').hidden, false);
    await cancel();
    assert.equal(pin.nodes.get('pin-selection').hidden, true);
    assert.equal(pin.surface.captured, null);
    right(pin, 'up', 100, 80);
  }
  await flush();
  assert.deepEqual(pin.calls, []);
});

test('docked hover reports mouse presence without focus or child transitions', async () => {
  const pin = await harness({ state: { edge: 'left', collapsed: true } });
  const mouse = { pointerType: 'mouse' };
  pin.root.fire('pointerenter', { pointerType: 'touch' });
  pin.root.fire('pointerenter', mouse);
  pin.root.fire('pointerenter', mouse);
  await pin.setState({ collapsed: false });
  pin.surface.fire('pointerleave', mouse);
  pin.root.fire('pointerleave', mouse);
  await pin.setState({ edge: null });
  pin.root.fire('pointerenter', mouse);
  assert.deepEqual(pin.calls, [['control', 'edge-enter'], ['control', 'edge-leave']]);
});

test('menu key and Shift+F10 open the native menu, without browser-default or repeat requests', async () => {
  const { document, calls } = await harness();
  assert.equal(document.fire('keydown', { key: 'F10' }).prevented, undefined);
  assert.equal(document.fire('keydown', { key: 'ContextMenu' }).prevented, true);
  assert.equal(document.fire('contextmenu', { button: 0 }).prevented, true);
  document.fire('keydown', { key: 'ContextMenu', repeat: true });
  assert.equal(document.fire('keydown', { key: 'F10', shiftKey: true }).prevented, true);
  await flush();
  assert.deepEqual(calls, [['control', 'menu'], ['control', 'menu']]);
});
