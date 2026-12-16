'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { join } = require('node:path');
const { runInThisContext } = require('node:vm');
const { buildSync } = require('esbuild');

const bundled = buildSync({ entryPoints: [join(__dirname, '..', 'ui', 'data-panel.tsx')], bundle: true, format: 'cjs',
  platform: 'node', jsx: 'automatic', external: ['react', 'react/jsx-runtime'], write: false }).outputFiles[0].text;
const load = runInThisContext(`(function(module, require, window, document) { ${bundled}\n})`);
const tick = () => new Promise(setImmediate);

function elements(tree) {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  return tree?.props ? [tree, ...elements(tree.props.children)] : [];
}

function text(tree) {
  if (Array.isArray(tree)) return tree.map(text).join('');
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree);
  return tree?.props ? text(tree.props.children) : '';
}

function panel({ open = true, count = 2 } = {}) {
  const hooks = [], effects = [], refs = new Map(), reads = [];
  const document = { body: {} };
  document.activeElement = document.body;
  let cursor, tree, emptyCalls = 0, resolveEmpty, rejectEmpty;
  const react = {
    useState(initial) {
      const slot = hooks[cursor++] ??= { value: initial };
      return [slot.value, next => { slot.value = typeof next === 'function' ? next(slot.value) : next; }];
    },
    useRef(initial) { return hooks[cursor++] ??= { current: initial }; },
    useEffect(effect, deps) {
      const i = cursor++;
      const previous = hooks[i];
      if (previous && deps.every((value, index) => Object.is(value, previous.deps[index]))) return;
      effects.push(() => { previous?.cleanup?.(); hooks[i] = { deps, cleanup: effect() }; });
    },
  };
  const item = id => ({ id, title: id, status: 'completed', width: 1, deletedAt: '2026-01-02T00:00:00Z' });
  const pinTask = {
    async readDataStats() {
      reads.push(['stats']);
      return { recycledTasks: count, activeTasks: 1, attachments: count, attachmentBytes: count, recycledAttachments: count,
        recycledAttachmentBytes: count, databaseBytes: 10, sidecarBytes: 0, lastBackupAt: null };
    },
    async readRecyclePage(before) {
      reads.push(['page', before]);
      return { items: count ? [item(before === null ? 'first' : 'second')] : [], nextCursor: count && before === null ? 42 : null };
    },
    async readRecycledTask(id, withImage) {
      reads.push(['detail', id, withImage]);
      return { item: item(id), notes: '待回收内容', events: [], image: withImage ? { dataUrl: 'data:image/png;base64,AA==' } : null };
    },
  };
  const props = {
    locate: open ? 'first' : null, locked: false, version: 'a', location: { phase: 'available' },
    onRestore: async () => true,
    onEmpty: () => {
      emptyCalls++;
      return new Promise((resolve, reject) => { resolveEmpty = resolve; rejectEmpty = reject; });
    },
  };
  const mod = { exports: {} };
  load(mod, id => id === 'react' ? react : require(id), { pinTask }, document);
  function render() {
    cursor = 0;
    tree = mod.exports.DataPanel(props);
    for (const ref of refs.keys()) ref.current = null;
    for (const { props: { ref, disabled } } of elements(tree)) {
      if (!ref) continue;
      if (!refs.has(ref)) {
        const control = { focus() { if (!control.disabled) document.activeElement = control; } };
        refs.set(ref, control);
      }
      ref.current = refs.get(ref);
      ref.current.disabled = disabled;
    }
    if ([...refs].some(([ref, target]) => document.activeElement === target && (!ref.current || target.disabled))) {
      document.activeElement = document.body;
    }
    effects.splice(0).forEach(effect => effect());
  }
  const find = predicate => elements(tree).find(predicate);
  const button = label => find(node => node.type === 'button' && text(node) === label);
  const action = () => button('清空回收站…');
  return {
    props, reads, document, find, button, action, render, get emptyCalls() { return emptyCalls; },
    async settle() { render(); await tick(); render(); await tick(); render(); },
    begin() { action().props.ref.current.focus(); action().props.onClick(); },
    finish(result) { if (['emptied', 'empty'].includes(result.kind)) count = 0; resolveEmpty(result); },
    reject() { rejectEmpty(new Error('IPC did not return a result')); },
  };
}

test('PT-023 clears browse state and reloads both reads after native success', async () => {
  const ui = panel();
  await ui.settle();
  const help = ui.find(node => node.props.id === ui.action().props['aria-describedby']);
  assert.match(text(help), /永久删除.*校验本地整库备份.*不能撤销.*手动恢复/s);
  ui.button('下一页').props.onClick();
  await ui.settle();
  ui.find(node => node.props.className === 'capture-row').props.onClick();
  await ui.settle();
  ui.button('查看原图').props.onClick();
  await ui.settle();
  assert.ok(ui.find(node => node.type === 'img'));
  assert.ok(ui.reads.some(read => read[0] === 'page' && read[1] === 42));

  ui.begin();
  const invokeAgain = ui.action().props.onClick;
  invokeAgain();
  ui.render();
  assert.equal(ui.emptyCalls, 1);
  assert.equal(ui.action().props.disabled, true);
  assert.equal(ui.button('恢复此任务').props.disabled, true);
  assert.equal(ui.find(node => node.type === 'dialog'), undefined);
  const before = ui.reads.length;
  const backupPath = 'E:\\test\\pre-purge\\backup.sqlite';
  ui.finish({ kind: 'emptied', count: 2, message: '已验证备份并清空。', backupPath });
  await ui.settle();

  assert.deepEqual(ui.reads.slice(before), [['stats'], ['page', null]]);
  assert.equal(ui.action(), undefined);
  assert.equal(ui.button('上一页'), undefined);
  assert.equal(ui.find(node => node.type === 'article' || node.type === 'img'), undefined);
  assert.ok(ui.find(node => node.props.className === 'empty-state' && text(node) === '回收站为空。'));
  assert.equal(ui.document.activeElement, ui.find(node => node.type === 'h3').props.ref.current);
  const result = ui.find(node => node.props.role === 'status' && text(node).includes('已验证备份并清空。'));
  assert.ok(text(result).includes(backupPath));
});

test('PT-023 refreshes an already empty bin without opening the collapsed browser', async () => {
  const ui = panel({ open: false });
  await ui.settle();
  assert.deepEqual(ui.reads, [['stats']]);
  ui.begin();
  ui.finish({ kind: 'empty', count: 0, message: '回收站已经为空。' });
  await ui.settle();
  assert.deepEqual(ui.reads, [['stats'], ['stats'], ['page', null]]);
  assert.equal(ui.action(), undefined);
  const browse = ui.button('浏览回收站');
  assert.equal(browse.props['aria-expanded'], false);
  assert.equal(ui.document.activeElement, browse.props.ref.current);
  assert.ok(ui.find(node => node.props.role === 'status' && text(node) === '回收站已经为空。'));
});

test('PT-023 cancellation and failure preserve the selection, with distinct feedback and focus', async () => {
  const ui = panel();
  await ui.settle();
  const before = ui.reads.length;
  ui.begin();
  ui.props.locked = true;
  ui.render();
  ui.finish({ kind: 'cancelled', count: 0, message: '已取消。' });
  await ui.settle();
  assert.equal(ui.document.activeElement, ui.document.body);
  ui.props.locked = false;
  ui.render();
  assert.equal(ui.document.activeElement, ui.action().props.ref.current);
  assert.ok(ui.find(node => node.props.role === 'status' && text(node) === '已取消。'));

  ui.begin();
  ui.render();
  const other = { outside: true };
  ui.document.activeElement = other;
  ui.finish({ kind: 'failed', count: 0, message: '未清空。', backupPath: 'E:\\test\\retained.sqlite' });
  await ui.settle();
  const alert = ui.find(node => node.props.role === 'alert');
  assert.match(text(alert), /未清空。.*retained\.sqlite/);
  assert.equal(ui.document.activeElement, other);

  ui.begin();
  ui.reject();
  await ui.settle();
  assert.match(text(ui.find(node => node.props.role === 'alert')), /无法确认清空结果/);
  assert.ok(ui.button('恢复此任务'));
  assert.equal(ui.reads.length, before);
});

test('PT-023 does not offer an empty action for zero tasks or an unavailable database', async () => {
  const ui = panel({ open: false, count: 0 });
  await ui.settle();
  assert.equal(ui.action(), undefined);
  const populated = panel({ open: false });
  await populated.settle();
  assert.ok(populated.action());
  populated.props.location = { phase: 'unavailable' };
  populated.render();
  assert.equal(populated.action(), undefined);
});
