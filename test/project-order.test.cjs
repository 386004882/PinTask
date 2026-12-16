'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { ProjectOrder, projectOrderFile } = require('../dist/project-order');
const { SqliteCaptureStore } = require('../dist/storage');

function profiles(t) {
  const root = join('test', `.project-order-${randomUUID()}`);
  const paths = ['one', 'two'].map(name => join(root, name));
  for (const path of paths) mkdirSync(path, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return paths;
}

test('custom project order survives reload, reconciles against live projects, and does not travel in a backup', t => {
  const [first, second] = profiles(t);
  const source = new SqliteCaptureStore(join(first, 'tasks.sqlite'));
  const target = new SqliteCaptureStore(join(second, 'tasks.sqlite'));
  try {
    const sidecar = join(first, projectOrderFile);
    const local = new ProjectOrder(sidecar);
    const a = source.createProject('Alpha');
    const b = source.createProject('Beta', 'gold');
    const current = () => source.projects('creation');
    assert.deepEqual(local.reorder([b.id, a.id], current()), [b, a]);
    assert.deepEqual(JSON.parse(readFileSync(sidecar, 'utf8')), { version: 1, ids: [b.id, a.id] });
    const c = source.createProject('Aardvark');
    assert.deepEqual(new ProjectOrder(sidecar).list(current()), [b, a, c]);
    source.deleteProject(a.id);
    assert.deepEqual(new ProjectOrder(sidecar).list(current()), [b, c]);
    local.reorder([c.id, b.id], current());
    const backup = join(first, 'export.sqlite');
    source.exportBackup(backup);
    target.restoreBackup(backup);
    assert.deepEqual(new ProjectOrder(join(second, projectOrderFile)).list(target.projects('creation')), [b, c]);
    assert.deepEqual(new ProjectOrder(sidecar).list(current()), [c, b]);
    assert.ok(readdirSync(first).every(name => !name.endsWith('.tmp')));
  } finally { target.close(); source.close(); }
});

test('invalid on-disk project order falls back without rewriting the file', t => {
  const [profile] = profiles(t);
  const filename = join(profile, projectOrderFile);
  const a = { id: randomUUID(), name: 'A', color: null };
  const b = { id: randomUUID(), name: 'B', color: 'red' };
  for (const invalid of ['{', { version: 2, ids: [b.id, a.id] }, { version: 1, ids: [b.id, b.id] },
    { version: 1, ids: [b.id, 0] }, { version: 1, ids: [b.id], foreign: true }]) {
    const text = typeof invalid === 'string' ? invalid : JSON.stringify(invalid);
    writeFileSync(filename, text);
    assert.deepEqual(new ProjectOrder(filename).list([a, b]), [a, b]);
    assert.equal(readFileSync(filename, 'utf8'), text);
  }
});
