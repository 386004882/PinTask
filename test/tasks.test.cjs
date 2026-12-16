'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, readdirSync, readFileSync, rmSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { SqliteCaptureStore } = require('../dist/storage');
const { APPLICATION_ID, SCHEMA_VERSION } = require('../dist/storage-schema');
const { parseTaskDraft, validateTaskId, validateSourceUrl } = require('../dist/tasks');

const image = {
  png: Uint8Array.from(Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=',
    'base64',
  )),
  width: 1,
  height: 1,
};
const draft = (overrides = {}) => ({ title: 'Synthetic task', notes: '', sourceUrl: '', ...overrides });

function databasePath(t) {
  const dir = mkdtempSync(join('test', '.tasks-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'captures.sqlite');
}

function readDatabase(filename, check) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try { return check(db); } finally { db.close(); }
}

function assertIntegrity(db) {
  assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check), ['ok']);
}

test('draft parsing trims title and URL but preserves notes as literal plain text', () => {
  const notes = '  <script>literal, not HTML</script>\r\n合成备注\t  ';
  assert.deepEqual(parseTaskDraft(draft({
    title: '  Action title \n',
    notes,
    sourceUrl: ' HTTPS://EXAMPLE.COM:443/a b?q=中文#part ',
  })), {
    title: 'Action title',
    notes,
    sourceUrl: 'https://example.com/a%20b?q=%E4%B8%AD%E6%96%87#part',
  });
  assert.deepEqual(parseTaskDraft(draft({ title: '   ', notes: '' })), draft({ title: '' }));
  assert.equal(validateSourceUrl('  '), '');
  assert.equal(validateSourceUrl(' HTTP://EXAMPLE.COM:80 '), 'http://example.com/');
  assert.equal(parseTaskDraft(draft({ title: 'x'.repeat(500), notes: 'n'.repeat(50000) })).notes.length, 50000);
  const longestUrl = `https://example.com/${'x'.repeat(4096 - 'https://example.com/'.length)}`;
  assert.equal(validateSourceUrl(longestUrl), longestUrl);
});

test('draft parsing rejects wrong shapes, additional fields, nonstrings, limits and NUL', () => {
  const hiddenExtra = draft();
  Object.defineProperty(hiddenExtra, 'hidden', { value: true });
  for (const input of [
    null, undefined, [], '', 1, false,
    {}, { title: '', notes: '' }, { title: '', notes: '', url: '' },
    draft({ projectId: 'not-approved' }), draft({ [Symbol('extra')]: true }), hiddenExtra,
    Object.create(draft()), draft({ title: null }), draft({ notes: 1 }), draft({ sourceUrl: {} }),
    draft({ title: 'x'.repeat(501) }), draft({ notes: 'n'.repeat(50001) }),
    draft({ sourceUrl: 'x'.repeat(4097) }), draft({ title: 'a\0b' }), draft({ notes: 'a\0b' }),
  ]) assert.throws(() => parseTaskDraft(input), /Invalid /);
});

test('source URL validation allows only bounded HTTP(S) without credentials or ASCII controls', () => {
  for (const input of [
    null, undefined, 1, {}, 'not a URL', '/relative', '//example.com',
    'javascript:alert(1)', 'data:text/plain,test', 'file:///C:/synthetic', 'ftp://example.com',
    'https://user:password@example.com', 'https://user@example.com', 'https://:password@example.com',
    'https://example.com/\0', '\nhttps://example.com', 'https://exa\tmple.com', 'https://example.com\r',
    'https://example.com/\u007f', 'https://example.com/' + '中'.repeat(500), 'x'.repeat(4097),
  ]) assert.throws(() => validateSourceUrl(input), /Invalid source URL/);
  for (let control = 0; control <= 31; control++) {
    assert.throws(() => validateSourceUrl(`https://example.com/${String.fromCharCode(control)}`), /Invalid source URL/);
  }
  assert.equal(validateSourceUrl('https://example.com/?q=%00'), 'https://example.com/?q=%00');
});

test('task IDs are nonempty bounded strings and are never normalized', () => {
  for (const input of [null, undefined, 1, false, {}, [], '', 'x'.repeat(129)]) {
    assert.throws(() => validateTaskId(input), /Invalid task id/);
  }
  assert.equal(validateTaskId('x'.repeat(128)), 'x'.repeat(128));
  assert.equal(validateTaskId(" synthetic' OR 1=1 -- "), " synthetic' OR 1=1 -- ");
});

test('new stores create v8 directly, with no Inbox schema or upgrade snapshot', (t) => {
  const filename = databasePath(t);
  const store = new SqliteCaptureStore(filename);
  try {
    assert.deepEqual(store.tasks('all', null), { items: [], total: 0, nextCursor: null });
    store.save({ ...image, id: 'default-image', createdAt: '2026-12-08T00:00:00.000Z' });
    assert.deepEqual(store.getTask('default-image'), {
      id: 'default-image', title: null, createdAt: '2026-12-08T00:00:00.000Z',
      width: 1, height: 1, notes: '', sourceUrl: '', status: 'todo',
    });
    const verifier = new DatabaseSync(filename);
    try {
      assert.equal(verifier.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.equal(SCHEMA_VERSION, 8);
      assert.ok(verifier.prepare('PRAGMA table_xinfo(tasks)').all().every(column => !column.name.includes('inbox')));
      assert.equal(store.inbox, undefined);
      assert.equal(store.moveOut, undefined);
      assert.equal(verifier.prepare('PRAGMA application_id').get().application_id, APPLICATION_ID);
      assert.equal(verifier.prepare('SELECT count(*) AS n FROM capture_baseline').get().n, 0);
      assert.equal(verifier.prepare('SELECT count(*) AS n FROM mutation_receipts').get().n, 0);
      assert.deepEqual({ ...verifier.prepare('SELECT deleted_at, deleted_project_id FROM tasks').get() },
        { deleted_at: null, deleted_project_id: null });
      for (const sql of [
        "UPDATE tasks SET status = 'archived'",
        'UPDATE tasks SET notes = NULL', 'UPDATE tasks SET source_url = NULL',
        'UPDATE tasks SET status = NULL',
      ]) assert.throws(() => verifier.exec(sql), /constraint failed/);
      assertIntegrity(verifier);
    } finally { verifier.close(); }
    assert.deepEqual(readdirSync(dirname(filename)), ['captures.sqlite']);
  } finally { store.close(); }
});

test('v8 initialization rolls back all schema and markers on a late failure, then accepts the empty v0 file', (t) => {
  const filename = databasePath(t);
  const original = new DatabaseSync(filename);
  original.exec('VACUUM');
  original.close();
  const before = readFileSync(filename);
  const exec = DatabaseSync.prototype.exec;
  const stub = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql.includes('CREATE TABLE capture_baseline')) {
      exec.call(this, sql);
      throw new Error('synthetic failure after all DDL and marker writes');
    }
    return exec.call(this, sql);
  });
  try { assert.throws(() => new SqliteCaptureStore(filename), /synthetic failure/); }
  finally { stub.mock.restore(); }
  assert.deepEqual(readFileSync(filename), before);
  assert.deepEqual(readdirSync(dirname(filename)), ['captures.sqlite']);
  readDatabase(filename, db => {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 0);
    assert.equal(db.prepare('PRAGMA application_id').get().application_id, 0);
    assert.deepEqual(db.prepare('SELECT name FROM sqlite_schema').all(), []);
  });
  const reopened = new SqliteCaptureStore(filename);
  try { assert.equal(reopened.tasks('all', null).total, 0); } finally { reopened.close(); }
});

test('text tasks have no attachment, persist all fields, and permit notes-only creation', (t) => {
  const filename = databasePath(t);
  const store = new SqliteCaptureStore(filename);
  let created;
  let notesOnly;
  try {
    const start = Date.now();
    created = store.createText(draft({ title: '  Action  ', notes: '  literal\n备注  ', sourceUrl: ' https://EXAMPLE.COM ' }));
    notesOnly = store.createText(draft({ title: '  ', notes: '  Notes without title  ' }));
    assert.match(created.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.ok(Date.parse(created.createdAt) >= start && Date.parse(created.createdAt) <= Date.now());
    assert.equal(new Date(created.createdAt).toISOString(), created.createdAt);
    assert.deepEqual(created, {
      id: created.id, createdAt: created.createdAt, title: 'Action', width: null, height: null,
      notes: '  literal\n备注  ', sourceUrl: 'https://example.com/', status: 'todo',
    });
    assert.equal(notesOnly.title, '');
    assert.equal(notesOnly.notes, '  Notes without title  ');
    assert.notEqual(notesOnly.id, created.id);
    assert.equal(store.get(created.id), null);
    assert.equal(store.latest(), null);
    assert.deepEqual(store.recent(), []);
    readDatabase(filename, db => {
      assert.equal(db.prepare('SELECT count(*) AS total FROM attachments').get().total, 0);
      assert.equal(db.prepare('PRAGMA table_info(tasks)').all().some(row => row.name === 'project_id'), true);
      assert.equal(db.prepare("SELECT count(*) AS total FROM projects").get().total, 0);
      assert.equal(db.prepare('SELECT priority FROM tasks LIMIT 1').get().priority, 'normal');
    });
  } finally { store.close(); }
  const reopened = new SqliteCaptureStore(filename);
  try {
    assert.deepEqual(reopened.getTask(created.id), created);
    assert.deepEqual(reopened.getTask(notesOnly.id), notesOnly);
    assert.deepEqual(reopened.tasks('all', null).items.map(item => item.id), [notesOnly.id, created.id]);
  } finally { reopened.close(); }
});

test('editing image details never mutates original BLOB, creation metadata or insertion order', (t) => {
  const filename = databasePath(t);
  const store = new SqliteCaptureStore(filename);
  const capture = { ...image, id: 'image-to-edit', createdAt: '2026-12-08T00:00:00.000Z' };
  let edited;
  try {
    store.save(capture);
    const newer = store.createText(draft());
    edited = store.updateTask(capture.id, draft({ title: '  Action  ', notes: 'literal\n  notes ', sourceUrl: 'http://EXAMPLE.COM' }));
    assert.equal(edited.title, 'Action');
    assert.equal(edited.sourceUrl, 'http://example.com/');
    assert.equal(edited.notes, 'literal\n  notes ');
    assert.equal(edited.createdAt, capture.createdAt);
    assert.equal(edited.status, 'todo');
    assert.deepEqual(store.get(capture.id), capture);
    assert.deepEqual(store.latest(), capture);
    assert.deepEqual(store.recent(), [{ id: capture.id, createdAt: capture.createdAt, width: 1, height: 1 }]);
    assert.deepEqual(store.tasks('all', null).items.map(item => item.id), [newer.id, capture.id]);
    const blank = store.updateTask(capture.id, draft({ title: '', notes: '', sourceUrl: '' }));
    assert.equal(blank.title, '');
    assert.deepEqual(store.get(capture.id), capture);
    edited = store.updateTask(capture.id, draft({ title: 'Saved again', notes: 'preserved', sourceUrl: 'https://example.com/path' }));
  } finally { store.close(); }
  const reopened = new SqliteCaptureStore(filename);
  try {
    assert.deepEqual(reopened.getTask(capture.id), edited);
    assert.deepEqual(reopened.get(capture.id), capture);
  } finally { reopened.close(); }
});

test('editing a text task cannot erase its last title and note into an empty task', (t) => {
  const filename = databasePath(t);
  const store = new SqliteCaptureStore(filename);
  try {
    const task = store.createText(draft({ title: 'Keep this action', notes: '' }));
    assert.throws(() => store.updateTask(task.id, draft({ title: ' ', notes: '\n ' })), /Invalid empty text task/);
    assert.deepEqual(store.getTask(task.id), task);
    assert.equal(store.tasks('all', null).total, 1);
  } finally { store.close(); }
});

test('unclassified text and images remain in all tasks after reopen without changing image-only APIs', (t) => {
  const filename = databasePath(t);
  const store = new SqliteCaptureStore(filename);
  const capture = { ...image, id: 'moved-image', createdAt: '2026-12-08T00:00:00.000Z' };
  let moved;
  try {
    store.save(capture);
    const text = store.createText(draft());
    moved = [store.getTask(capture.id), text];
    moved = moved.map(task => {
      assert.equal(task.status, 'todo');
      const title = task.title ?? '';
      const edited = store.updateTask(task.id, draft({ title, notes: task.notes, sourceUrl: task.sourceUrl }));
      assert.deepEqual(edited, { ...task, title });
      return edited;
    });
    assert.equal(store.tasks('all', null).total, 2);
    assert.deepEqual(store.get(capture.id), capture);
    assert.deepEqual(store.latest(), capture);
    assert.deepEqual(store.recent(), [{ id: capture.id, createdAt: capture.createdAt, width: 1, height: 1 }]);
  } finally { store.close(); }
  const reopened = new SqliteCaptureStore(filename);
  try {
    assert.deepEqual(moved.map(task => reopened.getTask(task.id)), moved);
    assert.equal(reopened.tasks('all', null).total, 2);
    assert.deepEqual(reopened.get(capture.id), capture);
  } finally { reopened.close(); }
});

test('mixed text/image pages use 50+1 rowid keysets across equal times, edits and new arrivals', (t) => {
  const filename = databasePath(t);
  const store = new SqliteCaptureStore(filename);
  const ids = [];
  try {
    for (let index = 0; index < 105; index++) {
      if (index % 2 === 0) {
        const id = `mixed-${105 - index}`;
        store.save({ ...image, id, createdAt: '2026-12-08T00:00:00.000Z' });
        ids.push(id);
      } else {
        ids.push(store.createText(draft({ title: `Text ${index}` })).id);
      }
    }
    const verifier = new DatabaseSync(filename);
    try {
      verifier.exec("UPDATE tasks SET created_at = '2026-12-08T00:00:00.000Z'");
      const first = store.tasks('all', null);
      assert.equal(first.items.length, 50);
      assert.equal(first.total, 105);
      assert.equal(first.nextCursor, ids[55]);
      assert.deepEqual(first.items.map(item => item.id), ids.slice(55).reverse());
      for (const item of first.items) {
        assert.deepEqual(Object.keys(item).sort(), ['createdAt', 'height', 'id', 'title', 'width']);
        assert.equal(item.width, ids.indexOf(item.id) % 2 === 0 ? 1 : null);
        assert.equal(item.height, item.width);
      }
      store.updateTask(ids[0], draft({ title: 'Editing old rows does not reorder them' }));
      store.createText(draft({ title: 'New arrival' }));
      const second = store.tasks('all', first.nextCursor);
      const third = store.tasks('all', second.nextCursor);
      assert.equal(second.items.length, 50);
      assert.equal(third.items.length, 5);
      assert.equal(third.nextCursor, null);
      assert.equal(second.total, 106);
      assert.deepEqual([...first.items, ...second.items, ...third.items].map(item => item.id), [...ids].reverse());
    } finally { verifier.close(); }
  } finally { store.close(); }
});

test('all tasks excludes done tasks and includes both waiting and todo', (t) => {
  const filename = databasePath(t);
  const store = new SqliteCaptureStore(filename);
  try {
    const todo = store.createText(draft());
    const waiting = store.createText(draft());
    const done = store.createText(draft());
    const doneImage = { ...image, id: 'done-image', createdAt: '2026-12-08T00:00:00.000Z' };
    store.save(doneImage);
    const verifier = new DatabaseSync(filename);
    try {
      verifier.prepare("UPDATE tasks SET status = 'waiting' WHERE id = ?").run(waiting.id);
      verifier.prepare("UPDATE tasks SET status = 'done' WHERE id IN (?, ?)").run(done.id, doneImage.id);
    } finally { verifier.close(); }
    assert.deepEqual(store.tasks('all', null).items.map(item => item.id), [waiting.id, todo.id]);
    assert.equal(store.tasks('all', null).total, 2);
    assert.equal(store.getTask(done.id).status, 'done');
    assert.equal(store.updateTask(waiting.id, draft()).status, 'waiting');
    assert.deepEqual(store.latest(), doneImage);
    assert.deepEqual(store.get(doneImage.id), doneImage);
    assert.equal(store.recent()[0].id, doneImage.id);
  } finally { store.close(); }
});

test('store validates untrusted drafts, IDs, cursors and views without changing existing records', (t) => {
  const filename = databasePath(t);
  const store = new SqliteCaptureStore(filename);
  try {
    const existing = store.createText(draft());
    const expected = store.tasks('all', null);
    for (const badDraft of [
      null, undefined, [], {}, draft({ project: 'no' }), draft({ title: 1 }), draft({ notes: '\0' }),
      draft({ sourceUrl: 'file:///C:/synthetic' }), draft({ sourceUrl: 'https://user:pass@example.com' }),
      draft({ sourceUrl: 'https://example.com/\n' }), draft({ title: 'x'.repeat(501) }),
    ]) {
      assert.throws(() => store.createText(badDraft), /Invalid /);
      assert.throws(() => store.updateTask(existing.id, badDraft), /Invalid /);
    }
    for (const blank of [
      draft({ title: '', notes: '' }),
      draft({ title: ' \n ', notes: ' \r\n\t ', sourceUrl: 'https://example.com' }),
    ]) assert.throws(() => store.createText(blank), /Invalid empty text task/);
    for (const badId of [undefined, null, '', 1, {}, [], 'x'.repeat(129)]) {
      for (const operation of [
        () => store.getTask(badId), () => store.get(badId),
        () => store.updateTask(badId, draft()),
      ]) assert.throws(operation, /Invalid task id/);
      if (badId !== null) assert.throws(() => store.tasks('all', badId), /Invalid task id/);
    }
    for (const view of ['inbox', 'done', '', undefined, null, {}]) {
      assert.throws(() => store.tasks(view, null), /Invalid task view/);
    }
    for (const id of ['missing', "missing' OR 1=1 --"]) {
      assert.equal(store.getTask(id), null);
      assert.equal(store.get(id), null);
      assert.throws(() => store.updateTask(id, draft()), /Task not found/);
      assert.throws(() => store.tasks('all', id), /Task cursor not found/);
    }
    assert.deepEqual(store.getTask(existing.id), existing);
    assert.deepEqual(store.tasks('all', null), expected);
  } finally { store.close(); }
});

test('trigger failures roll back create and edit writes with prior tasks and BLOBs unchanged', (t) => {
  const filename = databasePath(t);
  const store = new SqliteCaptureStore(filename);
  const verifier = new DatabaseSync(filename);
  const capture = { ...image, id: 'unchanged-image', createdAt: '2026-12-08T00:00:00.000Z' };
  try {
    store.save(capture);
    const text = store.createText(draft({ notes: 'Original notes' }));
    const expectedText = store.getTask(text.id);
    const expectedImage = store.getTask(capture.id);
    const expectedPage = store.tasks('all', null);
    verifier.exec(`
      CREATE TRIGGER fail_text_insert AFTER INSERT ON tasks
      BEGIN
        UPDATE tasks SET title = 'must roll back' WHERE id = 'unchanged-image';
        SELECT RAISE(ABORT, 'simulated text insert failure');
      END;
    `);
    assert.throws(() => store.createText(draft()), /simulated text insert failure/);
    verifier.exec('DROP TRIGGER fail_text_insert');
    verifier.exec(`
      CREATE TRIGGER fail_task_edit AFTER UPDATE OF title, notes, source_url ON tasks
      BEGIN SELECT RAISE(ABORT, 'simulated edit failure'); END;
    `);
    assert.throws(() => store.updateTask(text.id, draft({ title: 'Changed' })), /simulated edit failure/);
    assert.throws(() => store.updateTask(capture.id, draft({ title: 'Changed image' })), /simulated edit failure/);
    verifier.exec('DROP TRIGGER fail_task_edit');
    assert.deepEqual(store.getTask(text.id), expectedText);
    assert.deepEqual(store.getTask(capture.id), expectedImage);
    assert.deepEqual(store.get(capture.id), capture);
    assert.deepEqual(store.tasks('all', null), expectedPage);
    assert.equal(verifier.prepare('SELECT count(*) AS total FROM tasks').get().total, 2);
    assert.equal(verifier.prepare('SELECT count(*) AS total FROM attachments').get().total, 1);
    assertIntegrity(verifier);
    const successful = store.createText(draft());
    assert.equal(store.updateTask(successful.id, draft({ title: 'Writes still work' })).title, 'Writes still work');
  } finally {
    verifier.close();
    store.close();
  }
});
