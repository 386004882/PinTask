'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { crc32, deflateSync } = require('node:zlib');
const { DataLocation, datasetName, prepareV03R6Profile, rejectReservedExport } = require('../dist/data-location');
const { publishWindowsFile } = require('../dist/windows-dataset-files');

const draft = { title: 'Synthetic move', notes: 'Retain the original', sourceUrl: '' };
const journalPath = dir => join(dir, '.pintask-location-v03-r6', 'data-location-v03-r6.sqlite');
const dataset = dir => join(dir, datasetName);
const make = (t) => {
  const root = fs.mkdtempSync(resolve('test', '.pt019-'));
  const a = join(root, '源'), b = join(root, '目标');
  fs.mkdirSync(a); fs.mkdirSync(b);
  const locations = [];
  t.after(() => {
    for (const location of locations) location.close();
    fs.rmSync(root, { force: true, recursive: true });
  });
  return { root, a, b, location: (path = a) => {
    const location = new DataLocation(path);
    locations.push(location);
    return location;
  } };
};
const noop = () => {};
const child = (code, ...args) => spawnSync(process.execPath, ['-e', code, ...args], { encoding: 'utf8' });
function read(filename, sql) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try { return db.prepare(sql).all(); } finally { db.close(); }
}
function write(filename, sql) {
  const db = new DatabaseSync(filename);
  try { db.exec(sql); } finally { db.close(); }
}
function png(red = 20) {
  const chunk = (name, data = Buffer.alloc(0)) => {
    const field = Buffer.from(name);
    const size = Buffer.alloc(4), checksum = Buffer.alloc(4);
    size.writeUInt32BE(data.length); checksum.writeUInt32BE(crc32(Buffer.concat([field, data])));
    return Buffer.concat([size, field, data, checksum]);
  };
  const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, red, 40, 60, 255]))), chunk('IEND')]);
}

test('directory move copies exact v8 rows including project colors and only activates on reopen', async t => {
  const { a, b, location } = make(t);
  const source = location(), store = source.open();
  const project = store.createProject('Synthetic project', 'green');
  store.createText(draft);
  const planned = store.savePlannedTask(null, draft, {
    projectId: project.id, priority: 'high', dueAt: '2026-12-01T10:00:00.000Z',
    dueReminder: true, followUpAt: null, followUpReminder: false, focusDate: null,
  });
  const reminder = store.dueReminders().find(item => item.taskId === planned.id);
  if (reminder) { store.claimReminder(reminder.id); store.finishReminder(reminder.id, true); }
  const image = { id: randomUUID(), createdAt: '2026-01-01T00:00:00.000Z', width: 1, height: 1, png: png() };
  store.saveCapture(image);
  const { epoch, snapshot } = store.readEditor(image.id);
  const additionalId = randomUUID();
  const edited = store.writeEditor({
    epoch, taskId: image.id, mutationId: randomUUID(), version: 1, operation: 'patch',
    expected: {
      lifecycle_revision: snapshot.revisions.lifecycle_revision,
      attachments_revision: snapshot.revisions.attachments_revision,
    },
    patch: { attachments: [{ id: additionalId, png: png(80) }, { id: snapshot.attachments[0].id }] },
  });
  assert.equal(edited.kind, 'committed');
  const imageOrder = edited.head.attachments.map(item => item.id);
  store.completeTask(image.id);
  store.changeRecycle('recycle', store.taskTarget(image.id));
  write(dataset(a), "DELETE FROM tasks WHERE rowid = 1; UPDATE tasks SET rowid = 45 WHERE rowid = 2;");
  const before = fs.readFileSync(dataset(a));
  const marks = [];
  await source.move(source.preflight(b), async () => {}, stage => marks.push(stage));
  assert.deepEqual(marks, ['preflight', 'quiesced', 'staged', 'verified', 'target-published', 'pointer-committed']);
  assert.equal(source.activeDirectory(), a);
  assert.equal(source.canResumeSource(), false);
  assert.equal(source.state().selection.current.directory.path, b);
  assert.equal(source.state().selection.pending, true);
  assert.deepEqual(fs.readFileSync(dataset(a)), before);
  for (const table of ['projects', 'tasks', 'attachments', 'task_events', 'reminder_schedules', 'mutation_receipts', 'capture_baseline']) {
    const sql = `SELECT rowid, * FROM ${table} ORDER BY rowid`;
    assert.deepEqual(read(dataset(b), sql), read(dataset(a), sql), table);
  }
  assert.throws(() => location(b).open(), /只能由已配置/);
  source.close();
  const next = location();
  const moved = next.open();
  assert.equal(moved.isRecycled(image.id), true);
  assert.equal(moved.getTask(planned.id).title, draft.title);
  assert.equal(next.state().stage, 'active');
  assert.equal(next.state().selection.previous.directory.path, a);
  const added = moved.createText({ ...draft, title: 'Only after restart' });
  assert.equal(read(dataset(a), `SELECT id FROM tasks WHERE id='${added.id}'`).length, 0);
  const recycled = moved.recycledTask(image.id, false);
  assert.equal(moved.changeRecycle('restore', recycled.item.target).kind, 'restored');
  assert.deepEqual(moved.readEditor(image.id).snapshot.attachments.map(item => item.id), imageOrder);
  assert.deepEqual(Buffer.from(moved.get(image.id).png), png(80));
});

test('PT-019 missing/replaced selection is not created; retry reconnects or verified previous is explicitly selected without deleting either copy', async t => {
  const { root, a, b, location } = make(t);
  const source = location(), saved = source.open().createText(draft);
  await source.move(source.preflight(b), async () => {}, noop);
  source.close();
  const moved = location();
  moved.open().createText({ ...draft, title: 'Only in moved copy' });
  moved.close();
  const offline = join(root, 'offline');
  fs.renameSync(b, offline);
  fs.mkdirSync(b);
  const recovery = location();
  assert.throws(() => recovery.open(), /身份已改变/);
  assert.equal(fs.existsSync(dataset(b)), false);
  fs.rmdirSync(b);
  fs.renameSync(offline, b);
  assert.equal(recovery.open().dataStats().activeTasks, 2);
  recovery.close();
  const held = join(b, 'moved-aside.sqlite');
  fs.renameSync(dataset(b), held);
  assert.throws(() => recovery.open(), /缺失/);
  assert.equal(fs.existsSync(dataset(b)), false);
  const pointer = recovery.state().selection;
  recovery.recoverPrevious(pointer.previous);
  assert.equal(recovery.state().selection.pending, true);
  assert.equal(recovery.open().getTask(saved.id).title, draft.title);
  assert.equal(read(held, 'SELECT id FROM tasks').length, 2);
  assert.equal(recovery.state().selection.previous.directory.path, b);
  recovery.close();
  fs.unlinkSync(journalPath(a));
  assert.throws(() => location().open(), /缺失/);
  assert.equal(fs.existsSync(journalPath(a)), false);
  fs.rmdirSync(join(a, '.pintask-location-v03-r6'));
  assert.throws(() => location().open(), /选择记录丢失/);
});

test('PT-019 refuses same-path/aliases, unrelated files and SQLite sidecars; publication itself never overwrites', async t => {
  const { root, a, b, location } = make(t);
  const source = location();
  source.open();
  assert.throws(() => source.preflight(a.toLowerCase()), /当前数据库目录/);
  fs.symlinkSync(a, join(root, 'junction'), 'junction');
  assert.throws(() => source.preflight(join(root, 'junction')), /链接|别名/);
  fs.linkSync(dataset(a), dataset(b));
  assert.throws(() => source.preflight(b));
  fs.unlinkSync(dataset(b));
  fs.writeFileSync(dataset(b) + '-wal', 'sidecar');
  assert.throws(() => source.preflight(b), /不会覆盖/);
  assert.equal(fs.readFileSync(dataset(b) + '-wal', 'utf8'), 'sidecar');
  fs.writeFileSync(dataset(b), 'unrelated');
  const stage = join(b, 'candidate');
  fs.writeFileSync(stage, 'validated stand-in');
  assert.throws(() => publishWindowsFile(stage, dataset(b)), /未授权覆盖/);
  assert.equal(fs.readFileSync(dataset(b), 'utf8'), 'unrelated');
  assert.equal(fs.readFileSync(stage, 'utf8'), 'validated stand-in');
  for (const reserved of ['.PINTASK-v03-r6.lease', '.PINTASK-v03-r5.lease', '.PINTASK-v03-r4.lease', '.PINTASK-v03-r3.lease', '.PINTASK-v03-r2.lease', '.PINTASK-v03.lease', '.PINTASK-v02-r3.lease', '.PINTASK-v02-r2.lease', '.PINTASK-v02.lease', 'pintask-v02.sqlite-wal', 'data-location-v1.sqlite']) {
    assert.throws(() => rejectReservedExport(join(a, reserved)), /协调文件名/);
  }
});

test('v0.3.5 does not open or write to directories with old location metadata', t => {
  const { a, b, location } = make(t);
  const active = location(a);
  active.open();
  for (const name of ['.pintask-v02-published', '.pintask-v02-r2-published', 'pintask-v02-r2.sqlite-wal',
    '.pintask-v02-r3-published', 'pintask-v02-r3.sqlite-wal', 'data-location-r3.sqlite-shm',
    '.pintask-location-r3', 'desktop-v02-r3.json.previous', 'pintask-v03.sqlite-wal',
    '.pintask-location-v03', 'data-location-v03.sqlite-shm', 'project-order-v03.json',
    '.pintask-location-v03-r2', 'pintask-v03-r2.sqlite-wal', 'project-order-v03-r2.json',
    '.pintask-location-v03-r3', 'pintask-v03-r3.sqlite-wal', 'project-order-v03-r3.json',
    '.pintask-location-v03-r4', 'pintask-v03-r4.sqlite-wal', 'project-order-v03-r4.json', 'desktop-v03-r4.json',
    '.pintask-location-v03-r5', 'pintask-v03-r5.sqlite-wal', 'project-order-v03-r5.json', 'desktop-v03-r5.json']) {
    const sentinel = join(b, name);
    fs.writeFileSync(sentinel, 'legacy sentinel');
    assert.throws(() => active.preflight(b), /早期 PinTask/);
    assert.throws(() => location(b).open(), /早期 PinTask/);
    assert.throws(() => prepareV03R6Profile(join(b, 'new-profile'), a), /早期 PinTask/);
    assert.throws(() => rejectReservedExport(join(b, 'backup.sqlite')), /早期 PinTask/);
    assert.deepEqual(fs.readdirSync(b), [name]);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'legacy sentinel');
    fs.unlinkSync(sentinel);
  }
  for (const name of ['PinTask-v02-R3', 'PinTask-v03-R4', 'PinTask-v03-R5']) {
    const legacy = join(b, name);
    assert.throws(() => prepareV03R6Profile(join(legacy, 'nested'), b), /早期 PinTask/);
    assert.equal(fs.existsSync(legacy), false);
  }
});

test('PT-019 cross-profile lease denies a different process and never unlinks or rewrites lease sentinels', async t => {
  const { a, b, location } = make(t);
  const locked = location(b);
  locked.open();
  const rival = child(`
    const { DataLocation } = require('./dist/data-location');
    try { new DataLocation(process.argv[1]).open(); process.exitCode = 2; }
    catch (error) { console.log(error.message); }
  `, b);
  assert.equal(rival.status, 0, rival.stderr);
  assert.match(rival.stdout, /可能被另一个 PinTask/);
  locked.close();
  const lease = join(b, '.pintask-v03-r6.lease');
  const inode = fs.statSync(lease, { bigint: true }).ino;
  location(b).open();
  assert.equal(fs.statSync(lease, { bigint: true }).ino, inode);
  const source = location(a); source.open();
  assert.throws(() => source.preflight(b), /不会覆盖/);
});

test('PT-019 a reserved target without a database cannot be claimed by another profile', async t => {
  const { b, location } = make(t);
  const source = location();
  source.open();
  await source.move(source.preflight(b), async () => {
    const rival = child(`
      const { DataLocation } = require('./dist/data-location');
      try { new DataLocation(process.argv[1]).open(); process.exitCode = 2; }
      catch (error) { console.log(error.message); }
    `, b);
    assert.equal(rival.status, 0, rival.stderr);
    assert.match(rival.stdout, /可能被另一个 PinTask/);
    assert.equal(fs.existsSync(dataset(b)), false);
  }, noop);
});

test('PT-019 failed copy, invalid PNG, target race and failed pointer commit retain source and any uncertain target', async t => {
  for (const scenario of ['copy', 'png', 'relations', 'target', 'pointer']) await t.test(scenario, async t => {
    const { a, b, location } = make(t);
    const source = location(), store = source.open();
    const saved = store.createText(draft);
    if (scenario === 'png') {
      store.save({ id: randomUUID(), width: 1, height: 1, createdAt: '2026-01-01T00:00:00.000Z', png: png() });
      // Simulate disk corruption after a valid write; the write API rejects broken PNGs.
      write(dataset(a), "UPDATE attachments SET png = X'62726F6B656E';");
    }
    if (scenario === 'relations') write(dataset(a), "PRAGMA foreign_keys=OFF; UPDATE tasks SET project_id='not-a-project';");
    if (scenario === 'copy') store.snapshotForMove = async () => {
      throw Object.assign(new Error('synthetic disk full'), { code: 'ENOSPC' });
    };
    if (scenario === 'pointer') write(journalPath(a), `
      CREATE TRIGGER synthetic_pointer_failure BEFORE INSERT ON moves
      WHEN NEW.stage = 'pointer-committed' BEGIN SELECT RAISE(ABORT, 'synthetic commit failure'); END;`);
    await assert.rejects(source.move(source.preflight(b), async () => {}, stage => {
      if (scenario === 'target' && stage === 'verified') fs.writeFileSync(dataset(b), 'unrelated racing file');
    }));
    assert.equal(source.canResumeSource(), true);
    assert.equal(source.state().selection.current.directory.path, a);
    assert.equal(store.getTask(saved.id).title, draft.title);
    if (scenario === 'pointer') assert.equal(read(dataset(b), 'SELECT title FROM tasks')[0].title, draft.title);
    else if (scenario === 'target') assert.equal(fs.readFileSync(dataset(b), 'utf8'), 'unrelated racing file');
    else assert.equal(fs.existsSync(dataset(b)), false);
    source.close();
    assert.equal(location().open().getTask(saved.id).title, draft.title);
  });
});

test('PT-019 abrupt process exit at every persisted stage leaves an authoritative pointer and releases leases', async t => {
  const stages = ['preflight', 'quiesced', 'staged', 'verified', 'target-published', 'pointer-committed', 'active'];
  for (const stage of stages) await t.test(stage, t => {
    const { a, b, location } = make(t);
    const result = child(`
      const { DataLocation } = require('./dist/data-location');
      (async () => {
        const [profile, dir, stop] = process.argv.slice(1);
        const app = new DataLocation(profile);
        app.open().createText({title:'Before process loss',notes:'',sourceUrl:''});
        await app.move(app.preflight(dir), async () => {}, stage => { if (stage === stop) process.exit(37); });
        app.close();
        new DataLocation(profile).open();
        if (stop === 'active') process.exit(37);
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `, a, b, stage);
    assert.equal(result.status, 37, result.stderr);
    const next = location();
    assert.equal(next.state().stage, stage);
    assert.equal(next.open().tasks('all', null).items[0].title, 'Before process loss');
    assert.equal(next.activeDirectory(), stages.indexOf(stage) >= 5 ? b : a);
    assert.equal(fs.existsSync(dataset(a)), true);
    assert.equal(fs.existsSync(dataset(b)), stages.indexOf(stage) >= 4);
  });
});
