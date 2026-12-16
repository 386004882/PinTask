'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { validateSnapshotFile } = require('../dist/backup');
const { hierarchyTriggers } = require('../dist/storage-schema');
const { SqliteCaptureStore } = require('../dist/storage');

const draft = title => ({ title, notes: 'Synthetic', sourceUrl: '' });
const relation = (parentId, revision = 0, childCount = 0) => ({ parentId, revision, childCount });
const query = { view: 'all', projectId: null };
const invalidParent = { kind: 'invalid-fields', field: 'parentId' };

function fixture(t, clock) {
  const dir = mkdtempSync(join('test', '.hierarchy-'));
  const file = join(dir, 'live.sqlite');
  let store;
  t.after(() => { store?.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    dir, file, backup: join(dir, 'backup.sqlite'),
    reopen() { store?.close(); store = undefined; return store = new SqliteCaptureStore(file, clock); },
  };
}

function create(store, parent) {
  return { epoch: store.readEditor(null).epoch, taskId: randomUUID(), mutationId: randomUUID(),
    version: 1, operation: 'create', patch: { content: draft('New child') }, expected: {}, parent };
}

function move(store, taskId, parent) {
  const { epoch, snapshot } = store.readEditor(taskId);
  return { epoch, taskId, expected: { lifecycle: snapshot.revisions.lifecycle_revision,
    relation: snapshot.relation.revision }, parent };
}

const head = (store, id) => store.readEditor(id).snapshot;

test('PT-028 validates create-only parents atomically and preserves receipt identity', t => {
  const store = fixture(t).reopen();
  const { id: parent } = store.createText(draft('Parent'));
  const old = store.taskTarget(parent);
  store.completeTask(parent);
  const target = store.taskTarget(parent);
  for (const bad of [old, { ...target, epoch: randomUUID() }, { ...target, taskId: 'missing' },
    { ...target, extra: true }, null]) {
    const request = create(store, bad);
    assert.deepEqual(store.writeEditor(request), invalidParent);
    assert.equal(head(store, request.taskId), null);
    assert.equal(store.writeEditor({ ...request, parent: target }).kind, 'committed',
      'failed creation did not reserve the task or mutation ID');
  }
  const request = create(store, target);
  assert.deepEqual(store.writeEditor({ ...request, parent: { ...target, taskId: request.taskId } }), invalidParent);
  const committed = store.writeEditor(request);
  assert.equal(committed.kind, 'committed');
  assert.deepEqual(committed.head.relation, relation(parent));
  assert.equal(store.writeEditor({ ...request, parent: { ...target, lifecycle: 0 } }).kind, 'invalid-command');
  assert.equal(store.writeEditor({ ...request, operation: 'patch', expected: {
    lifecycle_revision: 0, content_revision: 0,
  } }).kind, 'invalid-command');
  assert.deepEqual(store.writeEditor(create(store, store.taskTarget(request.taskId))), invalidParent);
  store.reopenTask(parent);
  assert.equal(store.writeEditor(request).replayed, true, 'a successful replay does not perform a new creation');
  store.changeRecycle('recycle', store.taskTarget(parent));
  assert.deepEqual(store.writeEditor(create(store, target)), invalidParent);
  assert.deepEqual(head(store, request.taskId).relation, relation(parent));
});

test('PT-028 moves and undoes with independent relation and endpoint fences', t => {
  const store = fixture(t).reopen();
  const a = store.createProject('Alpha');
  const b = store.createProject('Beta');
  const source = store.createText(draft('Find dependent'));
  const p = store.createText(draft('Root P'));
  const q = store.createText(draft('Root Q'));
  const assign = (id, projectId) => {
    const { epoch, snapshot } = store.readEditor(id);
    return store.writeEditor({ epoch, taskId: id, operation: 'patch', version: 1, mutationId: randomUUID(),
      patch: { classification: { projectId } },
      expected: { classification_revision: snapshot.revisions.classification_revision,
        lifecycle_revision: snapshot.revisions.lifecycle_revision } });
  };
  assert.equal(assign(source.id, a.id).kind, 'committed');
  assert.equal(assign(p.id, b.id).kind, 'committed');
  store.setWaiting(source.id, true);
  const before = head(store, source.id);
  const cmd = move(store, source.id, store.taskTarget(p.id));
  assert.equal(store.setTaskParent({ ...cmd, extra: 1 }).kind, 'invalid-command');
  assert.equal(store.setTaskParent({ ...cmd, epoch: randomUUID() }).kind, 'stale-dataset');
  assert.equal(store.setTaskParent({ ...cmd, expected: { ...cmd.expected, lifecycle: 0 } }).kind, 'stale-lifecycle');
  for (const bad of [store.taskTarget(source.id), { ...cmd.parent, epoch: randomUUID() },
    { ...cmd.parent, lifecycle: 1 }, { ...cmd.parent, taskId: 'missing' }]) {
    assert.equal(store.setTaskParent({ ...cmd, parent: bad }).kind, 'invalid-parent');
  }
  const first = store.setTaskParent(cmd);
  assert.equal(first.kind, 'committed');
  assert.deepEqual(first.head, { ...before, relation: relation(p.id, 1) });
  assert.deepEqual(first.undo, move(store, source.id, null));
  assert.equal(store.setTaskParent(cmd).kind, 'stale-relation');
  assert.equal(store.setTaskParent(move(store, source.id, cmd.parent)).kind, 'unchanged');
  assert.deepEqual(head(store, p.id).relation, relation(null, 0, 1));
  assert.equal(store.setTaskParent(move(store, p.id, store.taskTarget(source.id))).kind, 'invalid-parent');
  assert.equal(store.setTaskParent(move(store, p.id, store.taskTarget(q.id))).kind, 'invalid-parent');
  assert.equal(store.setTaskParent(move(store, q.id, store.taskTarget(source.id))).kind, 'invalid-parent');
  const filtered = store.taskPage({ ...query, projectId: a.id,
    filters: { text: 'Find', highOnly: false, waitingOnly: true } }, null);
  assert.deepEqual(filtered.items.map(({ id, relation }) => [id, relation]), [[source.id, relation(p.id, 1)]]);
  assert.equal(assign(source.id, b.id).kind, 'committed');
  assert.deepEqual(head(store, source.id).relation, relation(p.id, 1));
  const second = store.setTaskParent(move(store, source.id, store.taskTarget(q.id)));
  assert.equal(second.kind, 'committed');
  assert.equal(store.setTaskParent(first.undo).kind, 'stale-relation');
  assert.deepEqual(store.setTaskParent(second.undo).head.relation, relation(p.id, 3));
  const back = store.setTaskParent(move(store, source.id, store.taskTarget(q.id)));
  store.completeTask(p.id);
  assert.equal(store.setTaskParent(back.undo).kind, 'invalid-parent', 'prior parent lifecycle is fenced');
  const detach = store.setTaskParent(move(store, source.id, null));
  assert.equal(detach.kind, 'committed');
  store.completeTask(source.id);
  assert.equal(store.setTaskParent(detach.undo).kind, 'stale-lifecycle');
});

test('PT-028 includes done children, retains recycled edges, and invalidates revisions on purge', t => {
  const f = fixture(t);
  let store = f.reopen();
  const { id: parent } = store.createText(draft('Parent'));
  const { id: other } = store.createText(draft('Other'));
  const child = create(store, store.taskTarget(parent));
  const { taskId } = child;
  assert.equal(store.writeEditor(child).kind, 'committed');
  store.completeTask(taskId);
  assert.deepEqual(store.readTaskChildren(parent).map(({ id, status }) => [id, status]), [[taskId, 'done']]);
  const trashedChild = store.changeRecycle('recycle', store.taskTarget(taskId));
  assert.deepEqual(store.readTaskChildren(parent), []);
  assert.deepEqual(head(store, parent).relation, relation(null));
  assert.equal(store.setTaskParent(move(store, parent, store.taskTarget(other))).kind, 'invalid-parent');
  assert.equal(store.changeRecycle('restore', trashedChild.target).kind, 'restored');
  assert.deepEqual(head(store, taskId).relation, relation(parent));
  const previous = move(store, taskId, null);
  const trashedParent = store.changeRecycle('recycle', store.taskTarget(parent));
  assert.equal(head(store, parent), null);
  assert.equal(store.readTaskChildren(parent).length, 1);
  assert.deepEqual(head(store, taskId).relation, relation(parent));
  assert.equal(store.changeRecycle('restore', trashedParent.target).kind, 'restored');
  store.changeRecycle('recycle', store.taskTarget(parent));
  const { stamp } = store.recyclePurgeSnapshot();
  const sql = new DatabaseSync(f.file);
  try {
    sql.exec(`CREATE TRIGGER fail_purge BEFORE DELETE ON tasks BEGIN SELECT RAISE(ABORT, 'Synthetic purge failure'); END`);
    assert.throws(() => store.purgeRecycle(stamp), /Synthetic purge failure/);
    assert.deepEqual(head(store, taskId).relation, relation(parent));
    assert.equal(store.isRecycled(parent), true);
    sql.exec('DROP TRIGGER fail_purge');
  } finally { sql.close(); }
  assert.equal(store.purgeRecycle(stamp), 1);
  assert.deepEqual(head(store, taskId).relation, relation(null, 1));
  assert.equal(store.setTaskParent(previous).kind, 'stale-relation');
  assert.equal(head(store, taskId).task.status, 'done');
  const lifecycle = store.taskTarget(taskId).lifecycle;
  store = f.reopen();
  assert.deepEqual(head(store, taskId).relation, relation(null, 1));
  assert.equal(store.taskTarget(taskId).lifecycle, lifecycle);
  assert.equal(store.setTaskParent(previous).kind, 'stale-dataset');
});

test('AC-25 hides unfinished children only while their parent is live and done', t => {
  let now = '2026-03-08T12:00:00.000Z';
  const f = fixture(t, () => new Date(now));
  const store = f.reopen();
  const parentProject = store.createProject('Parents').id;
  const childProject = store.createProject('Children').id;
  const save = (title, projectId, extra = {}) => store.savePlannedTask(null, draft(title), {
    projectId, priority: 'normal', dueAt: null, followUpAt: null,
    dueReminder: false, followUpReminder: false, focusDate: null, ...extra,
  }).id;
  const schedule = { priority: 'high', dueAt: now, dueReminder: true,
    followUpAt: now, followUpReminder: true, focusDate: store.today().date };
  const parent = save('Parent', parentProject);
  const waiting = save('Match waiting', childProject, schedule);
  const todo = save('Match todo', null, schedule);
  const done = save('Match done', childProject);
  const control = save('Match unrelated', childProject, schedule);
  for (const id of [waiting, todo, done]) {
    assert.equal(store.setTaskParent(move(store, id, store.taskTarget(parent))).kind, 'committed');
  }
  store.setWaiting(waiting, true);
  store.setWaiting(control, true);
  store.completeTask(done);
  const childrenBefore = store.readTaskChildren(parent);
  const snapshots = [waiting, todo, done].map(id => head(store, id));
  const childEvents = () => {
    const db = new DatabaseSync(f.file, { readOnly: true });
    try {
      return db.prepare('SELECT * FROM task_events WHERE task_id IN (?, ?, ?) ORDER BY rowid').all(waiting, todo, done);
    } finally { db.close(); }
  };
  const eventsBefore = childEvents();
  const remindersBefore = store.dueReminders();
  assert.equal(remindersBefore.length, 6);
  const history = () => store.history({ title: '', fromDate: '', toDate: '' }, null);
  const independentEvent = history().items[0];
  assert.equal(independentEvent.id, done);

  const checkPending = (hidden, parentPending = false) => {
    const all = [...(hidden ? [control] : [control, todo, waiting]), ...(parentPending ? [parent] : [])];
    const ids = ({ items, total, nextCursor }) => {
      assert.equal(total, items.length);
      assert.equal(nextCursor, null);
      return items.map(({ id }) => id);
    };
    const list = (projectId, filters) =>
      ids(store.taskPage({ ...query, projectId, ...(filters ? { filters } : {}) }, null));
    assert.deepEqual(list(null), all);
    assert.deepEqual(ids(store.tasks('all', null)), all, 'legacy readTasks is also a pending list');
    assert.deepEqual(list(childProject), hidden ? [control] : [control, waiting]);
    assert.deepEqual(list(''), hidden ? [] : [todo]);
    assert.deepEqual(list(null, { text: 'Match', highOnly: false, waitingOnly: false }),
      hidden ? [control] : [control, todo, waiting]);
    assert.deepEqual(list(childProject, { text: 'Match', highOnly: true, waitingOnly: true }),
      hidden ? [control] : [control, waiting]);
    const { due, followUp, focus } = store.today();
    for (const bucket of [due, followUp, focus]) {
      assert.deepEqual(bucket.map(({ id }) => id), hidden ? [control] : [control, todo, waiting]);
    }
    assert.deepEqual(store.todayScopeTaskIds(), new Set([...due, ...followUp, ...focus].map(({ id }) => id)));
  };
  checkPending(false, true);

  now = '2026-03-08T12:01:00.000Z';
  store.completeTask(parent);
  checkPending(true);
  const open = [waiting, done, done, control, 'missing'];
  assert.deepEqual(store.pinScopeCountsByProject(open), new Map([
    [parentProject, { opened: 0, total: 1 }],
    [childProject, { opened: 3, total: 3 }],
    [null, { opened: 0, total: 1 }],
  ]));
  const completed = history();
  assert.equal(completed.total, 2);
  assert.equal(completed.items[0].id, parent);
  assert.deepEqual(completed.items[1], independentEvent);
  assert.deepEqual(store.readTaskChildren(completed.items[0].id), childrenBefore);
  assert.deepEqual([waiting, todo, done].map(id => head(store, id)), snapshots);
  assert.deepEqual(childEvents(), eventsBefore);
  assert.deepEqual(store.dueReminders(), remindersBefore);

  store.reopenTask(parent);
  checkPending(false, true);
  assert.deepEqual(history().items, [independentEvent]);
  store.completeTask(parent);
  const recycled = store.changeRecycle('recycle', store.taskTarget(parent));
  assert.equal(recycled.kind, 'recycled');
  assert.deepEqual(store.pinScopeCountsByProject([...open, parent]), new Map([
    [childProject, { opened: 3, total: 3 }],
    [null, { opened: 0, total: 1 }],
  ]));
  checkPending(false);
  assert.deepEqual(history().items, [independentEvent]);
  assert.equal(store.changeRecycle('restore', recycled.target).kind, 'restored');
  checkPending(true);
  assert.deepEqual([waiting, todo, done].map(id => head(store, id)), snapshots);
  assert.deepEqual(childEvents(), eventsBefore);
});

test('AC-25 applies pending visibility before count and limit and preserves issued cursor boundaries', t => {
  const store = fixture(t).reopen();
  const parent = store.createText(draft('Parent outside project')).id;
  const projectId = store.createProject('Paged project').id;
  const save = priority => store.savePlannedTask(null, draft('Match'), {
    projectId, priority, dueAt: null, followUpAt: null,
    dueReminder: false, followUpReminder: false, focusDate: null,
  }).id;
  const older = Array.from({ length: 5 }, () => save('normal')).reverse();
  const hidden = [save('normal'), save('high')];
  const anchor = save('high');
  const newer = Array.from({ length: 49 }, () => save('high')).reverse();
  for (const id of [...hidden, anchor]) {
    assert.equal(store.setTaskParent(move(store, id, store.taskTarget(parent))).kind, 'committed');
  }
  const queries = [{ ...query, projectId }, { ...query, projectId,
    filters: { text: 'Match', highOnly: false, waitingOnly: false } }];
  const cursors = queries.map(input => {
    const page = store.taskPage(input, null);
    assert.equal(page.total, 57);
    assert.deepEqual(page.items.map(({ id }) => id), [...newer, anchor]);
    assert.ok(page.nextCursor);
    return page.nextCursor;
  });
  store.completeTask(parent);
  for (const [i, input] of queries.entries()) {
    const continuation = store.taskPage(input, cursors[i]);
    assert.equal(continuation.total, 54);
    assert.deepEqual(continuation.items.map(({ id }) => id), older);
    assert.equal(continuation.nextCursor, null);
    const first = store.taskPage(input, null);
    assert.equal(first.total, 54);
    assert.deepEqual(first.items.map(({ id }) => id), [...newer, older[0]]);
    assert.ok(first.nextCursor);
    const last = store.taskPage(input, first.nextCursor);
    assert.equal(last.total, 54);
    assert.deepEqual(last.items.map(({ id }) => id), older.slice(1));
    assert.equal(last.nextCursor, null);
  }
});

test('PT-028 restores forward references and rejects v7 and malformed hierarchy without changing the live dataset', t => {
  const f = fixture(t);
  let store = f.reopen();
  const { id: child } = store.createText(draft('Child created first'));
  const { id: parent } = store.createText(draft('Parent created later'));
  const { id: other } = store.createText(draft('Another root'));
  assert.equal(store.setTaskParent(move(store, child, store.taskTarget(parent))).kind, 'committed');
  store = f.reopen();
  assert.deepEqual(head(store, child).relation, relation(parent, 1));
  store.changeRecycle('recycle', store.taskTarget(child));
  store.exportBackup(f.backup);
  validateSnapshotFile(f.backup);
  for (const [label, sql, error] of [
    ['v7', 'PRAGMA user_version = 7;', /unsupported version 7/],
    ['missing', "UPDATE tasks SET parent_id = 'missing' WHERE id = ?", /invalid task hierarchy/],
    ['self', 'UPDATE tasks SET parent_id = id WHERE id = ?', /invalid task hierarchy/],
    ['cycle', `UPDATE tasks SET parent_id = '${child}' WHERE id = ?`, /invalid task hierarchy/],
    ['depth', `UPDATE tasks SET parent_id = '${other}' WHERE id = ?`, /invalid task hierarchy/],
    ['revision', 'UPDATE tasks SET relation_revision = -1 WHERE id = ?', /invalid task hierarchy/],
  ]) {
    const malformed = join(f.dir, `${label}.sqlite`);
    copyFileSync(f.backup, malformed);
    const db = new DatabaseSync(malformed);
    db.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON; DROP TRIGGER tasks_hierarchy_update');
    db.prepare(sql).run(...(sql.includes('?') ? [label === 'missing' ? child : parent] : []));
    db.exec(hierarchyTriggers.tasks_hierarchy_update);
    db.close();
    const bytes = readFileSync(malformed);
    const epoch = store.readEditor(null).epoch;
    assert.throws(() => store.restoreBackup(malformed), error);
    assert.throws(() => new SqliteCaptureStore(malformed), error);
    assert.deepEqual(readFileSync(malformed), bytes);
    assert.equal(store.readEditor(null).epoch, epoch);
    assert.equal(readdirSync(f.dir).some(entry => entry.includes('pre-restore')), false);
  }
  const sql = new DatabaseSync(f.file);
  try {
    assert.throws(() => sql.prepare('UPDATE tasks SET parent_id = ? WHERE id = ?').run(other, parent), /Invalid task hierarchy/);
    assert.throws(() => sql.prepare('UPDATE tasks SET parent_id = id WHERE id = ?').run(other), /CHECK constraint failed/);
  } finally { sql.close(); }
  assert.equal(store.purgeRecycle(store.recyclePurgeSnapshot().stamp), 1);
  const before = store.readEditor(null).epoch;
  store.restoreBackup(f.backup);
  assert.notEqual(store.readEditor(null).epoch, before);
  assert.deepEqual(store.readTaskChildren(parent), []);
  store.changeRecycle('restore', store.recyclePage(null).items[0].target);
  assert.deepEqual(head(store, child).relation, relation(parent, 1));
  assert.deepEqual(head(store, parent).relation, relation(null, 0, 1));
});
