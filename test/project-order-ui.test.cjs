'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { join } = require('node:path');
const { runInThisContext } = require('node:vm');
const { buildSync } = require('esbuild');
const { reorderProjectIds } = require('../ui/project-order.ts');

const bundled = buildSync({ entryPoints: [join(__dirname, '..', 'ui', 'project-manager.tsx')], bundle: true, format: 'cjs',
  platform: 'node', jsx: 'automatic', external: ['react', 'react/jsx-runtime'], write: false }).outputFiles[0].text;
const load = runInThisContext(`(function(module, require, window) { ${bundled}\n})`);

function elements(tree) {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  return tree?.props ? [tree, ...elements(tree.props.children)] : [];
}

function manager() {
  // Drive the component with stubbed hook commits and focus targets, without a browser.
  const hooks = [], effects = [], refs = new Map(), writes = [];
  let cursor, tree, focused, closed = false;
  const react = {
    useState(initial) {
      const i = cursor++;
      hooks[i] ??= { value: initial };
      return [hooks[i].value, value => { hooks[i].value = value; }];
    },
    useRef(initial) { return hooks[cursor++] ??= { current: initial }; },
    useLayoutEffect(effect, deps) {
      const i = cursor++;
      const previous = hooks[i];
      if (previous && deps.every((value, index) => Object.is(value, previous.deps[index]))) return;
      effects.push(() => { hooks[i]?.cleanup?.(); hooks[i] = { deps, cleanup: effect() }; });
    },
  };
  const mod = { exports: {} };
  const pinTask = Object.fromEntries(['createProject', 'renameProject', 'deleteProject'].map(method =>
    [method, async (...args) => { writes.push([method, ...args]); }]));
  load(mod, id => id === 'react' ? react : require(id), { pinTask });
  const props = {
    projects: [{ id: 'one', name: '示例', color: 'green' }], locked: false, isLocked: () => false, dirty: false,
    order: { row: id => ({ 'data-row': id }), handle: () => ({ draggable: true }) },
    onClose: () => { closed = true; for (const hook of hooks) hook.cleanup?.(); },
    onOperation: async action => { await action(); return true; },
  };
  function render() {
    cursor = 0;
    tree = mod.exports.ProjectManager(props);
    for (const ref of refs.keys()) ref.current = null;
    for (const node of elements(tree)) {
      const ref = node.props.ref;
      if (!ref) continue;
      if (!refs.has(ref)) {
        const control = { isConnected: true, focus() { focused = control; }, select() {},
          showModal() { control.open = true; }, close() { control.open = false; } };
        refs.set(ref, control);
      }
      ref.current = refs.get(ref);
    }
    effects.splice(0).forEach(effect => effect());
    return tree;
  }
  render();
  return { render, writes, get focused() { return focused; }, get closed() { return closed; },
    get tree() { return tree; }, find: predicate => elements(tree).find(predicate) };
}

test('project drop and keyboard steps produce the same ordered project IDs', () => {
  const ids = ['one', 'two', 'three', 'four'];
  assert.deepEqual(reorderProjectIds(ids, 'one', 'four'), ['two', 'three', 'four', 'one']);
  assert.deepEqual(reorderProjectIds(ids, 'three', 'two'), ['one', 'three', 'two', 'four']);
  assert.deepEqual(ids, ['one', 'two', 'three', 'four']);
  assert.equal(reorderProjectIds(ids, 'one', 'one'), null);
  assert.equal(reorderProjectIds(ids, 'one', ''), null);
  assert.equal(reorderProjectIds(ids, 'missing', 'one'), null);
});

test('new project hides the list, restores focus on cancel and saves the selected color', async () => {
  const ui = manager();
  const add = ui.find(node => node.props.className === 'add-project');
  const origin = add.props.ref.current;
  assert.equal(ui.find(node => node.props['data-row'] === 'one').type, 'li');
  assert.equal(ui.find(node => node.props.className?.includes('project-grip')).props.draggable, true);
  add.props.onClick({ currentTarget: origin });
  ui.render();
  assert.equal(ui.find(node => node.type === 'h2').props.children, '新建项目');
  assert.equal(ui.find(node => node.props.hidden === true).props.children[1].props.className, 'add-project');
  assert.equal(ui.focused, ui.find(node => node.type === 'input').props.ref.current);
  const swatches = () => ui.find(node => node.props.className === 'project-swatches').props.children;
  assert.deepEqual(swatches().map(tile => tile.props.children[1]), ['无标记', '蓝色', '绿色', '赭色', '砖红']);
  assert.ok(swatches().every(tile => tile.type === 'button' && tile.props.children[0].props.className === 'project-swatch-tile'));
  assert.equal(swatches()[0].props['aria-pressed'], true);
  swatches()[3].props.onClick();
  ui.render();
  assert.deepEqual(swatches().filter(tile => tile.props['aria-pressed']).map(tile => tile.props.children[1]), ['赭色']);
  ui.find(node => node.type === 'button' && node.props.children === '取消').props.onClick();
  ui.render();
  assert.equal(ui.find(node => node.type === 'form'), undefined);
  assert.equal(ui.find(node => node.type === 'div' && 'hidden' in node.props).props.hidden, false);
  assert.equal(ui.focused, origin);

  add.props.onClick({ currentTarget: origin });
  ui.render();
  ui.find(node => node.type === 'input').props.onChange({ target: { value: '新示例' } });
  ui.render();
  swatches()[3].props.onClick();
  ui.render();
  ui.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
  await new Promise(setImmediate);
  assert.deepEqual(ui.writes, [['createProject', '新示例', 'gold']]);
});

test('edit starts with the stored color; cancel restores the Edit trigger and save closes the modal', async () => {
  const ui = manager();
  const origin = { isConnected: true, focus: () => { restored = true; } };
  let restored = false;
  const open = () => ui.find(node => node.props['aria-label'] === '编辑项目：示例').props.onClick({ currentTarget: origin });
  open();
  ui.render();
  const swatches = ui.find(node => node.props.className === 'project-swatches').props.children;
  assert.equal(swatches[2].props['aria-pressed'], true);
  ui.tree.props.onCancel({ preventDefault() {} });
  ui.render();
  assert.equal(restored, true);
  assert.equal(ui.closed, false);

  open();
  ui.render();
  const dialog = ui.tree.props.ref.current;
  assert.equal(dialog.open, true);
  const input = ui.find(node => node.type === 'input');
  input.props.onChange({ target: { value: ' 已编辑 ' } });
  ui.render();
  ui.find(node => node.props.className === 'project-swatches').props.children[0].props.onClick();
  ui.render();
  ui.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
  await new Promise(setImmediate);
  assert.deepEqual(ui.writes, [['renameProject', 'one', '已编辑', null]]);
  assert.equal(ui.closed, true);
  assert.equal(dialog.open, false);
});

test('deletion stays explicit and cancel returns focus to the destructive-action trigger', async () => {
  const ui = manager();
  ui.find(node => node.props['aria-label'] === '编辑项目：示例').props.onClick({ currentTarget: {} });
  ui.render();
  const deleteButton = () => ui.find(node => node.props.className === 'flat project-delete');
  deleteButton().props.onClick();
  ui.render();
  assert.equal(ui.focused, ui.find(node => node.type === 'button' && node.props.children === '取消').props.ref.current);
  ui.tree.props.onCancel({ preventDefault() {} });
  ui.render();
  assert.equal(ui.focused, deleteButton().props.ref.current);
  assert.deepEqual(ui.writes, []);
  deleteButton().props.onClick();
  ui.render();
  ui.find(node => node.type === 'button' && node.props.children === '确认删除项目').props.onClick();
  await new Promise(setImmediate);
  assert.deepEqual(ui.writes, [['deleteProject', 'one']]);
});
