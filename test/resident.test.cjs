'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

function harness({ supported = true, trayFails = false, showFails = false } = {}) {
  const due = [];
  const states = new Map();
  const notices = [];
  const selected = [];
  const logs = [];
  const timeouts = new Set();
  const notifications = [];
  let trayMenu, settingsRequests = 0;
  const powerMonitor = new EventEmitter();
  let timer;
  let shows = 0;
  const window = {
    isDestroyed: () => false, isMinimized: () => true, restore() {},
    show() { shows++; }, focus() {},
  };
  const store = {
    dueReminders: () => due.filter(item => states.get(item.id) === 'pending'),
    claimReminder(id) {
      if (states.get(id) !== 'pending') return false;
      states.set(id, 'sending'); return true;
    },
    canOpenReminder(id) { return ['sending', 'sent'].includes(states.get(id)); },
    finishReminder(id, sent) {
      assert.equal(states.get(id), 'sending');
      states.set(id, sent ? 'sent' : 'failed');
    },
  };
  class FakeNotification extends EventEmitter {
    static isSupported() { return supported; }
    constructor(options) { super(); this.options = options; notifications.push(this); }
    show() { if (showFails) throw new Error('synthetic notification failure'); }
    close() { this.closed = true; this.emit('close'); }
  }
  class FakeTray extends EventEmitter {
    constructor() { super(); if (trayFails) throw new Error('synthetic tray failure'); }
    setToolTip() {}
    setContextMenu(menu) { trayMenu = menu; }
    destroy() {}
  }
  const exported = {};
  vm.runInNewContext(readFileSync(resolve('dist', 'resident.js'), 'utf8'), {
    exports: exported, Buffer,
    console: { error: (...args) => logs.push(args) },
    setInterval: callback => { timer = callback; return { unref() {} }; },
    clearInterval: () => { timer = undefined; },
    setTimeout: callback => { const token = { callback, unref() {} }; timeouts.add(token); return token; },
    clearTimeout: token => timeouts.delete(token),
    require: name => {
      assert.equal(name, 'electron');
      return {
        Tray: FakeTray, Notification: FakeNotification, powerMonitor,
        nativeImage: { createFromBitmap: buffer => {
          assert.equal(buffer.length, 32 * 32 * 4);
          return { isEmpty: () => false };
        } },
        Menu: { buildFromTemplate: items => items },
      };
    },
  });
  const resident = new exported.ResidentDesktop(
    () => store, () => window, () => {},
    id => selected.push(id), () => notices.push(resident.state), () => { settingsRequests++; },
  );
  function add(id = 'reminder', taskId = 'synthetic-task') {
    const item = { id, taskId, kind: 'due', title: 'Synthetic task', at: '2026-12-09T00:00:00.000Z' };
    due.push(item); states.set(id, 'pending'); return item;
  }
  return { resident, states, notifications, timeouts, logs, selected, notices, powerMonitor, add,
    get settingsRequests() { return settingsRequests; }, get trayMenu() { return trayMenu; },
    get shows() { return shows; }, tick: () => timer?.() };
}

test('recycling closes only the target notifications and retires late callbacks without showing the workbench', () => {
  const app = harness();
  app.add('sent'); app.add('in-flight'); app.add('other', 'another-task');
  app.resident.start();
  const [sent, inFlight, other] = app.notifications;
  sent.emit('show');
  app.states.set('in-flight', 'cancelled');
  inFlight.emit('click');
  assert.equal(app.shows, 0, 'eligibility is required even while a notification remains tracked');
  app.resident.closeTask('synthetic-task');
  assert.equal(sent.closed, true);
  assert.equal(inFlight.closed, true);
  assert.equal(other.closed, undefined);
  assert.equal(app.timeouts.size, 1);
  sent.emit('click'); inFlight.emit('show'); inFlight.emit('failed', {}, 'late failure');
  assert.equal(app.shows, 0);
  assert.equal(app.states.get('sent'), 'sent');
  assert.equal(app.states.get('in-flight'), 'cancelled');
  assert.equal(app.logs.length, 0);
  other.emit('show'); other.emit('click');
  assert.deepEqual(app.selected, ['another-task']);
  app.resident.stop();
});

test('tray settings menu delegates to the shared main-window request', () => {
  const app = harness();
  app.resident.start();
  app.trayMenu.find(item => item.label === '设置…').click();
  assert.equal(app.settingsRequests, 1);
  assert.deepEqual(app.selected, []);
  app.resident.stop();
});

test('resident scheduling marks actual show once and preserves notification click navigation', () => {
  const app = harness(); app.add();
  app.resident.start();
  assert.equal(app.resident.state.trayAvailable, true);
  assert.equal(app.states.get('reminder'), 'sending');
  assert.equal(app.notifications.length, 1);
  app.notifications[0].emit('show');
  assert.equal(app.states.get('reminder'), 'sent');
  app.tick(); app.powerMonitor.emit('resume');
  assert.equal(app.notifications.length, 1);
  app.notifications[0].emit('click');
  assert.deepEqual(app.selected, ['synthetic-task']);
  assert.equal(app.shows, 1);
  app.resident.stop();
  assert.equal(app.powerMonitor.listenerCount('resume'), 0);
});

test('unsupported notification cannot claim a reminder and tray failures remain visible', () => {
  const app = harness({ supported: false, trayFails: true }); app.add();
  app.resident.start();
  assert.equal(app.states.get('reminder'), 'pending');
  assert.equal(app.notifications.length, 0);
  assert.equal(app.resident.state.trayAvailable, false);
  assert.match(app.resident.state.warning, /通知不可用/);
  assert.ok(app.notices.some(state => /托盘不可用/.test(state.warning)));
  assert.ok(app.logs.length);
  app.resident.stop();
});

test('notification failure and missing show acknowledgement are explicit, never sent or retried normally', () => {
  const failed = harness({ showFails: true }); failed.add();
  failed.resident.start();
  assert.equal(failed.states.get('reminder'), 'failed');
  assert.match(failed.resident.state.warning, /无法显示/);
  failed.tick();
  assert.equal(failed.notifications.length, 1);
  failed.resident.stop();
  const missing = harness(); missing.add(); missing.resident.start();
  for (const timeout of [...missing.timeouts]) timeout.callback();
  assert.equal(missing.states.get('reminder'), 'failed');
  assert.match(missing.resident.state.warning, /未确认/);
  missing.resident.stop();
});

test('paused backup scheduling does not claim reminders and resumes after the operation', () => {
  const app = harness();
  app.resident.start(); app.resident.setPaused(true); app.add();
  app.tick(); app.powerMonitor.emit('resume');
  assert.equal(app.states.get('reminder'), 'pending');
  app.resident.setPaused(false);
  assert.equal(app.states.get('reminder'), 'sending');
  app.notifications[0].emit('show');
  assert.equal(app.states.get('reminder'), 'sent');
  app.resident.stop();
});

test('migration waits for existing notification writes without claiming more or honoring late clicks', async () => {
  const app = harness();
  app.add('first'); app.add('second');
  app.resident.start();
  app.resident.setPaused(true);
  app.add('pending');
  let drained = false;
  const settling = app.resident.settleDeliveries().then(() => { drained = true; });
  app.notifications[0].emit('show');
  await Promise.resolve();
  assert.equal(drained, false);
  app.notifications[0].emit('click');
  app.tick();
  assert.equal(app.states.get('pending'), 'pending');
  assert.equal(app.shows, 0);
  for (const timeout of [...app.timeouts]) timeout.callback();
  await settling;
  assert.equal(app.states.get('first'), 'sent');
  assert.equal(app.states.get('second'), 'failed');
  app.notifications[1].emit('show');
  assert.equal(app.states.get('second'), 'failed');
  app.resident.stop();
});

test('restoration retires notification callbacks without mutating imported reminder state', () => {
  const app = harness(); app.add(); app.resident.start();
  const old = app.notifications[0];
  app.resident.reset();
  app.states.set('reminder', 'pending');
  app.resident.check();
  old.emit('show'); old.emit('click'); old.emit('failed', {}, 'stale failure');
  assert.equal(app.states.get('reminder'), 'sending');
  assert.deepEqual(app.selected, []);
  app.notifications[1].emit('show');
  assert.equal(app.states.get('reminder'), 'sent');
  app.resident.stop();
});
