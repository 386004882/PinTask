'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { SaveQueue } = require('../ui/save-queue.ts');

const tick = () => new Promise(resolve => setImmediate(resolve));
function setup(t, send, requiresExplicitSave, requestRequiresExplicitSave) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let draft = '';
  let saved = '';
  const requests = [];
  const states = [];
  const queue = new SaveQueue({
    now: Date.now,
    requiresExplicitSave,
    requestRequiresExplicitSave,
    prepare(version) {
      if (draft === saved) return { kind: 'clean' };
      if (draft.includes('INVALID')) return { kind: 'invalid' };
      return { kind: 'ready', request: () => ({ version, text: draft }) };
    },
    async send(request, signal) {
      requests.push(request);
      if (send) await send(request);
      if (!signal.aborted) saved = request.text;
      return 'committed';
    },
    report: (state, dirty) => states.push({ state, dirty }),
  });
  t.after(() => queue.dispose());
  return { queue, requests, states, input(text) { draft = text; queue.changed(); },
    async advance(ms) { t.mock.timers.tick(ms); await tick(); } };
}

test('queue debounces 500ms, caps continuous valid input at 2s, blocks IME and whole invalid drafts', async t => {
  const f = setup(t);
  f.input('a');
  for (let i = 0; i < 4; i++) { await f.advance(400); f.input(`a${i}`); }
  await f.advance(399);
  assert.equal(f.requests.length, 0);
  await f.advance(1);
  assert.deepEqual(f.requests.map(r => r.text), ['a3']);
  f.queue.composition(true);
  f.input('拼');
  await f.advance(2100);
  assert.equal(await f.queue.flush(), false);
  f.input('拼写');
  f.queue.composition(false);
  await f.advance(499);
  assert.equal(f.requests.length, 1);
  await f.advance(1);
  assert.equal(f.requests[1].text, '拼写');
  f.input('INVALID + valid words');
  await f.advance(2500);
  assert.equal(await f.queue.flush(), false);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.states.at(-1), { state: 'invalid', dirty: true });
  f.input('corrected');
  assert.equal(await f.queue.flush(), true);
  assert.equal(f.requests[2].text, 'corrected');
});

test('flush serializes and coalesces while replaying exactly the unacknowledged request', async t => {
  let lose;
  const f = setup(t, () => f.requests.length === 1 ? new Promise((_, reject) => { lose = reject; }) : undefined);
  f.input('first');
  await f.advance(500);
  f.input('second');
  f.input('newest');
  const draining = f.queue.flush();
  assert.equal(f.queue.flush(), draining);
  await tick();
  assert.equal(f.requests.length, 1);
  assert.equal(f.queue.canDiscard(), false);
  lose(new Error('Lost acknowledgement'));
  assert.equal(await draining, false);
  assert.equal(f.queue.canDiscard(), true);
  assert.equal(f.states.at(-1).state, 'failed');
  assert.equal(await f.queue.flush(), true);
  assert.equal(f.requests[0], f.requests[1], 'same immutable request including the original version');
  assert.deepEqual(f.requests.map(r => r.text), ['first', 'first', 'newest']);
});

test('deadline releases blocked drain, same request is retried and an expired response is ignored', async t => {
  let late;
  const f = setup(t, () => f.requests.length === 1 ? new Promise(resolve => { late = resolve; }) : undefined);
  f.input('original');
  const pending = f.queue.flush();
  await tick();
  f.input('latest');
  await f.advance(5000);
  assert.equal(await pending, false);
  assert.equal(await f.queue.flush(), true);
  late();
  await tick();
  assert.equal(f.requests[0], f.requests[1]);
  assert.equal(await f.queue.flush(), true);
  assert.deepEqual(f.requests.map(r => r.text), ['original', 'original', 'latest']);
});

test('new draft is never created by timers or normal drains; explicit save retries and enables autosave', async t => {
  let newTask = true, attempts = 0;
  const f = setup(t, () => {
    if (++attempts === 1) throw new Error('Lost acknowledgement');
    newTask = false;
  }, () => newTask);
  assert.equal(await f.queue.flush(), true, 'empty draft may be left without writing');
  f.input('new task');
  await f.advance(3000);
  assert.equal(await f.queue.flush(), false);
  assert.equal(f.requests.length, 0);
  assert.equal(await f.queue.flush(true), false);
  assert.equal(await f.queue.flush(), false, 'ordinary drains cannot replay an unconfirmed create');
  f.input('new task clarified');
  await f.advance(3000);
  assert.equal(f.requests.length, 1);
  assert.equal(await f.queue.flush(true), true);
  assert.equal(f.requests[0], f.requests[1], 'explicit retry uses the same creation receipt');
  f.input('existing task edit');
  await f.advance(500);
  assert.deepEqual(f.requests.map(request => request.text), [
    'new task', 'new task', 'new task clarified', 'existing task edit',
  ]);
});

test('an attachment edit made during an explicit save needs its own save', async t => {
  let finish, explicit = true;
  const f = setup(t, () => f.requests.length === 1 ? new Promise(resolve => { finish = resolve; }) : undefined, () => explicit);
  f.input('images A B');
  const saving = f.queue.flush(true);
  await tick();
  f.input('images B C');
  finish();
  assert.equal(await saving, false);
  assert.deepEqual(f.states.at(-1), { state: 'pending', dirty: true });
  await f.advance(3000);
  assert.equal(await f.queue.flush(), false);
  assert.deepEqual(f.requests.map(request => request.text), ['images A B']);
  assert.equal(await f.queue.flush(true), true);
  explicit = false;
  f.input('later text edit');
  await f.advance(500);
  assert.deepEqual(f.requests.map(request => request.text), ['images A B', 'images B C', 'later text edit']);
});

test('an ambiguous attachment receipt is never retried by a timer or implicit drain after undoing the draft edit', async t => {
  let explicit = false;
  const f = setup(t, () => {
    if (f.requests.length === 2) throw new Error('Lost attachment acknowledgement');
  }, () => explicit, request => request.text === 'attachments');
  f.input('original');
  await f.advance(500);
  assert.equal(f.requests[0].text, 'original');
  explicit = true;
  f.input('attachments');
  assert.equal(await f.queue.flush(true), false);
  explicit = false;
  f.input('original');
  await f.advance(3000);
  assert.equal(await f.queue.flush(), false);
  assert.equal(f.requests.length, 2);
  assert.equal(await f.queue.flush(true), true);
  assert.equal(f.requests[1], f.requests[2]);
  assert.equal(f.requests[3].text, 'original');
});

test('reverting plain text after a lost receipt still replays and saves the reverted text', async t => {
  const f = setup(t, () => {
    if (f.requests.length === 1) throw new Error('Lost text acknowledgement');
  });
  f.input('new text');
  await f.advance(500);
  assert.equal(f.states.at(-1).state, 'failed');
  const before = f.queue.draftVersion();
  f.input('');
  assert.ok(f.queue.draftVersion() > before);
  await f.advance(500);
  await f.advance(0);
  assert.equal(f.requests[0], f.requests[1]);
  assert.deepEqual(f.requests.map(request => request.text), ['new text', 'new text', '']);
  assert.deepEqual(f.states.at(-1), { state: 'saved', dirty: false });
});
