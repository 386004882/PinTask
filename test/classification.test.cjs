'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdirSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { SqliteCaptureStore } = require('../dist/storage');
const { SaveQueue } = require('../ui/save-queue.ts');
const { moveCommand } = require('../ui/task-move.ts');

const content = title => ({ title, notes: 'Synthetic notes', sourceUrl: '' });
const project = projectId => ({ kind: 'project', projectId });
const undo = result => ({ operation: 'undo', mutationId: randomUUID(), move: result.undo });
const query = { text: '', fromDate: '', toDate: '' };
const date = new Date(2026, 11, 14, 14);
const due = new Date(2026, 11, 14, 13).toISOString();
const follow = new Date(2026, 11, 14, 12).toISOString();

function fixture(t) {
  const dir = join('test', `.classification-${randomUUID()}`);
  mkdirSync(dir);
  const file = join(dir, 'sample.sqlite');
  const store = new SqliteCaptureStore(file, () => date);
  const sql = new DatabaseSync(file);
  t.after(() => { sql.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, sql, backup: join(dir, 'backup.sqlite') };
}

function command(store, id, target) {
  return moveCommand(store.readEditor(id), id, randomUUID(), target);
}

function rows(sql, table) {
  return sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
}

test('one project move affects every Today membership and only changes classification', t => {
  const { store, sql } = fixture(t);
  const from = store.createProject('Original');
  const to = store.createProject('Destination');
  const task = store.savePlannedTask(null, content('Several regions'), {
    projectId: from.id, priority: 'high', dueAt: due, dueReminder: true,
    followUpAt: follow, followUpReminder: true, focusDate: '2026-12-14',
  });
  store.setWaiting(task.id, true);
  const before = store.readEditor(task.id).snapshot;
  const reminders = rows(sql, 'reminder_schedules');
  assert.ok(reminders.length > 0);
  const events = rows(sql, 'task_events');
  const first = command(store, task.id, project(to.id));
  const moved = store.classify(first);
  assert.equal(moved.kind, 'committed');
  assert.equal(moved.operation, 'move');
  assert.equal(moved.mutationId, first.mutationId);
  assert.deepEqual(moved.undo, first);
  assert.deepEqual(moved.head, { ...before, plan: { ...before.plan, projectId: to.id }, revisions: {
    ...before.revisions, revision: before.revisions.revision + 1, classification_revision: before.revisions.classification_revision + 1,
  } });
  const today = store.today();
  for (const region of ['due', 'followUp', 'focus']) {
    assert.deepEqual(today[region].map(row => [row.id, row.projectName]), [[task.id, to.name]]);
  }
  assert.equal(store.taskPage({ view: 'all', projectId: from.id }, null).total, 0);
  const unchanged = store.classify(command(store, task.id, project(to.id)));
  assert.equal(unchanged.kind, 'unchanged');
  assert.equal(rows(sql, 'mutation_receipts').length, 1);
  const unassigned = store.classify(command(store, task.id, project(null)));
  assert.equal(unassigned.head.plan.projectId, null);
  assert.equal(store.taskPage({ view: 'all', projectId: '' }, null).total, 1);
  assert.deepEqual(rows(sql, 'reminder_schedules'), reminders);
  assert.deepEqual(rows(sql, 'task_events'), events);
});

test('undo authenticates a committed move, preserves later text, and rejects later classification or lifecycle edits', t => {
  const { store, sql } = fixture(t);
  const task = store.createText(content('Before'));
  const to = store.createProject('Project');
  const request = command(store, task.id, project(to.id));
  const moved = store.classify(request);
  store.updateTask(task.id, content('After'));
  const replay = store.classify(request);
  assert.equal(replay.replayed, true);
  assert.equal(replay.head.task.title, 'After');
  assert.equal(store.classify({ ...request, target: project(null) }).kind, 'invalid-command');
  const bad = { ...undo(moved), move: { ...request, previous: project(to.id) } };
  assert.equal(store.classify(bad).kind, 'invalid-command');
  assert.equal(store.classify(undo({ undo: { ...request, mutationId: randomUUID() } })).kind, 'invalid-command');
  const revert = undo(moved);
  const reverted = store.classify(revert);
  assert.equal(reverted.kind, 'committed');
  assert.equal(reverted.operation, 'undo');
  assert.equal(reverted.mutationId, revert.mutationId);
  assert.equal(reverted.undo, null);
  assert.equal(reverted.head.plan.projectId, null);
  assert.equal(reverted.head.task.title, 'After');
  assert.equal(store.classify(revert).replayed, true);
  assert.equal(store.classify(undo(moved)).kind, 'stale-classification');
  assert.equal(rows(sql, 'mutation_receipts').length, 2);

  const reassigned = store.classify(command(store, task.id, project(to.id)));
  store.completeTask(task.id);
  store.reopenTask(task.id);
  assert.equal(store.classify(undo(reassigned)).kind, 'stale-lifecycle', 'completion/reopen ABA is not undoable');
  assert.equal(store.readEditor(task.id).snapshot.plan.projectId, to.id);
});

test('completed history uses task identity; project moves never fake history or reopen', t => {
  const { store, sql } = fixture(t);
  const task = store.createText(content('History'));
  const to = store.createProject('Project');
  store.completeTask(task.id);
  store.reopenTask(task.id);
  store.completeTask(task.id);
  const events = rows(sql, 'task_events');
  const moved = store.classify(command(store, task.id, project(to.id)));
  assert.equal(moved.head.task.status, 'done');
  assert.deepEqual(store.projectHistory(query, to.id, null).items.map(row => [row.id, row.eventId]), [[task.id, events.at(-1).id]]);
  const unassigned = store.classify(command(store, task.id, project(null)));
  assert.equal(unassigned.kind, 'committed');
  assert.equal(store.classify(undo(unassigned)).head.task.status, 'done');
  assert.equal(store.taskPage({ view: 'all', projectId: null }, null).total, 0, 'completed tasks never re-enter the active list');
  assert.deepEqual(rows(sql, 'task_events'), events);
});

test('deleted destinations and undo origins, malformed commands, tombstones and stale datasets cannot write', t => {
  const { store, sql, backup } = fixture(t);
  const task = store.createText(content('Boundaries'));
  const from = store.createProject('Original');
  const to = store.createProject('Destination');
  const staleTarget = command(store, task.id, project(from.id));
  store.deleteProject(from.id);
  assert.equal(store.classify(staleTarget).kind, 'missing-project');
  assert.equal(store.classify({ ...staleTarget, target: { ...project(to.id), inInbox: false } }).kind, 'invalid-command');
  assert.equal(store.classify({ ...staleTarget, expected: { lifecycle_revision: 0 } }).kind, 'invalid-command');
  const obsolete = { kind: 'inbox', inInbox: true };
  assert.equal(store.classify({ ...staleTarget, previous: obsolete }).kind, 'invalid-command');
  assert.equal(store.classify({ ...staleTarget, target: obsolete }).kind, 'invalid-command');
  assert.equal(store.classify({ ...staleTarget, taskId: randomUUID() }).kind, 'stale-lifecycle');
  assert.equal(rows(sql, 'mutation_receipts').length, 0);

  store.classify(command(store, task.id, project(to.id)));
  const moved = store.classify(command(store, task.id, project(null)));
  store.deleteProject(to.id);
  assert.equal(store.classify(undo(moved)).kind, 'missing-project');
  const third = store.createProject('Third project');
  const reassigned = store.classify(command(store, task.id, project(third.id)));
  const undoCommand = undo(reassigned);
  store.exportBackup(backup);
  store.restoreBackup(backup);
  assert.equal(store.classify(undoCommand).kind, 'stale-dataset');
  assert.equal(store.classify({ ...undoCommand, move: { ...reassigned.undo, epoch: store.readEditor(null).epoch } }).kind, 'invalid-command');
  const next = command(store, task.id, project(null));
  sql.prepare(`UPDATE tasks SET deleted_at = ?, deleted_project_id = project_id,
    lifecycle_revision = lifecycle_revision + 1, revision = revision + 1 WHERE id = ?`)
    .run(date.toISOString(), task.id);
  const before = rows(sql, 'tasks');
  assert.equal(store.classify(next).kind, 'stale-lifecycle');
  assert.deepEqual(rows(sql, 'tasks'), before);
  assert.equal(rows(sql, 'mutation_receipts').length, 3);
});

test('failure writing the move receipt rolls back the field and revisions', t => {
  const { store, sql } = fixture(t);
  const task = store.createText(content('Rollback'));
  const request = command(store, task.id, project(store.createProject('Destination').id));
  const before = store.readEditor(task.id);
  sql.exec(`CREATE TRIGGER reject_classification_receipt BEFORE INSERT ON mutation_receipts BEGIN
    SELECT RAISE(ABORT, 'synthetic write failure');
  END;`);
  assert.throws(() => store.classify(request), /synthetic write failure/);
  assert.deepEqual(store.readEditor(task.id), before);
  assert.equal(rows(sql, 'mutation_receipts').length, 0);
  sql.exec('DROP TRIGGER reject_classification_receipt');
  assert.equal(store.classify(request).kind, 'committed');
});

test('move intent held before autosave flush merges disjoint edits but cannot overwrite a flushed classification', async t => {
  const { store } = fixture(t);
  const task = store.createText(content('Input'));
  const to = store.createProject('Drop target');
  const edited = store.createProject('Editor target');
  let patch;
  const queue = new SaveQueue({
    prepare: () => !patch ? { kind: 'clean' } : { kind: 'ready', request: () => {
      const { epoch, snapshot } = store.readEditor(task.id);
      const group = Object.keys(patch)[0] + '_revision';
      return { epoch, taskId: task.id, mutationId: randomUUID(), version: 1, operation: 'patch', patch,
        expected: { lifecycle_revision: snapshot.revisions.lifecycle_revision, [group]: snapshot.revisions[group] } };
    } },
    send: async editorCommand => { const result = store.writeEditor(editorCommand); patch = null; return result.kind; },
    report() {},
  });
  t.after(() => queue.dispose());
  const start = store.readEditor(task.id);
  patch = { content: content('Saved while dragging') };
  queue.changed();
  assert.equal(await queue.flush(), true);
  const moved = store.classify(moveCommand(start, task.id, randomUUID(), project(to.id)));
  assert.equal(moved.head.task.title, 'Saved while dragging');
  assert.equal(moved.head.plan.projectId, to.id);

  const startAgain = store.readEditor(task.id);
  patch = { classification: { projectId: edited.id } };
  queue.changed();
  assert.equal(await queue.flush(), true);
  assert.equal(store.classify(moveCommand(startAgain, task.id, randomUUID(), project(null))).kind, 'stale-classification');
  assert.equal(store.classify(undo(moved)).kind, 'stale-classification');
  assert.equal(store.readEditor(task.id).snapshot.plan.projectId, edited.id);
  assert.equal(store.classify(command(store, task.id, project(null))).kind, 'committed');
});

