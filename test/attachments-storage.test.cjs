'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { crc32, deflateSync } = require('node:zlib');
const { validateSnapshotFile } = require('../dist/backup');
const { maxTaskAttachments, maxTaskAttachmentBytes, maxTaskAttachmentTotalBytes } = require('../dist/protocol');
const { maxTaskAttachmentPixels } = require('../dist/task-attachments');
const { SqliteCaptureStore } = require('../dist/storage');

const now = '2026-12-14T04:00:00.000Z';
const query = { view: 'all', projectId: null };
const history = { title: '', fromDate: '', toDate: '' };
const content = title => ({ title, notes: '', sourceUrl: '' });
const image = (id, png) => ({ id, png });
const ref = id => ({ id });
const invalidImages = { kind: 'invalid-fields', field: 'attachments' };

function png(width, shade = 1, paddedBytes = 0, claimedWidth = width) {
  const chunk = (name, data) => {
    const block = Buffer.alloc(data.length + 12);
    block.writeUInt32BE(data.length);
    block.write(name, 4, 'ascii');
    data.copy(block, 8);
    block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4);
    return block;
  };
  const header = Buffer.from('00000000000000010806000000', 'hex');
  header.writeUInt32BE(claimedWidth);
  const rows = Buffer.alloc(1 + width * 4, shade);
  rows[0] = 0;
  const prefix = [Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows))];
  const last = chunk('IEND', Buffer.alloc(0));
  const size = prefix.reduce((n, block) => n + block.length, last.length);
  const padding = paddedBytes ? [chunk('tEXt', Buffer.alloc(paddedBytes - size - 12, 'x'))] : [];
  return Uint8Array.from(Buffer.concat([...prefix, ...padding, last]));
}

function fixture(t, clock = () => new Date(now)) {
  const dir = mkdtempSync(join('test', '.pt023-storage-'));
  const filename = join(dir, 'working.sqlite');
  let store = new SqliteCaptureStore(filename, clock);
  const sql = new DatabaseSync(filename);
  t.after(() => { sql.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, sql, backup: join(dir, 'backup.sqlite'), moved: join(dir, 'moved.sqlite'),
    reopen() { store.close(); return store = new SqliteCaptureStore(filename, clock); } };
}

function command(store, patch, taskId, operation = taskId ? 'patch' : 'create') {
  const { epoch, snapshot } = store.readEditor(taskId ?? null);
  const expected = { ...snapshot && { lifecycle_revision: snapshot.revisions.lifecycle_revision } };
  for (const key of Object.keys(patch)) {
    if (snapshot) expected[`${key}_revision`] = snapshot.revisions[`${key}_revision`];
  }
  return { epoch, taskId: taskId ?? randomUUID(), mutationId: randomUUID(), version: 1, operation, patch, expected };
}

test('image-only create, completion, backup and relocation preserve ordered PNGs and durable receipts', async t => {
  let clock = now;
  const f = fixture(t, () => new Date(clock));
  let { store } = f;
  const a = png(1), b = png(2, 2), c = png(3, 3);
  const create = command(store, { attachments: [image('a', a), image('b', b)],
    due: { dueAt: now, dueReminder: true } });
  const { taskId } = create;
  const created = store.writeEditor(create);
  assert.equal(created.kind, 'committed');
  assert.equal(created.revisions.attachments_revision, 0);
  assert.deepEqual(created.head.attachments, [
    { id: 'a', width: 1, height: 1, bytes: a.length },
    { id: 'b', width: 2, height: 1, bytes: b.length },
  ]);
  assert.equal(created.head.completedAt, null);
  assert.deepEqual(store.get(taskId), { id: taskId, createdAt: now, png: a, width: 1, height: 1 });
  assert.equal(store.readTaskAttachment(taskId, 'missing'), null);
  assert.deepEqual(store.readTaskAttachment(taskId, 'b'), { id: taskId, createdAt: now, png: b, width: 2, height: 1 });
  assert.equal(store.dueReminders().length, 1);
  assert.equal(store.today().due.length, 1);
  assert.equal(store.taskPage(query, null).items.length, 1);
  assert.equal(store.recent().length, 1);

  const reorder = command(store, { attachments: [ref('b'), image('c', c), ref('a')], content: content('Ordered') }, taskId);
  const updated = store.writeEditor(reorder);
  assert.equal(updated.kind, 'committed');
  assert.deepEqual([updated.revisions.revision, updated.revisions.attachments_revision, updated.revisions.content_revision], [1, 1, 1]);
  assert.equal(store.taskPage(query, null).items[0].width, 2);
  assert.deepEqual(store.latest().png, b);
  assert.deepEqual(store.writeEditor(reorder), { ...updated, replayed: true });
  assert.deepEqual(store.writeEditor({ ...reorder, patch: { ...reorder.patch, attachments: [ref('b'), image('c', png(3, 4)), ref('a')] } }),
    { kind: 'invalid-command' });
  assert.deepEqual(store.writeEditor({ ...reorder, mutationId: randomUUID(), patch: { attachments: reorder.patch.attachments },
    expected: { lifecycle_revision: 0, attachments_revision: 0 } }), { kind: 'stale-groups', groups: ['attachments'] });
  const noChange = store.writeEditor(command(store, { attachments: [ref('b'), ref('c'), ref('a')] }, taskId));
  assert.deepEqual(noChange.revisions, updated.revisions);

  store.completeTask(taskId);
  assert.equal(store.readEditor(taskId).snapshot.completedAt, now);
  store.reopenTask(taskId);
  assert.equal(store.readEditor(taskId).snapshot.completedAt, null);
  clock = '2026-12-12T04:00:00.000Z'; // Most recent event by append order, not the wall clock.
  store.completeTask(taskId);
  assert.equal(store.readEditor(taskId).snapshot.completedAt, clock);
  const listing = store.history(history, null);
  assert.equal(listing.total, 1);
  assert.deepEqual(listing.items.map(row => [row.id, row.width, row.completedAt]), [[taskId, 2, clock]]);
  store.exportBackup(f.backup);
  validateSnapshotFile(f.backup);
  const bytes = readFileSync(f.backup);
  const before = store.readEditor(taskId).snapshot;
  await store.snapshotForMove(f.moved);
  validateSnapshotFile(f.moved);
  const relocated = new SqliteCaptureStore(f.moved, () => new Date(clock), 'existing');
  try {
    const location = relocated.readEditor(taskId);
    assert.deepEqual(location.snapshot, before);
    assert.equal(relocated.writeEditor({ ...reorder, epoch: location.epoch }).kind, 'stale-lifecycle');
    assert.deepEqual(relocated.readTaskAttachment(taskId, 'a').png, a);
  } finally { relocated.close(); }
  store = f.reopen();
  store.writeEditor(command(store, { attachments: [] }, taskId));
  assert.equal(store.get(taskId), null);
  store.restoreBackup(f.backup);
  assert.deepEqual(store.readEditor(taskId).snapshot, before);
  assert.deepEqual(store.readTaskAttachment(taskId, 'c').png, c);
  assert.deepEqual(readFileSync(f.backup), bytes);
});

test('attachment validation rejects malformed membership, bytes, dimensions, count, combined budget and empty tasks', t => {
  const { store } = fixture(t);
  const valid = png(1);
  for (const attachments of [
    [ref('unknown')], [image('repeat', valid), ref('repeat')], [image('bad-type', [1, 2, 3])],
    [image('empty', new Uint8Array())], [image('trailing', Buffer.concat([valid, Buffer.from([0])]))],
    [image('bad-crc', valid.with(29, valid[29] ^ 1))], [image('long', new Uint8Array(maxTaskAttachmentBytes + 1))],
    [image('giant', png(1, 1, 0, maxTaskAttachmentPixels + 1))], [image('bad-size', png(1, 1, 0, 2))],
    [image('with-extra-field', valid), { id: 'extra', unexpected: true }], new Array(1),
    Array.from({ length: maxTaskAttachments + 1 }, (_, i) => image(`over-${i}`, valid)),
  ]) {
    assert.deepEqual(store.writeEditor(command(store, { attachments, content: content('not saved') })), invalidImages);
  }
  assert.deepEqual(store.writeEditor(command(store, { content: content('  '), attachments: [] })), invalidImages);
  assert.deepEqual(store.writeEditor(command(store, { content: { ...content(''), sourceUrl: 'https://example.com' } })),
    { kind: 'invalid-fields', field: 'title' });
  assert.equal(store.taskPage(query, null).total, 0);

  const big = png(1, 1, maxTaskAttachmentBytes);
  const budget = Array.from({ length: maxTaskAttachmentTotalBytes / big.length }, (_, i) => image(`big-${i}`, big));
  const create = command(store, { attachments: budget });
  const { taskId } = create;
  assert.equal(store.writeEditor(create).kind, 'committed');
  assert.equal(store.writeEditor(create).replayed, true);
  const tooLarge = command(store, { attachments: [...budget.map(({ id }) => ref(id)), image('overflow', valid)] }, taskId);
  assert.deepEqual(store.writeEditor(tooLarge), invalidImages);
  assert.deepEqual(store.writeEditor(command(store, { attachments: [] }, taskId)), invalidImages);
  const other = store.createText(content('Other'));
  assert.deepEqual(store.writeEditor(command(store, { attachments: [ref('big-0')] }, other.id)), invalidImages);
  assert.deepEqual(store.writeEditor(command(store, { attachments: [image('big-0', valid)] }, other.id)), invalidImages);
  assert.equal(store.readTaskAttachment(other.id, 'big-0'), null);
  assert.equal(store.dataStats().attachmentBytes, maxTaskAttachmentTotalBytes);
});

test('late receipt failure rolls back combined changes and baseline invalidation; deliberate adds never replace it', t => {
  const { store, sql } = fixture(t);
  const a = png(1), b = png(2);
  const sample = { id: 'captured', createdAt: now, width: 1, height: 1, png: a };
  assert.equal(store.saveCapture(sample), null);
  const origin = store.readEditor(sample.id).snapshot.attachments[0].id;
  const add = command(store, { attachments: [image('another', b), ref(origin)] }, sample.id);
  assert.equal(store.writeEditor(add).kind, 'committed');
  assert.deepEqual(store.get(sample.id).png, b);
  assert.equal(store.saveCapture({ ...sample, id: 'duplicate' }), sample.id);
  assert.equal(store.saveCapture({ ...sample, id: 'next', png: b, width: 2 }), null);
  assert.equal(store.saveCapture({ ...sample, id: 'forced' }, true), null);
  const before = store.readEditor('forced').snapshot;
  const remove = command(store, { attachments: [image('replacement', b)], content: content('Edited'),
    due: { dueAt: now, dueReminder: true } }, 'forced');
  sql.exec('CREATE TRIGGER fault BEFORE INSERT ON mutation_receipts BEGIN SELECT RAISE(IGNORE); END');
  assert.throws(() => store.writeEditor(remove), /receipt was not saved/);
  assert.deepEqual(store.readEditor('forced').snapshot, before);
  assert.equal(store.readTaskAttachment('forced', 'replacement'), null);
  assert.equal(store.dueReminders().length, 0);
  assert.equal(store.saveCapture({ ...sample, id: 'still-duplicate' }), 'forced');
  sql.exec('DROP TRIGGER fault');
  assert.equal(store.writeEditor(remove).kind, 'committed');
  assert.equal(store.writeEditor(remove).replayed, true);
  assert.equal(store.dueReminders().length, 1);
  assert.equal(store.readTaskAttachment('forced', before.attachments[0].id), null);
  assert.equal(store.saveCapture({ ...sample, id: 'new-after-removal' }), null);
});

test('purge stamps track all recycled tasks beyond one page and cleanup is atomic with active records protected', t => {
  const { store, sql, backup } = fixture(t);
  const a = png(1), b = png(2);
  const create = title => {
    const cmd = command(store, { content: content(title), attachments: [image(randomUUID(), a), image(randomUUID(), b)],
      due: { dueAt: now, dueReminder: true } });
    assert.equal(store.writeEditor(cmd).kind, 'committed');
    assert.equal(store.writeEditor(command(store, {}, cmd.taskId, 'complete')).kind, 'committed');
    return cmd;
  };
  const active = create('Active and completed');
  const recycled = create('Recycled and completed');
  const capture = { id: 'last-capture', createdAt: now, width: 1, height: 1, png: a };
  store.saveCapture(capture);
  const capturedAttachment = store.readEditor(capture.id).snapshot.attachments[0].id;
  assert.equal(store.changeRecycle('recycle', store.taskTarget(recycled.taskId)).kind, 'recycled');
  assert.equal(store.changeRecycle('recycle', store.taskTarget(capture.id)).kind, 'recycled');
  assert.equal(store.readTaskAttachment(capture.id, capturedAttachment), null);
  const others = Array.from({ length: 50 }, (_, i) => store.createText(content(`Recycled ${i}`)));
  others.forEach(({ id }) => store.changeRecycle('recycle', store.taskTarget(id)));
  assert.equal(store.recyclePage(null).items.length, 50);
  const before = store.recyclePurgeSnapshot();
  assert.deepEqual({ tasks: before.tasks, attachments: before.attachments }, { tasks: 52, attachments: 3 });
  assert.deepEqual(store.dataStats(), { ...store.dataStats(), activeTasks: 1, recycledTasks: 52, attachments: 5, recycledAttachments: 3,
    attachmentBytes: 3 * a.length + 2 * b.length, recycledAttachmentBytes: 2 * a.length + b.length });
  const target = store.recycledTask(recycled.taskId, false).item.target;
  assert.equal(store.changeRecycle('restore', target).kind, 'restored');
  assert.equal(store.changeRecycle('recycle', store.taskTarget(recycled.taskId)).kind, 'recycled');
  assert.throws(() => store.purgeRecycle(before.stamp), /snapshot changed/);
  const confirmed = store.recyclePurgeSnapshot();
  assert.notEqual(confirmed.stamp, before.stamp);
  assert.deepEqual(store.recyclePurgeSnapshot(), confirmed);
  store.exportBackup(backup);
  const backedUp = readFileSync(backup);

  const state = () => Object.fromEntries(['tasks', 'attachments', 'task_events', 'reminder_schedules', 'mutation_receipts', 'capture_baseline']
    .map(table => [table, sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
  const unchanged = state();
  const activeState = Object.fromEntries(Object.entries(unchanged).map(([table, rows]) =>
    [table, rows.filter(row => (table === 'tasks' ? row.id : row.task_id) === active.taskId)]));
  sql.exec(`CREATE TRIGGER fault BEFORE DELETE ON tasks WHEN OLD.id = '${recycled.taskId}' BEGIN SELECT RAISE(IGNORE); END`);
  assert.throws(() => store.purgeRecycle(confirmed.stamp), /task deletion failed/);
  assert.deepEqual(state(), unchanged);
  assert.throws(() => sql.exec('DELETE FROM task_events'), /append-only/);
  assert.throws(() => sql.exec("UPDATE task_events SET kind = 'reopened'"), /append-only/);
  sql.exec('DROP TRIGGER fault');
  sql.exec(`CREATE TRIGGER fault AFTER DELETE ON task_events
    BEGIN DELETE FROM task_events WHERE task_id = '${active.taskId}'; END`);
  assert.throws(() => store.purgeRecycle(confirmed.stamp), /append-only/);
  assert.deepEqual(state(), unchanged);
  sql.exec('DROP TRIGGER fault');
  assert.equal(store.purgeRecycle(confirmed.stamp), 52);
  assert.deepEqual(state(), activeState);
  assert.throws(() => sql.exec('DELETE FROM task_events'), /append-only/);
  assert.throws(() => sql.exec("UPDATE task_events SET kind = 'reopened'"), /append-only/);
  assert.deepEqual(readFileSync(backup), backedUp);
  assert.throws(() => store.purgeRecycle(confirmed.stamp), /snapshot changed/);
  const empty = store.recyclePurgeSnapshot();
  assert.deepEqual([empty.tasks, empty.attachments, store.purgeRecycle(empty.stamp)], [0, 0, 0]);
  assert.equal(store.saveCapture({ ...capture, id: 'after-purge' }), null);
  store.restoreBackup(backup);
  assert.deepEqual(store.recyclePurgeSnapshot(), confirmed);
  assert.equal(store.saveCapture({ ...capture, id: 'after-restore' }), capture.id);
});
