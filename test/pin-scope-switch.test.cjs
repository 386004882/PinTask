'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PinScopeSwitch } = require('../dist/pin-scope-switch');
const { scopePreviewBounds } = require('../dist/pin-scope-preview');

const all = { kind: 'all' }, today = { kind: 'today' }, unclassified = { kind: 'unclassified' };
const projectB = { kind: 'project', id: 'B' }, projectA = { kind: 'project', id: 'A' };
const choices = ['全部', '今日关注', '未归类', 'B & R', 'A'].map((label, index) =>
  ({ label, scope: [all, today, unclassified, projectB, projectA][index], opened: index, total: index + 1 }));
const defaultKey = 'CommandOrControl+Alt+Shift+G';

function fixture(current = all) {
  const keys = new Set(), commits = [], views = [], timers = new Set(), errors = [];
  let now = 0, polls = 0, inputDesktop = true, session = 'data-1';
  const snapshot = { current, choices, session };
  const picker = new PinScopeSwitch(cancel => {
    const view = { cancel, updates: [], closed: false };
    views.push(view);
    return {
      update(rows, pending, shown) { view.updates.push({ rows, pending, shown }); },
      close() { view.closed = true; },
    };
  }, expected => expected === session, (_, scope) => commits.push(scope), {
    now: () => now,
    every(delay, tick) {
      assert.equal(delay, 20);
      timers.add(tick);
      return () => timers.delete(tick);
    },
  });
  return {
    keys, commits, views, timers, snapshot, errors,
    get polls() { return polls; },
    get update() { return views.at(-1).updates.at(-1); },
    press(binding = defaultKey, value = snapshot) {
      picker.press(binding, value, () => { polls++; return inputDesktop ? keys.size > 0 : null; }, error => errors.push(error));
    },
    tick(time = 20) { now += time; for (const tick of timers) tick(); },
    changeSession(value) { session = value; },
    loseDesktop() { inputDesktop = false; },
    reconcile(value) { picker.reconcile(() => value); },
    cancel() { picker.cancel(); },
  };
}

for (const order of [['G', 'Shift', 'Ctrl', 'Alt'], ['Alt', 'Shift', 'Ctrl', 'G']]) {
  test(`AC-32 last physical key gates commit: ${order.join(' → ')}`, () => {
    const f = fixture();
    assert.equal(f.polls, 0);
    for (const key of order) f.keys.add(key);
    f.press();
    assert.deepEqual(f.update.rows, choices.map(({ label, opened, total }) => ({ label, opened, total })));
    assert.equal(f.update.pending, 1);
    f.update.shown();
    for (const key of order.slice(0, -1)) {
      f.keys.delete(key);
      f.tick(140);
      assert.deepEqual(f.commits, []);
    }
    f.keys.delete(order.at(-1));
    f.tick();
    assert.deepEqual(f.commits, []);
    f.tick();
    assert.deepEqual(f.commits, [today]);
    assert.equal(f.views[0].closed, true);
    const polls = f.polls;
    f.tick();
    assert.equal(f.polls, polls);
  });
}

test('AC-32 held key does not repeat; only fresh registered presses advance and wrap', () => {
  const f = fixture(unclassified);
  for (const key of ['Ctrl', 'Alt', 'Shift', 'G']) f.keys.add(key);
  f.press();
  f.update.shown();
  for (let i = 0; i < 10; i++) f.tick();
  assert.equal(f.views[0].updates.length, 1);
  assert.equal(f.update.pending, 3);
  for (const next of [4, 0]) {
    f.keys.delete('G');
    f.tick();
    f.keys.add('G');
    f.press();
    assert.equal(f.update.pending, next);
    f.update.shown();
  }
  f.keys.clear();
  f.tick();
  f.tick(120);
  assert.deepEqual(f.commits, [all]);
  // A new physical cycle starts from the committed scope, not the old preview.
  f.press(defaultKey, { ...f.snapshot, current: f.commits[0] });
  assert.equal(f.views.length, 2);
  assert.equal(f.update.pending, 1);
});

test('PT-029 changing counts redraw on the next press without restarting the cycle', () => {
  const f = fixture();
  f.keys.add('G');
  f.press();
  const updated = { ...f.snapshot, choices: choices.map(choice => ({ ...choice, total: choice.total + 3 })) };
  f.reconcile(updated);
  f.press(defaultKey, updated);
  assert.equal(f.views.length, 1);
  assert.equal(f.update.pending, 2);
  assert.equal(f.update.rows[0].total, 4);
  f.update.shown();
  f.keys.clear();
  f.tick();
  f.tick(120);
  assert.deepEqual(f.commits, [unclassified]);
});

test('AC-32 quick and single-key taps wait for the latest painted selection and all-up samples', () => {
  const f = fixture();
  f.press('J'); // already released when the first hotkey dispatch reaches the app
  const stalePaint = f.update.shown;
  f.tick();
  f.tick();
  f.keys.add('J');
  f.press('J');
  assert.equal(f.update.pending, 2);
  stalePaint();
  f.keys.clear();
  f.tick(200);
  f.tick(200);
  assert.deepEqual(f.commits, []);
  f.update.shown();
  // A key now down delays commit even if all-up was previously observed.
  f.keys.add('J');
  f.tick(140);
  assert.deepEqual(f.commits, []);
  f.keys.clear();
  f.tick();
  f.tick();
  assert.deepEqual(f.commits, [unclassified]);
});

for (const [label, interrupt] of [
  ['timeout', f => f.tick(8_000)],
  ['record or shutdown', f => f.cancel()],
  ['unavailable desktop', f => { f.loseDesktop(); f.tick(); }],
  ['restore/busy data source', f => { f.changeSession(null); f.tick(); }],
  ['project removed from the committed order', f => f.reconcile({ ...f.snapshot, choices: choices.slice(0, -1) })],
  ['popup closed externally', f => f.views[0].cancel()],
]) {
  test(`AC-32 ${label} cancels without applying even if a late paint or release arrives`, () => {
    const f = fixture(projectB);
    f.press();
    assert.equal(f.update.pending, 4);
    f.tick();
    interrupt(f);
    assert.equal(f.views[0].closed, true);
    assert.equal(f.timers.size, 0);
    f.update.shown();
    f.tick(200);
    assert.deepEqual(f.commits, []);
  });
}

test('AC-32 a changed binding supersedes an old in-flight cycle', () => {
  const f = fixture();
  f.keys.add('G');
  f.press();
  f.press('J');
  assert.equal(f.views.length, 2);
  assert.equal(f.views[0].closed, true);
  f.views[0].cancel();
  f.update.shown();
  f.keys.clear();
  f.tick();
  f.tick(120);
  assert.deepEqual(f.commits, [today]);
});

test('AC-33 preview load failure and missing paint are reported once without committing', () => {
  const f = fixture();
  f.press();
  const preview = f.views[0];
  const failure = new Error('Preview asset is missing');
  preview.cancel(failure);
  preview.cancel(failure);
  f.tick(200);
  assert.deepEqual(f.errors, [failure]);
  assert.equal(preview.closed, true);
  assert.deepEqual(f.commits, []);

  f.press();
  f.tick(8_000);
  assert.match(f.errors[1].message, /did not acknowledge/);
  assert.deepEqual(f.commits, []);
});

test('AC-32 placement remains within negative-origin and small monitor work areas', () => {
  const area = { x: -850, y: -430, width: 850, height: 430 };
  assert.equal(scopePreviewBounds({ x: -600, y: -400 }, area, 3).height, 126);
  assert.deepEqual(scopePreviewBounds({ x: -2, y: -1 }, area, 100),
    { x: -294, y: -357, width: 280, height: 344 });
  const small = { x: 100, y: 120, width: 200, height: 120 };
  assert.deepEqual(scopePreviewBounds({ x: 99, y: 500 }, small, 100), small);
});
