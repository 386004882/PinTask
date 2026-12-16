'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync, statSync } = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { SqliteCaptureStore } = require('../dist/storage');
const { defaultEditorPlan } = require('../dist/editor-mutation');
const { localCalendarDate } = require('../dist/tasks');

const now = '2026-12-14T12:15:00.000Z';
const clock = () => new Date(now);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAYAAACZgbYnAAAAEklEQVR4nGNgZGL+z8DCyvYfAAdcAhQ9irYfAAAAAElFTkSuQmCC', 'base64');
const image = { id: 'synthetic-image', createdAt: now, png, width: 1, height: 2 };
const draft = { title: 'Synthetic task', notes: 'Keep notes', sourceUrl: 'https://example.invalid/' };
const plan = { ...defaultEditorPlan, dueAt: now, followUpAt: now, dueReminder: true, followUpReminder: true,
  focusDate: localCalendarDate(clock()) };
const query = { text: '', fromDate: '', toDate: '' };
const move = (store, id, projectId) => {
  const { epoch, snapshot } = store.readEditor(id);
  return { epoch, taskId: id, mutationId: randomUUID(), operation: 'move',
    expected: { lifecycle_revision: snapshot.revisions.lifecycle_revision, classification_revision: snapshot.revisions.classification_revision },
    previous: { kind: 'project', projectId: snapshot.plan.projectId }, target: { kind: 'project', projectId } };
};
const edit = (store, id) => {
  const { epoch, snapshot } = store.readEditor(id);
  return { epoch, taskId: id, mutationId: randomUUID(), version: 1, operation: 'patch',
    expected: { lifecycle_revision: snapshot.revisions.lifecycle_revision, content_revision: snapshot.revisions.content_revision },
    patch: { content: { ...draft, title: 'Saved edit' } } };
};
const create = store => ({
  epoch: store.readEditor(null).epoch, taskId: randomUUID(), mutationId: randomUUID(), version: 1,
  operation: 'create', expected: {}, patch: { content: draft },
});
const copy = (id, suffix) => ({ ...image, id: `${id}-${suffix}` });

function fixture(t) {
  const directory = mkdtempSync(join('test', '.recycle-'));
  const opened = new Set();
  const open = name => {
    const store = new SqliteCaptureStore(join(directory, name), clock);
    opened.add(store);
    return store;
  };
  const close = store => { store.close(); opened.delete(store); };
  t.after(() => {
    for (const store of opened) store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const database = join(directory, 'working.sqlite');
  const sql = (run, filename = database) => {
    const db = new DatabaseSync(filename);
    try { return run(db); } finally { db.close(); }
  };
  return { directory, database, open, close, sql, store: open('working.sqlite') };
}

test('recycle preserves waiting status, history, attachment and timestamps; only its own attempts are cancelled', t => {
  const { store, sql, database } = fixture(t);
  const project = store.createProject('Original project');
  const other = store.savePlannedTask(null, { ...draft, title: 'Other' }, plan);
  store.saveCapture(image);
  const id = image.id;
  store.savePlannedTask(id, draft, plan);
  store.completeTask(id); store.reopenTask(id); store.setWaiting(id, true);
  const sentBefore = store.dueReminders().find(item => item.taskId === id && item.kind === 'due');
  assert.equal(store.claimReminder(sentBefore.id), true);
  const events = sql(db => db.prepare('SELECT * FROM task_events ORDER BY rowid').all());
  assert.equal(store.history(query, null).total, 0);
  for (const tasks of Object.values(store.today()).filter(Array.isArray)) assert.ok(tasks.some(task => task.id === id));
  const moveCommand = move(store, id, project.id);
  assert.equal(store.classify(moveCommand).kind, 'committed');
  const editCommand = edit(store, id);
  assert.equal(store.writeEditor(editCommand).kind, 'committed');
  const target = store.taskTarget(id);
  const recycled = store.changeRecycle('recycle', target);
  assert.equal(recycled.kind, 'recycled');
  assert.equal(recycled.target.lifecycle, target.lifecycle + 1);
  store.finishReminder(sentBefore.id, true);
  assert.equal(store.canOpenReminder(sentBefore.id, id), false);
  assert.deepEqual(store.dueReminders().map(item => item.taskId), [other.id, other.id]);
  assert.deepEqual(sql(db => db.prepare("SELECT DISTINCT state FROM reminder_schedules WHERE task_id = ?").all(id).map(row => row.state)), ['cancelled']);
  assert.equal(store.latest(), null);
  assert.equal(store.get(id), null);
  assert.deepEqual(store.recent(), []);
  assert.equal(store.getTask(id), null);
  assert.equal(store.getTaskRevisions(id), null);
  assert.equal(store.readEditor(id).snapshot, null);
  assert.throws(() => store.getTaskPlan(id), /not found/);
  assert.throws(() => store.completeTask(id), /not found/);
  assert.throws(() => store.updateTask(id, draft), /not found/);
  assert.throws(() => store.setWaiting(id, false), /not found/);
  assert.throws(() => store.savePlannedTask(id, draft, plan), /not found/);
  assert.equal(store.writeEditor(editCommand).kind, 'stale-lifecycle');
  assert.equal(store.classify(moveCommand).kind, 'stale-lifecycle');
  assert.equal(store.tasks('all', null).total, 1);
  assert.equal(store.taskPage({ view: 'all', projectId: project.id, filters: { text: 'Saved', highOnly: false, waitingOnly: true } }, null).total, 0);
  assert.equal(store.history(query, null).total, 0);
  for (const tasks of Object.values(store.today()).filter(Array.isArray)) assert.ok(tasks.every(task => task.id !== id));
  const trash = store.recycledTask(id, true);
  assert.equal(trash.item.status, 'waiting');
  assert.equal(trash.item.projectName, project.name);
  assert.equal(Object.hasOwn(trash, 'inInbox'), false);
  assert.deepEqual(trash.events.map(event => event.id), events.map(event => event.id).reverse());
  assert.equal(trash.image.dataUrl, `data:image/png;base64,${png.toString('base64')}`);
  assert.equal(store.dataStats().databaseBytes, statSync(database).size);
  assert.equal(store.dataStats().attachmentBytes, png.length);
  assert.equal(store.dataStats().recycledAttachmentBytes, png.length);

  assert.equal(store.saveCapture(copy(id, 'duplicate')), id);
  assert.equal(store.isRecycled(id), true);
  assert.equal(store.saveCapture(copy(id, 'force'), true), null);
  assert.equal(store.isRecycled(id), true);
  store.deleteProject(project.id);
  assert.equal(store.recycledTask(id, false).item.formerProjectMissing, true);
  assert.equal(store.changeRecycle('restore', recycled.target).kind, 'restored');
  assert.equal(store.getTask(id).status, 'waiting');
  assert.equal(store.getTask(id).sourceUrl, draft.sourceUrl);
  assert.deepEqual(store.getTaskPlan(id), { ...plan, dueReminder: false, followUpReminder: false });
  assert.deepEqual(Buffer.from(store.get(id).png), png);
  assert.deepEqual(sql(db => db.prepare('SELECT * FROM task_events ORDER BY rowid').all()), events);
  assert.equal(store.projectHistory(query, '', null).total, 0);
  assert.equal(store.writeEditor(editCommand).kind, 'stale-lifecycle');
  assert.equal(store.classify(moveCommand).kind, 'stale-lifecycle');
  assert.equal(store.classify({ operation: 'undo', mutationId: randomUUID(), move: moveCommand }).kind, 'stale-lifecycle');
  assert.equal(store.changeRecycle('restore', recycled.target).kind, 'stale-lifecycle');
  assert.equal(store.changeRecycle('recycle', target).kind, 'stale-lifecycle');
  assert.deepEqual(store.dueReminders().map(item => item.taskId), [other.id, other.id]);
  store.savePlannedTask(id, draft, { ...store.getTaskPlan(id), dueReminder: true });
  const enabled = store.dueReminders().find(item => item.taskId === id);
  assert.ok(enabled);
  assert.notEqual(enabled.id, sentBefore.id);
  assert.equal(store.canOpenReminder(sentBefore.id, id), false);
});

test('failed cancellation rolls back tombstone, revisions and due schedules together', t => {
  const { store, sql } = fixture(t);
  const task = store.savePlannedTask(null, draft, plan);
  const before = store.readEditor(task.id);
  const attempts = store.dueReminders();
  sql(db => db.exec(`CREATE TRIGGER blocked_cancel BEFORE UPDATE OF state ON reminder_schedules
    WHEN NEW.state = 'cancelled' BEGIN SELECT RAISE(IGNORE); END;`));
  assert.throws(() => store.changeRecycle('recycle', store.taskTarget(task.id)), /verification/);
  assert.deepEqual(store.readEditor(task.id), before);
  assert.deepEqual(store.dueReminders(), attempts);
  assert.deepEqual(store.recyclePage(null).items, []);
});

test('purge fences only the deleted task IDs without invalidating active or pending editor commands', t => {
  const { store, sql } = fixture(t);
  const removed = create(store), active = create(store), pending = create(store);
  assert.equal(store.writeEditor(removed).kind, 'committed');
  assert.equal(store.writeEditor(active).kind, 'committed');
  const project = store.createProject('Active project');
  const activeEdit = edit(store, active.taskId);
  const activeMove = move(store, active.taskId, project.id);
  const oldEdit = edit(store, removed.taskId);
  const oldMove = move(store, removed.taskId, project.id);
  const { target } = store.changeRecycle('recycle', store.taskTarget(removed.taskId));
  assert.equal(store.writeEditor(removed).kind, 'stale-lifecycle');

  assert.equal(store.purgeRecycle(store.recyclePurgeSnapshot().stamp), 1);
  assert.equal(sql(db => db.prepare('SELECT 1 FROM mutation_receipts WHERE task_id = ?').get(removed.taskId)), undefined);
  assert.equal(store.writeEditor(removed).kind, 'stale-creation');
  assert.equal(store.writeEditor({ ...removed, mutationId: randomUUID() }).kind, 'stale-creation');
  assert.equal(store.writeEditor(oldEdit).kind, 'stale-lifecycle');
  assert.equal(store.classify(oldMove).kind, 'stale-lifecycle');
  assert.equal(store.changeRecycle('restore', target).kind, 'stale-lifecycle');
  assert.equal(store.getTask(removed.taskId), null);
  assert.equal(store.readEditor(null).epoch, active.epoch);
  assert.equal(store.writeEditor(active).replayed, true);
  assert.equal(store.writeEditor(activeEdit).head.task.title, 'Saved edit');
  assert.equal(store.classify(activeMove).head.plan.projectId, project.id);
  assert.equal(store.purgeRecycle(store.recyclePurgeSnapshot().stamp), 0);
  assert.equal(store.writeEditor(pending).kind, 'committed');

  assert.equal(store.changeRecycle('recycle', store.taskTarget(pending.taskId)).kind, 'recycled');
  assert.equal(store.purgeRecycle(store.recyclePurgeSnapshot().stamp), 1);
  assert.equal(store.writeEditor(pending).kind, 'stale-creation');
  assert.equal(store.writeEditor(removed).kind, 'stale-creation');
  assert.deepEqual(store.recyclePage(null).items, []);
});

test('failed purge preserves receipts and does not fence tasks that remain recoverable', t => {
  const { store, sql } = fixture(t);
  const command = create(store);
  assert.equal(store.writeEditor(command).kind, 'committed');
  const { target } = store.changeRecycle('recycle', store.taskTarget(command.taskId));
  const before = store.recyclePurgeSnapshot();
  sql(db => db.exec('CREATE TRIGGER block_purge BEFORE DELETE ON tasks BEGIN SELECT RAISE(IGNORE); END'));
  assert.throws(() => store.purgeRecycle(before.stamp), /task deletion failed/);
  assert.deepEqual(store.recyclePurgeSnapshot(), before);
  assert.equal(store.readEditor(null).epoch, command.epoch);
  assert.equal(store.writeEditor(command).kind, 'stale-lifecycle');
  assert.equal(store.changeRecycle('restore', target).kind, 'restored');
  assert.equal(store.writeEditor(edit(store, command.taskId)).head.task.title, 'Saved edit');
  sql(db => db.exec('DROP TRIGGER block_purge'));
  assert.equal(store.changeRecycle('recycle', store.taskTarget(command.taskId)).kind, 'recycled');
  assert.equal(store.purgeRecycle(store.recyclePurgeSnapshot().stamp), 1);
  assert.equal(store.writeEditor(command).kind, 'stale-creation');
});

test('only successful restore invalidates the old purge fence; restart rejects the old create epoch', t => {
  const { store, directory, close, open } = fixture(t);
  const command = create(store);
  assert.equal(store.writeEditor(command).kind, 'committed');
  assert.equal(store.changeRecycle('recycle', store.taskTarget(command.taskId)).kind, 'recycled');
  assert.equal(store.purgeRecycle(store.recyclePurgeSnapshot().stamp), 1);

  const emptyBackup = join(directory, 'after-purge.sqlite');
  store.exportBackup(emptyBackup);
  assert.throws(() => store.restoreBackup(join(directory, 'missing.sqlite')), /ENOENT/);
  assert.equal(store.writeEditor(command).kind, 'stale-creation');
  store.restoreBackup(emptyBackup);
  assert.equal(store.writeEditor(command).kind, 'stale-dataset');
  const current = { ...command, epoch: store.readEditor(null).epoch };
  assert.equal(store.writeEditor(current).kind, 'committed');

  assert.equal(store.changeRecycle('recycle', store.taskTarget(command.taskId)).kind, 'recycled');
  assert.equal(store.purgeRecycle(store.recyclePurgeSnapshot().stamp), 1);
  close(store);
  const restarted = open('working.sqlite');
  assert.equal(restarted.writeEditor(current).kind, 'stale-dataset');
  assert.equal(restarted.getTask(command.taskId), null);
});

test('recycle pagination survives removal of a cursor task and rejects stale or malformed commands', () => {
  const store = new SqliteCaptureStore(':memory:', clock);
  try {
    const ids = [];
    for (let index = 0; index < 52; index++) {
      const { id } = store.createText({ ...draft, title: `Synthetic ${index}` });
      ids.unshift(id);
      const target = store.taskTarget(id);
      assert.equal(store.changeRecycle('recycle', { ...target, extra: true }).kind, 'invalid-command');
      assert.equal(store.changeRecycle('recycle', target).kind, 'recycled');
    }
    const first = store.recyclePage(null);
    assert.deepEqual(first.items.map(item => item.id), ids.slice(0, 50));
    const anchor = first.items.at(-1).target;
    assert.equal(store.changeRecycle('restore', anchor).kind, 'restored');
    assert.deepEqual(store.recyclePage(first.nextCursor).items.map(item => item.id), ids.slice(50));
    assert.throws(() => store.recyclePage(-1), /Invalid recycle cursor/);
    assert.equal(store.recycledTask(anchor.taskId, true), null);
    const again = store.changeRecycle('recycle', store.taskTarget(anchor.taskId));
    assert.equal(again.kind, 'recycled');
    assert.equal(store.changeRecycle('restore', anchor).kind, 'stale-lifecycle');
  } finally { store.close(); }
});

test('restart and backup round-trip preserve trash; malformed trashed records are rejected read-only', t => {
  const { store, close, open, sql, directory } = fixture(t);
  const project = store.createProject('Still exists');
  store.saveCapture(image);
  store.savePlannedTask(image.id, draft, { ...plan, projectId: project.id });
  store.completeTask(image.id);
  const recycled = store.changeRecycle('recycle', store.taskTarget(image.id));
  close(store);
  const restarted = open('working.sqlite');
  assert.equal(restarted.latest(), null);
  assert.equal(restarted.recyclePage(null).items[0].status, 'done');
  assert.equal(restarted.changeRecycle('restore', recycled.target).kind, 'stale-dataset');
  assert.equal(restarted.saveCapture(copy(image.id, 'after-restart')), image.id);
  const backup = join(directory, 'valid.sqlite');
  restarted.exportBackup(backup);
  const live = open('target.sqlite');
  const replaced = live.createText({ ...draft, title: 'Previous dataset' });
  const previous = live.taskTarget(replaced.id);
  live.restoreBackup(backup);
  assert.equal(live.changeRecycle('recycle', previous).kind, 'stale-dataset');
  const trash = live.recycledTask(image.id, true);
  assert.equal(trash.item.status, 'done');
  assert.equal(trash.events.length, 1);
  assert.equal(trash.image.dataUrl, `data:image/png;base64,${png.toString('base64')}`);
  assert.equal(live.history(query, null).total, 0);
  assert.deepEqual(live.dueReminders(), []);
  assert.equal(live.changeRecycle('restore', trash.item.target).kind, 'restored');
  assert.equal(live.getTask(image.id).status, 'done');
  assert.equal(live.getTaskPlan(image.id).projectId, project.id);
  assert.equal(live.history(query, null).items[0].eventId, trash.events[0].id);
  live.reopenTask(image.id);
  assert.deepEqual(live.dueReminders(), []);

  for (const [label, change, error] of [
    ['active', "UPDATE reminder_schedules SET state = 'pending' WHERE kind = 'due'", /ineligible active reminder/],
    ['png', "UPDATE attachments SET png = X'0000000000000000'", /PNG/],
    ['timestamp', "UPDATE tasks SET deleted_at = '2026-02-31T12:15:00.000Z'", /timestamp/],
  ]) {
    const invalid = join(directory, `${label}.sqlite`);
    restarted.exportBackup(invalid);
    sql(db => db.exec(change), invalid);
    const bytes = readFileSync(invalid);
    const before = live.readEditor(image.id);
    assert.throws(() => live.restoreBackup(invalid), error);
    assert.deepEqual(readFileSync(invalid), bytes);
    assert.deepEqual(live.readEditor(image.id), before);
  }
});
