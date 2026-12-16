'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { SqliteCaptureStore } = require('../dist/storage');

const draft = title => ({ title, notes: 'Synthetic private notes', sourceUrl: '' });
const query = (fromDate = '', toDate = fromDate) => ({ text: '', fromDate, toDate });
const empty = year => ({ year, days: [], years: [], projects: [], total: 0, averageDurationMs: null, longestDurationMs: null });
const hour = 3600000;

test('AC-30 dashboard counts latest live top-level completions and current projects without mutation', t => {
  const dir = mkdtempSync(join('test', '.dashboard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'dashboard.sqlite');
  let now = new Date(2025, 11, 31, 10);
  const store = new SqliteCaptureStore(filename, () => now);
  const reader = new DatabaseSync(filename, { readOnly: true });
  try {
    const former = store.createProject('Original project').id;
    const current = store.createProject('Current project').id;
    const earlier = store.createText(draft('Previous year')).id;
    store.completeTask(earlier); // A zero elapsed time is valid.
    now = new Date(2026, 0, 3, 10);
    const parent = store.createText(draft('Parent private title')).id;
    const standalone = store.createText(draft('Standalone private title')).id;
    const unassigned = store.createText(draft('Unassigned')).id;
    const reopened = store.createText(draft('Reopened')).id;
    const deleted = store.createText(draft('Recycled')).id;
    const child = name => {
      const { id } = store.createText(draft(name));
      const { epoch, snapshot } = store.readEditor(id);
      assert.equal(store.setTaskParent({ epoch, taskId: id, parent: store.taskTarget(parent),
        expected: { lifecycle: snapshot.revisions.lifecycle_revision, relation: snapshot.relation.revision } }).kind, 'committed');
      return id;
    };
    const inherited = child('Inherited child');
    const ownCompletion = child('Completed child');
    const plan = (task, projectId) => store.savePlannedTask(task, draft('Renamed while filing'),
      { ...store.getTaskPlan(task), projectId });
    plan(parent, former);
    plan(standalone, current);
    now = new Date(2026, 0, 3, 12);
    store.completeTask(ownCompletion);
    store.completeTask(standalone);
    store.completeTask(reopened);
    store.reopenTask(reopened);
    store.completeTask(deleted);
    store.changeRecycle('recycle', store.taskTarget(deleted));
    now = new Date(2027, 0, 10, 12);
    store.completeTask(parent);
    store.reopenTask(parent);
    now = new Date(2026, 0, 3, 14); // Latest append wins after the clock moves backwards across years.
    store.completeTask(parent);
    plan(parent, current);
    store.renameProject(current, 'Saved project name', null);
    now = new Date(2026, 1, 2, 10);
    store.completeTask(unassigned);
    const unassignedDuration = now.getTime() - new Date(2026, 0, 3, 10).getTime();

    const historyState = () => ({
      tasks: reader.prepare('SELECT * FROM tasks ORDER BY rowid').all(),
      events: reader.prepare('SELECT * FROM task_events ORDER BY rowid').all(),
      projects: reader.prepare('SELECT * FROM projects ORDER BY rowid').all(),
    });
    const before = historyState();
    const years = [{ year: 2025, count: 1 }, { year: 2026, count: 3 }];
    const selected = {
      ...empty(2026), years, total: 3,
      days: [{ date: '2026-01-03', count: 2 }, { date: '2026-02-02', count: 1 }],
      projects: [
        { id: current, name: 'Saved project name', count: 2, averageDurationMs: 3 * hour, longestDurationMs: 4 * hour },
        { id: null, name: '未归类', count: 1, averageDurationMs: unassignedDuration, longestDurationMs: unassignedDuration },
      ],
      averageDurationMs: (6 * hour + unassignedDuration) / 3,
      longestDurationMs: unassignedDuration,
    };
    assert.deepEqual(store.dashboard(2026), selected);
    for (const { date, count } of selected.days) {
      assert.equal(store.projectHistory(query(date), null, null, 'tasks').total, count);
    }
    const topLevel = store.projectHistory(query('2026-01-01', '2026-12-31'), null, null, 'tasks');
    assert.equal(topLevel.total, selected.total);
    assert.deepEqual(topLevel.items.map(task => task.id), [unassigned, parent, standalone]);
    const archived = store.projectHistory(query('2026-01-03'), null, null, 'subtasks').items;
    assert.deepEqual(archived.map(task => [task.id, task.status]), [[inherited, 'todo'], [ownCompletion, 'done']]);
    assert.equal(archived[0].archivedWithParent, true);
    assert.deepEqual(store.dashboard(2027), { ...empty(2027), years });
    assert.deepEqual(store.dashboard(2025), {
      ...empty(2025), years, total: 1, averageDurationMs: 0, longestDurationMs: 0,
      days: [{ date: '2025-12-31', count: 1 }],
      projects: [{ id: null, name: '未归类', count: 1, averageDurationMs: 0, longestDurationMs: 0 }],
    });
    assert.deepEqual(store.dashboard(2026), selected);
    assert.deepEqual(historyState(), before);
  } finally { reader.close(); store.close(); }
});

test('AC-30 dashboard omits invalid timestamps and negative durations without skewing valid averages', t => {
  const dir = mkdtempSync(join('test', '.dashboard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'dashboard.sqlite');
  let now = new Date(2026, 1, 2, 12);
  const store = new SqliteCaptureStore(filename, () => now);
  const writer = new DatabaseSync(filename);
  try {
    const goodProject = store.createProject('A valid project').id;
    const mixedProject = store.createProject('B mixed project').id;
    const add = projectId => {
      const task = store.createText(draft('Synthetic'));
      store.savePlannedTask(task.id, draft('Synthetic'), { ...store.getTaskPlan(task.id), projectId });
      return task.id;
    };
    const good = add(goodProject);
    const badCreation = add(mixedProject);
    const badCompletion = add(null);
    const zero = add(mixedProject);
    store.completeTask(zero);
    now = new Date(2026, 1, 2, 14);
    for (const id of [good, badCreation, badCompletion]) store.completeTask(id);
    const negative = add(goodProject);
    now = new Date(2026, 1, 2, 13);
    store.completeTask(negative);
    const onlyInvalid = add(null);
    now = new Date(2026, 1, 2, 12);
    store.completeTask(onlyInvalid);
    writer.prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run('2026-02-30T12:00:00.000Z', badCreation);
    writer.prepare("INSERT INTO task_events VALUES ('bad-latest', ?, 'completed', ?)").run(badCompletion, '2026-02-30T12:00:00.000Z');
    // The impossible date cannot roll to March 2, and the previous event must not be used as fallback.
    assert.equal(store.projectHistory(query('2026-03-02'), null, null, 'tasks').total, 0);
    assert.equal(store.projectHistory(query('2026-02-02'), null, null, 'tasks').total, 5);
    assert.deepEqual(store.dashboard(2026), {
      year: 2026, years: [{ year: 2026, count: 5 }], days: [{ date: '2026-02-02', count: 5 }],
      total: 5, averageDurationMs: hour, longestDurationMs: 2 * hour,
      projects: [
        { id: goodProject, name: 'A valid project', count: 2, averageDurationMs: 2 * hour, longestDurationMs: 2 * hour },
        { id: mixedProject, name: 'B mixed project', count: 2, averageDurationMs: 0, longestDurationMs: 0 },
        { id: null, name: '未归类', count: 1, averageDurationMs: null, longestDurationMs: null },
      ],
    });
  } finally { writer.close(); store.close(); }
});

test('AC-30 dashboard and categorized history agree at local midnight, year edges, and DST shifts', () => {
  const script = `
    const assert = require('node:assert/strict');
    const { SqliteCaptureStore } = require(process.env.PINTASK_STORAGE_MODULE);
    let ms;
    const store = new SqliteCaptureStore(':memory:', () => new Date(ms));
    const years = new Map();
    function record(instant, date) {
      ms = typeof instant === 'string' ? Date.parse(instant) : instant;
      const id = store.createText({ title: 'Synthetic timezone fixture', notes: '', sourceUrl: '' }).id;
      store.completeTask(id);
      const year = Number(date.slice(0, 4));
      if (!years.has(year)) years.set(year, new Map());
      const days = years.get(year);
      days.set(date, (days.get(date) ?? 0) + 1);
    }
    function midnight(year, month, day) {
      const value = new Date(0);
      value.setFullYear(year, month - 1, day);
      value.setHours(0, 0, 0, 0);
      return value.getTime();
    }
    try {
      for (const [year, month, day, before, after] of [
        [1, 1, 2, '0001-01-01', '0001-01-02'], [9999, 12, 31, '9999-12-30', '9999-12-31'],
        [2026, 1, 1, '2025-12-31', '2026-01-01'], [2026, 3, 8, '2026-03-07', '2026-03-08'],
        [2026, 11, 1, '2026-10-31', '2026-11-01'],
      ]) {
        const boundary = midnight(year, month, day);
        record(boundary - 1, before);
        record(boundary, after);
      }
      if (process.env.TZ === 'America/Sao_Paulo') {
        record('2018-11-04T02:59:59.999Z', '2018-11-03');
        record('2018-11-04T03:00:00.000Z', '2018-11-04');
        record('2018-11-05T01:59:59.999Z', '2018-11-04');
        record('2018-11-05T02:00:00.000Z', '2018-11-05');
      }
      if (process.env.TZ === 'America/St_Johns') {
        record('2009-11-01T02:29:59.999Z', '2009-10-31');
        record('2009-11-01T02:30:00.000Z', '2009-11-01');
        record('2009-11-01T02:31:00.000Z', '2009-10-31');
        record('2009-11-01T03:30:00.000Z', '2009-11-01');
      }
      const yearsExpected = [...years].sort(([a], [b]) => a - b).map(([year, days]) => ({
        year, count: [...days.values()].reduce((a, b) => a + b, 0),
      }));
      for (const { year, count } of yearsExpected) {
        const summary = store.dashboard(year);
        const expectedDays = [...years.get(year)].sort().map(([date, count]) => ({ date, count }));
        assert.deepEqual(summary.days, expectedDays);
        assert.deepEqual(summary.years, yearsExpected);
        assert.equal(summary.total, count);
        for (const { date, count } of expectedDays) {
          assert.equal(store.projectHistory({ text: '', fromDate: date, toDate: date }, null, null, 'tasks').total, count, date);
        }
      }
    } finally { store.close(); }
  `;
  for (const timezone of ['UTC', 'Asia/Shanghai', 'America/New_York', 'America/Sao_Paulo', 'America/St_Johns']) {
    const result = spawnSync(process.execPath, ['-e', script], {
      encoding: 'utf8', env: { ...process.env, TZ: timezone, PINTASK_STORAGE_MODULE: resolve('dist', 'storage.js') }, windowsHide: true,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, `${timezone}\n${result.stdout}\n${result.stderr}`);
  }
});
