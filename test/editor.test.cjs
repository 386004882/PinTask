'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { crc32, deflateSync } = require('node:zlib');
const { SqliteCaptureStore } = require('../dist/storage');

const content = title => ({ title, notes: '', sourceUrl: '' });
const dueAt = '2027-01-02T03:04:05.000Z';

function fixture(t) {
  const dir = mkdtempSync(join('test', '.editor-'));
  const file = join(dir, 'sample.sqlite');
  let store;
  let sql;
  t.after(() => { sql?.close(); store?.close(); rmSync(dir, { recursive: true, force: true }); });
  return { reopen() { store?.close(); return store = new SqliteCaptureStore(file); },
    openSql() { return sql = new DatabaseSync(file); }, backup: join(dir, 'backup.sqlite') };
}

function command(store, { taskId = randomUUID(), operation = 'create', patch = {}, expected = {}, version = 1 } = {}) {
  return { epoch: store.readEditor(null).epoch, taskId, mutationId: randomUUID(), version, operation, patch, expected };
}

test('editor create receipt is durable, canonical, and separate from the current head', t => {
  const f = fixture(t);
  let store = f.reopen();
  const request = command(store, { patch: { due: { dueAt, dueReminder: true }, content: content('  First  ') } });
  const first = store.writeEditor(request);
  assert.equal(first.kind, 'committed');
  assert.equal(first.head.task.id, request.taskId);
  assert.equal(first.head.task.title, 'First');
  assert.equal(store.writeEditor({ ...request, patch: { content: { notes: '', sourceUrl: '', title: 'First' },
    due: { dueReminder: true, dueAt } } }).replayed, true);
  assert.equal(store.writeEditor({ ...request, version: 2 }).kind, 'invalid-command');
  assert.equal(store.writeEditor({ ...request, mutationId: randomUUID() }).kind, 'stale-creation');
  store.updateTask(request.taskId, content('Later'));
  const replay = store.writeEditor(request);
  assert.deepEqual(replay.revisions, first.revisions);
  assert.equal(replay.head.task.title, 'Later');
  assert.notDeepEqual(replay.head.revisions, replay.revisions);
  store = f.reopen();
  assert.equal(store.writeEditor(request).kind, 'stale-dataset');
  assert.equal(store.writeEditor({ ...request, epoch: store.readEditor(null).epoch }).replayed, true);
  assert.equal(store.taskPage({ view: 'all', projectId: null }, null).total, 1);
  assert.equal(store.dueReminders().length, 0);
  store.exportBackup(f.backup);
  const before = store.readEditor(null).epoch;
  store.restoreBackup(f.backup);
  assert.notEqual(store.readEditor(null).epoch, before);
  assert.equal(store.writeEditor({ ...request, epoch: before }).kind, 'stale-dataset');
});

test('editor patch merges disjoint changes and distinguishes stale groups from lifecycle', t => {
  const f = fixture(t);
  const store = f.reopen();
  const project = store.createProject('Original');
  const replacement = store.createProject('Replacement');
  const create = command(store, { patch: { content: content('Before'), classification: { projectId: project.id } } });
  const { taskId } = create;
  store.writeEditor(create);
  store.deleteProject(project.id);
  const oldAssignment = command(store, { taskId, operation: 'patch', patch: { classification: { projectId: replacement.id } },
    expected: { lifecycle_revision: 0, classification_revision: 0 } });
  assert.deepEqual(store.writeEditor(oldAssignment), { kind: 'stale-groups', groups: ['classification'] });
  const edit = command(store, { taskId, operation: 'patch', patch: { content: content('After') },
    expected: { lifecycle_revision: 0, content_revision: 0 } });
  assert.equal(store.writeEditor(edit).head.plan.projectId, null);
  assert.equal(store.writeEditor({ ...edit, mutationId: randomUUID() }).kind, 'stale-groups');
  const invalid = command(store, { taskId, operation: 'patch', patch: { content: content('Not saved'),
    due: { dueAt: null, dueReminder: true } }, expected: { lifecycle_revision: 0, content_revision: 1, due_revision: 0 } });
  assert.equal(store.writeEditor(invalid).kind, 'invalid-command');
  const missingProject = command(store, { taskId, operation: 'patch', patch: { projectId: project.id } });
  assert.equal(store.writeEditor(missingProject).kind, 'invalid-command');
  assert.deepEqual(store.writeEditor({ ...oldAssignment, expected: { lifecycle_revision: 0, classification_revision: 1 },
    patch: { classification: { projectId: project.id }, content: content('Not saved') },
  }), { kind: 'invalid-command' }, 'all touched groups must be checked');
  assert.deepEqual(store.writeEditor({ ...oldAssignment, expected: { lifecycle_revision: 0, classification_revision: 1, content_revision: 1 },
    patch: { classification: { projectId: project.id }, content: content('Not saved') },
  }), { kind: 'invalid-fields', field: 'projectId' });
  const complete = command(store, { taskId, operation: 'complete', expected: { lifecycle_revision: 0 } });
  assert.equal(store.writeEditor(complete).kind, 'committed');
  assert.equal(store.writeEditor(complete).replayed, true);
  assert.equal(store.history({ title: '', fromDate: '', toDate: '' }, null).total, 1);
  assert.equal(store.writeEditor({ ...edit, mutationId: randomUUID() }).kind, 'stale-lifecycle');
  assert.equal(store.readEditor(taskId).snapshot.task.title, 'After');
});

test('editor patch leaves the captured PNG and dedup baseline intact', t => {
  const f = fixture(t);
  const store = f.reopen();
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const framed = Buffer.alloc(body.length + 8);
    framed.writeUInt32BE(data.length);
    body.copy(framed, 4);
    framed.writeUInt32BE(crc32(body), 4 + body.length);
    return framed;
  };
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000001000000010806000000', 'hex')),
    chunk('IDAT', deflateSync(Buffer.from([0, 40, 80, 120, 255]))),
    chunk('IEND', Buffer.alloc(0))]);
  const sample = { id: randomUUID(), png, width: 1, height: 1, createdAt: '2026-01-02T03:04:05.000Z' };
  store.saveCapture(sample);
  const patch = command(store, { taskId: sample.id, operation: 'patch', patch: { content: content('Annotated') },
    expected: { lifecycle_revision: 0, content_revision: 0 } });
  const result = store.writeEditor(patch);
  assert.equal(result.kind, 'committed');
  assert.equal(result.head.task.createdAt, sample.createdAt);
  assert.deepEqual(Buffer.from(store.latest().png), png);
  assert.equal(store.saveCapture({ ...sample, id: randomUUID() }), sample.id);
});

test('receipt failure rolls back create; unchanged schedules keep identity and status retries do not duplicate events', t => {
  const f = fixture(t);
  const store = f.reopen();
  const sql = f.openSql();
  const create = command(store, { patch: { content: content('Atomic'), due: { dueAt, dueReminder: true } } });
  sql.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON mutation_receipts BEGIN SELECT RAISE(IGNORE); END`);
  assert.throws(() => store.writeEditor(create), /receipt was not saved/);
  assert.equal(store.getTask(create.taskId), null);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM reminder_schedules').get().n, 0);
  sql.exec('DROP TRIGGER reject_receipt');
  assert.equal(store.writeEditor(create).kind, 'committed');
  const { taskId } = create;
  const schedules = () => sql.prepare('SELECT id, state FROM reminder_schedules ORDER BY rowid').all();
  const original = schedules();
  const sameTime = command(store, { taskId, operation: 'patch', expected: { lifecycle_revision: 0, due_revision: 0 },
    patch: { due: { dueAt, dueReminder: true } } });
  assert.equal(store.writeEditor(sameTime).revisions.due_revision, 0);
  assert.deepEqual(schedules(), original);
  const complete = command(store, { taskId, operation: 'complete', expected: { lifecycle_revision: 0 } });
  store.writeEditor(complete);
  store.writeEditor(complete);
  assert.equal(schedules()[0].state, 'cancelled');
  const reopen = command(store, { taskId, operation: 'reopen', expected: { lifecycle_revision: 1 } });
  store.writeEditor(reopen);
  store.writeEditor(reopen);
  assert.deepEqual(sql.prepare('SELECT kind FROM task_events ORDER BY rowid').all().map(row => row.kind), ['completed', 'reopened']);
  assert.deepEqual(schedules().map(row => row.state), ['cancelled', 'pending']);
});
