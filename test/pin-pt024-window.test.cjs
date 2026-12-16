'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { pinStateChanged, pinTitleEditRequested } = require('../dist/protocol');
const { displayedImageBounds, pinShadowInset } = require('../dist/pin-geometry');

async function harness(platform = 'win32', withScope = false) {
  const main = { id: 1, bounds: { x: 0, y: 0, width: 1200, height: 940 },
    workArea: { x: 0, y: 0, width: 1200, height: 900 } };
  let point = { x: 400, y: 420 }, displays = [main], now = 0, failShrink = false, nextLoad;
  const timers = new Set(), windows = [], hosts = [], menus = [], nativeShows = [], userCloses = [], rendererErrors = [];
  const scopePreviews = [];
  const saved = new Map(), attachmentReads = [], clipboardWrites = [], snapshots = [];
  class Window extends EventEmitter {
    constructor(options) {
      super();
      const { x, y, width, height, alwaysOnTop, resizable } = options;
      this.options = options;
      this.bounds = { x, y, width, height };
      this.top = alwaysOnTop;
      this.resizable = resizable;
      this.loading = nextLoad ?? Promise.resolve();
      nextLoad = undefined;
      this.sent = [];
      this.boundsWrites = 0;
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler() {}, send: (...args) => this.sent.push(args),
      });
      windows.push(this);
    }
    loadFile() { return this.loading; }
    getNativeWindowHandle() { return this; }
    showInactive() { if (!this.visible) { this.visible = true; this.emit('show'); } }
    hide() { if (this.visible) { this.visible = false; this.blur(); this.emit('hide'); } }
    isDestroyed() { return !!this.destroyed; }
    isVisible() { return !!this.visible; }
    setVisibleOnAllWorkspaces() {}
    isFocused() { return !!this.focused; }
    focus() { this.setFocused(true); }
    blur() { this.setFocused(false); }
    setFocused(focused) {
      if (focused === this.isFocused()) return;
      if (focused) windows.filter(other => other !== this).forEach(other => other.blur());
      this.focused = focused;
      this.emit(focused ? 'focus' : 'blur');
    }
    isMinimized() { return !!this.minimized; }
    isAlwaysOnTop() { return this.top; }
    setAlwaysOnTop(top) { this.top = top; }
    setAspectRatio(ratio, extra) { this.aspect = { ratio, extra }; }
    setMinimumSize(width, height) { this.minimum = { width, height }; }
    isResizable() { return this.resizable; }
    setResizable(resizable) { this.resizable = resizable; }
    getBounds() { return { ...this.bounds }; }
    getContentBounds() { return this.getBounds(); }
    setPosition(x, y) { Object.assign(this.bounds, { x, y }); }
    setShape(rects) { this.shape = structuredClone(rects); }
    setBounds(bounds) {
      this.boundsWrites++;
      this.bounds = { ...bounds, width: Math.max(bounds.width, this.minimum.width, failShrink ? 150 : 1),
        height: Math.max(bounds.height, this.minimum.height, failShrink ? 130 : 1) };
      this.emit('resize');
    }
    close() { this.destroy(); }
    destroy() { this.destroyed = true; this.blur(); this.emit('closed'); }
  }
  const electron = {
    BaseWindow: class extends Window {
      constructor(options) { super(options); hosts.push(windows.pop()); }
    },
    BrowserWindow: Window,
    screen: {
      getPrimaryDisplay: () => main, getAllDisplays: () => displays, getCursorScreenPoint: () => ({ ...point }),
      getDisplayNearestPoint: p => displays.find(({ bounds }) => p.x >= bounds.x && p.x < bounds.x + bounds.width) ?? main,
      getDisplayMatching: b => displays.find(({ bounds }) => b.x >= bounds.x && b.x < bounds.x + bounds.width) ?? main,
    },
    Menu: { buildFromTemplate(items) {
      return { items, popup({ window, callback }) { this.host = window; this.dismiss = callback; menus.push(this); },
        closePopup() { this.dismiss(); } };
    } },
    nativeImage: { createFromBuffer: bytes => ({ bytes, isEmpty: () => !bytes.length }) },
    clipboard: { writeImage: image => clipboardWrites.push([...image.bytes]) },
  };
  const exports = {}, dist = resolve('dist');
  const helper = {};
  runInNewContext(readFileSync(resolve(dist, 'image-clipboard.js'), 'utf8'), {
    exports: helper, Buffer, require: name => { assert.equal(name, 'electron'); return electron; },
  });
  runInNewContext(readFileSync(resolve(dist, 'pins.js'), 'utf8'), {
    exports, __dirname: dist, process: { platform }, Buffer,
    console: { ...console, error: (...args) => rendererErrors.push(args) },
    performance: { now: () => now },
    setTimeout(callback, delay) {
      const timer = { at: now + delay, callback, unref() {} };
      timers.add(timer);
      return timer;
    },
    clearTimeout: timer => timers.delete(timer),
    require(name) {
      if (name === 'electron') return electron;
      if (name === './image-clipboard') return helper;
      if (name === './pin-scope-preview') return { openScopePreview() {
        const view = { closed: false, updates: [] };
        scopePreviews.push(view);
        return {
          update: (rows, selected, painted) => { view.updates.push({ rows, selected }); painted(); },
          close: () => { view.closed = true; },
        };
      } };
      if (name === './pin-scope-switch') {
        const scopeModule = require(resolve(dist, name));
        return { ...scopeModule, PinScopeSwitch: class extends scopeModule.PinScopeSwitch {
          constructor(...args) { super(...args, {
            now: () => now,
            every(delay, callback) {
              const timer = { at: now + delay, callback() {
                timer.at = now + delay;
                timers.add(timer);
                callback();
              } };
              timers.add(timer);
              return () => timers.delete(timer);
            },
          }); }
        } };
      }
      if (name === './windows-pin-display') return { WindowsPinDisplay: {
        async create() { return { show: (handle, top) => nativeShows.push({ handle, top }) }; },
      } };
      return name.startsWith('./') ? require(resolve(dist, name)) : require(name);
    },
  });
  let prefs = { pin: { toolbar: 'none', alwaysOnTop: true, closeKey: 'Escape', shadow: false, borderWidth: 2,
    thumbnailWidth: 280, thumbnailHeight: 200 },
    mouse: { drag: true, doubleClickClose: true, wheelZoom: true, wheelStepPercent: 10 } };
  let modeKey = null, imageKeys = {};
  const scope = { session: 'db1', projects: [], projectOf: new Map(), due: [], followUp: [], focus: [] };
  const core = new exports.PinWindows(() => {}, () => prefs, () => {}, id => userCloses.push(id),
    () => ({ closeKeys: prefs.pin.closeKey ? [prefs.pin.closeKey] : [], modeKey, ...imageKeys }), {
      list: taskId => saved.get(taskId)?.map(record => record.attachmentId) ?? [],
      read(taskId, id) {
        attachmentReads.push([taskId, id]);
        return saved.get(taskId)?.find(record => record.attachmentId === id) ?? null;
      },
    }, withScope ? {
      session: () => scope.session,
      projects: () => scope.projects,
      projectOf: id => scope.projectOf.get(id),
      todayIds: () => new Set([...scope.due, ...scope.followUp, ...scope.focus]),
      countsByProject: ids => {
        const open = new Set(ids), groups = new Map();
        for (const [task, project] of scope.projectOf) {
          const group = groups.get(project) ?? { opened: 0, total: 0 };
          group.total++;
          if (open.has(task)) group.opened++;
          groups.set(project, group);
        }
        return groups;
      },
    } : undefined, () => snapshots.push(structuredClone(core.openSnapshot())));
  await core.initialize();
  const aim = (x, y) => { point = { x, y }; };
  function move(window, x, y, commit = true) {
    const { x: oldX, y: oldY } = window.getBounds();
    aim(oldX + 45, oldY + 45);
    window.webContents.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' });
    const token = core.beginDrag(window.webContents);
    assert.ok(token, 'synthetic native press acquired a drag token');
    aim(x + 45, y + 45);
    assert.equal(core.updateDrag(window.webContents, token), true);
    core.endDrag(window.webContents, token, commit);
  }
  return { core, aim, move, timers, menus, nativeShows, windows, hosts, userCloses, rendererErrors, scope,
    saved, attachmentReads, clipboardWrites, scopePreviews, snapshots,
    workbench: () => new Window({}),
    deferLoad() { const { promise, resolve } = Promise.withResolvers(); nextLoad = promise; return resolve; },
    addDisplay(display) { displays.push(display); },
    get primary() { return main; },
    unplug() { displays = [main]; core.recover(); },
    deniedShrink() { failShrink = true; },
    control: (w, action) => core.control(w.webContents, action),
    state: w => structuredClone(core.state(w.webContents)),
    prefs(next) { const old = prefs; prefs = { ...prefs, pin: { ...prefs.pin, ...next } }; core.preferencesChanged(old); },
    modeKey(key) { modeKey = key; },
    imageKeys(previousImageKey, nextImageKey) { imageKeys = { previousImageKey, nextImageKey }; },
    mouse(next) { const old = prefs; prefs = { ...prefs, mouse: { ...prefs.mouse, ...next } }; core.preferencesChanged(old); },
    async open(id, title, size = {}) {
      const record = { id, width: 500, height: 300, png: [1, 2, 3], ...size };
      if (!saved.has(id)) saved.set(id, [{ ...record, attachmentId: 'original' }]);
      await core.open(record, title);
      return windows.at(-1);
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        const next = [...timers].filter(timer => timer.at <= target).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        now = next.at;
        timers.delete(next);
        next.callback();
      }
      now = target;
    },
  };
}

test('AC-33 hidden pins never show during load, and only lifetime or requested visibility changes are snapshotted', async () => {
  const h = await harness('win32', true);
  const id = 'hidden';
  h.saved.set(id, [{ attachmentId: 'original', width: 500, height: 300, png: [1, 2, 3] }]);
  const finish = h.deferLoad();
  const opening = h.core.open({ id }, 'Hidden on startup', false);
  const [hidden] = h.windows;
  assert.deepEqual(h.snapshots, [[{ id, visibleRequested: false }]]);
  assert.equal(hidden.options.show, false);
  finish();
  await opening;
  assert.equal(hidden.isVisible(), false);
  assert.deepEqual(h.nativeShows, []);
  const visible = await h.open('visible');
  const last = () => h.snapshots.at(-1);
  assert.deepEqual(last(), [{ id, visibleRequested: false }, { id: 'visible', visibleRequested: true }]);
  const writes = h.snapshots.length;
  visible.emit('resize');
  h.core.recover();
  h.scope.projectOf.set('visible', 'synthetic-project');
  h.core.applyScope({ kind: 'unclassified' });
  assert.equal(visible.isVisible(), false);
  assert.equal(last().at(-1).visibleRequested, true);
  assert.equal(h.snapshots.length, writes);
  h.core.controlAll('hide');
  assert.equal(h.snapshots.length, writes + 1);
  assert.deepEqual(last(), [{ id, visibleRequested: false }, { id: 'visible', visibleRequested: false }]);
  h.core.closeAll();
  assert.equal(h.snapshots.length, writes + 2);
  assert.deepEqual(last(), []);
});

test('separate title chrome, renderer-only menu dispatch, and title visibility are pin-local', async () => {
  const h = await harness();
  const a = await h.open('a', 'First'), b = await h.open('b');
  for (const window of [a, b]) {
    assert.equal(window.options.frame, false);
    assert.equal(window.options.transparent, true);
    assert.equal(window.options.hasShadow, false);
    assert.equal(window.options.thickFrame, false);
    assert.equal(window.options.backgroundColor, '#00000000');
    assert.equal(window.options.resizable, false);
  }
  assert.equal(a.getBounds().height, 342);
  assert.equal(b.getBounds().height, 320);
  h.prefs({ toolbar: 'compact' });
  assert.equal(a.getBounds().height, 374);
  assert.equal(b.getBounds().height, 352);
  a.webContents.emit('context-menu', {}, { menuSourceType: 'mouse' });
  assert.equal(h.menus.length, 0);
  h.control(a, 'menu');
  const menu = h.menus[0];
  menu.items.find(item => item.label === '显示行动标题').click();
  menu.dismiss();
  assert.equal(h.state(a).title, '');
  h.core.updateTitle('a', 'Updated');
  assert.equal(h.state(a).title, '', 'updating the saved title does not clear its hidden preference');
  h.control(a, 'menu');
  h.menus.at(-1).items.find(item => item.label === '显示行动标题').click();
  h.menus.at(-1).dismiss();
  assert.equal(h.state(a).title, 'Updated');
  h.core.updateTitle('a', null);
  assert.equal(a.getBounds().height, 352);
  assert.equal(h.state(b).title, '');
});

test('AC-26 navigates saved IDs without wrapping and reconciles reorder and deletion in the same window', async () => {
  const h = await harness();
  const first = { id: 'a', attachmentId: 'first', width: 500, height: 300, png: [1] };
  const second = { ...first, attachmentId: 'second', width: 230, height: 410, png: [2] };
  const third = { ...first, attachmentId: 'third', png: [3] };
  h.saved.set('a', [first, second, third]);
  const pin = await h.open('a', 'Synthetic title');
  const image = revision => h.core.image(pin.webContents, revision);
  const state = () => h.state(pin);
  assert.deepEqual(h.attachmentReads, [['a', 'first']]);
  assert.equal(state().imageCount, 3);
  assert.equal(image(1), 'data:image/png;base64,AQ==');
  h.control(pin, 'previous-image');
  assert.equal(state().imageRevision, 1);
  h.control(pin, 'next-image');
  assert.equal(state().imageIndex, 1);
  assert.equal(image(1), null);
  assert.equal(image(2), 'data:image/png;base64,Ag==');
  assert.equal(pin.getBounds().width - 2 * pinShadowInset, second.width);
  assert.equal(pin.getBounds().height - 2 * pinShadowInset, second.height + 22);
  await h.open('a');
  assert.equal(h.windows.length, 1);
  assert.equal(state().imageIndex, 1);

  h.saved.set('a', [third, first, second]);
  h.core.refreshTaskImage('a');
  assert.equal(state().imageIndex, 2);
  h.control(pin, 'next-image');
  assert.equal(state().imageRevision, 2);
  h.control(pin, 'toggle-mode');
  h.core.editCrop(pin.webContents, { kind: 'pan', dx: .2, dy: .1 });
  await h.core.toggleVisibility('a');
  h.saved.set('a', [third, first]);
  h.core.refreshTaskImage('a');
  assert.equal(pin.isVisible(), false);
  assert.equal(state().title, 'Synthetic title');
  assert.equal(state().imageCount, 2);
  assert.equal(state().imageIndex, 0);
  assert.equal(image(3), 'data:image/png;base64,Aw==');
  assert.ok(Math.abs(state().crop.x - (1 - state().crop.width) / 2) < 1e-10);
  await h.core.toggleVisibility('a');
  h.control(pin, 'toggle-mode');
  assert.deepEqual(state().crop, { x: 0, y: 0, width: 1, height: 1 });
});

test('AC-26 pin menu copies committed full bytes in thumbnail mode and rejects stale sessions', async () => {
  const h = await harness();
  const first = { id: 'a', attachmentId: 'first', width: 500, height: 300, png: [1, 10] };
  const second = { ...first, attachmentId: 'second', png: [2, 20] };
  h.saved.set('a', [first, second]);
  const pin = await h.open('a');
  h.control(pin, 'next-image');
  h.control(pin, 'toggle-mode');
  const thumbnail = h.state(pin);
  assert.ok(thumbnail.crop.width < 1);
  const thumbnailReads = h.attachmentReads.length;
  h.control(pin, 'previous-image');
  assert.deepEqual(h.state(pin), thumbnail, 'IPC navigation cannot change a cropped thumbnail');
  assert.equal(h.attachmentReads.length, thumbnailReads);
  const menu = () => {
    h.control(pin, 'menu');
    const popup = h.menus.at(-1);
    return { popup, copy: popup.items.find(item => item.label === '复制图片').click };
  };
  const active = menu();
  const reads = h.attachmentReads.length;
  active.copy();
  assert.deepEqual(h.attachmentReads.slice(reads), [['a', 'second']]);
  active.popup.dismiss();
  active.copy();
  const stale = menu();
  h.saved.set('a', [first]);
  h.core.refreshTaskImage('a');
  stale.copy();
  const hidden = menu();
  await h.core.toggleVisibility('a');
  hidden.copy();
  assert.deepEqual(h.clipboardWrites, [[2, 20]]);
});

test('AC-26 native menu measures actual full zoom on every open and resets to 100% or screen fit', async () => {
  const h = await harness();
  const pin = await h.open('a');
  const showMenu = window => { h.control(window, 'menu'); return h.menus.at(-1); };
  const reset = menu => menu.items.find(item => item.label?.startsWith('重置缩放'));

  h.control(pin, 'zoom-in');
  let menu = showMenu(pin);
  assert.equal(reset(menu).label, '重置缩放（当前缩放：110%）');
  for (const { label } of menu.items) assert.doesNotMatch(label ?? '', /^(重置缩略区域|当前缩放：|放大$|缩小$)/);
  const separators = menu.items.map(item => item.type === 'separator');
  assert.equal(separators.at(0), false);
  assert.equal(separators.at(-1), false);
  assert.ok(separators.every((isSeparator, index) => !isSeparator || !separators[index - 1]));
  menu.dismiss();

  // Change measured bounds without changing the last requested zoom.
  Object.assign(pin.bounds, { width: 416 + 2 * pinShadowInset, height: 250 + 2 * pinShadowInset });
  menu = showMenu(pin);
  assert.equal(reset(menu).label, '重置缩放（当前缩放：83%）');
  reset(menu).click();
  menu.dismiss();
  assert.equal(h.state(pin).zoom, 1);

  const large = await h.open('large', '', { width: 1800, height: 900 });
  const capped = (h.primary.workArea.width - 2 * pinShadowInset) / 1800;
  assert.ok(capped < 1);
  assert.ok(h.state(large).zoom < capped);
  menu = showMenu(large);
  reset(menu).click();
  menu.dismiss();
  assert.equal(h.state(large).zoom, capped);
});

test('thumbnail retains full scale; right-drag recenters at the same size, pan and reset preserve scale', async () => {
  const h = await harness();
  const a = await h.open('a');
  h.control(a, 'zoom-in');
  const full = a.getBounds();
  a.focus();
  h.aim(full.x + 10, full.y + 10);
  assert.equal(h.core.toggleCurrentMode(), true);
  assert.deepEqual(a.getBounds(), { ...full, width: 300, height: 220 });
  const edit = input => h.core.editCrop(a.webContents, input);
  const anchored = h.state(a).crop;
  assert.equal(anchored.x, 0);
  assert.equal(anchored.y, 0);
  assert.equal(h.state(a).zoom, 1.1);
  edit({ kind: 'select', x: .5, y: .5, width: .5, height: .5 });
  const selected = h.state(a).crop;
  assert.equal(selected.width, anchored.width);
  assert.equal(selected.height, anchored.height);
  assert.equal(selected.x, anchored.width / 4);
  assert.ok(Math.abs(selected.y - anchored.height / 4) < 1e-10);
  edit({ kind: 'pan', dx: .125, dy: -.1 });
  const panned = h.state(a).crop;
  assert.equal(panned.x, selected.x - selected.width * .125);
  assert.equal(panned.y, selected.y + selected.height * .1);
  const cropped = a.getBounds();
  h.aim(a.bounds.x + 90, a.bounds.y + 70);
  assert.equal(h.core.wheel(a.webContents, 1), null);
  h.control(a, 'zoom-out');
  h.control(a, 'menu');
  const menu = h.menus.at(-1);
  assert.ok(!menu.items.some(({ label }) => /^(重置缩放|重置缩略区域|当前缩放：|放大$|缩小$)/.test(label ?? '')));
  const fit = menu.items.find(item => item.label === '适应当前屏幕');
  assert.equal(fit.enabled, false);
  fit.click();
  menu.dismiss();
  assert.deepEqual(a.getBounds(), cropped);
  assert.equal(h.state(a).zoom, 1.1);
  assert.equal(h.state(a).imageResize, false);
  h.control(a, 'reset-crop');
  const reset = h.state(a).crop;
  assert.equal(reset.x, (1 - reset.width) / 2);
  assert.equal(reset.y, (1 - reset.height) / 2);
  assert.deepEqual(a.getBounds(), cropped);
  h.control(a, 'toggle-mode');
  assert.deepEqual(h.state(a).crop, { x: 0, y: 0, width: 1, height: 1 });
  assert.deepEqual(a.getBounds(), full);
  assert.equal(h.state(a).zoom, 1.1);
  edit({ kind: 'select', x: 0, y: 0, width: .5, height: .5 });
  h.aim(a.bounds.x + a.bounds.width - 11, a.bounds.y + a.bounds.height - 11);
  h.control(a, 'toggle-mode');
  assert.equal(a.getBounds().width, cropped.width);
  assert.equal(a.getBounds().height, cropped.height);
  assert.equal(h.state(a).zoom, 1.1);
  assert.equal(h.state(a).crop.x, 1 - anchored.width);
  assert.equal(h.state(a).crop.y, 1 - anchored.height);
});

test('committed drag docks only, hover uses true hit bounds, and native cursor gates collapse', async () => {
  const h = await harness();
  const a = await h.open('a', 'Edge');
  a.setPosition(0, 200);
  assert.equal(h.state(a).edge, null);
  h.move(a, 2, 300, false);
  assert.equal(h.state(a).edge, null);
  h.move(a, 1, 200);
  assert.equal(h.state(a).edge, 'left');
  assert.equal(h.state(a).collapsed, false);
  const wide = a.getBounds();
  h.control(a, 'edge-leave');
  h.advance(600); // Spurious renderer leave while the native cursor still lies inside.
  assert.equal(h.state(a).collapsed, false);
  h.aim(-300, -300);
  h.control(a, 'edge-leave');
  h.advance(239);
  assert.equal(h.state(a).collapsed, false);
  h.advance(2);
  assert.equal(h.state(a).collapsed, true);
  const strip = a.getBounds();
  assert.equal(strip.width, 150);
  assert.equal(strip.height, 22);
  assert.equal(h.state(a).effectInset, 0);
  assert.equal(a.resizable, false);
  h.aim(wide.x + 180, strip.y + 4);
  h.control(a, 'edge-enter');
  assert.equal(h.state(a).collapsed, true, 'a point on the old image is not on the real strip');
  h.aim(strip.x + 1, strip.y + 4);
  h.control(a, 'edge-enter');
  assert.deepEqual(a.getBounds(), wide);
  assert.equal(h.state(a).effectInset, pinShadowInset);
  assert.equal(a.resizable, false);
  assert.equal(a.isFocused(), false);
  assert.equal(h.nativeShows.length, 1, 'hover only adjusts bounds, not foreground or z-order');
  h.move(a, 250, 200);
  assert.equal(h.state(a).edge, null);
  assert.equal(h.timers.size, 0);
});

test('AC-32 blank wings cannot focus or start gestures; the widened dock strip reveals without activation', async () => {
  const h = await harness();
  h.prefs({ thumbnailWidth: 32, thumbnailHeight: 32, titleMaxLength: 64 });
  const a = await h.open('a', '标题'.repeat(35));
  h.control(a, 'toggle-mode');
  const state = h.state(a);
  const native = a.getBounds();
  const base = { x: native.x + state.imageShell.left, y: native.y,
    width: native.width - state.imageShell.left - state.imageShell.right, height: native.height };
  assert.equal(base.width, 52);
  assert.ok(state.caption.width > 800);
  const mouseDown = () => a.webContents.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' });
  h.aim(native.x + 12, base.y + 20);
  mouseDown();
  assert.equal(h.core.beginDrag(a.webContents), null);
  assert.equal(a.isFocused(), false);
  assert.equal(h.core.wheel(a.webContents, 1), null);
  h.aim(native.x + 12, base.y + 47); // The caption projects outside the 32 DIP crop.
  mouseDown();
  assert.equal(a.isFocused(), true);
  const drag = h.core.beginDrag(a.webContents);
  assert.ok(drag);
  // Use the center of the image for a real docking gesture, not a cursor outside the work area.
  h.core.endDrag(a.webContents, drag, false);
  h.aim(base.x + 24, base.y + 25);
  mouseDown();
  const move = h.core.beginDrag(a.webContents);
  assert.ok(move);
  h.aim(26, base.y + 25);
  h.core.endDrag(a.webContents, move, true);
  assert.equal(h.state(a).edge, 'left');
  h.aim(-5, -5);
  h.control(a, 'edge-leave');
  h.advance(400);
  assert.equal(h.state(a).collapsed, true);
  const strip = a.getBounds();
  h.aim(strip.x + strip.width - 3, strip.y + 10);
  h.control(a, 'edge-enter');
  h.advance(400);
  assert.equal(h.state(a).collapsed, false, 'the stationary cursor on the former strip cannot cause flicker');
  assert.equal(a.isFocused(), false);
  h.aim(-5, -5);
  h.control(a, 'edge-leave');
  h.advance(400);
  assert.equal(h.state(a).collapsed, true);
  h.prefs({ titleMaxLength: 1 });
  assert.equal(h.state(a).caption.text, '标...');
  assert.ok(a.getBounds().width < strip.width);
  assert.equal(h.state(a).title, '标题'.repeat(35));
  assert.deepEqual(h.state(a).crop, state.crop);
});

test('dock timers suspend for menus and resizes, pause while hidden, and cancel on recover', async () => {
  const h = await harness('linux');
  h.addDisplay({ id: 2, bounds: { x: -900, y: 0, width: 900, height: 900 },
    workArea: { x: -900, y: 0, width: 900, height: 880 } });
  const a = await h.open('a');
  h.move(a, -897, 180);
  assert.equal(h.state(a).edge, 'left');
  h.control(a, 'menu');
  h.aim(90, 99);
  h.advance(600);
  assert.equal(h.state(a).collapsed, false);
  h.menus.at(-1).dismiss();
  a.emit('will-resize', { preventDefault() { assert.fail('expanded windows remain resizable'); } });
  for (let i = 0; i < 4; i++) {
    h.advance(200);
    a.emit('resize');
  }
  assert.equal(h.state(a).collapsed, false);
  a.emit('resized');
  h.control(a, 'toggle-mode');
  assert.equal(a.resizable, false);
  let prevented = false;
  a.emit('will-resize', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  h.core.controlAll('hide');
  assert.equal(h.timers.size, 0);
  h.core.controlAll('show');
  h.advance(245);
  assert.equal(h.state(a).collapsed, true);
  assert.equal(a.bounds.width, 8);
  h.unplug();
  assert.ok(a.bounds.x >= 0);
  assert.equal(h.state(a).mode, 'thumbnail');
  assert.equal(h.state(a).edge, null);
  assert.equal(h.state(a).collapsed, false);
  assert.equal(h.timers.size, 0);
});

test('thumbnail crop capture holds the dock open until the native mouse button is released', async () => {
  const h = await harness();
  const a = await h.open('a');
  h.control(a, 'toggle-mode');
  h.move(a, 2, 275);
  a.webContents.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'right' });
  h.aim(1150, 850);
  h.control(a, 'edge-leave');
  h.advance(600);
  assert.equal(h.state(a).collapsed, false);
  a.webContents.emit('before-mouse-event', {}, { type: 'mouseUp', button: 'right' });
  h.advance(250);
  assert.equal(h.state(a).collapsed, true);
});

test('native strip minimum failure safely undocks and stale interactions never affect a hidden pin', async () => {
  const h = await harness();
  const a = await h.open('a'), b = await h.open('b');
  h.move(a, 0, 200);
  h.deniedShrink();
  h.aim(-10, 0);
  h.control(a, 'edge-leave');
  h.advance(300);
  assert.equal(h.state(a).edge, null);
  assert.equal(h.state(a).collapsed, false);
  assert.equal(a.resizable, false);
  assert.equal(a.isFocused(), true, 'failed collapse does not take focus away');
  a.blur();
  h.control(b, 'menu');
  h.menus.at(-1).dismiss();
  assert.equal(h.core.toggleCurrentMode(), false, 'opening a menu does not create a shortcut target');
  b.focus();
  assert.equal(h.core.toggleCurrentMode(), true);
  assert.equal(h.state(b).mode, 'thumbnail');
  b.hide();
  assert.equal(h.core.toggleCurrentMode(), false);
  h.core.closeAll();
  assert.equal(h.core.summary().length, 0);
});

function pressKey(window, key, overrides = {}) {
  let prevented = false;
  window.webContents.emit('before-input-event', { preventDefault() { prevented = true; } },
    { type: 'keyDown', key, ...overrides });
  return prevented;
}

test('PT-027 local close matches exact modifiers only on the active pin and ignores IME/repeat', async () => {
  const h = await harness();
  const a = await h.open('a');
  const b = await h.open('b', 'Other');
  a.focus();
  h.prefs({ closeKey: 'CommandOrControl+Alt+F2' });
  const chord = { control: true, alt: true };
  assert.equal(pressKey(b, 'F2', chord), false);
  assert.equal(pressKey(a, 'F2', { control: true }), false);
  assert.equal(pressKey(a, 'F2', { ...chord, shift: true }), false);
  assert.equal(pressKey(a, 'F2', { ...chord, meta: true }), false);
  assert.equal(pressKey(a, 'F2', { ...chord, modifiers: ['altgr'] }), false);
  assert.equal(pressKey(a, 'F2', { ...chord, isComposing: true }), false);
  assert.equal(pressKey(a, 'F2', { ...chord, isAutoRepeat: true }), false);
  assert.equal(pressKey(a, 'F2', { ...chord, type: 'keyUp' }), false);
  assert.equal(pressKey(a, 'F2', chord), true);
  assert.deepEqual(h.userCloses, ['a']);
  assert.equal(a.sent.some(([event]) => event === pinTitleEditRequested), false);

  b.focus();
  h.prefs({ closeKey: 'Shift+1' });
  assert.equal(pressKey(b, '1'), false);
  assert.equal(pressKey(b, 'Dead', { shift: true, code: 'Digit1' }), false);
  assert.equal(pressKey(b, '!', { shift: true, code: 'Digit1' }), true);
  assert.deepEqual(h.userCloses, ['a', 'b']);

  const mac = await harness('darwin');
  const pin = await mac.open('mac');
  pin.focus();
  mac.prefs({ closeKey: 'CommandOrControl+Delete' });
  assert.equal(pressKey(pin, 'Delete', { control: true }), false);
  assert.equal(pressKey(pin, 'Delete', { meta: true }), true);
  assert.deepEqual(mac.userCloses, ['mac']);
});

test('PT-027 focused mode does not interrupt dragging or rename, and close cancels a drag first', async () => {
  const h = await harness();
  const a = await h.open('a');
  a.focus();
  h.modeKey('Shift+1');
  const modeKey = () => pressKey(a, '!', { shift: true, code: 'Digit1' });
  const { x, y } = a.getBounds();
  h.aim(x + 45, y + 45);
  a.webContents.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' });
  const drag = h.core.beginDrag(a.webContents);
  assert.ok(drag);
  modeKey();
  assert.equal(h.state(a).mode, 'full');
  assert.equal(pressKey(a, 'Escape'), true);
  assert.equal(a.isDestroyed(), false);
  assert.equal(h.core.updateDrag(a.webContents, drag), false);
  assert.equal(pressKey(a, 'F2'), true);
  assert.equal(modeKey(), false, 'pending rename receives keyboard input');
  assert.equal(h.core.beginTitleEdit(a.webContents), 'a');
  assert.equal(modeKey(), false, 'active rename receives keyboard input');
  h.core.finishTitleEdit(a.webContents);
  assert.equal(modeKey(), true);
  assert.equal(h.state(a).mode, 'thumbnail');
  assert.equal(pressKey(a, 'Escape'), true);
  assert.deepEqual(h.userCloses, ['a']);
});

test('F2 reserves rename for the focused owned pin; editing blocks competing gestures and leaves Escape to the form', async () => {
  const h = await harness();
  const a = await h.open('a'), b = await h.open('b', 'Other');
  h.prefs({ closeKey: 'F2' }); // Legacy callers must never close on F2.
  assert.equal(pressKey(a, 'F2'), false);
  assert.equal(h.core.beginTitleEdit(a.webContents), null);
  assert.equal(h.core.beginTitleEdit({}), null);
  a.setFocused(true);
  assert.equal(pressKey(a, 'F2', { shift: true }), false);
  assert.equal(pressKey(a, 'F2'), true);
  pressKey(a, 'F2', { isAutoRepeat: true });
  assert.deepEqual(a.sent.filter(([channel]) => channel === pinTitleEditRequested), [[pinTitleEditRequested]]);
  assert.ok(!b.sent.some(([channel]) => channel === pinTitleEditRequested));
  const initial = a.getBounds();
  assert.equal(h.core.beginTitleEdit(a.webContents), 'a');
  assert.equal(h.core.beginTitleEdit(a.webContents), null);
  assert.equal(h.core.titleEditTask(a.webContents), 'a');
  assert.equal(h.core.titleEditTask(b.webContents), null);
  assert.equal(h.core.titleEditTask({}), null);
  assert.equal(a.getBounds().height, initial.height + 22, 'an untitled pin temporarily has room for the editor');
  h.aim(a.bounds.x + 40, a.bounds.y + 40);
  a.webContents.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' });
  assert.equal(h.core.beginDrag(a.webContents), null);
  assert.equal(h.core.toggleCurrentMode(), false);
  assert.equal(h.core.closeCurrent(), false);
  h.control(a, 'double-click-close');
  h.control(a, 'zoom-in');
  assert.equal(h.core.wheel(a.webContents, 2), null);
  assert.equal(a.getBounds().width, initial.width);
  h.prefs({ closeKey: 'Escape' });
  assert.equal(pressKey(a, 'Escape'), false);
  assert.equal(a.isDestroyed(), false);
  h.core.finishTitleEdit(b.webContents); // Cannot cancel a different pin's session.
  assert.equal(h.core.titleEditTask(a.webContents), 'a');
  h.core.finishTitleEdit(a.webContents);
  assert.equal(h.core.titleEditTask(a.webContents), null);
  assert.deepEqual(a.getBounds(), initial);
  assert.equal(pressKey(a, 'Escape'), true);
  assert.equal(a.isDestroyed(), true);
});

test('menu rename waits for dismissal; a dock cannot collapse in edit mode and cannot save after hide or blur', async () => {
  const h = await harness();
  const a = await h.open('a', 'Edge');
  h.move(a, 698, 255);
  assert.equal(h.state(a).edge, 'right');
  h.control(a, 'menu');
  const menu = h.menus[0];
  menu.items.find(item => item.label?.includes('（F2）')).click();
  const requests = () => a.sent.filter(([channel]) => channel === pinTitleEditRequested).length;
  assert.equal(requests(), 0);
  menu.dismiss();
  assert.equal(requests(), 1);
  assert.equal(a.isFocused(), true, 'the explicit rename action may focus its own pin');
  assert.equal(h.core.beginTitleEdit(a.webContents), 'a');
  h.aim(20, 30);
  h.advance(600);
  assert.equal(h.state(a).collapsed, false);
  a.setFocused(false);
  assert.equal(h.core.titleEditTask(a.webContents), null);
  h.advance(250);
  assert.equal(h.state(a).collapsed, true);
  a.setFocused(true);
  pressKey(a, 'F2');
  assert.equal(requests(), 1);
  assert.equal(h.core.beginTitleEdit(a.webContents), null);
  h.aim(a.bounds.x + 25, a.bounds.y + 5);
  h.control(a, 'edge-enter');
  assert.equal(h.core.beginTitleEdit(a.webContents), null);
  const image = displayedImageBounds(a.getBounds(), 500, 300, 0, 22, pinShadowInset);
  h.aim(image.x + 20, image.y + 20);
  a.webContents.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' });
  assert.equal(h.core.beginTitleEdit(a.webContents), 'a');
  h.core.controlAll('hide');
  h.core.controlAll('show');
  assert.equal(h.core.titleEditTask(a.webContents), null, 're-show does not restore an invalidated edit');
  h.core.closeTask('a');
  assert.equal(h.core.titleEditTask(a.webContents), null);
});

test('all eight Windows full-image grips resize proportionally using trusted DIP without ordinary movement', async () => {
  for (const x of [-1, 0, 1]) for (const y of [-1, 0, 1]) {
    if (!x && !y) continue;
    const h = await harness();
    const a = await h.open('a', 'Resize');
    a.focus();
    h.mouse({ drag: false });
    const initial = a.getBounds();
    const press = (px, py) => {
      h.aim(px, py);
      a.webContents.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' });
      return h.core.beginDrag(a.webContents);
    };
    assert.equal(press(initial.x + 40, initial.y + 40), null);
    const gx = initial.x + 10 + (x < 0 ? 1 : x > 0 ? 499 : 250);
    const gy = initial.y + 10 + (y < 0 ? 1 : y > 0 ? 299 : 150);
    const token = press(gx, gy);
    assert.ok(token);
    assert.equal(h.core.beginTitleEdit(a.webContents), null);
    h.aim(gx + (x ? x * 50 : 64), gy + (y ? y * 30 : -64));
    assert.equal(h.core.updateDrag(a.webContents, token), true);
    h.core.endDrag(a.webContents, token, true);
    assert.deepEqual(a.getBounds(), {
      x: initial.x - 25 * (1 - x), y: initial.y - 15 * (1 - y), width: 570, height: 372,
    });
    assert.equal(h.state(a).zoom, 1.1);
    assert.equal(h.state(a).edge, null);
    assert.equal(h.core.updateDrag(a.webContents, token), false);
  }
});

test('all eight thumbnail grips resize only their own crop axes from trusted DIP', async () => {
  for (const x of [-1, 0, 1]) for (const y of [-1, 0, 1]) {
    if (!x && !y) continue;
    const h = await harness();
    h.prefs({ shadow: true, toolbar: 'compact' });
    h.mouse({ drag: false });
    const a = await h.open('a', 'Resize', { height: 400 });
    h.control(a, 'zoom-in');
    const full = a.getBounds(), zoom = h.state(a).zoom;
    h.aim(full.x + full.width / 2, full.y + full.height / 2);
    h.control(a, 'toggle-mode');
    const before = a.getBounds(), original = h.state(a).crop;
    const sender = a.webContents;
    const press = (px, py, button = 'left', modifiers = []) => {
      h.aim(px, py);
      sender.emit('before-mouse-event', {}, { type: 'mouseDown', button, modifiers });
      return h.core.beginDrag(sender);
    };
    const left = before.x + 10, top = before.y + 42;
    const gx = left + (x < 0 ? 4 : x > 0 ? 275 : 140);
    const gy = top + (y < 0 ? 4 : y > 0 ? 195 : 100);
    assert.equal(h.state(a).imageResize, false);
    assert.equal(h.core.beginDrag(sender), null);
    for (const [px, py] of [[left + 140, top + 100], [before.x + 9, gy], [gx, top - 1], [gx, top + 200]]) {
      assert.equal(press(px, py), null);
    }
    assert.equal(press(gx, gy, 'right'), null);
    assert.equal(press(gx, gy, 'left', ['shift']), null);
    const token = press(gx, gy);
    assert.ok(token);
    assert.equal(h.core.updateDrag(sender, `${token}-invalid`), false);
    assert.equal(h.core.updateDrag(sender, token), true);
    assert.deepEqual(a.getBounds(), before);
    const writes = a.boundsWrites;
    let atResize;
    a.once('resize', () => { atResize = h.state(a); });
    h.aim(gx + (x ? x * 40 : 80), gy + (y ? -y * 30 : 80));
    assert.equal(h.core.updateDrag(sender, token), true);
    h.advance(17);
    assert.equal(h.core.updateDrag(sender, token), true);
    h.core.endDrag(sender, token, true);
    assert.deepEqual(a.getBounds(), { x: before.x - (x < 0 ? 40 : 0), y: before.y + (y < 0 ? 30 : 0),
      width: before.width + (x ? 40 : 0), height: before.height - (y ? 30 : 0) });
    assert.equal(a.boundsWrites, writes + 1);
    const after = h.state(a), crop = after.crop;
    assert.deepEqual(atResize, after, 'resize subscribers see matching native dimensions and crop');
    assert.ok(Math.abs(after.zoom - zoom) < 1e-10);
    assert.ok(Math.abs(crop.width * 500 * zoom - (x ? 320 : 280)) < 1e-10);
    assert.ok(Math.abs(crop.height * 400 * zoom - (y ? 170 : 200)) < 1e-10);
    assert.ok(Math.abs((x < 0 ? crop.x + crop.width : crop.x) - (x < 0 ? original.x + original.width : original.x)) < 1e-10);
    assert.ok(Math.abs((y < 0 ? crop.y + crop.height : crop.y) - (y < 0 ? original.y + original.height : original.y)) < 1e-10);
    assert.equal(after.edge, null);
    h.control(a, 'toggle-mode');
    assert.deepEqual(a.getBounds(), full);
    assert.equal(h.state(a).zoom, zoom);
  }
});

test('manual thumbnail size survives hide, reflow, and full mode without changing defaults for other pins', async () => {
  const h = await harness();
  h.prefs({ shadow: true });
  const a = await h.open('a'), b = await h.open('b');
  const sender = a.webContents;
  h.aim(a.bounds.x + a.bounds.width / 2, a.bounds.y + a.bounds.height / 2);
  h.control(a, 'toggle-mode');
  const initial = a.getBounds(), { zoom, crop: original } = h.state(a);
  h.aim(initial.x + 288, initial.y + 208);
  sender.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' });
  const token = h.core.beginDrag(sender);
  assert.ok(token);
  h.aim(initial.x + 338, initial.y + 178);
  assert.equal(h.core.updateDrag(sender, token), true);
  h.core.editCrop(sender, { kind: 'pan', dx: .2, dy: .2 });
  const resized = a.getBounds(), crop = h.state(a).crop;
  assert.equal(resized.width, 350);
  assert.equal(resized.height, 190);
  assert.equal(crop.y, original.y, 'crop edits from the renderer are ignored during native resize');
  await h.core.toggleVisibility('a');
  assert.equal(h.core.updateDrag(sender, token), false);
  await h.core.toggleVisibility('a');
  assert.deepEqual(a.getBounds(), resized);
  assert.deepEqual(h.state(a).crop, crop);
  h.core.editCrop(sender, { kind: 'pan', dx: .1, dy: -.1 });
  assert.ok(h.state(a).crop.x < crop.x && h.state(a).crop.y > crop.y);
  h.prefs({ thumbnailWidth: 250, thumbnailHeight: 150 });
  assert.deepEqual(a.getBounds(), resized);
  h.control(b, 'toggle-mode');
  assert.deepEqual([b.bounds.width, b.bounds.height], [270, 170]);
  h.control(a, 'toggle-mode');
  h.control(a, 'toggle-mode');
  assert.deepEqual([a.bounds.width, a.bounds.height], [350, 190]);
  Object.assign(h.primary.workArea, { width: 280, height: 160 });
  h.core.recover();
  assert.deepEqual(a.getBounds(), h.primary.workArea);
  assert.equal(h.state(a).zoom, zoom);
  assert.equal(h.state(a).crop.width, 260 / 500);
  assert.equal(h.state(a).crop.height, 140 / 300);
  Object.assign(h.primary.workArea, { width: 1200, height: 900 });
  h.core.recover();
  assert.deepEqual([a.bounds.width, a.bounds.height], [350, 190]);
});

test('expanded docked thumbnails resize from an edge without moving or retaining a stale drag token', async () => {
  const h = await harness();
  const a = await h.open('a', 'Docked');
  h.control(a, 'toggle-mode');
  h.move(a, 2, 200);
  assert.equal(h.state(a).edge, 'left');
  h.aim(a.bounds.x + a.bounds.width - 12, a.bounds.y + 110);
  const sender = a.webContents;
  const press = type => sender.emit('before-mouse-event', {}, { type, button: 'left' });
  press('mouseDown');
  press('mouseUp');
  assert.equal(h.core.beginDrag(sender), null);
  press('mouseDown');
  const token = h.core.beginDrag(sender);
  assert.ok(token);
  h.aim(a.bounds.x + a.bounds.width + 28, a.bounds.y + 90);
  h.core.endDrag(sender, token, true);
  assert.equal(h.state(a).edge, 'left');
  assert.deepEqual(a.getBounds(), { x: 0, y: 200, width: 340, height: 242 });
  h.aim(900, 600);
  h.control(a, 'edge-leave');
  h.advance(245);
  assert.equal(h.state(a).collapsed, true);
  h.aim(a.bounds.x + 2, a.bounds.y + 2);
  h.control(a, 'edge-enter');
  assert.equal(h.state(a).collapsed, false);
  assert.equal(a.bounds.width, 340);
  assert.equal(h.core.updateDrag(sender, token), false);
});

test('native clicks and blur broadcast a single active shortcut target, regardless of the cursor', async () => {
  const h = await harness();
  const a = await h.open('a'), b = await h.open('b', 'Other');
  const updates = w => w.sent.filter(([channel]) => channel === pinStateChanged).length;
  assert.equal(h.state(a).active, false);
  assert.equal(h.state(b).active, false);
  const aUpdates = updates(a);
  h.aim(a.bounds.x + 50, a.bounds.y + 50);
  a.webContents.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' });
  assert.equal(h.state(a).active, true);
  assert.ok(updates(a) > aUpdates);
  h.aim(b.bounds.x + 50, b.bounds.y + 50);
  assert.equal(h.core.toggleCurrentMode(), true);
  assert.equal(h.state(a).mode, 'thumbnail');
  assert.equal(h.state(b).mode, 'full');
  assert.equal(h.state(a).crop.x, 0, 'cursor is interpreted in the focused pin, not the hovered one');
  const before = [updates(a), updates(b)];
  b.focus();
  assert.equal(h.state(a).active, false);
  assert.equal(h.state(b).active, true);
  assert.ok(updates(a) > before[0] && updates(b) > before[1]);
  b.blur();
  assert.equal(h.state(b).active, false);
  assert.equal(h.core.closeCurrent(), false);
  assert.equal(h.core.toggleCurrentMode(), false);
  a.focus();
  assert.equal(h.core.closeCurrent(), true);
  assert.equal(h.core.closeCurrent(), false);
  assert.equal(b.isDestroyed(), false);
});

test('expanded inset is stable through focus, blur and shadow toggles and excludes image hits', async () => {
  const h = await harness();
  const a = await h.open('a', 'Shadow');
  h.prefs({ toolbar: 'compact' });
  h.mouse({ drag: false });
  const state = h.state(a);
  const before = a.getBounds();
  const image = displayedImageBounds(before, 500, 300, 32, 22, state.effectInset);
  assert.equal(state.effectInset, 10);
  assert.equal(state.preferences.pin.shadow, false);
  assert.equal(state.zoom, 1);
  assert.deepEqual(image, { x: before.x + 10, y: before.y + 42, width: 500, height: 300 });
  const press = () => a.webContents.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' });
  h.aim(before.x + before.width - 1, image.y + 50);
  press();
  assert.equal(h.state(a).active, false);
  assert.equal(h.core.beginDrag(a.webContents), null);
  assert.equal(h.core.wheel(a.webContents, 1), null);
  assert.deepEqual(a.getBounds(), before);
  h.aim(image.x + image.width - 1, image.y + 50);
  press();
  const token = h.core.beginDrag(a.webContents);
  assert.ok(token);
  const writes = a.boundsWrites;
  assert.equal(h.state(a).active, true);
  h.prefs({ shadow: true });
  assert.deepEqual(a.getBounds(), before);
  assert.equal(a.boundsWrites, writes);
  assert.equal(h.core.updateDrag(a.webContents, token), true, 'appearance changes do not interrupt a native resize');
  h.aim(image.x + image.width + 49, image.y + 50);
  h.core.endDrag(a.webContents, token, true);
  assert.equal(a.bounds.width, 570);
  assert.equal(a.bounds.height, 404);
  const resized = a.getBounds(), resizedWrites = a.boundsWrites;
  a.blur();
  assert.equal(h.state(a).active, false);
  h.prefs({ shadow: false });
  assert.equal(h.state(a).effectInset, 10);
  assert.equal(h.state(a).zoom, 1.1);
  assert.deepEqual(a.getBounds(), resized);
  assert.equal(a.boundsWrites, resizedWrites);

  h.control(a, 'toggle-mode');
  const thumb = a.getBounds(), thumbWrites = a.boundsWrites;
  const thumbnailCrop = h.state(a).crop;
  a.focus();
  h.prefs({ shadow: true });
  a.blur();
  assert.deepEqual(a.getBounds(), thumb);
  assert.equal(a.boundsWrites, thumbWrites);
  assert.equal(h.state(a).effectInset, 10);
  assert.deepEqual(h.state(a).crop, thumbnailCrop);
});

test('wheel reports the actual rounded or clamped native ratio and rejects ineligible input', async () => {
  const h = await harness();
  h.mouse({ wheelStepPercent: 5 });
  const a = await h.open('wheel', undefined, { width: 503, height: 301 });
  const sender = a.webContents;
  const wheel = steps => h.core.wheel(sender, steps);
  const center = () => h.aim(a.bounds.x + a.bounds.width / 2, a.bounds.y + a.bounds.height / 2);
  center();
  const initial = a.getBounds();
  for (const steps of [0, NaN, 5, 1.5]) assert.equal(wheel(steps), null);
  assert.deepEqual(a.getBounds(), initial);
  const zoom = wheel(1);
  assert.equal(zoom, h.state(a).zoom);
  assert.equal(zoom, Math.min(528 / 503, 316 / 301));
  assert.notEqual(zoom, 1.05, 'renderer receives the rounded native ratio, not the zoom intent');
  for (let i = 0; i < 10; i++) {
    center();
    assert.equal(wheel(4), h.state(a).zoom);
  }
  const fitted = a.getBounds();
  center();
  assert.equal(wheel(4), Math.min(1180 / 503, 706 / 301));
  assert.equal(h.state(a).zoom, 706 / 301, 'native height rounding can reduce the effective fit ratio');
  assert.deepEqual(a.getBounds(), fitted, 'accepted wheel at the fit limit can leave bounds unchanged');
  h.aim(a.bounds.x + 5, a.bounds.y + 50);
  assert.equal(wheel(-1), null);
  center();
  h.control(a, 'menu');
  assert.equal(wheel(-1), null);
  h.menus.at(-1).dismiss();
  sender.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' });
  const token = h.core.beginDrag(sender);
  assert.ok(token);
  assert.equal(wheel(-1), null);
  h.core.endDrag(sender, token, false);
  h.mouse({ wheelZoom: false });
  assert.equal(wheel(-1), null);
  h.mouse({ wheelZoom: true });
  await h.core.toggleVisibility('wheel');
  assert.equal(wheel(-1), null);
  assert.throws(() => h.core.wheel({}, -1), /Invalid pin request source/);
});

test('thumbnail fallback is 64 DIP and an edge keeps the other axis default after display clamping', async () => {
  const h = await harness();
  h.prefs({ thumbnailWidth: undefined, thumbnailHeight: undefined });
  const a = await h.open('fallback');
  h.aim(a.bounds.x + a.bounds.width / 2, a.bounds.y + a.bounds.height / 2);
  h.control(a, 'toggle-mode');
  assert.deepEqual([a.bounds.width, a.bounds.height], [84, 84]);
  h.primary.workArea.height = 59;
  h.core.recover();
  const before = a.getBounds(), oldCrop = h.state(a).crop;
  const gx = before.x + before.width - 11, gy = before.y + 29;
  h.aim(gx, gy);
  a.webContents.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' });
  const token = h.core.beginDrag(a.webContents);
  assert.ok(token);
  h.aim(gx - 100, gy + 14);
  h.core.endDrag(a.webContents, token, true);
  assert.deepEqual(a.getBounds(), { ...before, width: 52 });
  assert.deepEqual(h.state(a).crop, { ...oldCrop, width: 32 / 500 });
  h.primary.workArea.height = 900;
  h.core.recover();
  assert.deepEqual([a.bounds.width, a.bounds.height], [52, 84]);
  assert.equal(h.state(a).crop.height, 64 / 300);
  h.prefs({ thumbnailWidth: 130, thumbnailHeight: 75 });
  assert.deepEqual([a.bounds.width, a.bounds.height], [52, 95]);
});

test('menu captures its native invocation point; shadow falls back to image center', async () => {
  const h = await harness();
  h.prefs({ shadow: true, thumbnailWidth: 140, thumbnailHeight: 100 });
  const a = await h.open('a', 'Title');
  const full = a.getBounds();
  h.aim(full.x + 460, full.y + 270);
  h.control(a, 'menu');
  const menu = h.menus.at(-1);
  h.aim(full.x + 11, full.y + 11);
  menu.dismiss();
  menu.items.find(option => option.label === '切换为缩略视口').click();
  assert.equal(h.state(a).crop.x, 1 - 140 / 500);
  assert.equal(h.state(a).crop.y, 1 - 100 / 300);
  assert.deepEqual(a.getBounds(), { x: full.x + 360, y: full.y + 200, width: 160, height: 142 });
  h.control(a, 'toggle-mode');
  assert.deepEqual(a.getBounds(), full);
  h.aim(full.x + 1, full.y + 50);
  h.control(a, 'toggle-mode');
  assert.equal(h.state(a).crop.x, (1 - 140 / 500) / 2);
  assert.equal(h.state(a).crop.y, (1 - 100 / 300) / 2);
  assert.equal(h.state(a).zoom, 1);
});

test('switching to thumbnail shrinks the physical window inward around the cursor', async () => {
  const h = await harness();
  const a = await h.open('a');
  a.focus();
  const full = a.getBounds();
  const cursor = { x: full.x + 280, y: full.y + 160 };
  h.aim(cursor.x, cursor.y);
  assert.equal(h.core.toggleCurrentMode(), true);
  assert.deepEqual(a.getBounds(), { x: cursor.x - 150, y: cursor.y - 110, width: 300, height: 220 });
  assert.equal(h.state(a).zoom, 1);
  assert.equal(h.core.toggleCurrentMode(), true);
  assert.deepEqual(a.getBounds(), full);
});

test('thumbnail reflow on a smaller work area crops instead of rescaling', async () => {
  const h = await harness();
  h.prefs({ shadow: true, thumbnailWidth: 450, thumbnailHeight: 275 });
  const a = await h.open('a');
  h.control(a, 'toggle-mode');
  assert.equal(h.state(a).zoom, 1);
  Object.assign(h.primary.workArea, { width: 350, height: 240 });
  h.core.recover();
  const thumb = h.state(a);
  assert.equal(thumb.zoom, 1);
  assert.equal(a.bounds.width, 350);
  assert.equal(a.bounds.height, 240);
  assert.equal(thumb.crop.width, 330 / 500);
  assert.equal(thumb.crop.height, 220 / 300);
  assert.equal(thumb.edge, null);
});

test('visibility keeps exact thumbnail and dock state, while primary toggles always close open pins', async () => {
  const h = await harness();
  h.prefs({ shadow: true });
  const a = await h.open('a', 'Docked');
  h.control(a, 'toggle-mode');
  h.move(a, 2, 200);
  assert.equal(h.state(a).edge, 'left');
  assert.equal(a.bounds.x, 0);
  h.aim(900, 600);
  h.control(a, 'edge-leave');
  h.advance(245);
  const collapsed = h.state(a);
  const strip = a.getBounds();
  assert.equal(collapsed.collapsed, true);
  assert.equal(collapsed.effectInset, 0);
  assert.equal(strip.width, 150);
  const stripWrites = a.boundsWrites;
  h.prefs({ shadow: false });
  assert.equal(h.state(a).effectInset, 0);
  assert.deepEqual(a.getBounds(), strip);
  assert.equal(a.boundsWrites, stripWrites);
  h.prefs({ shadow: true });
  assert.equal(h.core.closeCurrent(), false);
  assert.equal(h.core.toggleCurrentMode(), false);
  assert.deepEqual(structuredClone(h.core.summary()), [{ id: 'a', visible: true }]);
  await h.core.toggleVisibility('a');
  assert.deepEqual(structuredClone(h.core.summary()), [{ id: 'a', visible: false }]);
  await h.core.toggleVisibility('a');
  assert.deepEqual(h.state(a), collapsed);
  assert.deepEqual(a.getBounds(), strip);
  assert.equal(h.nativeShows.length, 2);
  await h.core.toggleVisibility('a');
  await h.core.toggle('a', () => assert.fail('closing a hidden pin should not read its image'));
  assert.equal(a.isDestroyed(), true);
  await assert.rejects(h.core.toggleVisibility('a'), /no longer open/);
  const replacement = { id: 'a', attachmentId: 'original', width: 37, height: 21, png: [1] };
  h.saved.set('a', [replacement]);
  await h.core.toggle('a', () => replacement);
  const fresh = h.windows.at(-1);
  assert.notEqual(fresh, a);
  assert.equal(h.state(fresh).mode, 'full');
  assert.equal(h.state(fresh).zoom, 1);
  h.control(fresh, 'toggle-mode');
  assert.deepEqual(h.state(fresh).crop, { x: 0, y: 0, width: 1, height: 1 });
  assert.equal(h.state(fresh).zoom, 1);
  assert.equal(fresh.bounds.width, 57);
});

test('queued eye actions cannot re-show after a newer hide or resurrect a replaced pin', async () => {
  const h = await harness();
  const record = () => ({ id: 'a', attachmentId: 'first', width: 500, height: 300, png: [1] });
  h.saved.set('a', [record()]);
  const release = h.deferLoad();
  const open = h.core.toggle('a', record);
  const actions = [h.core.toggleVisibility('a'), h.core.toggleVisibility('a'), h.core.toggleVisibility('a')];
  release();
  await Promise.all([open, ...actions]);
  assert.equal(h.nativeShows.length, 0, 'only latest visibility intent is applied when load finishes');
  await h.core.toggle('a', record);
  const releaseOld = h.deferLoad();
  const opening = assert.rejects(h.core.toggle('a', record), /no longer open/);
  const pending = assert.rejects(h.core.toggleVisibility('a'), /no longer open/);
  await Promise.resolve();
  await h.core.toggle('a', record);
  await Promise.all([opening, pending]);
  await h.core.toggle('a', record);
  const replacement = h.windows.at(-1);
  releaseOld();
  await Promise.resolve();
  assert.equal(h.nativeShows.length, 1);
  assert.equal(h.nativeShows[0].handle, replacement);
  assert.deepEqual(structuredClone(h.core.summary()), [{ id: 'a', visible: true }]);
});

test('only individually initiated closes notify the reopen owner exactly once', async () => {
  const h = await harness();
  const key = await h.open('key');
  key.focus();
  assert.equal(pressKey(key, 'Escape'), true);
  assert.equal(pressKey(key, 'Escape'), false);

  const menu = await h.open('menu');
  h.control(menu, 'menu');
  const closeItem = h.menus.at(-1).items.find(option => option.label === '关闭当前贴图（不改变任务）');
  closeItem.click();
  closeItem.click();

  const gesture = await h.open('gesture');
  h.control(gesture, 'double-click-close');
  const current = await h.open('current');
  current.focus();
  assert.equal(h.core.closeCurrent(), true);
  assert.equal(h.core.closeCurrent(), false);
  await h.open('toggle');
  await h.core.toggleVisibility('toggle');
  assert.deepEqual(h.userCloses, ['key', 'menu', 'gesture', 'current']);
  await h.core.toggle('toggle', () => assert.fail('an individual close does not read the capture'));
  const removed = await h.open('removed');
  h.core.closeTask('removed');
  assert.equal(removed.isDestroyed(), true);
  const replaced = await h.open('replaced');
  h.saved.set('replaced', []);
  h.core.refreshTaskImage('replaced');
  assert.equal(replaced.isDestroyed(), true, 'removing the last attachment closes without recording a user close');
  const crashed = await h.open('crashed');
  crashed.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(crashed.isDestroyed(), true);
  assert.equal(h.rendererErrors.length, 1);
  const minimized = await h.open('minimized');
  minimized.minimized = true;
  minimized.emit('minimize');
  h.control(minimized, 'close');
  assert.equal(minimized.isDestroyed(), false);
  const batch = await h.open('batch');
  h.core.closeAll();
  assert.equal(batch.isDestroyed(), true);
  assert.deepEqual(h.userCloses, ['key', 'menu', 'gesture', 'current', 'toggle']);
});

test('AC-29 shares ordered radio scopes and preserves manual visibility, collapsed dock geometry and current focus', async () => {
  const h = await harness('win32', true);
  h.scope.projects = [{ id: 'b', name: 'B & R' }, { id: 'a', name: 'A' }];
  for (const [id, project] of [['keep', 'a'], ['dock', 'b'], ['manual', null], ['closed', 'b']]) {
    h.scope.projectOf.set(id, project);
  }
  const keep = await h.open('keep'), dock = await h.open('dock', 'Docked');
  await h.open('manual');
  await h.open('closed');
  h.core.closeTask('closed');
  await h.core.toggleVisibility('manual');
  h.move(dock, 2, 200);
  assert.equal(h.state(dock).edge, 'left');
  h.aim(900, 600);
  h.control(dock, 'edge-leave');
  h.advance(245);
  assert.equal(h.state(dock).collapsed, true);
  const bounds = dock.getBounds(), writes = dock.boundsWrites;
  keep.focus();

  h.control(keep, 'menu');
  const native = h.menus.at(-1), set = native.items.find(item => item.label === '切换项目贴图').submenu;
  assert.deepEqual(Array.from(set, ({ label, type, checked }) => [label, type, checked]), [
    ['全部', 'radio', true], ['今日关注', 'radio', false], ['未归类', 'radio', false],
    ['B && R', 'radio', false], ['A', 'radio', false],
  ]);
  set[4].click();
  native.dismiss();
  assert.equal(keep.isFocused(), true);
  assert.deepEqual(structuredClone(h.core.summary()), [
    { id: 'keep', visible: true }, { id: 'dock', visible: false }, { id: 'manual', visible: false },
  ]);
  assert.equal(h.core.openScopePicker(null), true);
  const global = h.menus.at(-1);
  assert.equal(global.host, keep);
  assert.deepEqual(Array.from(global.items, ({ label, checked }) => [label, checked]), [
    ['全部', false], ['今日关注', false], ['未归类', false], ['B && R', false], ['A', true],
  ]);
  global.items[0].click();
  global.dismiss();
  assert.equal(keep.isFocused(), true);
  assert.equal(dock.isFocused(), false);
  assert.equal(dock.isVisible(), true);
  assert.equal(h.state(dock).collapsed, true);
  assert.deepEqual(dock.getBounds(), bounds);
  assert.equal(dock.boundsWrites, writes);
  assert.deepEqual(structuredClone(h.core.summary()), [
    { id: 'keep', visible: true }, { id: 'dock', visible: true }, { id: 'manual', visible: false },
  ]);
  assert.deepEqual(h.userCloses, []);
});

test('AC-29 scope re-reads current data, tracks Today board time changes, and masks in-flight opens', async () => {
  const h = await harness('win32', true);
  const workbench = h.workbench();
  workbench.showInactive();
  h.scope.projects = [{ id: 'p', name: 'Project' }];
  h.scope.projectOf = new Map([['a', 'p'], ['b', null], ['c', 'p'], ['d', 'p']]);
  const a = await h.open('a'), b = await h.open('b'), c = await h.open('c');
  function choose(label) {
    assert.equal(h.core.openScopePicker(workbench), true);
    const menu = h.menus.at(-1);
    assert.equal(menu.host, workbench, 'prefer visible workbench to unfocused pins');
    menu.items.find(item => item.label === label).click();
    menu.dismiss();
  }
  choose('未归类');
  assert.deepEqual([a, b, c].map(w => w.isVisible()), [false, true, false]);
  const release = h.deferLoad();
  const opening = h.open('d');
  release();
  const d = await opening;
  assert.equal(d.isVisible(), false);
  assert.equal(h.nativeShows.some(({ handle }) => handle === d), false, 'excluded opening never flashes');
  h.scope.projectOf.set('a', null);
  h.scope.projectOf.set('b', 'p');
  h.core.refreshScope();
  assert.deepEqual([a, b, c, d].map(w => w.isVisible()), [true, false, false, false]);

  h.scope.due = ['a'];
  h.scope.focus = ['a', 'b'];
  h.scope.followUp = ['c'];
  choose('今日关注');
  assert.deepEqual([a, b, c, d].map(w => w.isVisible()), [true, true, true, false]);
  h.scope.due = [];
  h.scope.focus = [];
  h.scope.followUp = ['d'];
  h.advance(30_000);
  assert.deepEqual([a, b, c, d].map(w => w.isVisible()), [false, false, false, true]);
  choose('Project');
  h.scope.projects = [];
  h.scope.projectOf.set('b', null);
  h.scope.projectOf.set('c', null);
  h.scope.projectOf.set('d', null);
  h.core.refreshScope();
  assert.deepEqual([a, b, c, d].map(w => w.isVisible()), [true, true, true, true], 'deleted scope falls back to all');
  assert.equal(h.timers.size, 0);

  h.scope.projects = [{ id: 'later', name: 'Soon deleted' }];
  h.core.openScopePicker(workbench);
  const menu = h.menus.at(-1), removed = menu.items.at(-1);
  h.scope.projects = [];
  removed.click();
  menu.dismiss();
  assert.deepEqual([a, b, c, d].map(w => w.isVisible()), [true, true, true, true], 'a stale project cannot apply an empty scope');
});

test('AC-29 ignores dismissed, hidden, replaced and stale dataset picker sources; no visible window is recoverable', async () => {
  const h = await harness('win32', true);
  const pin = await h.open('pin');
  const workbench = h.workbench();
  workbench.showInactive();
  h.scope.projects = [{ id: 'p', name: 'Project' }];
  h.scope.projectOf.set('pin', 'p');
  h.core.openScopePicker(workbench);
  const first = h.menus.at(-1);
  workbench.hide();
  workbench.showInactive();
  first.items[1].click();
  assert.equal(pin.isVisible(), true);

  h.control(pin, 'menu');
  const context = h.menus.at(-1), stale = context.items.find(item => item.label === '切换项目贴图').submenu;
  h.core.closeTask('pin');
  const fresh = await h.open('pin');
  stale[1].click();
  assert.equal(fresh.isVisible(), true, 'old pin cannot change scope on a replacement window');

  h.core.openScopePicker(workbench);
  const oldDatabase = h.menus.at(-1);
  h.scope.session = 'db2';
  oldDatabase.items[1].click();
  assert.equal(fresh.isVisible(), true);
  h.core.openScopePicker(workbench);
  const narrowed = h.menus.at(-1);
  narrowed.items[1].click();
  narrowed.dismiss();
  assert.equal(fresh.isVisible(), false);
  workbench.hide();
  assert.equal(h.core.openScopePicker(workbench), true);
  const recovery = h.menus.at(-1), host = h.hosts.at(-1);
  assert.equal(recovery.host, host);
  assert.equal(host.options.focusable, false);
  assert.equal(host.isFocused(), false);
  recovery.items[0].click();
  recovery.dismiss();
  assert.equal(host.isDestroyed(), true);
  assert.equal(fresh.isVisible(), true);
  assert.equal(fresh.isFocused(), false);
  assert.equal(workbench.isVisible(), false);
  h.core.openScopePicker(workbench);
  const restore = h.menus.at(-1);
  restore.items[1].click();
  restore.dismiss();
  assert.equal(fresh.isVisible(), false);
  h.core.closeAll();
  h.core.resetScope();
  h.scope.session = 'restored';
  assert.equal(fresh.isDestroyed(), true);
  assert.equal((await h.open('pin')).isVisible(), true, 'explicit post-restore open starts with all');
  h.scope.session = null;
  assert.equal(h.core.openScopePicker(workbench), false);
});

test('AC-32 Windows release preview shares native radio state and preserves hidden/closed pins without a host', async () => {
  const h = await harness('win32', true);
  const workbench = h.workbench(); // stays in the tray
  h.saved.set('shown', ['original', 'extra'].map(attachmentId =>
    ({ id: 'shown', attachmentId, width: 500, height: 300, png: [1, 2, 3] })));
  const shown = await h.open('shown');
  await h.open('manual');
  await h.open('closed');
  h.core.closeTask('closed');
  await h.core.toggleVisibility('manual');
  h.scope.projects = [{ id: 'B', name: 'B & R' }, { id: 'A', name: 'A' }];
  h.scope.projectOf = new Map([['shown', 'B'], ['manual', null], ['closed', 'B'], ['no-image', null]]);
  const binding = 'CommandOrControl+Alt+Shift+G';
  let down = true;
  const press = () => h.core.switchScopeOnRelease(binding, () => down);
  press();
  const rows = [
    { label: '全部', opened: 2, total: 4 }, { label: '今日关注', opened: 0, total: 0 },
    { label: '未归类', opened: 1, total: 2 }, { label: 'B & R', opened: 1, total: 2 },
    { label: 'A', opened: 0, total: 0 },
  ];
  assert.deepEqual(structuredClone(h.scopePreviews[0].updates[0]), { rows, selected: 1 });
  h.advance(200);
  assert.equal(shown.isVisible(), true);
  down = false;
  h.advance(40);
  assert.equal(shown.isVisible(), false);
  assert.equal(h.scopePreviews[0].closed, true);

  // Today → Unclassified → B → A → All, with no visible PinTask host.
  down = true;
  for (let i = 0; i < 4; i++) press();
  assert.deepEqual(structuredClone(h.scopePreviews[1].updates[0].rows), rows,
    'manually hidden and scope-filtered windows remain open in their own scopes');
  assert.deepEqual(h.scopePreviews[1].updates.map(update => update.selected), [2, 3, 4, 0]);
  assert.equal(h.menus.length, 0, 'Windows preview does not use a native menu loop');
  down = false;
  h.advance(140);
  assert.deepEqual(structuredClone(h.core.summary()), [
    { id: 'shown', visible: true }, { id: 'manual', visible: false },
  ]);
  assert.equal(workbench.isVisible(), false);
  assert.equal(shown.isFocused(), false);
  h.control(shown, 'menu');
  const context = h.menus.at(-1), radio = context.items.find(item => item.label === '切换项目贴图').submenu;
  assert.equal(radio[0].checked, true);
  radio[3].click();
  context.dismiss();
  press();
  assert.equal(h.scopePreviews[2].updates[0].selected, 4, 'right-click updated current scope immediately');
  h.scope.projects.pop();
  h.core.refreshScope();
  assert.equal(h.scopePreviews[2].closed, true, 'deleting pending project closes preview');
  h.advance(500);
  press();
  assert.equal(h.scopePreviews[3].updates[0].selected, 0, 'current B survived the cancelled A preview');
  h.core.resetScope();
  assert.equal(h.scopePreviews[3].closed, true, 'restoring data closes preview');
});

test('AC-29 image shortcuts run only on a focused, expanded full image and do not consume unhandled native keys', async () => {
  const h = await harness('win32', true);
  const images = ['one', 'two'].map((attachmentId, i) => ({ id: 'a', attachmentId, width: 400, height: 240, png: [i] }));
  h.saved.set('a', images);
  const a = await h.open('a'), b = await h.open('b');
  assert.equal(pressKey(a, 'ArrowRight'), false);
  a.focus();
  assert.equal(pressKey(a, 'ArrowLeft'), false);
  assert.equal(pressKey(a, 'ArrowRight', { isAutoRepeat: true }), false);
  assert.equal(pressKey(a, 'ArrowRight', { type: 'keyUp' }), false);
  assert.equal(pressKey(a, 'ArrowRight'), true);
  assert.equal(h.state(a).imageIndex, 1);
  assert.equal(pressKey(a, 'ArrowRight'), false, 'no wrap and no suppressing keydown at the end');
  h.imageKeys('CommandOrControl+Alt+J', null);
  assert.equal(pressKey(a, 'ArrowLeft'), false);
  assert.equal(pressKey(a, 'j', { control: true }), false);
  assert.equal(pressKey(a, 'j', { control: true, alt: true, isComposing: true }), false);
  assert.equal(pressKey(a, 'j', { control: true, alt: true }), true);
  h.control(a, 'next-image');
  assert.equal(h.state(a).imageIndex, 1, 'pointer control still works with a disabled image key');
  h.imageKeys('Space', 'Tab');
  assert.equal(pressKey(a, ' '), false);
  assert.equal(pressKey(a, 'Tab'), false);
  assert.equal(h.state(a).imageIndex, 1);
  h.imageKeys('ArrowLeft', 'ArrowRight');

  h.control(a, 'toggle-mode');
  assert.equal(pressKey(a, 'ArrowLeft'), false);
  h.control(a, 'toggle-mode');
  pressKey(a, 'F2');
  assert.equal(pressKey(a, 'ArrowLeft'), false, 'pending title edit');
  assert.equal(h.core.beginTitleEdit(a.webContents), 'a');
  assert.equal(pressKey(a, 'ArrowLeft'), false, 'active title edit');
  h.core.finishTitleEdit(a.webContents);

  const bounds = a.getBounds();
  h.aim(bounds.x + 80, bounds.y + 80);
  a.webContents.emit('before-mouse-event', {}, { type: 'mouseDown', button: 'left' });
  const token = h.core.beginDrag(a.webContents);
  assert.ok(token);
  assert.equal(pressKey(a, 'ArrowLeft'), false);
  h.core.endDrag(a.webContents, token, false);
  b.focus();
  assert.equal(pressKey(a, 'ArrowLeft'), false);
  a.focus();
  assert.equal(pressKey(a, 'ArrowLeft'), true);
  assert.equal(h.state(a).imageIndex, 0);
  h.control(a, 'menu');
  const context = h.menus.at(-1);
  context.items.find(item => item.label === '切换项目贴图').submenu[1].click();
  assert.equal(pressKey(a, 'ArrowRight'), false);
  assert.equal(h.state(a).active, false);
});
