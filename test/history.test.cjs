'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { SqliteCaptureStore } = require('../dist/storage');
const { parseHistoryQuery } = require('../dist/tasks');

const query = (overrides = {}) => ({ title: '', fromDate: '', toDate: '', ...overrides });
const draft = (title = 'Synthetic task') => ({ title, notes: 'literal\n  notes ', sourceUrl: 'https://example.com/synthetic' });
const capture = {
  id: 'synthetic-image', createdAt: '2000-01-01T00:00:00.000Z',
  png: Uint8Array.from(Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAcAAAAJCAYAAAD+WDajAAAADElEQVR4nGNgGAUMAAEFAAGekBwbAAAAAElFTkSuQmCC', 'base64')),
  width: 7, height: 9,
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function databasePath(t) {
  const dir = mkdtempSync(join('test', '.history-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'captures.sqlite');
}

function createOriginal(db, version) {
  db.exec(`
    CREATE TABLE tasks (id TEXT PRIMARY KEY NOT NULL, title TEXT, created_at TEXT NOT NULL) STRICT;
    CREATE TABLE attachments (
      task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id),
      png BLOB NOT NULL CHECK (length(png) > 0),
      width INTEGER NOT NULL CHECK (width > 0), height INTEGER NOT NULL CHECK (height > 0)
    ) STRICT;
    CREATE INDEX original_title_index ON tasks(title);
    CREATE TABLE original_evidence (value TEXT NOT NULL) STRICT;
    INSERT INTO original_evidence VALUES ('keep all original tables and indexes');
    INSERT INTO tasks (rowid, id, title, created_at) VALUES
      (3, 'old-image', NULL, '2030-01-01T00:00:00.000Z'),
      (9, 'old-text', '合成记录', '2020-01-01T00:00:00.000Z');
  `);
  db.prepare('INSERT INTO attachments VALUES (?, ?, ?, ?)').run('old-image', capture.png, 7, 9);
  if (version === 2) {
    db.exec(`
      ALTER TABLE tasks ADD COLUMN notes TEXT NOT NULL DEFAULT '';
      ALTER TABLE tasks ADD COLUMN source_url TEXT NOT NULL DEFAULT '';
      ALTER TABLE tasks ADD COLUMN in_inbox INTEGER NOT NULL DEFAULT 1 CHECK (in_inbox IN (0, 1));
      ALTER TABLE tasks ADD COLUMN status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'waiting', 'done'));
      UPDATE tasks SET status = 'done', in_inbox = 0, notes = 'original completed notes',
        source_url = 'https://example.com/original' WHERE id = 'old-image';
      UPDATE tasks SET status = 'waiting', notes = 'original waiting notes' WHERE id = 'old-text';
    `);
  }
  db.exec(`PRAGMA user_version = ${version}`);
}

function state(db) {
  return {
    version: db.prepare('PRAGMA user_version').get().user_version,
    schema: db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name').all(),
    tasks: db.prepare('SELECT rowid, * FROM tasks ORDER BY rowid').all(),
    images: db.prepare('SELECT * FROM attachments ORDER BY task_id').all(),
    evidence: db.prepare('SELECT * FROM original_evidence').all(),
  };
}

function events(db) {
  return db.prepare('SELECT rowid, * FROM task_events ORDER BY rowid').all();
}

test('history query parser requires exact fields, bounded literal title and real calendar dates', () => {
  assert.deepEqual(parseHistoryQuery(query()), query());
  for (const date of ['0000-02-29', '0001-01-01', '0099-12-31', '2000-02-29', '2024-02-29', '9999-12-31']) {
    assert.deepEqual(parseHistoryQuery(query({ fromDate: date, toDate: date })), query({ fromDate: date, toDate: date }));
  }
  const literal = '  %_\\\' OR 1=1 -- 中文  ';
  assert.equal(parseHistoryQuery(query({ title: literal })).title, literal);
  assert.equal(parseHistoryQuery(query({ title: 'x'.repeat(500) })).title.length, 500);
  const hidden = query();
  Object.defineProperty(hidden, 'hidden', { value: true });
  for (const input of [
    null, undefined, [], 1, '', false, {}, { title: '', fromDate: '' },
    query({ extra: '' }), query({ [Symbol('extra')]: true }), hidden, Object.create(query()),
    query({ title: null }), query({ title: [] }), query({ title: 'x'.repeat(501) }), query({ title: 'a\0b' }),
    query({ fromDate: null }), query({ toDate: 1 }), query({ fromDate: '2024-02-02', toDate: '2024-02-01' }),
  ]) assert.throws(() => parseHistoryQuery(input), /Invalid history/);
  for (const date of [
    ' ', '2024-1-01', '2024-01-1', '24-01-01', '2024-01-01 ', ' 2024-01-01',
    '2024-01-01T00:00:00Z', '2023-02-29', '1900-02-29', '2024-02-30', '2024-04-31',
    '2024-00-01', '2024-13-01', '2024-01-00', '2024-01-32', '10000-01-01', '-001-01-01',
    '2024/01/01', '２０２４-01-01', '2024-01-01\n', '2024-01-\0',
  ]) {
    assert.throws(() => parseHistoryQuery(query({ fromDate: date })), /Invalid history date/);
    assert.throws(() => parseHistoryQuery(query({ toDate: date })), /Invalid history date/);
  }
});

for (const version of [1, 2]) {
  test(`refuses v${version} with active WAL without changing source, sidecars or earlier snapshots`, (t) => {
    const filename = databasePath(t);
    const original = new DatabaseSync(filename);
    const oldBackup = `${filename}.pre-v2-existing.sqlite`;
    const oldBytes = Buffer.from('synthetic previous backup');
    writeFileSync(oldBackup, oldBytes);
    try {
      createOriginal(original, version);
      original.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; UPDATE original_evidence SET value = 'WAL-only change'");
      const expected = state(original);
      const files = readdirSync(dirname(filename));
      const snapshot = () => files.map(file => readFileSync(join(dirname(filename), file)));
      const bytes = snapshot();
      assert.ok(files.includes('captures.sqlite-wal'));
      assert.throws(() => new SqliteCaptureStore(filename), new RegExp(`unsupported version ${version}`));
      assert.deepEqual(readdirSync(dirname(filename)), files);
      assert.deepEqual(snapshot(), bytes);
      assert.deepEqual(state(original), expected);
      assert.deepEqual(original.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check), ['ok']);
      assert.deepEqual(readFileSync(oldBackup), oldBytes);
    } finally { original.close(); }
  });
}

test('complete/reopen cycles persist every immutable occurrence and preserve original data', (t) => {
  const filename = databasePath(t);
  let now = '2026-03-08T06:59:59.000Z';
  const store = new SqliteCaptureStore(filename, () => new Date(now));
  const verifier = new DatabaseSync(filename);
  let expectedEvents;
  let expectedPage;
  let expectedText;
  let expectedImage;
  try {
    store.save(capture);
    store.updateTask(capture.id, draft('Action from image'));
    const text = store.createText(draft('Text action'));
    assert.equal(text.createdAt, now);
    const originalImage = store.getTask(capture.id);
    const originalText = store.getTask(text.id);
    const originalRows = verifier.prepare('SELECT rowid, id, title, created_at, notes, source_url FROM tasks ORDER BY rowid').all();
    assert.deepEqual(store.completeTask(capture.id), { ...originalImage, status: 'done' });
    now = '2026-03-09T08:00:00.000Z';
    assert.deepEqual(store.reopenTask(capture.id), originalImage);
    assert.equal(store.history(query(), null).total, 0);
    assert.equal(events(verifier)[0].occurred_at, '2026-03-08T06:59:59.000Z');
    now = '2026-03-10T09:00:00.000Z';
    store.completeTask(capture.id);
    store.reopenTask(capture.id);
    store.completeTask(text.id);
    assert.equal(store.tasks('all', null).total, 1);
    store.reopenTask(text.id);
    assert.equal(store.tasks('all', null).total, 2);
    expectedImage = store.getTask(capture.id);
    expectedText = store.getTask(text.id);
    expectedPage = store.history(query(), null);
    expectedEvents = events(verifier);
    assert.deepEqual(expectedPage, { items: [], total: 0, nextCursor: null });
    assert.equal(expectedEvents.length, 6);
    assert.deepEqual(expectedEvents.map(event => event.kind), ['completed', 'reopened', 'completed', 'reopened', 'completed', 'reopened']);
    assert.equal(new Set(expectedEvents.map(event => event.id)).size, 6);
    for (const event of expectedEvents) {
      assert.match(event.id, uuid);
      assert.equal(new Date(event.occurred_at).toISOString(), event.occurred_at);
      assert.equal(event.task_id, event.rowid <= 4 ? capture.id : text.id);
    }
    assert.deepEqual(verifier.prepare('SELECT rowid, id, title, created_at, notes, source_url FROM tasks ORDER BY rowid').all(), originalRows);
    assert.deepEqual(store.get(capture.id), capture);
    assert.deepEqual(expectedImage, originalImage);
    assert.deepEqual(expectedText, originalText);
    assert.throws(() => verifier.exec("UPDATE task_events SET occurred_at = 'changed'"), /append-only/);
    assert.throws(() => verifier.exec('DELETE FROM task_events'), /append-only/);
    assert.throws(() => verifier.prepare('INSERT INTO task_events VALUES (?, ?, ?, ?)').run('bad-kind', text.id, 'edited', now), /constraint failed/);
    assert.throws(() => verifier.prepare('INSERT INTO task_events VALUES (?, ?, ?, ?)').run(expectedEvents[0].id, text.id, 'completed', now), /constraint failed/);
    assert.deepEqual(events(verifier), expectedEvents);
  } finally {
    verifier.close();
    store.close();
  }
  const reopened = new SqliteCaptureStore(filename);
  const reader = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.deepEqual(events(reader), expectedEvents);
    assert.deepEqual(reopened.history(query(), null), expectedPage);
    assert.deepEqual(reopened.getTask(capture.id), expectedImage);
    assert.deepEqual(reopened.getTask(expectedText.id), expectedText);
    assert.deepEqual(reopened.get(capture.id), capture);
    assert.equal(reopened.tasks('all', null).total, 2);
    assert.deepEqual(readdirSync(dirname(filename)), ['captures.sqlite']);
  } finally {
    reader.close();
    reopened.close();
  }
});

test('waiting captures complete; invalid or duplicate transitions reject', (t) => {
  const filename = databasePath(t);
  const store = new SqliteCaptureStore(filename);
  const db = new DatabaseSync(filename);
  try {
    store.save(capture);
    db.prepare("UPDATE tasks SET status = 'waiting' WHERE id = ?").run(capture.id);
    assert.throws(() => store.reopenTask(capture.id), /Invalid task transition/);
    const completed = store.completeTask(capture.id);
    assert.equal(completed.status, 'done');
    assert.equal(store.tasks('all', null).total, 0);
    const expected = events(db);
    assert.throws(() => store.completeTask(capture.id), /Invalid task transition/);
    assert.deepEqual(events(db), expected);
    assert.deepEqual(store.getTask(capture.id), completed);
    assert.equal(store.reopenTask(capture.id).status, 'todo');
    assert.equal(store.tasks('all', null).total, 1);
    const todo = store.getTask(capture.id);
    const afterReopen = events(db);
    assert.throws(() => store.reopenTask(capture.id), /Invalid task transition/);
    assert.deepEqual(events(db), afterReopen);
    assert.deepEqual(store.getTask(capture.id), todo);
    for (const id of [null, undefined, 0, {}, [], '', 'x'.repeat(129)]) {
      assert.throws(() => store.completeTask(id), /Invalid task id/);
      assert.throws(() => store.reopenTask(id), /Invalid task id/);
    }
    for (const id of ['missing', "missing' OR 1=1 --"]) {
      assert.throws(() => store.completeTask(id), /Task not found/);
      assert.throws(() => store.reopenTask(id), /Task not found/);
    }
    assert.deepEqual(events(db), afterReopen);
    assert.deepEqual(store.get(capture.id), capture);
  } finally {
    db.close();
    store.close();
  }
});

test('status and event trigger failures roll back both writes on complete and reopen without silent fallback', (t) => {
  const filename = databasePath(t);
  const store = new SqliteCaptureStore(filename);
  const db = new DatabaseSync(filename);
  try {
    store.save(capture);
    for (const operation of ['completeTask', 'reopenTask']) {
      if (operation === 'reopenTask') store.completeTask(capture.id);
      const original = store.getTask(capture.id);
      const originalEvents = events(db);
      const originalPage = store.history(query(), null);
      for (const target of ['status', 'event']) {
        for (const failure of ['ABORT', 'ROLLBACK', 'IGNORE']) {
          const action = failure === 'IGNORE' ? 'IGNORE' : `${failure}, 'synthetic ${target} failure'`;
          db.exec(`
            CREATE TRIGGER synthetic_failure BEFORE ${target === 'status' ? 'UPDATE OF status ON tasks' : 'INSERT ON task_events'}
            BEGIN SELECT RAISE(${action}); END;
          `);
          try {
            assert.throws(() => store[operation](capture.id), /synthetic .* failure|Task status was not updated|Task event was not appended/);
          } finally { db.exec('DROP TRIGGER synthetic_failure'); }
          assert.deepEqual(store.getTask(capture.id), original);
          assert.deepEqual(events(db), originalEvents);
          assert.deepEqual(store.history(query(), null), originalPage);
          assert.deepEqual(store.get(capture.id), capture);
          db.exec('BEGIN IMMEDIATE; ROLLBACK');
        }
      }
    }
    assert.equal(store.reopenTask(capture.id).status, 'todo');
  } finally {
    db.close();
    store.close();
  }
});

test('invalid main-process clock rejects transitions without changing task or history', () => {
  const store = new SqliteCaptureStore(':memory:', () => new Date(NaN));
  try {
    store.save(capture);
    assert.throws(() => store.completeTask(capture.id), /Invalid time value/);
    assert.equal(store.getTask(capture.id).status, 'todo');
    assert.deepEqual(store.history(query(), null), { items: [], total: 0, nextCursor: null });
  } finally { store.close(); }
});

test('history pages latest completion rowids, not timestamps or task IDs, across cycles and new arrivals', () => {
  const store = new SqliteCaptureStore(':memory:', () => new Date('2026-12-08T00:00:00.000Z'));
  try {
    store.save(capture);
    const tasks = [capture, ...Array.from({ length: 104 }, () => store.createText(draft('Text')))];
    const ids = [];
    for (const { id } of tasks) {
      store.completeTask(id);
      store.reopenTask(id);
      store.completeTask(id);
      ids.push(store.history(query(), null).items[0].eventId);
    }
    const first = store.history(query(), null);
    assert.equal(first.total, 105);
    assert.equal(first.items.length, 50);
    assert.equal(first.nextCursor, ids[55]);
    assert.deepEqual(first.items.map(item => item.eventId), ids.slice(55).reverse());
    const arrivals = store.createText(draft('Arrival'));
    store.completeTask(arrivals.id);
    store.reopenTask(tasks[55].id); // A stale but valid completion cursor retains its rowid boundary.
    store.completeTask(tasks[55].id);
    store.updateTask(tasks[1].id, draft('Current text title'));
    const second = store.history(query(), first.nextCursor);
    const third = store.history(query(), second.nextCursor);
    assert.equal(second.total, 106);
    assert.equal(second.items.length, 50);
    assert.equal(third.items.length, 5);
    assert.equal(third.nextCursor, null);
    const all = [...first.items, ...second.items, ...third.items];
    assert.deepEqual(all.map(item => item.eventId), [...ids].reverse());
    assert.equal(new Set(all.map(item => item.eventId)).size, 105);
    assert.deepEqual(third.items.find(item => item.id === tasks[1].id), {
      id: tasks[1].id, title: 'Current text title', createdAt: tasks[1].createdAt, status: 'done',
      width: null, height: null, eventId: ids[1], completedAt: '2026-12-08T00:00:00.000Z',
    });
    const imageHistory = third.items.find(item => item.id === capture.id);
    assert.deepEqual([imageHistory.status, imageHistory.width, imageHistory.height], ['done', 7, 9]);
    assert.equal(store.history(query({ title: 'Current text title' }), first.nextCursor).total, 1);
    assert.equal(store.history(query({ title: 'does not match' }), first.nextCursor).total, 0);
  } finally { store.close(); }
});

test('history page boundary is exactly 50 completion rows, with reopened events excluded from count and cursors', (t) => {
  const filename = databasePath(t);
  const store = new SqliteCaptureStore(filename);
  const db = new DatabaseSync(filename);
  try {
    const hidden = store.createText(draft('Hidden'));
    store.completeTask(hidden.id);
    store.reopenTask(hidden.id);
    for (let index = 0; index < 50; index++) store.completeTask(store.createText(draft('Done')).id);
    const page = store.history(query(), null);
    assert.equal(page.items.length, 50);
    assert.equal(page.total, 50);
    assert.equal(page.nextCursor, null);
    const reopenedId = db.prepare("SELECT id FROM task_events WHERE kind = 'reopened' LIMIT 1").get().id;
    assert.throws(() => store.history(query(), reopenedId), /History cursor not found/);
    store.completeTask(hidden.id);
    const nextPage = store.history(query(), null);
    assert.equal(nextPage.items.length, 50);
    assert.notEqual(nextPage.nextCursor, null);
    assert.equal(store.history(query(), nextPage.nextCursor).items.length, 1);
  } finally {
    db.close();
    store.close();
  }
});

test('history title search is parameterized literal substring including SQL, wildcard, escape, Unicode and spaces', () => {
  const store = new SqliteCaptureStore(':memory:');
  try {
    const titles = ['100%_\\ literal', '100abX literal', "x' OR 1=1 -- suffix", '中文合成记录', 'with  two spaces'];
    const tasks = titles.map(title => store.createText(draft(title)));
    store.save(capture);
    for (const task of [...tasks, capture]) store.completeTask(task.id);
    assert.equal(store.history(query(), null).total, 6);
    assert.equal(store.history(query(), null).items[0].title, null);
    for (const [needle, index] of [['%', 0], ['_', 0], ['\\', 0], ['%_\\', 0], ["' OR 1=1 --", 2], ['合成', 3], ['  ', 4]]) {
      const page = store.history(query({ title: needle }), null);
      assert.equal(page.total, 1, needle);
      assert.deepEqual(page.items.map(item => item.id), [tasks[index].id]);
    }
    assert.equal(store.history(query({ title: "'; DELETE FROM tasks; --" }), null).total, 0);
    store.reopenTask(tasks[0].id);
    store.updateTask(tasks[0].id, draft('Renamed current title'));
    assert.equal(store.history(query({ title: '%' }), null).total, 0);
    assert.equal(store.history(query({ title: 'Renamed' }), null).total, 0);
    assert.equal(store.history(query(), null).total, 5);
    store.completeTask(tasks[0].id);
    assert.equal(store.history(query({ title: 'Renamed' }), null).items[0].status, 'done');
    assert.equal(store.history(query(), null).total, 6);
  } finally { store.close(); }
});

test('latest append wins before date, text and project filters, while recycle and backups retain the full event stream', t => {
  const filename = databasePath(t);
  const backup = join(dirname(filename), 'full-history.sqlite');
  let now = new Date(2026, 6, 22, 12);
  const store = new SqliteCaptureStore(filename, () => now);
  const verifier = new DatabaseSync(filename);
  try {
    const project = store.createProject('Synthetic');
    const task = store.createText({ ...draft('Latest only'), notes: 'literal %_' });
    store.savePlannedTask(task.id, { ...draft('Latest only'), notes: 'literal %_' },
      { ...store.getTaskPlan(task.id), projectId: project.id });
    store.completeTask(task.id);
    store.reopenTask(task.id);
    now = new Date(2026, 6, 20, 12); // Clock moved back; the first occurrence must not win.
    store.completeTask(task.id);
    const original = events(verifier);
    const search = { text: '%_', fromDate: '2026-07-22', toDate: '2026-07-22' };
    assert.deepEqual(store.projectHistory(search, project.id, null), { items: [], total: 0, nextCursor: null });
    const latest = store.projectHistory({ ...search, fromDate: '2026-07-20', toDate: '2026-07-20' }, project.id, null);
    assert.equal(latest.total, 1);
    assert.equal(latest.items[0].eventId, original[2].id);
    assert.equal(latest.items[0].completedAt, now.toISOString());
    assert.equal(store.projectHistory({ ...search, fromDate: '', toDate: '' }, '', null).total, 0);
    const recycled = store.changeRecycle('recycle', store.taskTarget(task.id));
    assert.deepEqual(store.history(query(), null), { items: [], total: 0, nextCursor: null });
    assert.deepEqual(store.recycledTask(task.id, false).events.map(event => event.id), original.map(event => event.id).reverse());
    store.exportBackup(backup);
    const backupReader = new DatabaseSync(backup, { readOnly: true });
    try { assert.deepEqual(events(backupReader), original); } finally { backupReader.close(); }
    store.changeRecycle('restore', recycled.target);
    assert.deepEqual(store.history(query(), null).items, latest.items);
    assert.deepEqual(events(verifier), original);
  } finally { verifier.close(); store.close(); }
});

test('store validates all history inputs and unknown cursors without mutation or fabricated events', () => {
  const store = new SqliteCaptureStore(':memory:');
  try {
    store.save(capture);
    for (const bad of [null, undefined, {}, [], query({ title: 1 }), query({ fromDate: '2024-02-30' }), query({ extra: true })]) {
      assert.throws(() => store.history(bad, null), /Invalid history/);
    }
    for (const cursor of [undefined, '', 1, {}, [], 'x'.repeat(129)]) {
      assert.throws(() => store.history(query(), cursor), /Invalid task id/);
    }
    for (const cursor of ['missing', capture.id, "' OR 1=1 --"]) {
      assert.throws(() => store.history(query(), cursor), /History cursor not found/);
    }
    assert.deepEqual(store.history(query(), null), { items: [], total: 0, nextCursor: null });
    assert.equal(store.getTask(capture.id).status, 'todo');
  } finally { store.close(); }
});

function addHistoryChild(store, parentId, title, notes = 'Synthetic child notes', projectId = null) {
  const task = store.savePlannedTask(null, { ...draft(title), notes },
    { ...store.getTaskPlan(parentId), projectId });
  const { epoch, snapshot } = store.readEditor(task.id);
  assert.equal(store.setTaskParent({ epoch, taskId: task.id, parent: store.taskTarget(parentId),
    expected: { lifecycle: snapshot.revisions.lifecycle_revision, relation: snapshot.relation.revision } }).kind, 'committed');
  return task.id;
}

test('AC-28 categorized history follows real parent and child transitions without writing history', t => {
  const filename = databasePath(t);
  let now = new Date(2026, 6, 24, 12);
  const store = new SqliteCaptureStore(filename, () => now);
  const verifier = new DatabaseSync(filename, { readOnly: true });
  try {
    const parentProject = store.createProject('Parent project').id;
    const childProject = store.createProject('Child project').id;
    const parent = store.createText(draft('Parent needle')).id;
    store.savePlannedTask(parent, draft('Parent needle'), { ...store.getTaskPlan(parent), projectId: parentProject });
    const child = addHistoryChild(store, parent, 'Waiting child', 'Child literal %_', childProject);
    const ownChild = addHistoryChild(store, parent, 'Completed child');
    const pending = addHistoryChild(store, parent, 'Pending child');
    const standalone = store.createText(draft('Standalone')).id;
    const tasks = () => store.projectHistory(query(), null, null, 'tasks').items;
    const subtasks = (input = query(), projectId = null) =>
      store.projectHistory(input, projectId, null, 'subtasks').items;
    const states = () => verifier.prepare('SELECT * FROM tasks ORDER BY rowid').all();

    store.setWaiting(child, true);
    store.completeTask(ownChild);
    store.completeTask(standalone);
    const own = events(verifier)[0];
    assert.deepEqual(subtasks().map(row => row.id), [ownChild]);
    const beforeParent = states().filter(row => row.parent_id === parent);
    store.completeTask(parent);
    store.reopenTask(parent);
    now = new Date(2026, 6, 20, 12); // The latest transition, not the greatest timestamp, wins.
    store.completeTask(parent);
    const beforeReads = events(verifier);
    const latestParent = beforeReads.at(-1);
    const rowsBeforeReads = states();
    assert.equal(beforeReads.length, 5);
    assert.deepEqual(rowsBeforeReads.filter(row => row.parent_id === parent), beforeParent);
    assert.deepEqual(tasks().map(row => row.id), [parent, standalone]);
    assert.deepEqual(store.projectHistory(query(), null, null).items.map(row => row.id), [parent, standalone, ownChild]);
    const byId = new Map(subtasks().map(row => [row.id, row]));
    assert.deepEqual([...byId.keys()].sort(), [child, ownChild, pending].sort());
    for (const [id, status, event] of [[child, 'waiting', latestParent], [pending, 'todo', latestParent], [ownChild, 'done', own]]) {
      const row = byId.get(id);
      assert.equal(row.status, status);
      assert.equal(row.eventId, event.id);
      assert.equal(row.completedAt, event.occurred_at);
      assert.equal(Object.hasOwn(row, 'archivedWithParent'), status !== 'done');
      if (status !== 'done') assert.equal(row.archivedWithParent, true);
    }

    const search = { text: '%_', fromDate: '2026-07-20', toDate: '2026-07-20' };
    assert.deepEqual(subtasks(search, childProject), [byId.get(child)]);
    assert.deepEqual(subtasks(search, parentProject), []);
    assert.deepEqual(subtasks(search, ''), []);
    assert.deepEqual(subtasks(query({ title: '%_' }), childProject), []);
    assert.deepEqual(subtasks(query({ title: 'Parent needle' })), []);
    assert.deepEqual(subtasks({ ...search, fromDate: '2026-07-24', toDate: '2026-07-24' }), []);
    assert.deepEqual(subtasks(query({ fromDate: '2026-07-24', toDate: '2026-07-24' })), [byId.get(ownChild)]);
    assert.deepEqual(events(verifier), beforeReads);
    assert.deepEqual(states(), rowsBeforeReads);

    now = new Date(2026, 6, 25, 12);
    store.completeTask(child);
    const childCompletion = events(verifier).at(-1);
    const completedChild = subtasks()[0];
    assert.equal(completedChild.eventId, childCompletion.id);
    assert.equal(completedChild.completedAt, childCompletion.occurred_at);
    assert.equal(completedChild.status, 'done');
    assert.equal(Object.hasOwn(completedChild, 'archivedWithParent'), false);
    store.reopenTask(child);
    assert.deepEqual(subtasks().find(row => row.id === child),
      { ...byId.get(child), status: store.getTask(child).status });
    store.reopenTask(parent);
    assert.deepEqual(subtasks(), [byId.get(ownChild)]);
    assert.deepEqual(tasks().map(row => row.id), [standalone]);

    store.completeTask(parent);
    const recycledChild = store.changeRecycle('recycle', store.taskTarget(pending));
    assert.equal(subtasks().some(row => row.id === pending), false);
    const recycledParent = store.changeRecycle('recycle', store.taskTarget(parent));
    assert.deepEqual(subtasks(), [byId.get(ownChild)]);
    assert.deepEqual(tasks().map(row => row.id), [standalone]);
    assert.equal(store.changeRecycle('restore', recycledParent.target).kind, 'restored');
    assert.equal(store.changeRecycle('restore', recycledChild.target).kind, 'restored');
    assert.equal(subtasks().some(row => row.id === pending && row.archivedWithParent === true), true);
    assert.deepEqual(events(verifier).slice(0, beforeReads.length), beforeReads);
    assert.deepEqual(events(verifier).slice(beforeReads.length).map(row => [row.task_id, row.kind]),
      [[child, 'completed'], [child, 'reopened'], [parent, 'reopened'], [parent, 'completed']]);
  } finally { verifier.close(); store.close(); }
});

test('AC-28 categorized cursors page through shared parent events and reject other tabs', () => {
  const store = new SqliteCaptureStore(':memory:');
  try {
    const parent = store.createText(draft('Parent')).id;
    const own = addHistoryChild(store, parent, 'Older completed child');
    store.completeTask(own);
    const children = Array.from({ length: 101 }, () => addHistoryChild(store, parent, 'Sibling'));
    store.completeTask(parent);
    const newer = addHistoryChild(store, parent, 'Newer completed child');
    store.completeTask(newer);
    const page = (before, category) => store.projectHistory(query(), null, before, category);
    const first = page(null, 'subtasks');
    const second = page(first.nextCursor, 'subtasks');
    const third = page(second.nextCursor, 'subtasks');
    assert.deepEqual([first, second, third].map(p => [p.items.length, p.total]), [[50, 103], [50, 103], [3, 103]]);
    assert.equal(third.nextCursor, null);
    assert.deepEqual([first, second, third].flatMap(p => p.items.map(row => row.id)),
      [newer, ...children.sort().reverse(), own]);
    assert.deepEqual(page(first.nextCursor, 'subtasks'), second);
    assert.throws(() => page(first.nextCursor, 'tasks'), /Invalid history cursor/);
    assert.throws(() => page(first.nextCursor), /Invalid task id/);
    for (const before of [undefined, '', {}, first.items[0].eventId, `${first.nextCursor}\0extra`, 'subtasks\0\0bad']) {
      assert.throws(() => page(before, 'subtasks'), /Invalid history cursor/);
    }
    assert.throws(() => page(`subtasks\0${randomUUID()}\0${parent}`, 'subtasks'), /History cursor not found/);
    assert.throws(() => page(`subtasks\0${first.items[0].eventId}\0${randomUUID()}`, 'subtasks'), /History cursor not found/);
    assert.throws(() => page(null, 'other'), /Invalid history category/);

    for (let i = 0; i < 50; i++) store.completeTask(store.createText(draft(`Top-level ${i}`)).id);
    const top = page(null, 'tasks');
    assert.equal(top.total, 51);
    assert.deepEqual(page(top.nextCursor, 'tasks').items.map(row => row.id), [parent]);
    assert.throws(() => page(top.nextCursor, 'subtasks'), /Invalid history cursor/);
    const legacy = page(null);
    assert.equal(legacy.total, 53);
    assert.equal(legacy.nextCursor, legacy.items.at(-1).eventId);
    assert.deepEqual(page(legacy.nextCursor).items.map(row => row.id), [newer, parent, own]);

    store.changeRecycle('recycle', store.taskTarget(first.items.at(-1).id));
    assert.deepEqual(page(first.nextCursor, 'subtasks'), { ...second, total: second.total - 1 });
  } finally { store.close(); }
});

test('local-calendar completion ranges cover UTC offsets and 23/25-hour DST days without creation-date leakage', () => {
  const storagePath = resolve('dist', 'storage.js');
  const script = `
    const assert = require('node:assert/strict');
    const { SqliteCaptureStore } = require(process.env.PINTASK_STORAGE_MODULE);
    const query = overrides => ({ title: '', fromDate: '', toDate: '', ...overrides });
    const store = new SqliteCaptureStore(':memory:', () => new Date(now));
    let now = '2026-01-01T00:00:00.000Z';
    try {
      for (const day of ['2026-01-01', '2026-03-08', '2026-11-01', '2024-02-29', '0099-01-01']) {
        const [year, month, date] = day.split('-').map(Number);
        function boundary(offset) {
          const value = new Date(0);
          value.setFullYear(year, month - 1, date + offset);
          value.setHours(0, 0, 0, 0);
          return value.getTime();
        }
        const start = boundary(0);
        const end = boundary(1);
        if (process.env.TZ === 'America/New_York' && day === '2026-03-08') assert.equal(end - start, 23 * 3600000);
        if (process.env.TZ === 'America/New_York' && day === '2026-11-01') assert.equal(end - start, 25 * 3600000);
        const completed = [];
        for (const milliseconds of [start - 1, start, start + 1, end - 1, end, end + 1]) {
          now = new Date(milliseconds).toISOString();
          const task = store.createText({ title: 'Boundary ' + day, notes: '', sourceUrl: '' });
          store.completeTask(task.id);
          completed.push(task.id);
        }
        const page = store.history(query({ title: day, fromDate: day, toDate: day }), null);
        assert.equal(page.total, 3, process.env.TZ + ' ' + day);
        assert.deepEqual(page.items.map(item => item.id), [completed[3], completed[2], completed[1]]);
        assert.equal(store.history(query({ title: day, fromDate: day }), null).total, 5);
        assert.equal(store.history(query({ title: day, toDate: day }), null).total, 4);
        assert.ok(page.items.every(item => item.status === 'done'));
      }
      now = '2026-06-01T00:00:00.000Z';
      const task = store.createText({ title: 'Old creation', notes: '', sourceUrl: '' });
      now = new Date(2026, 11, 8, 12).toISOString();
      store.completeTask(task.id);
      assert.equal(store.history(query({ title: 'Old creation', fromDate: '2026-12-08', toDate: '2026-12-08' }), null).total, 1);
      assert.equal(store.history(query({ title: 'Old creation', fromDate: '2026-06-01', toDate: '2026-06-01' }), null).total, 0);
    } finally { store.close(); }
  `;
  for (const timezone of ['UTC', 'Asia/Shanghai', 'Pacific/Honolulu', 'America/New_York']) {
    const result = spawnSync(process.execPath, ['-e', script], {
      encoding: 'utf8',
      env: { ...process.env, TZ: timezone, PINTASK_STORAGE_MODULE: storagePath },
      windowsHide: true,
    });
    assert.equal(result.status, 0, `${timezone}\n${result.stdout}\n${result.stderr}`);
    assert.equal(result.error, undefined);
  }
});
