'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync, openSync, closeSync } = require('node:fs');
const { join, resolve, dirname } = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { SqliteCaptureStore } = require('../dist/storage');
const { APPLICATION_ID, SCHEMA_VERSION } = require('../dist/backup');
const { readMutationReceipt, recordMutationReceipt } = require('../dist/mutation-receipts');
const { decodePngRgba8 } = require('../dist/png');
const { projectColors } = require('../dist/protocol');
const { parseTaskPlan, parseTaskListQuery, parseProjectFilter, parseProjectName, localDateBoundary } = require('../dist/planning');

const plan = (extra = {}) => ({
  projectId: null, priority: 'normal', dueAt: null, followUpAt: null,
  dueReminder: false, followUpReminder: false, focusDate: null, ...extra,
});
const draft = (title = 'Synthetic action') => ({ title, notes: 'literal\n notes', sourceUrl: '' });
const history = { title: '', fromDate: '', toDate: '' };
const capture = { id: 'synthetic-capture', createdAt: '2026-01-01T00:00:00.000Z',
  png: Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAYAAACZgbYnAAAAEklEQVR4nGNgZGL+z8DCyvYfAAdcAhQ9irYfAAAAAElFTkSuQmCC', 'base64')),
  width: 1, height: 2 };
const time = '2026-12-08T04:00:00.000Z';
const pixelDigest = () => createHash('sha256').update(decodePngRgba8(capture.png, capture.width, capture.height)).digest('hex');

function pathFor(t) {
  const dir = mkdtempSync(join('test', '.planning-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'captures.sqlite');
}

function readDb(path, run, readOnly = true) {
  const db = new DatabaseSync(path, { readOnly });
  try { return run(db); } finally { db.close(); }
}

function applicationState(db) {
  return {
    version: db.prepare('PRAGMA user_version').get().user_version,
    marker: db.prepare('PRAGMA application_id').get().application_id,
    schema: db.prepare('SELECT name, type, sql FROM sqlite_schema ORDER BY name').all(),
    ...Object.fromEntries(['projects', 'tasks', 'attachments', 'task_events', 'reminder_schedules', 'mutation_receipts', 'capture_baseline']
      .map(name => [name, db.prepare(`SELECT rowid, * FROM ${name} ORDER BY rowid`).all()])),
  };
}

test('planning parsers validate protocol exact fields, canonical UTC, real focus dates and optional projects', () => {
  assert.deepEqual(parseTaskPlan(plan()), plan());
  assert.deepEqual(parseTaskListQuery({ view: 'all', projectId: null }), { view: 'all', projectId: null });
  assert.equal(parseProjectFilter(''), '');
  assert.equal(parseProjectName('  项目 A  '), '项目 A');
  const id = '12345678-1234-1234-1234-123456789abc';
  assert.equal(parseTaskPlan(plan({ projectId: id, dueAt: time, dueReminder: true })).projectId, id);
  for (const input of [null, [], {}, Object.create(plan()), plan({ extra: true }), plan({ projectId: '' }),
    plan({ priority: 'urgent' }), plan({ dueReminder: 1 }), plan({ dueReminder: true }),
    plan({ followUpReminder: true }), plan({ focusDate: '' }), plan({ focusDate: '2026-02-29' }),
    plan({ focusDate: '2026-12-08\n' }), plan({ [Symbol('hidden')]: true })]) {
    assert.throws(() => parseTaskPlan(input), /Invalid /);
  }
  for (const at of ['2026-02-30T00:00:00.000Z', '2026-01-01T24:00:00.000Z', '2026-01-01T00:00:00Z',
    '2026-01-01T00:00:00.000+00:00', '2026-01-01T00:00:00.000Z\n', 'not time', '', 1]) {
    assert.throws(() => parseTaskPlan(plan({ dueAt: at })), /Invalid UTC timestamp/);
  }
  for (const input of [{ view: 'done', projectId: null }, { view: 'all' }, { view: 'all', projectId: 'bad' },
    { view: 'all', projectId: null, extra: true }]) assert.throws(() => parseTaskListQuery(input), /Invalid /);
  for (const name of ['', '   ', 'x'.repeat(201), 'a\0b', 'a\nb', null]) assert.throws(() => parseProjectName(name), /Invalid /);
});

test('project lists and legacy lists share stable high/normal then rowid pagination, filters and narrow metadata', () => {
  const store = new SqliteCaptureStore(':memory:', () => new Date(time));
  try {
    const project = store.createProject('A');
    const ids = [];
    for (let i = 0; i < 120; i++) {
      const task = store.savePlannedTask(null, draft(String(i)), plan({
        priority: i % 2 ? 'high' : 'normal', projectId: i % 3 ? project.id : null,
      }));
      ids.push(task.id);
    }
    const expected = [ids.filter((_, i) => i % 2).reverse(), ids.filter((_, i) => !(i % 2)).reverse()].flat();
    const first = store.taskPage({ view: 'all', projectId: null }, null);
    assert.equal(first.total, 120);
    assert.equal(first.items.length, 50);
    const arrival = store.savePlannedTask(null, draft('new high'), plan({ priority: 'high' }));
    const second = store.taskPage({ view: 'all', projectId: null }, first.nextCursor);
    const third = store.taskPage({ view: 'all', projectId: null }, second.nextCursor);
    assert.equal(second.total, 121);
    assert.equal(third.nextCursor, null);
    assert.deepEqual([...first.items, ...second.items, ...third.items].map(row => row.id), expected);
    assert.equal(new Set(expected).size, 120);
    assert.equal(store.tasks('all', null).items[0].id, arrival.id);
    assert.deepEqual(Object.keys(store.tasks('all', null).items[0]).sort(), ['createdAt', 'height', 'id', 'title', 'width']);
    assert.equal(store.taskPage({ view: 'all', projectId: project.id }, null).total, 80);
    assert.equal(store.taskPage({ view: 'all', projectId: '' }, null).total, 41);
    assert.throws(() => store.taskPage({ view: 'inbox', projectId: null }, null), /Invalid task view/);
    assert.ok(first.items.every(row => !('png' in row) && !('notes' in row) && row.width === null));
    store.completeTask(ids[1]);
    assert.equal(store.taskPage({ view: 'all', projectId: project.id }, null).total, 79);
    assert.throws(() => store.taskPage({ view: 'all', projectId: null }, 'unknown'), /Task cursor not found/);
  } finally { store.close(); }
});

test('workbench search uses literal current title or notes, combines filters, and never narrows Today', () => {
  const store = new SqliteCaptureStore(':memory:', () => new Date(time));
  try {
    const a = store.createProject('Alpha'), b = store.createProject('Beta');
    const term = "%_\\' OR 1=1 --";
    const note = store.savePlannedTask(null, { ...draft('notes match'), notes: `待跟进 ${term}` },
      plan({ projectId: a.id, priority: 'high', dueAt: time }));
    store.setWaiting(note.id, true);
    const title = store.savePlannedTask(null, draft(`Title ${term}`), plan({ projectId: b.id, dueAt: time }));
    const unrelated = store.savePlannedTask(null, draft('Unrelated'), plan({ projectId: a.id, dueAt: time }));
    const list = (text, projectId = null, flags = {}) => store.taskPage({
      view: 'all', projectId, filters: { text, highOnly: false, waitingOnly: false, ...flags },
    }, null);
    assert.deepEqual(list(term).items.map(item => item.id), [note.id, title.id]);
    assert.deepEqual(list(term, a.id, { highOnly: true, waitingOnly: true }).items.map(item => item.id), [note.id]);
    for (const needle of ['%', '_', '\\', '待跟进']) assert.equal(list(needle, a.id).total, 1);
    assert.equal(list(term, b.id, { waitingOnly: true }).total, 0);
    assert.deepEqual(new Set(store.today().due.map(item => item.id)), new Set([note.id, title.id, unrelated.id]));

    store.completeTask(note.id); store.reopenTask(note.id); store.completeTask(note.id);
    const newHistory = { text: term, fromDate: '', toDate: '' };
    const matches = store.projectHistory(newHistory, a.id, null);
    assert.equal(matches.total, 1);
    assert.deepEqual(matches.items.map(item => item.id), [note.id]);
    assert.equal(store.projectHistory(newHistory, b.id, null).total, 0);
    assert.equal(store.history({ title: term, fromDate: '', toDate: '' }, null).total, 0);
    store.updateTask(note.id, draft('Updated title'));
    assert.equal(store.projectHistory(newHistory, a.id, null).total, 0);
    assert.equal(store.projectHistory({ ...newHistory, text: 'updated' }, a.id, null).total, 1);
    for (const filters of [
      { text: '\0', highOnly: false, waitingOnly: false },
      { text: 'x'.repeat(501), highOnly: false, waitingOnly: false },
      { text: '', highOnly: 1, waitingOnly: false },
    ]) assert.throws(() => store.taskPage({ view: 'all', projectId: null, filters }, null), /Invalid/);
  } finally { store.close(); }
});

test('filtered keyset pagination keeps its boundary when the anchor priority changes', () => {
  const store = new SqliteCaptureStore(':memory:', () => new Date(time));
  try {
    const ids = Array.from({ length: 60 }, (_, i) =>
      store.savePlannedTask(null, draft(`match ${i}`), plan({ priority: 'high' })).id);
    const query = { view: 'all', projectId: null, filters: { text: 'match', highOnly: true, waitingOnly: false } };
    const first = store.taskPage(query, null);
    assert.equal(first.total, 60);
    const anchor = first.items.at(-1);
    store.savePlannedTask(anchor.id, draft(anchor.title), plan());
    store.savePlannedTask(null, draft('match newer'), plan({ priority: 'high' }));
    const second = store.taskPage(query, first.nextCursor);
    assert.equal(second.nextCursor, null);
    assert.deepEqual([...first.items, ...second.items].map(item => item.id), ids.reverse());
    assert.throws(() => store.taskPage(query, anchor.id), /Task cursor not found/);
  } finally { store.close(); }
});

test('project colors are allowlisted at storage and SQL boundaries and persist after reopen', t => {
  const filename = pathFor(t);
  const store = new SqliteCaptureStore(filename);
  let expected;
  try {
    assert.deepEqual(projectColors, ['blue', 'green', 'gold', 'red']);
    expected = [...projectColors, null].map((color, i) => store.createProject(`Project ${i}`, color));
    for (const color of ['purple', 'BLUE', ' blue ', 'blue\0', '', 0, {}, []]) {
      assert.throws(() => store.createProject('Invalid', color), /Invalid project color/);
      assert.throws(() => store.renameProject(expected[0].id, 'Invalid', color), /Invalid project color/);
    }
    readDb(filename, db => assert.throws(() => db.prepare('UPDATE projects SET color = ?').run('purple'), /constraint failed/), false);
    assert.deepEqual(store.projects(), expected);
    const colorless = store.renameProject(expected[0].id, expected[0].name, null);
    assert.deepEqual(colorless, { ...expected[0], color: null });
    expected[0] = colorless;
  } finally { store.close(); }
  const reopened = new SqliteCaptureStore(filename);
  try { assert.deepEqual(reopened.projects(), expected); } finally { reopened.close(); }
});

test('project rename/delete preserves tasks, history and reminders and unassigns completed or reopened history atomically', (t) => {
  const filename = pathFor(t);
  const store = new SqliteCaptureStore(filename, () => new Date(time));
  const db = new DatabaseSync(filename);
  try {
    const a = store.createProject(' A ');
    const b = store.createProject('B');
    const task = store.savePlannedTask(null, draft('100%_ literal'), plan({ projectId: a.id, dueAt: time, dueReminder: true }));
    const reminder = store.dueReminders()[0];
    store.completeTask(task.id);
    assert.equal(store.projectHistory({ ...history, title: '%_' }, a.id, null).total, 1);
    assert.equal(store.projectHistory(history, '', null).total, 0);
    assert.equal(store.projectHistory(history, b.id, null).total, 0);
    store.reopenTask(task.id);
    assert.equal(store.projectHistory(history, a.id, null).total, 0);
    const pending = store.dueReminders()[0];
    assert.notEqual(pending.id, reminder.id);
    store.renameProject(a.id, 'Renamed', 'red');
    assert.equal(store.taskPage({ view: 'all', projectId: a.id }, null).items[0].projectName, 'Renamed');
    assert.deepEqual(store.dueReminders(), [pending]);
    const original = applicationState(db);
    db.exec("CREATE TRIGGER fail_unassign BEFORE UPDATE OF project_id ON tasks BEGIN SELECT RAISE(ABORT, 'synthetic unassign failure'); END");
    assert.throws(() => store.deleteProject(a.id), /synthetic unassign failure/);
    db.exec('DROP TRIGGER fail_unassign');
    assert.deepEqual(applicationState(db), original);
    store.deleteProject(a.id);
    assert.equal(store.getTaskPlan(task.id).projectId, null);
    assert.equal(store.projectHistory(history, '', null).total, 0);
    assert.equal(store.projectHistory(history, a.id, null).total, 0);
    assert.equal(store.history(history, null).total, 0);
    assert.deepEqual(db.prepare('SELECT kind FROM task_events ORDER BY rowid').all().map(row => row.kind), ['completed', 'reopened']);
    assert.deepEqual(store.dueReminders(), [pending]);
    assert.equal(store.getTask(task.id).title, '100%_ literal');
    assert.throws(() => store.deleteProject(a.id), /Project not found/);
  } finally { db.close(); store.close(); }
});

test('planned detail save is atomic including creation, scheduling and ignored writes; capture defaults remain optional', (t) => {
  const filename = pathFor(t);
  const store = new SqliteCaptureStore(filename, () => new Date(time));
  const db = new DatabaseSync(filename);
  try {
    store.save(capture);
    assert.deepEqual(store.getTaskPlan(capture.id), plan());
    const saved = store.savePlannedTask(capture.id, { title: '', notes: '', sourceUrl: '' }, plan({ priority: 'high' }));
    assert.equal(saved.title, '');
    assert.deepEqual(store.get(capture.id), capture);
    const text = store.createText({ title: 'keep', notes: '', sourceUrl: '' });
    assert.throws(() => store.savePlannedTask(text.id, { title: '', notes: '', sourceUrl: '' }, plan()), /Invalid empty text task/);
    assert.throws(() => store.savePlannedTask(null, { title: '', notes: '', sourceUrl: '' }, plan()), /Invalid empty text task/);
    assert.throws(() => store.savePlannedTask(text.id, draft(), plan({ projectId: '12345678-1234-1234-1234-123456789abc' })), /Project not found/);
    const original = applicationState(db);
    for (const failure of ['ABORT', 'ROLLBACK', 'IGNORE']) {
      const raise = failure === 'IGNORE' ? failure : `${failure}, 'synthetic schedule failure'`;
      db.exec(`CREATE TRIGGER fail_schedule BEFORE INSERT ON reminder_schedules BEGIN SELECT RAISE(${raise}); END`);
      for (const id of [null, text.id]) {
        assert.throws(() => store.savePlannedTask(id, draft('changed'), plan({ dueAt: time, dueReminder: true })), /synthetic schedule failure|Reminder was not scheduled/);
      }
      db.exec('DROP TRIGGER fail_schedule');
      assert.deepEqual(applicationState(db), original);
    }
    db.exec('CREATE TRIGGER ignore_plan BEFORE UPDATE OF priority ON tasks BEGIN SELECT RAISE(IGNORE); END');
    assert.throws(() => store.savePlannedTask(text.id, draft('changed'), plan()), /Task plan was not updated/);
    db.exec('DROP TRIGGER ignore_plan');
    assert.deepEqual(applicationState(db), original);
  } finally { db.close(); store.close(); }
});

test('existing task writes bump only changed field groups, once per group, with rollback and persistence', (t) => {
  const filename = pathFor(t);
  const store = new SqliteCaptureStore(filename, () => new Date(time));
  const db = new DatabaseSync(filename);
  const initial = {
    revision: 0, content_revision: 0, classification_revision: 0, priority_revision: 0,
    due_revision: 0, follow_up_revision: 0, focus_revision: 0, lifecycle_revision: 0, attachments_revision: 0,
  };
  let final;
  try {
    const project = store.createProject('revisions');
    const planned = plan({ projectId: project.id, priority: 'high', dueAt: time, dueReminder: true,
      followUpAt: time, followUpReminder: true, focusDate: '2026-12-08' });
    const populated = store.savePlannedTask(null, draft('initial plan'), planned);
    const text = store.createText(draft());
    store.save(capture);
    for (const id of [populated.id, text.id, capture.id]) assert.deepEqual(store.getTaskRevisions(id), initial);
    assert.equal(store.getTaskRevisions('missing'), null);
    const content = { title: 'edited', notes: 'updated', sourceUrl: 'https://example.com' };
    store.savePlannedTask(capture.id, content, planned);
    const revised = {
      revision: 1, content_revision: 1, classification_revision: 1, priority_revision: 1,
      due_revision: 1, follow_up_revision: 1, focus_revision: 1, lifecycle_revision: 0, attachments_revision: 0,
    };
    assert.deepEqual(store.getTaskRevisions(capture.id), revised);
    store.savePlannedTask(capture.id, { ...content, title: ' edited ' }, planned);
    store.updateTask(capture.id, content);
    assert.deepEqual(store.getTaskRevisions(capture.id), revised);
    db.exec("CREATE TRIGGER fail_plan_revision BEFORE INSERT ON reminder_schedules BEGIN SELECT RAISE(ABORT, 'synthetic schedule failure'); END");
    const before = applicationState(db);
    assert.throws(() => store.savePlannedTask(capture.id, draft('not committed'), plan({ ...planned, dueAt: '2026-12-09T04:00:00.000Z' })),
      /synthetic schedule failure/);
    assert.deepEqual(applicationState(db), before);
    db.exec('DROP TRIGGER fail_plan_revision');
    store.updateTask(capture.id, draft('body only'));
    store.setWaiting(capture.id, true);
    store.setWaiting(capture.id, true);
    store.completeTask(capture.id);
    assert.throws(() => store.completeTask(capture.id), /Invalid task transition/);
    store.reopenTask(capture.id);
    store.renameProject(project.id, 'renamed', 'blue');
    assert.equal(store.getTaskRevisions(capture.id).revision, 5);
    store.deleteProject(project.id);
    final = { ...revised, revision: 6, content_revision: 2, classification_revision: 2, lifecycle_revision: 3 };
    assert.deepEqual(store.getTaskRevisions(capture.id), final);
    assert.deepEqual(store.getTaskRevisions(populated.id), { ...initial, revision: 1, classification_revision: 1 });
    assert.deepEqual(store.getTaskRevisions(text.id), initial);
    for (const item of store.dueReminders()) if (store.claimReminder(item.id)) store.finishReminder(item.id, true);
    assert.deepEqual(store.getTaskRevisions(capture.id), final);
  } finally { db.close(); store.close(); }
  const reopened = new SqliteCaptureStore(filename);
  try { assert.deepEqual(reopened.getTaskRevisions(capture.id), final); } finally { reopened.close(); }
});

test('a mutation receipt requires the write transaction and retains the original result across retries and restart', (t) => {
  const filename = pathFor(t);
  const store = new SqliteCaptureStore(filename);
  const task = store.createText(draft());
  const digest = 'a'.repeat(64);
  let committed;
  try {
    readDb(filename, db => {
      assert.equal(readMutationReceipt(db, 'mutation', digest), null);
      assert.throws(() => recordMutationReceipt(db, 'mutation', digest, task.id), /requires a write transaction/);
      db.exec('BEGIN IMMEDIATE');
      assert.throws(() => recordMutationReceipt(db, 'x'.repeat(129), digest, task.id), /Invalid task id/);
      assert.throws(() => recordMutationReceipt(db, 'mutation', '\0' + digest, task.id), /Invalid SHA-256 digest/);
      assert.throws(() => recordMutationReceipt(db, 'mutation', digest, 'missing'), /not saved/);
      db.prepare(`UPDATE tasks SET title = 'changed', revision = 1, content_revision = 1 WHERE id = ?`).run(task.id);
      recordMutationReceipt(db, 'mutation', digest, task.id);
      db.exec('ROLLBACK');
      assert.equal(readMutationReceipt(db, 'mutation', digest), null);
      assert.deepEqual(store.getTask(task.id), task);
      db.exec('BEGIN IMMEDIATE');
      db.prepare(`UPDATE tasks SET title = 'changed', revision = 1, content_revision = 1 WHERE id = ?`).run(task.id);
      committed = recordMutationReceipt(db, 'mutation', digest, task.id);
      db.exec('COMMIT');
      assert.equal(committed.taskId, task.id);
      assert.equal(committed.revisions.content_revision, 1);
    }, false);
    store.updateTask(task.id, draft('newer'));
    assert.equal(store.getTaskRevisions(task.id).content_revision, 2);
  } finally { store.close(); }
  readDb(filename, db => {
    assert.deepEqual(readMutationReceipt(db, 'mutation', digest), committed);
    assert.throws(() => readMutationReceipt(db, 'mutation', 'b'.repeat(64)), /different input/);
  });
});

test('waiting preserves plan and detail without completion events and rejects done or invalid flags', () => {
  const store = new SqliteCaptureStore(':memory:', () => new Date(time));
  try {
    const task = store.savePlannedTask(null, draft(), plan({ focusDate: '2026-12-08' }));
    assert.deepEqual(store.setWaiting(task.id, true), { ...task, status: 'waiting' });
    assert.deepEqual(store.setWaiting(task.id, true), { ...task, status: 'waiting' });
    assert.deepEqual(store.setWaiting(task.id, false), task);
    assert.equal(store.history(history, null).total, 0);
    assert.deepEqual(store.getTaskPlan(task.id), plan({ focusDate: '2026-12-08' }));
    assert.throws(() => store.setWaiting(task.id, 1), /Invalid waiting flag/);
    store.completeTask(task.id);
    assert.throws(() => store.setWaiting(task.id, false), /done cannot wait/);
    assert.equal(store.history(history, null).total, 1);
  } finally { store.close(); }
});

test('global Today spans projects and unassigned tasks, independent sections, overdue times and uncapped focus', () => {
  const now = new Date(2026, 11, 8, 12);
  const store = new SqliteCaptureStore(':memory:', () => now);
  try {
    const a = store.createProject('A');
    const b = store.createProject('B');
    const utc = (day, hour = 12) => new Date(2026, 11, day, hour).toISOString();
    const overdue = store.savePlannedTask(null, draft('overdue B'), plan({ projectId: b.id, dueAt: utc(7) }));
    const unassigned = store.savePlannedTask(null, draft('today unassigned'), plan({ dueAt: utc(8, 23), focusDate: '2026-12-08' }));
    const followup = store.savePlannedTask(null, draft('followup A'), plan({ projectId: a.id, followUpAt: utc(8), dueAt: utc(9, 0) }));
    store.setWaiting(followup.id, true);
    const completed = store.savePlannedTask(null, draft('done'), plan({ dueAt: utc(7), followUpAt: utc(7), focusDate: '2026-12-08' }));
    store.completeTask(completed.id);
    store.savePlannedTask(null, draft('future followup'), plan({ followUpAt: new Date(now.getTime() + 1).toISOString() }));
    const focus = [];
    for (let i = 0; i < 70; i++) focus.push(store.savePlannedTask(null, draft('focus'), plan({ focusDate: '2026-12-08', priority: i === 0 ? 'high' : 'normal' })).id);
    store.taskPage({ view: 'all', projectId: a.id }, null);
    const board = store.today();
    assert.equal(board.date, '2026-12-08');
    assert.deepEqual(board.due.map(row => row.id), [overdue.id, unassigned.id]);
    assert.deepEqual(board.followUp.map(row => row.id), [followup.id]);
    assert.equal(board.focus.length, 71);
    assert.equal(board.focus[0].id, focus[0]);
    assert.ok(board.focus.some(row => row.id === unassigned.id));
    now.setDate(9);
    assert.equal(store.today().focus.length, 0);
    assert.equal(store.getTaskPlan(unassigned.id).focusDate, '2026-12-08');
  } finally { store.close(); }
});

test('Today uses local midnight boundaries at UTC offsets and DST; skipped dates reject instead of rollover', () => {
  const script = `
    const assert = require('node:assert/strict');
    const { SqliteCaptureStore } = require(process.env.PINTASK_STORAGE_MODULE);
    const { localDateBoundary } = require(process.env.PINTASK_PLANNING_MODULE);
    for (const [day, hours] of [['2026-03-08', 23], ['2026-11-01', 25]]) {
      const [y,m,d] = day.split('-').map(Number);
      const start = new Date(y,m-1,d).getTime(), end = new Date(y,m-1,d+1).getTime();
      if (process.env.TZ === 'America/New_York') assert.equal(end-start,hours*3600000);
      const store = new SqliteCaptureStore(':memory:', () => new Date(y,m-1,d,12));
      try {
        const ids = [start-1, start, end-1, end].map(ms => store.savePlannedTask(null, {title:'boundary',notes:'',sourceUrl:''},
          {projectId:null,priority:'normal',dueAt:new Date(ms).toISOString(),followUpAt:null,dueReminder:false,followUpReminder:false,focusDate:day}).id);
        assert.equal(store.today().date,day);
        assert.deepEqual(store.today().due.map(row=>row.id),ids.slice(0,3));
        assert.equal(store.today().focus.length,4);
      } finally { store.close(); }
    }
    if (process.env.TZ === 'Pacific/Apia') assert.throws(() => localDateBoundary('2011-12-30',false),/Invalid local calendar boundary/);
  `;
  for (const zone of ['UTC', 'Asia/Shanghai', 'Pacific/Honolulu', 'America/New_York', 'Pacific/Apia']) {
    const result = spawnSync(process.execPath, ['-e', script], {
      encoding: 'utf8', windowsHide: true,
      env: { ...process.env, TZ: zone, PINTASK_STORAGE_MODULE: resolve('dist', 'storage.js'), PINTASK_PLANNING_MODULE: resolve('dist', 'planning.js') },
    });
    assert.equal(result.status, 0, `${zone}\n${result.stdout}\n${result.stderr}`);
    assert.equal(result.error, undefined);
  }
  assert.throws(() => localDateBoundary('2026-02-30', false), /Invalid calendar date/);
});

test('reminders persist attempts, do not regenerate on unrelated edits and only retry after relevant changes/reopen', (t) => {
  const filename = pathFor(t);
  let now = new Date(time);
  let store = new SqliteCaptureStore(filename, () => now);
  try {
    const originalPlan = plan({ dueAt: time, dueReminder: true, followUpAt: time, followUpReminder: true });
    const task = store.savePlannedTask(null, draft(), originalPlan);
    let reminders = store.dueReminders();
    assert.deepEqual(reminders.map(row => row.kind), ['due', 'follow-up']);
    assert.equal(store.claimReminder(reminders[0].id), true);
    assert.equal(store.claimReminder(reminders[0].id), false);
    store.finishReminder(reminders[0].id, true);
    assert.equal(store.claimReminder(reminders[1].id), true);
    store.finishReminder(reminders[1].id, false);
    assert.deepEqual(store.dueReminders(), []);
    store.savePlannedTask(task.id, draft('renamed'), { ...originalPlan, priority: 'high', focusDate: '2026-12-08' });
    store.updateTask(task.id, draft('legacy edit'));
    store.setWaiting(task.id, true);
    assert.deepEqual(store.dueReminders(), []);
    store.close();
    store = new SqliteCaptureStore(filename, () => now);
    assert.deepEqual(store.dueReminders(), []);
    store.savePlannedTask(task.id, draft(), { ...originalPlan, dueReminder: false });
    store.savePlannedTask(task.id, draft(), originalPlan);
    reminders = store.dueReminders();
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].kind, 'due');
    assert.equal(store.claimReminder(reminders[0].id), true);
    const future = new Date(now.getTime() + 60000).toISOString();
    store.savePlannedTask(task.id, draft(), { ...originalPlan, dueAt: future });
    store.finishReminder(reminders[0].id, true);
    assert.equal(store.claimReminder(reminders[0].id), false);
    assert.deepEqual(store.dueReminders(), []);
    now = new Date(future);
    const next = store.dueReminders()[0];
    assert.notEqual(next.id, reminders[0].id);
    store.completeTask(task.id);
    assert.equal(store.claimReminder(next.id), false);
    assert.deepEqual(store.dueReminders(), []);
    store.reopenTask(task.id);
    assert.equal(store.dueReminders().length, 2);
    assert.ok(store.dueReminders().every(row => row.id !== next.id));
    readDb(filename, db => {
      const states = db.prepare('SELECT state FROM reminder_schedules ORDER BY rowid').all().map(row => row.state);
      assert.deepEqual(states, ['sent', 'failed', 'cancelled', 'cancelled', 'pending', 'pending']);
    });
  } finally { store.close(); }
});

test('restart recovers only sending, stale claims recheck eligibility/time and normal restart cannot duplicate', (t) => {
  const filename = pathFor(t);
  let store = new SqliteCaptureStore(filename, () => new Date(time));
  let id;
  let task;
  try {
    task = store.savePlannedTask(null, draft(), plan({ dueAt: time, dueReminder: true }));
    id = store.dueReminders()[0].id;
    assert.equal(store.claimReminder(id), true);
  } finally { store.close(); }
  store = new SqliteCaptureStore(filename, () => new Date(time));
  try {
    assert.equal(store.dueReminders()[0].id, id);
    readDb(filename, db => db.prepare('UPDATE tasks SET due_reminder = 0 WHERE id = ?').run(task.id), false);
    assert.equal(store.claimReminder(id), false);
    assert.deepEqual(store.dueReminders(), []);
    readDb(filename, db => db.prepare('UPDATE tasks SET due_reminder = 1 WHERE id = ?').run(task.id), false);
    assert.equal(store.claimReminder(id), true);
    store.finishReminder(id, true);
  } finally { store.close(); }
  store = new SqliteCaptureStore(filename, () => new Date(time));
  try {
    assert.deepEqual(store.dueReminders(), []);
    assert.equal(store.claimReminder('unknown'), false);
    assert.throws(() => store.claimReminder('bad\0id'), /Invalid task id/);
    assert.throws(() => store.finishReminder(id, 1), /Invalid delivery result/);
  } finally { store.close(); }
});

test('refuses v3 with history and PNG data without altering WAL, rows, triggers or earlier copies', (t) => {
  const filename = pathFor(t);
  const db = new DatabaseSync(filename);
  const oldSnapshot = `${filename}.pre-v3-existing.sqlite`;
  writeFileSync(oldSnapshot, 'synthetic existing snapshot');
  try {
    db.exec(`
      CREATE TABLE tasks (id TEXT PRIMARY KEY NOT NULL, title TEXT, created_at TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '', source_url TEXT NOT NULL DEFAULT '', in_inbox INTEGER NOT NULL DEFAULT 1 CHECK(in_inbox IN(0,1)),
        status TEXT NOT NULL DEFAULT 'todo' CHECK(status IN('todo','waiting','done'))) STRICT;
      CREATE TABLE attachments (task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id), png BLOB NOT NULL CHECK(length(png)>0),
        width INTEGER NOT NULL CHECK(width>0), height INTEGER NOT NULL CHECK(height>0)) STRICT;
      CREATE TABLE task_events (id TEXT PRIMARY KEY NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id),
        kind TEXT NOT NULL CHECK(kind IN('completed','reopened')), occurred_at TEXT NOT NULL) STRICT;
      CREATE INDEX task_events_kind ON task_events(kind);
      CREATE TRIGGER task_events_no_update BEFORE UPDATE ON task_events BEGIN SELECT RAISE(ABORT,'Task events are append-only'); END;
      CREATE TRIGGER task_events_no_delete BEFORE DELETE ON task_events BEGIN SELECT RAISE(ABORT,'Task events are append-only'); END;
      INSERT INTO tasks VALUES ('old', NULL, '${time}', 'old notes', '', 0, 'done');
      UPDATE tasks SET rowid = 7;
      INSERT INTO task_events (rowid,id,task_id,kind,occurred_at) VALUES (13,'old-event','old','completed','${time}');
      PRAGMA user_version = 3;
      PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
    `);
    db.prepare('INSERT INTO attachments VALUES (?, ?, ?, ?)').run('old', capture.png, capture.width, capture.height);
    const oldTasks = db.prepare('SELECT rowid,id,title,created_at,notes,source_url,in_inbox,status FROM tasks').all();
    const oldEvents = db.prepare('SELECT rowid,* FROM task_events').all();
    const oldTriggers = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' ORDER BY name").all();
    const files = readdirSync(dirname(filename));
    const fingerprint = () => files.map(file => readFileSync(join(dirname(filename), file)));
    const before = fingerprint();
    assert.throws(() => new SqliteCaptureStore(filename), /unsupported version 3/);
    assert.deepEqual(readdirSync(dirname(filename)), files);
    assert.deepEqual(fingerprint(), before);
    assert.deepEqual(db.prepare('SELECT rowid,id,title,created_at,notes,source_url,in_inbox,status FROM tasks').all(), oldTasks);
    assert.deepEqual(db.prepare('SELECT rowid,* FROM task_events').all(), oldEvents);
    assert.deepEqual(db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' ORDER BY name").all(), oldTriggers);
    assert.throws(() => db.exec('DELETE FROM task_events'), /append-only/);
    assert.equal(readFileSync(oldSnapshot, 'utf8'), 'synthetic existing snapshot');
  } finally { db.close(); }
});

test('marked v4 with incompatible data is refused as a working store and as a selected backup', (t) => {
  const filename = pathFor(t);
  const legacy = join(dirname(filename), 'legacy.sqlite');
  const db = new DatabaseSync(legacy);
  const store = new SqliteCaptureStore(filename);
  try {
    db.exec(`
      CREATE TABLE reminder_schedules (id TEXT PRIMARY KEY, state TEXT NOT NULL);
      INSERT INTO reminder_schedules VALUES ('inflight', 'sending');
      PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = 4;
      PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
      INSERT INTO reminder_schedules VALUES ('pending-only-in-wal', 'pending');
    `);
    store.createText(draft());
    const files = readdirSync(dirname(filename));
    const fingerprint = () => files.map(file => readFileSync(join(dirname(filename), file)));
    const before = fingerprint();
    assert.throws(() => new SqliteCaptureStore(legacy), /unsupported version 4/);
    assert.throws(() => store.restoreBackup(legacy), /unsupported version 4/);
    assert.deepEqual(readdirSync(dirname(filename)), files);
    assert.deepEqual(fingerprint(), before);
  } finally { db.close(); store.close(); }
});

test('marked consistent export/restore includes all blobs/history/plans/reminder states and preserves pre-restore data', (t) => {
  const filename = pathFor(t);
  const destination = join(dirname(filename), 'export.sqlite');
  const store = new SqliteCaptureStore(filename, () => new Date(time));
  const db = new DatabaseSync(filename);
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
    const project = store.createProject('synthetic project', 'gold');
    const uncoloredProject = store.createProject('uncolored project', null);
    store.save(capture);
    store.savePlannedTask(capture.id, draft(), plan({ projectId: project.id, priority: 'high', dueAt: time, dueReminder: true, focusDate: '2026-12-08' }));
    store.completeTask(capture.id);
    store.reopenTask(capture.id);
    const delivered = store.dueReminders()[0];
    store.claimReminder(delivered.id);
    store.finishReminder(delivered.id, true);
    const failure = store.savePlannedTask(null, draft('failed'), plan({ dueAt: time, dueReminder: true }));
    const failed = store.dueReminders()[0];
    store.claimReminder(failed.id);
    store.finishReminder(failed.id, false);
    const inflight = store.savePlannedTask(null, draft('inflight'), plan({ dueAt: time, dueReminder: true }));
    const sending = store.dueReminders()[0];
    store.claimReminder(sending.id);
    // Include a tombstone whose former project no longer exists.
    db.exec('BEGIN IMMEDIATE');
    const digest = 'a'.repeat(64);
    const receipt = recordMutationReceipt(db, 'synthetic-edit', digest, capture.id);
    db.prepare(`INSERT INTO capture_baseline VALUES ('last', ?, ?, ?, 1, ?)`)
      .run(db.prepare('SELECT id FROM attachments WHERE task_id = ?').get(capture.id).id, capture.width, capture.height, pixelDigest());
    db.prepare(`UPDATE tasks SET deleted_at = ?, deleted_project_id = ?,
      revision = revision + 1, lifecycle_revision = lifecycle_revision + 1 WHERE id = ?`)
      .run(time, '00000000-0000-0000-0000-000000000001', capture.id);
    db.exec('COMMIT');
    const expected = applicationState(db);
    closeSync(openSync(destination, 'wx'));
    store.exportBackup(destination);
    readDb(destination, backup => {
      assert.equal(backup.prepare('PRAGMA application_id').get().application_id, APPLICATION_ID);
      assert.equal(backup.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.deepEqual(applicationState(backup), expected);
      assert.equal(backup.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    });
    const extra = store.createText(draft('current data to retain in backup'));
    db.exec('DELETE FROM capture_baseline; DELETE FROM mutation_receipts');
    const beforeRestore = applicationState(db);
    store.restoreBackup(destination);
    assert.deepEqual(store.projects(), [project, uncoloredProject]);
    assert.equal(store.getTask(extra.id), null);
    assert.equal(store.get(capture.id), null);
    assert.throws(() => store.getTaskPlan(capture.id), /not found/);
    assert.equal(store.history(history, null).total, 0);
    const recycled = store.recycledTask(capture.id, true);
    assert.equal(recycled.item.formerProjectMissing, true);
    assert.equal(recycled.events.filter(event => event.kind === 'completed').length, 1);
    assert.equal(recycled.image.dataUrl, `data:image/png;base64,${Buffer.from(capture.png).toString('base64')}`);
    assert.equal(store.getTask(failure.id).title, 'failed');
    assert.equal(store.getTask(inflight.id).title, 'inflight');
    assert.deepEqual(store.dueReminders().map(row => row.id), [sending.id]);
    assert.equal(store.claimReminder(delivered.id), false);
    assert.equal(store.claimReminder(failed.id), false);
    const restored = applicationState(db);
    expected.reminder_schedules.find(row => row.id === sending.id).state = 'pending';
    assert.deepEqual(restored, expected);
    assert.deepEqual(readMutationReceipt(db, 'synthetic-edit', digest), receipt);
    const snapshots = readdirSync(dirname(filename)).filter(name => name.includes('.pre-restore-'));
    assert.equal(snapshots.length, 1);
    readDb(join(dirname(filename), snapshots[0]), backup => assert.deepEqual(applicationState(backup), beforeRestore));
    assert.throws(() => db.exec('DELETE FROM task_events'), /append-only/);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); store.close(); }
});

test('export rejects source paths and unsafe collisions, preserving current data and unrelated destinations', (t) => {
  const filename = pathFor(t);
  const destination = join(dirname(filename), 'existing.sqlite');
  const store = new SqliteCaptureStore(filename);
  try {
    const task = store.createText(draft());
    writeFileSync(destination, 'do not replace unrelated bytes');
    for (const name of [filename, resolve(filename), `${filename}-wal`, `${filename}-shm`, `${filename}-journal`]) {
      assert.throws(() => store.exportBackup(name), /source database/);
    }
    assert.throws(() => store.exportBackup(destination), /already exists or is unsafe/);
    assert.equal(readFileSync(destination, 'utf8'), 'do not replace unrelated bytes');
    assert.deepEqual(store.getTask(task.id), task);
    assert.equal(readdirSync(dirname(filename)).filter(name => name.includes('.export-')).length, 0);
  } finally { store.close(); }
});

test('healthy backup can repair a damaged current PNG while preserving its exact pre-restore bytes', t => {
  const filename = pathFor(t);
  const good = join(dirname(filename), 'good.sqlite');
  const store = new SqliteCaptureStore(filename);
  try {
    store.save(capture);
    store.exportBackup(good);
    readDb(filename, db => db.exec("UPDATE attachments SET png = X'00'"), false);
    store.restoreBackup(good);
    assert.deepEqual(store.get(capture.id).png, capture.png);
    const snapshot = readdirSync(dirname(filename)).find(name => name.includes('.pre-restore-'));
    assert.ok(snapshot);
    readDb(join(dirname(filename), snapshot), db => {
      assert.deepEqual(db.prepare('SELECT png FROM attachments').get().png, new Uint8Array([0]));
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    });
  } finally { store.close(); }
});

test('restore validates corrupt/incompatible/schema/typed/relationship records before any replacement or pre-restore backup', (t) => {
  const filename = pathFor(t);
  const good = join(dirname(filename), 'good.sqlite');
  const bad = join(dirname(filename), 'bad.sqlite');
  const store = new SqliteCaptureStore(filename, () => new Date(time));
  try {
    store.save(capture);
    store.savePlannedTask(capture.id, draft(), plan({ dueAt: time, dueReminder: true }));
    store.createProject('Backup project', 'blue');
    store.completeTask(capture.id);
    store.reopenTask(capture.id);
    store.exportBackup(good);
    const expected = readDb(filename, applicationState);
    const attachmentId = expected.attachments[0].id;
    for (const mutation of [
      'PRAGMA application_id = 0', 'PRAGMA user_version = 5', 'PRAGMA user_version = 6', 'PRAGMA user_version = 7',
      `PRAGMA user_version = ${SCHEMA_VERSION + 1}`,
      "UPDATE tasks SET notes = 'bad' || char(0)",
      "UPDATE tasks SET due_at = '2026-02-30T00:00:00.000Z'",
      "UPDATE tasks SET focus_date = '2026-02-30'",
      "UPDATE tasks SET project_id = '12345678-1234-1234-1234-123456789abc'",
      "UPDATE attachments SET png = X'00'",
      "UPDATE attachments SET width = width + 1",
      "UPDATE attachments SET position = 1",
      "UPDATE attachments SET png = zeroblob(16777217)",
      "UPDATE projects SET color = 'purple'",
      "UPDATE projects SET color = 'blue' || char(0)",
      "UPDATE reminder_schedules SET at = '2026-12-09T00:00:00.000Z' WHERE state = 'pending'",
      "UPDATE reminder_schedules SET task_id = 'orphan'",
      'DELETE FROM reminder_schedules',
      'UPDATE tasks SET content_revision = revision + 1',
      'UPDATE tasks SET revision = 9007199254740992',
      "UPDATE tasks SET deleted_at = '2026-02-30T00:00:00.000Z'",
      "UPDATE tasks SET deleted_at = '2026-12-08T04:00:00.000Z', deleted_project_id = printf('%036d',0)",
      "UPDATE tasks SET deleted_project_id = '00000000-0000-0000-0000-000000000001'",
      "DROP TABLE capture_baseline",
      `INSERT INTO capture_baseline VALUES ('last', '${attachmentId}', ${capture.width + 1}, ${capture.height}, 1, '${pixelDigest()}')`,
      `INSERT INTO capture_baseline VALUES ('last', 'orphan', 1, 2, 1, '${'a'.repeat(64)}')`,
      `INSERT INTO capture_baseline VALUES ('last', '${attachmentId}', 1, 2, 2147483648, '${pixelDigest()}')`,
      `INSERT INTO capture_baseline VALUES ('other', '${attachmentId}', 1, 2, 1, '${pixelDigest()}')`,
      `INSERT INTO capture_baseline VALUES ('last', '${attachmentId}', 1, 2, 1, '${'a'.repeat(64)}')`,
      `INSERT INTO mutation_receipts VALUES ('orphan', 'orphan', '${'a'.repeat(64)}', 0, 0, 0, 0, 0, 0, 0, 0, 0)`,
      `INSERT INTO mutation_receipts VALUES ('ahead', '${capture.id}', '${'a'.repeat(64)}', 100, 100, 0, 0, 0, 0, 0, 0, 0)`,
      `INSERT INTO mutation_receipts VALUES ('oversized', '${capture.id}', printf('%01000d',0), 0, 0, 0, 0, 0, 0, 0, 0, 0)`,
      `INSERT INTO task_events VALUES ('orphan-event','orphan','completed','${time}')`,
      "DROP TABLE attachments; CREATE TABLE attachments (task_id TEXT PRIMARY KEY NOT NULL, png TEXT NOT NULL,width INTEGER NOT NULL,height INTEGER NOT NULL) STRICT",
    ]) {
      writeFileSync(bad, readFileSync(good));
      readDb(bad, db => db.exec(`PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON; ${mutation}`), false);
      const selected = readFileSync(bad);
      assert.throws(() => store.restoreBackup(bad), /Invalid /, mutation);
      assert.deepEqual(readFileSync(bad), selected, mutation);
      assert.deepEqual(readDb(filename, applicationState), expected, mutation);
      assert.equal(readdirSync(dirname(filename)).filter(name => name.includes('.pre-restore-')).length, 0);
    }
    writeFileSync(bad, 'not SQLite');
    assert.throws(() => store.restoreBackup(bad), /not a database/);
    assert.deepEqual(readDb(filename, applicationState), expected);
  } finally { store.close(); }
});

test('restore rollback preserves all live tables and append-only triggers for ABORT/ROLLBACK/IGNORE failures', (t) => {
  const filename = pathFor(t);
  const good = join(dirname(filename), 'good.sqlite');
  const store = new SqliteCaptureStore(filename, () => new Date(time));
  const db = new DatabaseSync(filename);
  try {
    store.save(capture);
    const task = store.createText(draft());
    store.completeTask(task.id);
    const digest = 'c'.repeat(64);
    db.exec('BEGIN IMMEDIATE');
    recordMutationReceipt(db, 'backed-up', digest, task.id);
    db.prepare("INSERT INTO capture_baseline VALUES ('last', ?, ?, ?, 1, ?)")
      .run(db.prepare('SELECT id FROM attachments WHERE task_id = ?').get(capture.id).id, capture.width, capture.height, pixelDigest());
    db.exec('COMMIT');
    store.exportBackup(good);
    store.reopenTask(task.id);
    const extra = store.createText(draft('keep current'));
    db.exec('BEGIN IMMEDIATE');
    recordMutationReceipt(db, 'live-only', digest, extra.id);
    db.exec('UPDATE capture_baseline SET algorithm_version = 2; COMMIT');
    for (const failure of ['ABORT', 'ROLLBACK', 'IGNORE']) {
      const raise = failure === 'IGNORE' ? failure : `${failure}, 'synthetic restore failure'`;
      db.exec(`CREATE TRIGGER fail_restore BEFORE INSERT ON capture_baseline BEGIN SELECT RAISE(${raise}); END`);
      const expected = applicationState(db);
      assert.throws(() => store.restoreBackup(good), /synthetic restore failure|replacement insertion failed/);
      assert.deepEqual(applicationState(db), expected);
      assert.deepEqual(store.getTask(extra.id), extra);
      assert.throws(() => db.exec('DELETE FROM task_events'), /append-only/);
      db.exec('DROP TRIGGER fail_restore');
    }
    assert.equal(readdirSync(dirname(filename)).filter(name => name.includes('.pre-restore-')).length, 3);
    store.restoreBackup(good);
    assert.equal(store.getTask(extra.id), null);
    assert.equal(store.getTask(task.id).status, 'done');
  } finally { db.close(); store.close(); }
});

test('restore reads selected records without executing or importing selected arbitrary triggers', (t) => {
  const filename = pathFor(t);
  const good = join(dirname(filename), 'good.sqlite');
  const store = new SqliteCaptureStore(filename, () => new Date(time));
  try {
    const project = store.createProject('safe');
    const task = store.savePlannedTask(null, draft(), plan({ projectId: project.id }));
    store.exportBackup(good);
    readDb(good, db => db.exec("CREATE TRIGGER imported_arbitrary AFTER INSERT ON tasks BEGIN SELECT RAISE(ABORT,'must never execute'); END"), false);
    store.createText(draft('replace'));
    store.restoreBackup(good);
    assert.deepEqual(store.getTask(task.id), task);
    assert.equal(readDb(filename, db => db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'imported_arbitrary'").get().n), 0);
    store.createText(draft('still writable'));
  } finally { store.close(); }
});

test('reminder cancellation and reopen scheduling roll back with state/event failure and cannot claim future time', (t) => {
  const filename = pathFor(t);
  const store = new SqliteCaptureStore(filename, () => new Date(time));
  const db = new DatabaseSync(filename);
  try {
    const task = store.savePlannedTask(null, draft(), plan({ dueAt: time, dueReminder: true }));
    const attempt = store.dueReminders()[0];
    db.exec("CREATE TRIGGER fail_cancel BEFORE UPDATE ON reminder_schedules BEGIN SELECT RAISE(ABORT,'synthetic cancel failure'); END");
    const expected = applicationState(db);
    assert.throws(() => store.completeTask(task.id), /synthetic cancel failure/);
    assert.deepEqual(applicationState(db), expected);
    db.exec('DROP TRIGGER fail_cancel');
    store.completeTask(task.id);
    db.exec("CREATE TRIGGER fail_reopen BEFORE INSERT ON reminder_schedules BEGIN SELECT RAISE(ABORT,'synthetic reopen failure'); END");
    const completed = applicationState(db);
    assert.throws(() => store.reopenTask(task.id), /synthetic reopen failure/);
    assert.deepEqual(applicationState(db), completed);
    db.exec('DROP TRIGGER fail_reopen');
    store.reopenTask(task.id);
    assert.equal(store.claimReminder(attempt.id), false);
    const future = store.savePlannedTask(null, draft('future'), plan({ dueAt: '2026-12-09T00:00:00.000Z', dueReminder: true }));
    const futureId = db.prepare('SELECT id FROM reminder_schedules WHERE task_id = ?').get(future.id).id;
    assert.equal(store.claimReminder(futureId), false);
    assert.ok(store.dueReminders().every(row => row.taskId !== future.id));
  } finally { db.close(); store.close(); }
});

test('snapshot write failure cannot replace source or unrelated files and restore snapshots are kept on later failure', (t) => {
  const filename = pathFor(t);
  const good = join(dirname(filename), 'good.sqlite');
  const failed = join(dirname(filename), 'failed.sqlite');
  const store = new SqliteCaptureStore(filename);
  try {
    store.createText(draft());
    store.exportBackup(good);
    const expected = readDb(filename, applicationState);
    const prepare = DatabaseSync.prototype.prepare;
    const stub = t.mock.method(DatabaseSync.prototype, 'prepare', function(sql, ...args) {
      if (sql === 'VACUUM INTO ?') return { run: () => { throw new Error('synthetic snapshot failure'); } };
      return prepare.call(this, sql, ...args);
    });
    try {
      assert.throws(() => store.exportBackup(failed), /synthetic snapshot failure/);
      assert.throws(() => store.restoreBackup(good), /synthetic snapshot failure/);
    } finally { stub.mock.restore(); }
    assert.deepEqual(readDb(filename, applicationState), expected);
    assert.ok(!readdirSync(dirname(filename)).some(name => name.includes('.export-') || name.includes('.pre-restore-') || name === 'failed.sqlite'));
  } finally { store.close(); }
});

test('restore verifies inserted values and rolls back silent trigger mutations, including event trigger restoration', (t) => {
  const filename = pathFor(t);
  const good = join(dirname(filename), 'good.sqlite');
  const store = new SqliteCaptureStore(filename);
  const db = new DatabaseSync(filename);
  try {
    const task = store.createText(draft('original'));
    store.completeTask(task.id);
    store.exportBackup(good);
    store.reopenTask(task.id);
    db.exec("CREATE TRIGGER silent_mutation AFTER INSERT ON tasks BEGIN UPDATE tasks SET title='corrupted silently' WHERE id=NEW.id; END");
    const expected = applicationState(db);
    assert.throws(() => store.restoreBackup(good), /replacement verification failed/);
    assert.deepEqual(applicationState(db), expected);
    assert.throws(() => db.exec('DELETE FROM task_events'), /append-only/);
  } finally { db.close(); store.close(); }
});

test('terminal reminder writes cannot silently fail and cancelled late callbacks stay cancelled', (t) => {
  const filename = pathFor(t);
  const store = new SqliteCaptureStore(filename, () => new Date(time));
  const db = new DatabaseSync(filename);
  try {
    const task = store.savePlannedTask(null, draft(), plan({ dueAt: time, dueReminder: true }));
    const id = store.dueReminders()[0].id;
    store.claimReminder(id);
    for (const delivered of [true, false]) {
      db.exec("CREATE TRIGGER ignore_terminal BEFORE UPDATE ON reminder_schedules WHEN NEW.state IN('sent','failed') BEGIN SELECT RAISE(IGNORE); END");
      assert.throws(() => store.finishReminder(id, delivered), /delivery state was not saved/);
      assert.equal(db.prepare('SELECT state FROM reminder_schedules WHERE id = ?').get(id).state, 'sending');
      db.exec('DROP TRIGGER ignore_terminal');
    }
    db.exec("CREATE TRIGGER ignore_cancel BEFORE UPDATE ON reminder_schedules WHEN NEW.state='cancelled' BEGIN SELECT RAISE(IGNORE); END");
    assert.throws(() => store.completeTask(task.id), /Reminder was not cancelled/);
    assert.equal(store.getTask(task.id).status, 'todo');
    db.exec('DROP TRIGGER ignore_cancel');
    store.completeTask(task.id);
    store.finishReminder(id, true);
    assert.equal(db.prepare('SELECT state FROM reminder_schedules WHERE id = ?').get(id).state, 'cancelled');
  } finally { db.close(); store.close(); }
});

test('completion and reopen restore distinct revisions with unchanged historical occurrence', (t) => {
  const filename = pathFor(t);
  const good = join(dirname(filename), 'completed.sqlite');
  const reopened = join(dirname(filename), 'reopened.sqlite');
  const store = new SqliteCaptureStore(filename, () => new Date(time));
  try {
    const task = store.createText(draft('done'));
    store.completeTask(task.id);
    store.exportBackup(good);
    const completion = store.history(history, null).items[0];
    assert.ok(completion);
    store.reopenTask(task.id);
    store.exportBackup(reopened);
    store.restoreBackup(good);
    assert.equal(store.getTask(task.id).status, 'done');
    assert.deepEqual(store.history(history, null).items, [completion]);
    assert.equal(store.getTaskRevisions(task.id).lifecycle_revision, 1);
    store.restoreBackup(reopened);
    assert.equal(store.getTask(task.id).status, 'todo');
    assert.deepEqual(store.history(history, null).items, []);
    const restored = new DatabaseSync(filename, { readOnly: true });
    try {
      assert.deepEqual(restored.prepare('SELECT kind FROM task_events ORDER BY rowid').all().map(row => row.kind), ['completed', 'reopened']);
      assert.equal(restored.prepare("SELECT id FROM task_events WHERE kind = 'completed'").get().id, completion.eventId);
    } finally { restored.close(); }
    assert.equal(store.getTaskRevisions(task.id).lifecycle_revision, 2);
  } finally { store.close(); }
});

test('marked backup restores into a clean store without replaying sent or failed reminders', (t) => {
  const filename = pathFor(t);
  const good = join(dirname(filename), 'good.sqlite');
  const clean = join(dirname(filename), 'clean.sqlite');
  const source = new SqliteCaptureStore(filename, () => new Date(time));
  let expected;
  try {
    const task = source.savePlannedTask(null, draft(), plan({ dueAt: time, dueReminder: true, followUpAt: time, followUpReminder: true }));
    const reminders = source.dueReminders();
    for (const item of reminders) {
      source.claimReminder(item.id);
      source.finishReminder(item.id, item.kind === 'due');
    }
    source.completeTask(task.id);
    expected = source.getTask(task.id);
    source.exportBackup(good);
  } finally { source.close(); }
  const target = new SqliteCaptureStore(clean, () => new Date(time));
  try {
    target.restoreBackup(good);
    assert.deepEqual(target.getTask(expected.id), expected);
    assert.deepEqual(target.dueReminders(), []);
    assert.equal(target.history(history, null).total, 1);
    assert.equal(readdirSync(dirname(clean)).filter(name => name.startsWith('clean.sqlite.pre-restore-')).length, 1);
  } finally { target.close(); }
});
