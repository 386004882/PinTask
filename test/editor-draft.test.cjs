'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { join } = require('node:path');
const { buildSync } = require('esbuild');
const { runInThisContext } = require('node:vm');
const { defaultEditorPlan: plan } = require('../dist/editor-mutation');
const bundled = buildSync({ entryPoints: [join('ui', 'editor-draft.ts')], bundle: true, format: 'cjs',
  platform: 'node', write: false }).outputFiles[0].text;
const mod = { exports: {} };
runInThisContext(`(function(module) { ${bundled}\n})`)(mod);
const { attachmentLimit, formFor, prepareDraft, reconcileDraft } = mod.exports;

const task = { id: 'target', title: 'Original', notes: '', sourceUrl: '', createdAt: '2026-01-01T00:00:00.000Z',
  width: 1, height: 1, status: 'todo' };
const zeros = { revision: 0, lifecycle_revision: 0, content_revision: 0, classification_revision: 0,
  priority_revision: 0, due_revision: 0, follow_up_revision: 0, focus_revision: 0, attachments_revision: 0 };
const attachment = id => ({ id, width: 1, height: 1, bytes: 10 });
const pending = id => ({ id, bytes: 1, png: Uint8Array.of(1) });

test('draft preparation omits untouched assignment even if its old project disappeared', () => {
  const oldPlan = { ...plan, projectId: 'original-project' };
  const base = { plan: oldPlan, form: formFor({ task }, oldPlan), revisions: zeros };
  assert.deepEqual(prepareDraft({ ...base.form, notes: 'new' }, base, task, new Set()), {
    kind: 'ready', patch: { content: { title: 'Original', notes: 'new', sourceUrl: '' } },
  });
  const invalid = prepareDraft({ ...base.form, notes: 'new', sourceUrl: 'https://', badDue: true }, base, task, new Set());
  assert.equal(invalid.kind, 'invalid');
  assert.ok(invalid.errors.sourceUrl && invalid.errors.due);
  const empty = { form: formFor(null, oldPlan), plan: oldPlan, revisions: null };
  assert.deepEqual(prepareDraft(empty.form, empty, null, new Set()), { kind: 'clean' });
});

test('late replay cannot overwrite newer typing or silently adopt an external group revision', () => {
  const base = { plan, form: formFor({ task }, plan), revisions: zeros };
  const sent = { form: { ...base.form, title: 'Submitted' }, command: {
    patch: { content: { title: 'Submitted', notes: '', sourceUrl: '' } },
  } };
  const receipt = { ...zeros, revision: 1, content_revision: 1 };
  const head = { task: { ...task, title: 'External', status: 'waiting' }, plan: { ...plan, priority: 'high' },
    revisions: { ...receipt, revision: 4, content_revision: 2, priority_revision: 1, lifecycle_revision: 1 } };
  const newer = { ...sent.form, notes: 'Newer draft' };
  const reconciled = reconcileDraft(base, newer, sent, head, receipt);
  assert.equal(reconciled.form.notes, 'Newer draft');
  assert.equal(reconciled.form.title, 'Submitted');
  assert.equal(reconciled.form.priority, 'high');
  assert.equal(reconciled.base.revisions.content_revision, 1);
  assert.equal(reconciled.base.revisions.lifecycle_revision, 0);
});

test('attachments are a complete ordered replacement; image-only creates and keep-by-ID edits need no original bytes', () => {
  const a = attachment('a'), b = pending('b'), c = attachment('c');
  const empty = { plan, revisions: null, form: formFor(null, plan) };
  assert.deepEqual(prepareDraft({ ...empty.form, attachments: [b] }, empty, null, new Set()), {
    kind: 'ready', patch: { content: { title: '', notes: '', sourceUrl: '' }, attachments: [{ id: 'b', png: b.png }] },
  });
  const base = { plan, revisions: zeros, form: formFor({ task, attachments: [a, c] }, plan) };
  assert.deepEqual(prepareDraft({ ...base.form, attachments: [c, b, a] }, base, task, new Set()), {
    kind: 'ready', patch: { attachments: [{ id: 'c' }, { id: 'b', png: b.png }, { id: 'a' }] },
  });
  assert.deepEqual(prepareDraft({ ...base.form, attachments: [] }, base, task, new Set()), {
    kind: 'ready', patch: { attachments: [] },
  });
  const imageOnly = { ...task, title: '' };
  const imageOnlyBase = { ...base, form: formFor({ task: imageOnly, attachments: [a] }, plan) };
  assert.equal(prepareDraft({ ...imageOnlyBase.form, attachments: [] }, imageOnlyBase, imageOnly, new Set()).kind, 'invalid');
});

test('older receipt preserves later attachment order and new bytes; acknowledged IDs become keep references', () => {
  const a = attachment('a'), b = pending('b'), c = pending('c');
  const base = { plan, revisions: zeros, form: formFor({ task, attachments: [a] }, plan) };
  const sent = { form: { ...base.form, attachments: [a, b] }, command: { patch: { attachments: [{ id: 'a' }, b] } } };
  const receipt = { ...zeros, revision: 1, attachments_revision: 1 };
  const live = { ...sent.form, attachments: [c, b] };
  const head = { task, plan, attachments: [a, attachment('b')], revisions: receipt };
  const next = reconcileDraft(base, live, sent, head, receipt);
  assert.deepEqual(next.form.attachments, [c, head.attachments[1]]);
  assert.deepEqual(prepareDraft(next.form, next.base, task, new Set()).patch.attachments, [{ id: 'c', png: c.png }, { id: 'b' }]);
  const external = { ...head, attachments: [a, attachment('other')], revisions: { ...receipt, attachments_revision: 2 } };
  const conflict = reconcileDraft(base, live, sent, external, receipt);
  assert.deepEqual(conflict.form.attachments, [c, b]);
  assert.equal(conflict.base.revisions.attachments_revision, 1);
});

test('image limits reject an oversized batch, file or total without rejecting the exact limit', () => {
  const one = { bytes: 16 * 1024 * 1024 };
  assert.equal(attachmentLimit([one, one, one]), undefined);
  assert.match(attachmentLimit(Array(13).fill({ bytes: 1 })), /12/);
  assert.match(attachmentLimit([{ bytes: one.bytes + 1 }]), /16 MiB/);
  assert.match(attachmentLimit([one, one, one, { bytes: 1 }]), /48 MiB/);
});
