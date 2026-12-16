'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { mkdtempSync, readdirSync, readFileSync, rmSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { crc32, deflateSync } = require('node:zlib');
const { captureScreenshot } = require('../dist/capture');
const { decodePngRgba8, PIXEL_ALGORITHM_VERSION } = require('../dist/png');
const { SqliteCaptureStore } = require('../dist/storage');
const { APPLICATION_ID, SCHEMA_VERSION } = require('../dist/storage-schema');

const sample = {
  png: Uint8Array.from(Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=',
    'base64',
  )),
  width: 1,
  height: 1,
};

function chunk(name, data) {
  const body = Buffer.concat([Buffer.from(name, 'ascii'), Buffer.from(data)]);
  const result = Buffer.alloc(body.length + 8);
  result.writeUInt32BE(data.length);
  body.copy(result, 4);
  result.writeUInt32BE(crc32(body), 4 + body.length);
  return result;
}

function image({ width = 2, height = 1, rows = [0, 10, 20, 30, 255, 40, 50, 60, 255],
  color = 6, depth = 8, interlace = 0, level = 6, metadata = [], split = false } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = depth; header[9] = color; header[12] = interlace;
  const data = deflateSync(Buffer.from(rows), { level });
  const idats = split ? [data.subarray(0, 3), data.subarray(3)] : [data];
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    ...metadata, ...idats.map(bytes => chunk('IDAT', bytes)), chunk('IEND', [])]);
  return { png: Uint8Array.from(png), width, height };
}

function makeTempDatabase(t) {
  const dir = mkdtempSync(join('test', '.capture-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'captures.sqlite');
}

test('capture persists exact PNG bytes and uses the same baseline after reopen', (t) => {
  const filename = makeTempDatabase(t);
  const first = new SqliteCaptureStore(filename);
  let saved;
  try {
    assert.equal(first.latest(), null);
    saved = captureScreenshot(() => image(), first);
    assert.equal(saved.kind, 'saved');
    const duplicate = captureScreenshot(() => image(), first);
    assert.equal(duplicate.kind, 'duplicate');
    assert.equal(duplicate.id, saved.record.id);
    assert.notEqual(duplicate.pending.id, saved.record.id);
  } finally {
    first.close();
  }

  const reopened = new SqliteCaptureStore(filename);
  try {
    assert.deepEqual(reopened.latest(), saved.record);
    const repacked = image({ rows: [1, 10, 20, 30, 255, 30, 30, 30, 0], level: 0, split: true });
    assert.notDeepEqual(repacked.png, saved.record.png);
    const duplicate = captureScreenshot(() => repacked, reopened);
    assert.equal(duplicate.kind, 'duplicate');
    assert.equal(duplicate.id, saved.record.id);
    assert.deepEqual(duplicate.pending.png, repacked.png);
    assert.equal(reopened.tasks('all', null).total, 1);
    assert.deepEqual(reopened.latest(), saved.record);
  } finally {
    reopened.close();
  }
});

test('absent image and clipboard read error never invoke the store', () => {
  const store = { save: () => assert.fail('unexpected write') };
  const error = new Error('read failed');
  assert.deepEqual(captureScreenshot(() => null, store), { kind: 'no-image' });
  assert.deepEqual(captureScreenshot(() => { throw error; }, store), {
    kind: 'clipboard-error', error,
  });
});

test('capture preserves the save-only store and explicit legacy write mode', () => {
  let observed;
  const store = { save(record) { observed = record; } };
  assert.deepEqual(captureScreenshot(() => sample, store), { kind: 'saved', record: observed });
  store.saveCapture = () => assert.fail('legacy mode must not decode or deduplicate');
  assert.deepEqual(captureScreenshot(() => sample, store, { deduplicate: false }), { kind: 'saved', record: observed });
});

test('attachment write failure rolls back the task without losing prior captures', (t) => {
  const filename = makeTempDatabase(t);
  const store = new SqliteCaptureStore(filename);
  try {
    const saved = captureScreenshot(() => image(), store);
    assert.equal(saved.kind, 'saved');

    const verifier = new DatabaseSync(filename);
    try {
      verifier.exec(`
        CREATE TRIGGER test_fail_write BEFORE INSERT ON attachments
        BEGIN SELECT RAISE(ABORT, 'simulated attachment write failure'); END;
      `);
      const different = image({ width: 1, rows: [0, 20, 30, 40, 255] });
      assert.match(captureScreenshot(() => different, store).error.message, /simulated attachment write failure/);
      assert.equal(verifier.prepare('SELECT count(*) AS total FROM tasks').get().total, 1);
      assert.equal(verifier.prepare('SELECT count(*) AS total FROM attachments').get().total, 1);
      assert.deepEqual(store.latest(), saved.record);
      assert.equal(captureScreenshot(() => image(), store).id, saved.record.id);
    } finally {
      verifier.close();
    }
  } finally {
    store.close();
  }
});

test('one visible pixel, A-B-A, and rotating the same pixel bytes into different dimensions create tasks', () => {
  const store = new SqliteCaptureStore(':memory:');
  try {
    const a = image();
    const b = image({ rows: [0, 10, 20, 30, 255, 40, 51, 60, 255] });
    const rotated = image({ width: 1, height: 2, rows: [0, 10, 20, 30, 255, 0, 40, 50, 60, 255] });
    const captures = [a, b, a, rotated].map(png => captureScreenshot(() => png, store));
    assert.deepEqual(captures.map(result => result.kind), Array(4).fill('saved'));
    assert.equal(new Set(captures.map(result => result.record.id)).size, 4);
    assert.equal(captureScreenshot(() => rotated, store).id, captures[3].record.id);
    assert.equal(store.tasks('all', null).total, 4);
  } finally { store.close(); }
});

test('force saves the pending PNG as a new task and moves the baseline only after commit', (t) => {
  const filename = makeTempDatabase(t);
  const store = new SqliteCaptureStore(filename);
  const db = new DatabaseSync(filename);
  try {
    const a = image();
    const first = captureScreenshot(() => a, store).record;
    store.completeTask(first.id);
    db.prepare(`UPDATE tasks SET deleted_at = ? WHERE id = ?`)
      .run('2026-12-11T00:00:00.000Z', first.id);
    const { id, pending } = captureScreenshot(() => image({ level: 0 }), store);
    assert.equal(id, first.id);

    db.exec(`CREATE TRIGGER fail_baseline BEFORE UPDATE ON capture_baseline BEGIN SELECT RAISE(IGNORE); END`);
    assert.throws(() => store.saveCapture(pending, true), /baseline was not saved/);
    assert.equal(store.get(pending.id), null);
    assert.equal(captureScreenshot(() => a, store).id, first.id);
    db.exec('DROP TRIGGER fail_baseline');

    assert.equal(store.saveCapture(pending, true), null);
    assert.deepEqual(store.get(pending.id), pending);
    assert.equal(captureScreenshot(() => a, store).id, pending.id);
    assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get().n, 2);
    assert.equal(db.prepare('SELECT count(*) AS n FROM task_events').get().n, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM reminder_schedules').get().n, 0);
    assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(first.id).status, 'done');
    assert.equal(db.prepare('SELECT deleted_at FROM tasks WHERE id = ?').get(first.id).deleted_at,
      '2026-12-11T00:00:00.000Z');
    const baseline = db.prepare('SELECT * FROM capture_baseline').all();
    assert.deepEqual(baseline.map(row => ({ ...row })), [{
      slot: 'last', attachment_id: store.readEditor(pending.id).snapshot.attachments[0].id,
      width: 2, height: 1, algorithm_version: PIXEL_ALGORITHM_VERSION,
      pixel_digest: createHash('sha256').update(Buffer.from([10, 20, 30, 255, 40, 50, 60, 255])).digest('hex'),
    }]);
  } finally { db.close(); store.close(); }
});

test('text, no image, read error and corrupt capture input leave the last successful image unchanged', () => {
  const store = new SqliteCaptureStore(':memory:');
  try {
    const shot = image();
    const first = captureScreenshot(() => shot, store).record;
    store.createText({ title: 'Synthetic text task', notes: '', sourceUrl: '' });
    assert.equal(captureScreenshot(() => null, store).kind, 'no-image');
    assert.equal(captureScreenshot(() => { throw new Error('read failed'); }, store).kind, 'clipboard-error');
    for (const corrupt of [
      { ...sample, png: sample.png.subarray(0, -1) },
      { ...shot, width: 1 }, image({ rows: [5, 10, 20, 30, 255, 40, 50, 60, 255] }),
    ]) {
      const result = captureScreenshot(() => corrupt, store);
      assert.equal(result.kind, 'save-error');
      assert.match(result.error.message, /Invalid capture PNG/);
      assert.throws(() => store.saveCapture({ ...first, png: corrupt.png, width: corrupt.width, height: corrupt.height }, true),
        /Invalid capture PNG/);
    }
    assert.equal(captureScreenshot(() => shot, store).id, first.id);
    assert.equal(store.tasks('all', null).total, 2);
  } finally { store.close(); }
});

test('a matching SHA candidate still requires exact pixels and decodes the stored original', (t) => {
  const filename = makeTempDatabase(t);
  const store = new SqliteCaptureStore(filename);
  const db = new DatabaseSync(filename);
  try {
    const shot = image();
    const first = captureScreenshot(() => shot, store).record;
    const update = db.prepare('UPDATE attachments SET png = ? WHERE task_id = ?');
    update.run(sample.png, first.id);
    const failure = captureScreenshot(() => shot, store);
    assert.equal(failure.kind, 'save-error');
    assert.match(failure.error.message, /Invalid capture PNG/);
    assert.equal(db.prepare('SELECT task_id FROM capture_baseline JOIN attachments ON id = attachment_id').get().task_id, first.id);
    // Keep the original SHA metadata, but make the stored pixels disagree (simulated collision).
    update.run(image({ rows: [0, 11, 20, 30, 255, 40, 50, 60, 255] }).png, first.id);
    assert.equal(captureScreenshot(() => shot, store).kind, 'saved');
    assert.equal(store.tasks('all', null).total, 2);
  } finally { db.close(); store.close(); }
});

test('backups restore a recorded baseline or an empty baseline', (t) => {
  const filename = makeTempDatabase(t);
  const store = new SqliteCaptureStore(filename);
  const old = join(dirname(filename), 'old.sqlite');
  const current = join(dirname(filename), 'current.sqlite');
  const shot = image();
  try {
    store.save({ ...shot, id: 'legacy', createdAt: '2026-12-11T00:00:00.000Z' });
    store.exportBackup(old);
    const first = captureScreenshot(() => shot, store);
    assert.equal(first.kind, 'saved');
    store.exportBackup(current);
    store.restoreBackup(old);
    const fresh = captureScreenshot(() => shot, store);
    assert.equal(fresh.kind, 'saved');
    assert.notEqual(fresh.record.id, first.record.id);
    store.restoreBackup(current);
    assert.equal(captureScreenshot(() => shot, store).id, first.record.id);
    assert.equal(store.tasks('all', null).total, 2);
  } finally { store.close(); }
});

test('canonical PNG pixels cover packed palettes, transparency, 16-bit samples and Adam7', () => {
  const decode = ({ png, width, height }) => [...decodePngRgba8(png, width, height)];
  assert.deepEqual(decode(image({ color: 3, depth: 2, rows: [0, 0b01000000],
    metadata: [chunk('PLTE', [11, 22, 33, 44, 55, 66]), chunk('tRNS', [128, 0])] })),
    [0, 0, 0, 0, 11, 22, 33, 128]);
  assert.deepEqual(decode(image({ color: 2, rows: [0, 1, 2, 3, 1, 2, 4],
    metadata: [chunk('tRNS', [0, 1, 0, 2, 0, 3])] })), [0, 0, 0, 0, 1, 2, 4, 255]);
  assert.deepEqual(decode(image({ color: 0, depth: 2, rows: [0, 0b01100000],
    metadata: [chunk('tRNS', [0, 2])] })), [85, 85, 85, 255, 0, 0, 0, 0]);
  assert.deepEqual(decode(image({ color: 4, depth: 16, rows: [0, 128, 0, 64, 0, 255, 255, 0, 1] })),
    [128, 128, 128, 64, 0, 0, 0, 0]);
  assert.deepEqual(decode(image({ width: 3, height: 2, color: 0, interlace: 1, rows: [0, 1, 0, 3, 0, 2, 0, 4, 5, 6] })),
    [1, 2, 3, 4, 5, 6].flatMap(gray => [gray, gray, gray, 255]));
  assert.throws(() => decode(image({ width: 32768, height: 4096, color: 0, depth: 1 })), /capture safety limit/);
});

test('all PNG filters reconstruct rows before hashing and comparison', () => {
  const shot = image({ height: 5, color: 0, rows: [
    0, 20, 40,
    1, 21, 20,
    2, 1, 1,
    3, 22, 16,
    4, 1, 1,
  ] });
  assert.deepEqual([...decodePngRgba8(shot.png, shot.width, shot.height)],
    [20, 40, 21, 41, 22, 42, 33, 53, 34, 54].flatMap(gray => [gray, gray, gray, 255]));
});

test('transparent RGB is ignored but partially transparent RGB and alpha remain exact', () => {
  const store = new SqliteCaptureStore(':memory:');
  try {
    const grab = rows => captureScreenshot(() => image({ rows }), store);
    const first = grab([0, 10, 20, 30, 0, 40, 50, 60, 1]);
    assert.equal(first.kind, 'saved');
    assert.equal(grab([0, 30, 20, 10, 0, 40, 50, 60, 1]).id, first.record.id);
    assert.equal(grab([0, 30, 20, 10, 0, 41, 50, 60, 1]).kind, 'saved');
    assert.equal(grab([0, 30, 20, 10, 0, 41, 50, 60, 2]).kind, 'saved');
  } finally { store.close(); }
});

test('foreign, future and nonempty unversioned databases are refused without modifying any files', (t) => {
  for (const [sql, error] of [
    [`PRAGMA user_version = 5; PRAGMA application_id = ${APPLICATION_ID}`, /unsupported version 5/],
    [`PRAGMA user_version = 6; PRAGMA application_id = ${APPLICATION_ID}`, /unsupported version 6/],
    [`PRAGMA user_version = 7; PRAGMA application_id = ${APPLICATION_ID}`, /unsupported version 7/],
    [`PRAGMA user_version = ${SCHEMA_VERSION + 1}; PRAGMA application_id = ${APPLICATION_ID}`, new RegExp(`unsupported version ${SCHEMA_VERSION + 1}`)],
    [`PRAGMA user_version = ${SCHEMA_VERSION}; PRAGMA application_id = 72`, /application marker/],
    [`PRAGMA user_version = ${SCHEMA_VERSION}; PRAGMA application_id = ${APPLICATION_ID}`, /schema projects/],
    ['PRAGMA application_id = 72', /application marker/],
    ['CREATE VIEW unrelated AS SELECT 1', /not fresh and empty/],
    ['CREATE TABLE old (id INTEGER PRIMARY KEY AUTOINCREMENT); DROP TABLE old', /not fresh and empty/],
  ]) {
    const filename = makeTempDatabase(t);
    const db = new DatabaseSync(filename);
    try { db.exec(sql); } finally { db.close(); }
    const original = readFileSync(filename);
    const files = readdirSync(dirname(filename));
    assert.throws(() => new SqliteCaptureStore(filename), error);
    assert.deepEqual(readFileSync(filename), original);
    assert.deepEqual(readdirSync(dirname(filename)), files);
  }
});

test('pin queries return exact saved image and recent metadata without changing schema or tasks', (t) => {
  const filename = makeTempDatabase(t);
  const store = new SqliteCaptureStore(filename);
  try {
    for (let index = 0; index < 21; index++) {
      store.save({ ...sample, id: `pin-${index}`, createdAt: new Date().toISOString() });
    }
    assert.equal(store.recent().length, 20);
    assert.equal(store.recent()[0].id, 'pin-20');
    assert.equal('png' in store.recent()[0], false);
    assert.deepEqual(store.get('pin-3').png, sample.png);
    assert.equal(store.get("missing' OR 1=1 --"), null);
    const verifier = new DatabaseSync(filename);
    try {
      assert.equal(verifier.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.equal(verifier.prepare('SELECT count(*) AS total FROM tasks').get().total, 21);
    } finally {
      verifier.close();
    }
  } finally {
    store.close();
  }
});

test('all tasks page saved captures in stable insertion order without loading image bytes', (t) => {
  const filename = makeTempDatabase(t);
  const store = new SqliteCaptureStore(filename);
  try {
    assert.deepEqual(store.tasks('all', null), { items: [], total: 0, nextCursor: null });
    for (let index = 0; index < 105; index++) {
      store.save({ ...sample, id: `capture-${index}`, createdAt: '2026-12-08T00:00:00.000Z' });
    }
    const first = store.tasks('all', null);
    assert.equal(first.items.length, 50);
    assert.equal(first.total, 105);
    assert.equal(first.items[0].id, 'capture-104');
    assert.equal(first.nextCursor, 'capture-55');
    assert.equal(first.items[0].title, null);
    assert.equal('png' in first.items[0], false);
    store.save({ ...sample, id: 'new-arrival', createdAt: '2026-12-08T00:00:00.000Z' });
    const second = store.tasks('all', first.nextCursor);
    const third = store.tasks('all', second.nextCursor);
    assert.equal(second.total, 106);
    assert.equal(second.items.length, 50);
    assert.equal(third.items.length, 5);
    assert.equal(third.nextCursor, null);
    const ids = [...first.items, ...second.items, ...third.items].map(item => item.id);
    assert.equal(new Set(ids).size, 105);
    assert.equal(ids[104], 'capture-0');
    assert.deepEqual(store.get(ids[104]).png, sample.png);
    assert.throws(() => store.tasks('all', "missing' OR 1=1 --"), /Task cursor not found/);
    const verifier = new DatabaseSync(filename);
    try {
      assert.equal(verifier.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.equal(verifier.prepare('SELECT count(*) AS total FROM tasks').get().total, 106);
    } finally { verifier.close(); }
  } finally { store.close(); }
  const reopened = new SqliteCaptureStore(filename);
  try {
    assert.equal(reopened.tasks('all', null).total, 106);
    assert.equal(reopened.tasks('all', null).items[0].id, 'new-arrival');
    assert.deepEqual(reopened.get('capture-0').png, sample.png);
  } finally { reopened.close(); }
});
