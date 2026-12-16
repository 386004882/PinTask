'use strict';

const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { validateSnapshotFile } = require('../dist/backup');
const { DataLocation, datasetName } = require('../dist/data-location');
const { SqliteCaptureStore } = require('../dist/storage');

const draft = { title: 'Synthetic task', notes: '', sourceUrl: '' };
const later = '2026-07-22T12:00:00.000Z';
const earlier = '2026-07-20T12:00:00.000Z';
const noop = () => {};

function fixture(t) {
  const root = mkdtempSync(join(__dirname, '.pt023-backup-'));
  const profile = join(root, 'source'), target = join(root, 'target');
  mkdirSync(profile);
  mkdirSync(target);
  const location = new DataLocation(profile);
  const live = new SqliteCaptureStore(join(root, 'live.sqlite'));
  t.after(() => {
    location.close();
    live.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, target, location, live, source: join(profile, datasetName) };
}

function history(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    return {
      tasks: db.prepare('SELECT id, status, deleted_at FROM tasks ORDER BY rowid').all(),
      events: db.prepare('SELECT rowid, id, task_id, kind, occurred_at FROM task_events ORDER BY rowid').all(),
    };
  } finally { db.close(); }
}

for (const [name, status, recycled, events, reason] of [
  ['active done without events', 'done', false, [], 'status relationship'],
  ['recycled done without events', 'done', true, [], 'status relationship'],
  ['active first reopen followed by completion', 'done', false, ['reopened', 'completed'], 'sequence'],
  ['recycled waiting with only a reopen', 'waiting', true, ['reopened'], 'sequence'],
  ['consecutive completions', 'done', false, ['completed', 'completed'], 'sequence'],
  ['recycled todo ending in completion', 'todo', true, ['completed'], 'status relationship'],
  ['done ending in reopen', 'done', false, ['completed', 'reopened'], 'status relationship'],
]) {
  test(`backup and relocation reject ${name}`, async t => {
    const { root, target, location, live, source } = fixture(t);
    const task = location.open().createText(draft);
    location.close();
    const db = new DatabaseSync(source);
    try {
      db.prepare('UPDATE tasks SET status = ?, deleted_at = ? WHERE id = ?')
        .run(status, recycled ? later : null, task.id);
      const append = db.prepare('INSERT INTO task_events (id, task_id, kind, occurred_at) VALUES (?, ?, ?, ?)');
      events.forEach((kind, index) => append.run(`event-${index}`, task.id, kind, earlier));
    } finally { db.close(); }

    const error = new RegExp(`Invalid backup: event ${reason}`);
    assert.throws(() => validateSnapshotFile(source), error);
    const existingTask = live.createText({ ...draft, title: 'Keep live task' });
    assert.throws(() => live.restoreBackup(source), error);
    assert.deepEqual(live.getTask(existingTask.id), existingTask);
    assert.equal(readdirSync(root).some(name => name.includes('.pre-restore-')), false);

    const store = location.open();
    const exported = join(root, 'invalid-export.sqlite');
    assert.throws(() => store.exportBackup(exported), error);
    assert.equal(readdirSync(root).some(name => name.startsWith('invalid-export.sqlite')), false);
    const selection = location.state().selection;
    await assert.rejects(location.move(location.preflight(target), async () => {}, noop), error);
    assert.deepEqual(location.state().selection, selection);
    assert.equal(location.canResumeSource(), true);
    assert.equal(existsSync(join(target, datasetName)), false);
  });
}

test('backup and relocation preserve per-task append order and active/recycled status', async t => {
  const { root, target, location, live, source } = fixture(t);
  let now = later;
  const store = new SqliteCaptureStore(source, () => new Date(now));
  let before, done, waiting;
  try {
    done = store.createText(draft).id;
    waiting = store.createText(draft).id;
    const neverCompleted = store.createText(draft).id;
    store.setWaiting(neverCompleted, true);
    store.changeRecycle('recycle', store.taskTarget(neverCompleted));
    store.createText(draft); // Active todo with no events.
    store.completeTask(done);
    store.completeTask(waiting);
    store.reopenTask(done); // Same timestamp as the first completion.
    store.reopenTask(waiting);
    store.setWaiting(waiting, true);
    now = earlier; // Append order, not clock order, determines the latest completion.
    store.completeTask(done);
    store.changeRecycle('recycle', store.taskTarget(done));

    before = history(source);
    assert.deepEqual(before.events.map(({ task_id, kind, occurred_at }) => [task_id, kind, occurred_at]), [
      [done, 'completed', later], [waiting, 'completed', later], [done, 'reopened', later],
      [waiting, 'reopened', later], [done, 'completed', earlier],
    ]);
    const exported = join(root, 'backup.sqlite');
    store.exportBackup(exported);
    live.restoreBackup(exported);
  } finally { store.close(); }

  assert.deepEqual(history(join(root, 'live.sqlite')), before);
  assert.equal(live.getTask(waiting).status, 'waiting');
  assert.equal(live.readEditor(waiting).snapshot.completedAt, null);
  const recycled = live.recycledTask(done, false);
  assert.equal(recycled.item.status, 'done');
  assert.equal(live.changeRecycle('restore', recycled.item.target).kind, 'restored');
  assert.equal(live.readEditor(done).snapshot.completedAt, earlier);

  location.open();
  await location.move(location.preflight(target), async () => {}, noop);
  location.close();
  const moved = location.open();
  assert.equal(location.activeDirectory(), target);
  assert.deepEqual(history(join(target, datasetName)), before);
  assert.equal(moved.isRecycled(done), true);
  assert.equal(moved.getTask(waiting).status, 'waiting');
});
