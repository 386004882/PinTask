'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { join } = require('node:path');
const { runInThisContext } = require('node:vm');
const { buildSync } = require('esbuild');

function bundle(entry) {
  const { text } = buildSync({ entryPoints: [join(__dirname, '..', 'ui', entry)], bundle: true, format: 'cjs',
    platform: 'node', jsx: 'automatic', external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
    write: false }).outputFiles[0];
  return runInThisContext(`(function(module, require, window, document, Element, HTMLElement, Node, URL, FileReader,
    performance, setTimeout, clearTimeout, innerWidth, innerHeight) { ${text}\n})`);
}
const load = bundle('task-editor.tsx');
const loadInbox = bundle('inbox.tsx');
const tick = () => new Promise(setImmediate);

function elements(tree) {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  return tree?.props ? [tree, ...elements(tree.props.children)] : [];
}

const epoch = 'fixture-epoch';
const createdAt = '2026-01-01T00:00:00.000Z';
const emptyContent = { title: '', notes: '', sourceUrl: '' };
const plan = { projectId: null, priority: 'normal', dueAt: null, followUpAt: null,
  dueReminder: false, followUpReminder: false, focusDate: null };
const revisions = { revision: 3, lifecycle_revision: 1, content_revision: 2, attachments_revision: 3,
  classification_revision: 0, priority_revision: 0, due_revision: 0, follow_up_revision: 0, focus_revision: 0 };
const stored = (id, bytes = 1) => ({ id, width: 1, height: 1, bytes });
const preview = id => ({ dataUrl: `data:image/png;base64,${Buffer.from(id).toString('base64')}` });

function snapshot({ id = 'saved-task', status = 'todo', completedAt = null, attachments = [], content = emptyContent } = {}) {
  return { task: { id, createdAt, status, ...content,
    width: attachments[0]?.width ?? null, height: attachments[0]?.height ?? null },
  plan, revisions, completedAt, attachments };
}

function committed(command, head, replayed = false) {
  return { kind: 'committed', version: command.version, revisions: head.revisions, head, replayed };
}

class HTMLElement {
  constructor(tag) { this.tag = tag; }
  closest(selectors) {
    return selectors.split(',').some(selector => selector.trim() === this.tag) ? this : this.parentElement?.closest(selectors) ?? null;
  }
  contains(child) {
    return this === child || !!child?.parentElement && this.contains(child.parentElement);
  }
}

function renderer(t) {
  const components = new Map(), timers = new Map(), refs = new Map(), effects = [], urls = [], revoked = [];
  let now = 0, hooks, cursor, tree, root;
  const jsx = (type, props, key) => ({ type, props, key });
  const depsMatch = (previous, next) => !!next && previous?.length === next.length &&
    next.every((value, index) => Object.is(value, previous[index]));
  const react = {
    useState(initialValue) {
      const slot = hooks[cursor++] ??= { value: typeof initialValue === 'function' ? initialValue() : initialValue };
      return [slot.value, next => { slot.value = typeof next === 'function' ? next(slot.value) : next; }];
    },
    useRef(initialValue) { return hooks[cursor++] ??= { current: initialValue }; },
    useCallback(callback, deps) {
      const slot = hooks[cursor++] ??= {};
      if (!depsMatch(slot.deps, deps)) Object.assign(slot, { callback, deps });
      return slot.callback;
    },
    useEffectEvent(callback) {
      const slot = hooks[cursor++] ??= { call: (...args) => slot.callback(...args) };
      slot.callback = callback;
      return slot.call;
    },
    createContext: value => ({ value }),
    useContext: context => context.value,
    useEffect(effect, deps) {
      const slot = hooks[cursor++] ??= {};
      if (depsMatch(slot.deps, deps)) return;
      effects.push(() => {
        slot.cleanup?.();
        slot.deps = deps;
        slot.cleanup = effect();
      });
    },
  };
  react.useLayoutEffect = react.useEffect;
  class PreviewURL extends URL {
    static createObjectURL(blob) {
      const url = `blob:fixture-${urls.length}`;
      urls.push({ url, blob });
      return url;
    }
    static revokeObjectURL(url) { revoked.push(url); }
  }
  const runtime = { jsx, jsxs: jsx, Fragment: Symbol('Fragment') };
  function loadComponent(loader, window, document) {
    const mod = { exports: {} };
    const imports = { react, 'react/jsx-runtime': runtime,
      'react-dom': { createPortal: content => content }, 'react-dom/client': { createRoot: () => ({ render: node => { root = node; } }) } };
    loader(mod, id => imports[id] ?? require(id), window, document, HTMLElement, HTMLElement, HTMLElement, PreviewURL, { LOADING: 1 },
      { now: () => now }, (callback, delay) => {
        const key = Symbol();
        timers.set(key, { callback, at: now + delay });
        return key;
      }, key => timers.delete(key), 1060, 760);
    return mod.exports;
  }
  const cleanup = slots => { for (const slot of slots) slot.cleanup?.(); };
  function unmount() {
    for (const slots of components.values()) cleanup(slots);
    components.clear();
  }
  t.after(unmount);
  function render(node = root) {
    const seen = new Set();
    const activeRefs = new Set();
    function expand(element, path) {
      if (Array.isArray(element)) return element.map((child, index) => expand(child, `${path}.${child?.key ?? index}`));
      if (!element?.props) return element;
      const { type, props: nodeProps, key } = element;
      // Exercise workbench boundaries here; the hidden Electron harness mounts the real dashboard.
      if (typeof type === 'function' && !['SettingsPanel', 'Dashboard'].includes(type.name)) {
        const instance = `${path}:${type.name}:${key ?? ''}`;
        if (!components.has(instance)) components.set(instance, []);
        seen.add(instance);
        hooks = components.get(instance);
        cursor = 0;
        return expand(type(nodeProps), `${instance}/root`);
      }
      if (nodeProps.ref) {
        const ref = nodeProps.ref;
        if (!refs.has(ref)) refs.set(ref, Object.assign(new HTMLElement(type), {
          validity: { badInput: false }, style: {}, isConnected: true, focus() {}, matches: () => false,
          querySelector: () => null, getClientRects: () => [], addEventListener() {}, removeEventListener() {},
          getBoundingClientRect: () => ({ width: 30, top: 50, bottom: 80, right: 100 }),
        }));
        activeRefs.add(ref);
        ref.current = refs.get(ref);
        ref.current.isConnected = true;
      }
      return { ...element, props: { ...nodeProps, children: expand(nodeProps.children, `${path}/${String(type)}`) } };
    }
    root = node;
    tree = expand(node, 'root');
    for (const [ref, element] of refs) {
      if (!activeRefs.has(ref)) { element.isConnected = false; ref.current = null; }
    }
    for (const [instance, slots] of components) {
      if (!seen.has(instance)) { cleanup(slots); components.delete(instance); }
    }
    effects.splice(0).forEach(effect => effect());
  }
  const find = predicate => elements(tree).find(predicate);
  return {
    jsx, loadComponent, urls, revoked, render, find,
    byId: id => find(node => node.props.id === id),
    button: label => find(node => node.type === 'button' && node.props.children === label),
    advance(ms) {
      now += ms;
      for (const [key, { callback, at }] of timers) {
        if (at <= now) { timers.delete(key); callback(); }
      }
    },
    async settle() { await tick(); render(); await tick(); render(); },
  };
}

function editor(t, { initial = null, active = false, pin, api = {} } = {}) {
  const ui = renderer(t);
  const writes = [], reads = [], saved = [];
  const pinTask = {
    async writeTaskEditor(command) {
      writes.push(structuredClone(command));
      return api.writeTaskEditor(command);
    },
    async readTaskAttachment(taskId, id) {
      reads.push([taskId, id]);
      return api.readTaskAttachment ? api.readTaskAttachment(taskId, id) : preview(id);
    },
    copyTaskAttachment: api.copyTaskAttachment,
    pickTaskImages: api.pickTaskImages,
    pasteTaskImage: api.pasteTaskImage,
  };
  const { TaskEditor } = ui.loadComponent(load, { pinTask }, { querySelector: () => null });
  const controls = { current: null };
  const props = { initial: { epoch, snapshot: initial }, plan, projects: [], today: '2026-01-01',
    active, pin, locked: false, isLocked: () => false, controls, onSaved: (...args) => saved.push(args),
    onDirty() {}, onBusy() {}, onCancel() {}, onDiscard() {} };
  function render() { ui.render(ui.jsx(TaskEditor, props)); }
  render();
  return { ...ui, props, controls, writes, reads, saved, render };
}

function inbox(t, { hierarchy = false, completedParent = false } = {}) {
  const ui = renderer(t);
  const changes = [], reads = [], historyReads = [], writes = [], orders = [], parents = [], quitAcks = [];
  let projects = [{ id: 'alpha', name: '甲项目' }, { id: 'beta', name: '乙项目' }];
  const source = snapshot({ id: 'source', attachments: [stored('image')], content: { ...emptyContent, title: '来源任务' } });
  let head = { ...source, plan: { ...plan, projectId: 'alpha' } };
  const related = new Map();
  if (hierarchy) {
    head.relation = { parentId: 'parent', revision: 0, childCount: 0 };
    for (const [id, title, childCount] of [['parent', '当前父任务', 1], ['other', '另一个任务', 0]]) {
      const done = id === 'parent' && completedParent;
      related.set(id, { ...snapshot({ id, status: done ? 'done' : 'todo', completedAt: done ? createdAt : null,
        content: { ...emptyContent, title } }),
        relation: { parentId: null, revision: 0, childCount } });
    }
  }
  let taskRevision = 0, heldRead, currentEpoch = epoch, declineStatus;
  let settingsRequested, taskRequested, quitRequested, quitCancelled, stateChanged, duplicateCapture, captureSequence = 0, picks = 0;
  const history = completedParent ? [{ id: 'parent', eventId: 'original', completedAt: createdAt }] : [];
  const readEditor = id => ({ epoch: currentEpoch, snapshot: id === source.task.id ? head : related.get(id) ?? null });
  const completion = id => ({ ...item(readEditor(id).snapshot), ...history.find(event => event.id === id) });
  const update = (id, task) => { if (id === source.task.id) head = task; else related.set(id, task); };
  const pinTask = {
    async readSettings() { return { requested: { density: 'compact' } }; },
    async setShortcutRecording(active) { return active; },
    async readProjects() { return projects; },
    async readState() {
      return { status: duplicateCapture ? 'duplicate' : 'ready', captureSequence, duplicateCapture,
        taskRevision, pins: [], pinStatuses: { source: 'visible' },
        desktop: { trayAvailable: true, notificationAvailable: true }, mainVisible: true };
    },
    async readTaskPage(query) {
      reads.push(query);
      const { projectId, filters } = query;
      const items = [head, ...related.values()].filter(task => task.task.status !== 'done' &&
        related.get(task.relation?.parentId)?.task.status !== 'done' &&
        (projectId === null || (task.plan.projectId ?? '') === projectId) && task.task.title.includes(filters?.text ?? '')).map(item);
      return { items, total: items.length, nextCursor: null };
    },
    async readToday() { return { date: '2026-01-01', due: [item()], followUp: [], focus: [item()] }; },
    async readProjectHistory(query, projectId, before, category) {
      historyReads.push({ query, projectId, before, category });
      return { items: [], total: 0, nextCursor: null };
    },
    async restoreBackup() { currentEpoch = 'restored-epoch'; return { kind: 'restored' }; },
    async readTaskEditor(id) {
      if (heldRead?.id !== id) return readEditor(id);
      const { started, completion } = heldRead;
      heldRead = undefined;
      started();
      return completion;
    },
    readTaskChildren: hierarchy ? async id => [head, ...related.values()]
      .filter(task => task.relation.parentId === id).map(item) : undefined,
    setTaskParent: hierarchy ? async command => { parents.push(command); return { kind: 'invalid-command' }; } : undefined,
    async readTaskAttachment(_id, attachment) { return preview(attachment); },
    async setTaskDraftDirty() {},
    async writeTaskEditor(command) {
      writes.push(command);
      const { snapshot: before } = readEditor(command.taskId);
      if (command.epoch !== currentEpoch) return { kind: 'stale-dataset' };
      if (command.expected.lifecycle_revision !== before?.revisions.lifecycle_revision) return { kind: 'stale-lifecycle' };
      const transition = command.operation === 'complete' || command.operation === 'reopen';
      if (transition && declineStatus) return { kind: declineStatus };
      const status = command.operation === 'complete' ? 'done' : command.operation === 'reopen' ? 'todo' : before.task.status;
      const completedAt = transition ? (status === 'done' ? '2026-01-02T00:00:00.000Z' : null) : before.completedAt;
      const after = { ...before, completedAt, task: { ...before.task, ...command.patch.content, status }, revisions: {
        ...before.revisions, revision: before.revisions.revision + 1,
        lifecycle_revision: before.revisions.lifecycle_revision + Number(transition),
        content_revision: before.revisions.content_revision + Number(!!command.patch.content),
      } };
      update(command.taskId, after);
      if (command.operation === 'complete') history.unshift({ id: command.taskId, completedAt, eventId: `event-${writes.length}` });
      taskRevision++;
      stateChanged();
      return committed(command, after);
    },
    async classifyTask(command) {
      changes.push(command);
      const projectId = command.operation === 'move' ? command.target.projectId : command.move.previous.projectId;
      head = { ...head, plan: { ...head.plan, projectId }, revisions: {
        ...head.revisions, revision: head.revisions.revision + 1, classification_revision: head.revisions.classification_revision + 1,
      } };
      return { kind: 'committed', operation: command.operation, mutationId: command.mutationId, head,
        undo: command.operation === 'move' ? command : null };
    },
    async reorderProjects(ids) {
      orders.push(ids);
      projects = ids.map(id => projects.find(project => project.id === id));
      return projects;
    },
    onStateChanged(callback) { stateChanged = callback; return subscribe(); },
    onMainVisibilityChanged: subscribe,
    onTaskRequested(callback) { taskRequested = callback; return subscribe(); },
    onEditorQuitRequested(callback) { quitRequested = callback; return subscribe(); },
    onEditorQuitCancelled(callback) { quitCancelled = callback; return subscribe(); },
    async acknowledgeEditorQuit(token, result) { quitAcks.push([token, result]); },
    onSettingsRequested(callback) { settingsRequested = callback; return subscribe(); },
    async pickTaskImages() { picks++; return [Uint8Array.of(9)]; },
  };
  function subscribe() { return () => {}; }
  function item(task = head) {
    return { ...task.task, plan: task.plan, relation: task.relation,
      projectName: projects.find(project => project.id === task.plan.projectId)?.name };
  }
  const listeners = new Map();
  const window = {
    pinTask, innerWidth: 1060, setInterval() {}, clearInterval() {}, matchMedia: () => ({ matches: false }),
    addEventListener(name, callback, capture = false) {
      const key = `${name}:${capture}`;
      if (!listeners.has(key)) listeners.set(key, new Set());
      listeners.get(key).add(callback);
    },
    removeEventListener(name, callback, capture = false) { listeners.get(`${name}:${capture}`)?.delete(callback); },
  };
  let hit = null, modalOpen = false;
  const document = { body: {}, getElementById: () => ({}), querySelector: selector => selector === 'dialog[open]' && modalOpen ? {} : null,
    elementFromPoint: (x, y) => x < 0 || y < 0 ? null : hit,
    addEventListener() {}, removeEventListener() {} };
  ui.loadComponent(loadInbox, window, document);
  ui.render();
  const sourceNode = Object.assign(new HTMLElement('li'), {
    isConnected: true, capture: null,
    setPointerCapture(id) { this.capture = id; },
    hasPointerCapture(id) { return this.capture === id; },
    releasePointerCapture() { this.capture = null; },
  });
  const surface = tag => Object.assign(new HTMLElement(tag), { parentElement: tag === 'strong'
    ? Object.assign(new HTMLElement('.capture-row'), { parentElement: sourceNode }) : sourceNode });
  const fire = (type, event, capture = false) => listeners.get(`${type}:${capture}`)?.forEach(listener => listener(event));
  const target = (className, props = {}) => ui.find(node => node.props.className === className &&
    Object.entries(props).every(([key, value]) => node.props[key] === value));
  function pointAt(node) {
    const region = node?.props['data-task-drop-key'] ? Object.assign(new HTMLElement('[data-task-drop-key]'), {
      dataset: { taskDropKey: node.props['data-task-drop-key'], taskDropProject: node.props['data-task-drop-project'],
        taskDropParent: node.props['data-task-drop-parent'] },
    }) : null;
    hit = node ? Object.assign(new HTMLElement('child'), { parentElement: region }) : null;
  }
  function press(tag, props) {
    const event = pointerEvent({ target: surface(tag), currentTarget: sourceNode, clientX: 10, clientY: 20, ...props });
    fire('pointerdown', event, true);
    target('task-row', { 'data-capture-id': 'source' }).props.onPointerDown(event);
    ui.render();
    return event;
  }
  function move(node, props) {
    pointAt(node);
    const event = pointerEvent({ clientX: 40, clientY: 20, ...props });
    fire('pointermove', event, true);
    ui.render();
    return event;
  }
  return {
    ...ui, changes, reads, historyReads, writes, orders, parents, target, readEditor, history, quitAcks,
    dashboard: () => ui.find(node => node.type?.name === 'Dashboard'),
    async openCompletion(id) {
      ui.byId('view-dashboard').props.onClick();
      await ui.settle();
      ui.find(node => node.type?.name === 'Dashboard').props.onOpenTask(completion(id));
      await ui.settle();
    },
    settingsRequested: () => settingsRequested(),
    taskRequested(id, open = false, lifecycle = readEditor(id).snapshot.revisions.lifecycle_revision) {
      modalOpen = open;
      taskRequested(id, { taskId: id, epoch: currentEpoch, lifecycle });
    },
    quitRequested: token => quitRequested(token),
    quitCancelled: token => quitCancelled(token),
    get picks() { return picks; },
    refresh() { taskRevision++; stateChanged(); },
    declineChildStatus(reason) { declineStatus = reason; },
    deferRead(id) {
      const started = Promise.withResolvers(), completion = Promise.withResolvers();
      heldRead = { id, started: started.resolve, completion: completion.promise };
      return { started: started.promise, release: () => completion.resolve(readEditor(id)) };
    },
    changeRelationship(id, parentId) {
      const task = readEditor(id).snapshot;
      const next = { ...task, relation: { ...task.relation, parentId, revision: task.relation.revision + 1 } };
      if (id === source.task.id) head = next;
      else related.set(id, next);
      taskRevision++;
      stateChanged();
    },
    removeParent() { related.delete('parent'); },
    captureRecycled(id) {
      duplicateCapture = { id, recycled: true, token: `duplicate-${++captureSequence}` };
      stateChanged();
    },
    press, move, sourceNode,
    start(tag = '.capture-row') { press(tag); return move(); },
    release(node, props) {
      pointAt(node);
      fire('pointerup', pointerEvent({ clientX: 40, clientY: 20, target: sourceNode, buttons: 0, ...props }), true);
      ui.render();
    },
    click(props) {
      const event = pointerEvent({ detail: 1, ...props });
      fire('click', event, true);
      return event;
    },
    nativeStart() {
      const transfer = makeTransfer();
      const event = dragEvent(transfer, { currentTarget: sourceNode });
      target('icon-button flat project-grip').props.onDragStart(event);
      assert.equal(event.defaultPrevented, false);
      ui.render();
      return transfer;
    },
    nativeHover(node, transfer) {
      const event = dragEvent(transfer);
      transfer.protected = true;
      node.props.onDragOver?.(event);
      if (!event.stopped) fire('dragover', event);
      transfer.protected = false;
      ui.render();
      return transfer.dropEffect;
    },
    nativeDrop(node, transfer) {
      const event = dragEvent(transfer);
      fire('drop', event, true);
      if (!event.stopped) node?.props.onDrop?.(event);
      if (!event.stopped) fire('drop', event);
      ui.render();
      assert.equal(event.defaultPrevented, true);
    },
    fire,
  };
}

function pointerEvent(props = {}) {
  return dragEvent(null, { pointerId: 1, isPrimary: true, pointerType: 'mouse', button: 0, buttons: 1, ...props });
}

function makeTransfer(entries = []) {
  const data = new Map(entries);
  return {
    get types() { return [...data.keys()]; },
    getData(type) { return this.protected ? '' : data.get(type) ?? ''; },
    setData(type, value) { data.set(type, value); },
    clearData() { data.clear(); },
    setDragImage() {},
  };
}

function dragEvent(dataTransfer, props = {}) {
  return { dataTransfer, defaultPrevented: false, ...props,
    preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; } };
}

for (const parentAvailable of [true, false]) {
  test(`PT-028 child discard must be reconfirmed after an edit during the ${parentAvailable ? 'valid' : 'missing'} parent lookup`, async t => {
    const ui = inbox(t, { hierarchy: true });
    await ui.settle();
    const parent = ui.target('task-row', { 'data-capture-id': 'parent' });
    elements(parent).find(node => node.props.className === 'capture-row').props.onClick();
    await ui.settle();
    ui.button('新建子任务').props.onClick();
    await ui.settle();
    const edit = value => { ui.byId('task-title').props.onChange({ target: { value } }); ui.render(); };
    edit('Original child draft');
    ui.byId('cancel-new').props.onClick();
    ui.render();
    const pending = ui.deferRead('parent');
    ui.byId('discard-and-switch').props.onClick();
    await pending.started;
    edit('Newer child draft');
    if (!parentAvailable) ui.removeParent();
    pending.release();
    await ui.settle();
    assert.equal(ui.byId('editor-heading').props.children, '新建子任务');
    assert.equal(ui.byId('task-title').props.value, 'Newer child draft');
    assert.ok(ui.byId('draft-warning'));
    assert.deepEqual(ui.writes, []);
    ui.byId('discard-and-switch').props.onClick();
    await ui.settle();
    assert.equal(ui.byId('draft-warning'), undefined);
    if (parentAvailable) assert.equal(ui.byId('task-detail').props['data-task-id'], 'parent');
    else {
      assert.equal(ui.byId('task-detail'), undefined);
      assert.ok(ui.find(node => node.props.children === '父任务已不可用，已返回列表。'));
    }
    assert.deepEqual(ui.writes, []);
  });
}

for (const [id, parentId] of [['source', null], ['other', 'parent']]) {
  test(`PT-028 refreshing the ${id === 'source' ? 'source' : 'target'} clears the parent highlight and rejects the stale drop`, async t => {
    const ui = inbox(t, { hierarchy: true });
    await ui.settle();
    const other = () => ui.target('task-row', { 'data-capture-id': 'other' });
    const ghost = () => elements(ui.target('task-drag-ghost')).find(node => node.type === 'span').props.children;
    ui.start();
    ui.move(other());
    assert.equal(other().props['data-drop-active'], true);
    assert.match(ghost(), /设为.*另一个任务.*的子任务/);
    ui.changeRelationship(id, parentId);
    await ui.settle();
    assert.equal(other().props['data-drop-available'], undefined);
    assert.equal(other().props['data-drop-active'], undefined);
    assert.doesNotMatch(ghost(), /另一个任务/);
    ui.release(other());
    await ui.settle();
    assert.deepEqual(ui.parents, []);
    assert.ok(ui.find(node => node.props.children === '任务或关系已变化，未修改任务关系。请刷新后核对。'));
  });
}

test('AC-25 keeps grouped rows folded across refresh, shows an orphan match, and resets on restore', async t => {
  const ui = inbox(t, { hierarchy: true });
  const row = id => ui.target('task-row', { 'data-capture-id': id });
  const fold = () => elements(row('parent')).find(node => node.props.className === 'row-fold icon-button flat');
  await ui.settle();
  elements(row('source')).find(node => node.props.className === 'capture-row').props.onClick();
  await ui.settle();
  ui.start();
  assert.ok(ui.target('task-drag-ghost'));
  fold().props.onClick();
  await ui.settle();
  assert.equal(ui.target('task-drag-ghost'), undefined);
  assert.equal(ui.sourceNode.capture, null);
  assert.equal(fold().props['aria-expanded'], false);
  assert.equal(ui.byId('task-detail').props['data-task-id'], 'source');
  assert.equal(row('source'), undefined);
  ui.refresh();
  await ui.settle();
  assert.equal(row('source'), undefined);
  ui.target('nav-item flat', { 'data-project-id': 'alpha' }).props.onClick();
  await ui.settle();
  assert.equal(row('parent'), undefined);
  assert.equal(row('source').props['data-subtask'], undefined);
  ui.target('project-chip', { 'aria-pressed': false }).props.onClick();
  await ui.settle();
  assert.equal(fold().props['aria-expanded'], false);
  ui.settingsRequested();
  await ui.settle();
  const settings = () => ui.find(node => node.type.name === 'SettingsPanel').props;
  elements(settings().dataTools).find(node => node.props.id === 'restore-backup').props.onClick();
  await ui.settle();
  settings().onClose();
  await ui.settle();
  assert.equal(ui.readEditor('parent').epoch, 'restored-epoch');
  assert.equal(fold().props['aria-expanded'], true);
  assert.equal(row('source').props['data-subtask'], true);
});

test('AC-25 both row menu triggers display only project destinations with a project label', async t => {
  const ui = inbox(t, { hierarchy: true });
  await ui.settle();
  const row = ui.target('task-row', { 'data-capture-id': 'source' });
  const move = elements(row).find(node => node.props.className === 'row-move icon-button flat');
  assert.equal(move.props['aria-label'], '移动到项目：来源任务');
  move.props.onClick();
  await ui.settle();
  const assertProjectOptions = () => {
    const menu = ui.byId('task-move-menu');
    assert.equal(menu.props['aria-label'], '移动到项目：来源任务');
    assert.deepEqual(elements(menu).filter(node => node.type === 'button')
      .map(node => node.props.children[1].props.children), ['甲项目', '乙项目', '未归类']);
  };
  assertProjectOptions();
  ui.byId('task-move-menu').props.onKeyDown(dragEvent(null, { key: 'Escape' }));
  ui.render();
  const rightClick = dragEvent(null);
  row.props.onContextMenu(rightClick);
  assert.equal(rightClick.defaultPrevented, true);
  await ui.settle();
  assertProjectOptions();
  assert.deepEqual(ui.parents, []);
});

test('AC-28 leading controlled checkbox drains the parent draft and changes only the child', async t => {
  const ui = inbox(t, { hierarchy: true, completedParent: true });
  const action = () => ui.target('relation-status', { 'aria-label': '子任务完成状态：来源任务' });
  await ui.settle();
  await ui.openCompletion('parent');
  const parentSelection = () => ui.byId('task-detail').props['data-task-id'];
  assert.equal(parentSelection(), 'parent');
  assert.equal(ui.target('task-row', { 'data-capture-id': 'source' }), undefined);
  const title = 'Parent draft retained';
  ui.byId('task-title').props.onChange({ target: { value: title } });
  ui.render();
  assert.equal(action().type, 'input');
  assert.equal(action().props.type, 'checkbox');
  assert.equal(action().props.checked, false);
  assert.equal(elements(ui.target('relation-child'))[1], action(), 'Checkbox leads the child row');
  action().props.onChange();
  ui.render();
  assert.equal(action().props.disabled, true);
  assert.equal(action().props.checked, false, 'Pending write does not optimistically check the box');
  await ui.settle();
  assert.deepEqual(ui.writes.map(({ taskId, operation }) => [taskId, operation]), [['parent', 'patch'], ['source', 'complete']]);
  const { epoch: childEpoch, taskId, operation, patch, expected } = ui.writes[1];
  assert.deepEqual({ childEpoch, taskId, operation, patch, expected }, { childEpoch: epoch, taskId: 'source',
    operation: 'complete', patch: {}, expected: { lifecycle_revision: 1 } });
  assert.equal(parentSelection(), 'parent');
  assert.equal(ui.byId('task-title').props.value, title);
  assert.equal(ui.readEditor('parent').snapshot.task.title, title);
  assert.equal(ui.readEditor('parent').snapshot.task.status, 'done');
  assert.equal(ui.target('task-row', { 'data-capture-id': 'source' }), undefined, 'Child completions stay out of the tasks scope');
  assert.equal(action().props.checked, true);
  action().props.onChange();
  await ui.settle();
  assert.equal(ui.writes[2].operation, 'reopen');
  assert.deepEqual(ui.writes[2].expected, { lifecycle_revision: 2 });
  assert.equal(ui.readEditor('source').snapshot.task.status, 'todo');
  assert.equal(action().props.checked, false);
  assert.equal(parentSelection(), 'parent');
  assert.deepEqual(ui.history, [{ id: 'source', completedAt: '2026-01-02T00:00:00.000Z', eventId: 'event-2' },
    { id: 'parent', eventId: 'original', completedAt: createdAt }]);
});

test('AC-25 preserves a staged parent attachment and reports stale child lifecycle or relationship', async t => {
  const ui = inbox(t, { hierarchy: true, completedParent: true });
  const action = () => ui.target('relation-status');
  await ui.settle();
  await ui.openCompletion('parent');
  ui.declineChildStatus('stale-lifecycle');
  action().props.onChange();
  await ui.settle();
  assert.ok(ui.find(node => node.props.children === '子任务状态或数据集已变化，未执行完成子任务。请核对已保存状态。'));
  assert.equal(ui.readEditor('source').snapshot.task.status, 'todo');
  const pending = ui.deferRead('source');
  action().props.onChange();
  await pending.started;
  ui.changeRelationship('source', null);
  pending.release();
  await ui.settle();
  assert.equal(ui.writes.length, 1, 'A child moved during lookup receives no write');
  assert.ok(ui.find(node => node.props.children === '任务状态、关系或数据集已变化，未执行完成子任务。请核对已保存状态。'));
  assert.equal(action(), undefined);
  ui.changeRelationship('source', 'parent');
  await ui.settle();
  ui.button('添加图片…').props.onClick();
  await ui.settle();
  action().props.onChange();
  await ui.settle();
  assert.equal(ui.writes.length, 1, 'Staged attachment needs explicit save');
  assert.equal(ui.byId('task-detail').props['data-task-id'], 'parent');
  assert.equal(ui.byId('save-task').props.disabled, false);
  assert.ok(ui.find(node => node.props.children === '当前草稿尚未保存，未执行完成子任务。请先保存草稿；不会丢弃输入。'));
});

test('AC-30 uses the draft fence, preserves workbench selection and filters, and does not read legacy history', async t => {
  const ui = inbox(t);
  await ui.settle();
  ui.target('nav-item flat', { 'data-project-id': 'alpha' }).props.onClick();
  await ui.settle();
  ui.byId('toggle-task-search').props.onClick();
  ui.render();
  ui.byId('task-search').props.onChange({ target: { value: '来源' } });
  ui.render();
  ui.target('queue-filters').props.onSubmit({ preventDefault() {} });
  await ui.settle();
  ui.button('添加图片…').props.onClick();
  await ui.settle();
  const opener = ui.byId('view-dashboard');
  assert.equal(opener.props.title, '任务仪表盘');
  assert.equal(opener.props['aria-label'], '任务仪表盘');
  assert.equal(ui.byId('view-history'), undefined);
  opener.props.onClick();
  await ui.settle();
  assert.equal(ui.dashboard(), undefined);
  assert.ok(ui.byId('draft-warning'));
  ui.byId('keep-editing').props.onClick();
  await ui.settle();
  assert.ok(ui.byId('save-task'));
  ui.byId('view-dashboard').props.onClick();
  await ui.settle();
  ui.byId('discard-and-switch').props.onClick();
  await ui.settle();
  assert.ok(ui.dashboard());
  assert.equal(ui.byId('task-detail'), undefined);
  assert.equal(ui.target('workspace').props.hidden, true);
  const listReads = ui.reads.length;
  ui.refresh();
  await ui.settle();
  assert.equal(ui.reads.length, listReads, 'Work queue stays idle on the dashboard');
  assert.deepEqual(ui.historyReads, []);
  ui.dashboard().props.onBack();
  await ui.settle();
  assert.equal(ui.byId('task-detail').props['data-task-id'], 'source');
  assert.equal(ui.byId('task-search').props.value, '来源');
  assert.equal(ui.reads.at(-1).projectId, 'alpha');
  assert.equal(ui.reads.at(-1).filters.text, '来源');
  assert.equal(ui.byId('save-task'), undefined);
  assert.deepEqual(ui.writes, []);
});

test('AC-30 dashboard editor guards its return and stays connected to quit and external task requests', async t => {
  const ui = inbox(t, { hierarchy: true, completedParent: true });
  await ui.settle();
  await ui.openCompletion('parent');
  assert.equal(ui.byId('task-detail').props['data-task-id'], 'parent');
  assert.equal(ui.target('workspace').props['data-dashboard-editor'], true);
  ui.button('添加图片…').props.onClick();
  await ui.settle();
  ui.quitRequested('editor');
  await ui.settle();
  assert.deepEqual(ui.quitAcks, [['editor', 'blocked']]);
  ui.quitCancelled('editor');
  await ui.settle();
  ui.byId('back-to-dashboard').props.onClick();
  await ui.settle();
  assert.ok(ui.byId('draft-warning'));
  assert.ok(ui.byId('save-task'));
  ui.byId('discard-and-switch').props.onClick();
  await ui.settle();
  ui.quitRequested('dashboard');
  await ui.settle();
  assert.deepEqual(ui.quitAcks.at(-1), ['dashboard', 'drained']);
  ui.quitCancelled('dashboard');
  await ui.settle();
  ui.taskRequested('other', true, 0);
  await ui.settle();
  assert.ok(ui.dashboard(), 'A stale external request leaves the dashboard open');
  ui.taskRequested('other', true);
  await ui.settle();
  assert.equal(ui.dashboard(), undefined);
  assert.equal(ui.byId('task-detail').props['data-task-id'], 'other');
  assert.deepEqual(ui.writes, []);
});

test('PT-027 ordinary row surface moves from a filtered project to a chip, with independent hover, reload and undo', async t => {
  const ui = inbox(t);
  await ui.settle();
  const chip = label => ui.target('project-chip', { title: label });
  const nav = id => ui.target('nav-item flat', { 'data-project-id': id });
  nav('alpha').props.onClick();
  await ui.settle();
  assert.equal(ui.reads.at(-1).projectId, 'alpha');
  assert.equal(ui.target('task-grip'), undefined);
  ui.target('workspace-toggle icon-button').props.onClick();
  ui.render();
  assert.equal(ui.target('workspace').props['data-nav'], false);

  assert.equal(ui.press('strong').defaultPrevented, false);
  assert.equal(ui.move(chip('乙项目'), { clientX: 13 }).defaultPrevented, false);
  assert.equal(chip('乙项目').props['data-drop-available'], undefined);
  assert.equal(ui.move().defaultPrevented, true);
  assert.equal(ui.sourceNode.capture, 1);
  assert.equal(chip('乙项目').props['data-drop-available'], true);
  ui.move(chip('乙项目'));
  assert.equal(chip('乙项目').props['data-drop-active'], true);
  assert.equal(ui.target('nav-project-row', { 'data-task-drop-project': 'beta' }).props['data-drop-active'], undefined);
  ui.release(chip('乙项目'));
  assert.equal(ui.sourceNode.capture, null);
  assert.equal(ui.click().stopped, true);
  await ui.settle();
  assert.equal(ui.changes.length, 1);
  assert.deepEqual(ui.changes[0].previous, { kind: 'project', projectId: 'alpha' });
  assert.deepEqual(ui.changes[0].target, { kind: 'project', projectId: 'beta' });
  assert.equal(ui.reads.at(-1).projectId, 'alpha');
  assert.equal(ui.target('task-grip'), undefined);
  assert.equal(chip('乙项目').props['data-drop-available'], undefined);
  ui.find(node => node.props['aria-label'] === '撤销任务移动').props.onClick({ currentTarget: new HTMLElement('button') });
  // Normally the DOM button restores focus after the transaction.
  await ui.settle();
  assert.equal(ui.changes[1].operation, 'undo');
  assert.equal(ui.changes[1].move.mutationId, ui.changes[0].mutationId);
  assert.equal(ui.target('task-row').props['data-task-draggable'], true);
});

test('PT-027 sidebar Unassigned respects the editor drain, draft survives failure, and picker still adds files', async t => {
  const ui = inbox(t);
  await ui.settle();
  const unassigned = () => ui.target('nav-project-row', { 'data-task-drop-project': '' });
  ui.byId('task-source-url').props.onChange({ target: { value: 'https://' } });
  ui.render();
  ui.start();
  ui.move(unassigned());
  assert.equal(unassigned().props['data-drop-active'], true);
  ui.release(unassigned());
  await ui.settle();
  assert.equal(ui.changes.length, 0);
  assert.equal(ui.byId('task-source-url').props.value, 'https://');
  assert.equal(unassigned().props['data-drop-available'], undefined);

  ui.byId('task-source-url').props.onChange({ target: { value: '' } });
  ui.byId('task-notes').props.onChange({ target: { value: 'retain these notes' } });
  ui.render();
  ui.start();
  ui.release(unassigned());
  await ui.settle();
  assert.equal(ui.writes[0].patch.content.notes, 'retain these notes');
  assert.equal(ui.changes.length, 1);
  assert.deepEqual(ui.changes[0].target, { kind: 'project', projectId: null });
  assert.equal(ui.byId('task-notes').props.value, 'retain these notes');
  ui.button('添加图片…').props.onClick();
  await ui.settle();
  assert.equal(ui.picks, 1);
  assert.ok(ui.button('截图 2'));
});

test('PT-027 ignores file and forged drops, clears canceled drags, and keeps project reorder separate', async t => {
  const ui = inbox(t);
  await ui.settle();
  const chip = () => ui.target('project-chip', { title: '乙项目' });
  const allChip = () => ui.button('全部待办');
  for (const node of [allChip(), ui.byId('view-all'), ui.byId('view-today')]) {
    assert.equal(node.props['data-task-drop-key'], undefined);
  }
  const files = makeTransfer([['Files', '']]);
  assert.equal(ui.nativeHover(chip(), files), 'none');
  ui.nativeDrop(chip(), files);
  ui.nativeDrop(chip(), makeTransfer([['application/x-pintask-task', 'not-the-session-token']]));
  assert.equal(ui.picks, 0);
  assert.equal(chip().props['data-drop-available'], undefined);
  for (const node of [allChip(), ui.byId('view-today'), null]) {
    ui.start();
    ui.move(chip());
    ui.release(node, node ? {} : { clientX: -1 });
    assert.equal(chip().props['data-drop-active'], undefined);
    assert.equal(ui.click().stopped, true);
  }
  for (const [type, event, capture] of [
    ['keydown', pointerEvent({ key: 'Escape' }), true], ['blur', undefined, false],
    ['pointercancel', pointerEvent({ type: 'pointercancel' }), true],
    ['lostpointercapture', pointerEvent({ type: 'lostpointercapture', target: ui.sourceNode }), true],
  ]) {
    ui.start();
    ui.move(chip());
    assert.equal(chip().props['data-drop-active'], true);
    ui.fire(type, event, capture);
    ui.render();
    assert.equal(chip().props['data-drop-active'], undefined);
    ui.release(chip());
    assert.equal(ui.click({ detail: 0 }).stopped, undefined);
    assert.equal(ui.click().stopped, true);
  }
  assert.equal(ui.changes.length, 0);

  const reorder = ui.nativeStart();
  assert.equal(ui.nativeHover(chip(), reorder), 'none');
  const betaRow = ui.find(node => node.props.className === 'nav-project-row' &&
    elements(node).some(child => child.props['data-project-id'] === 'beta'));
  assert.equal(ui.nativeHover(betaRow, reorder), 'move');
  ui.nativeDrop(betaRow, reorder);
  await ui.settle();
  assert.deepEqual(ui.orders, [['beta', 'alpha']]);
  assert.equal(ui.changes.length, 0);
});

test('PT-027 a sub-threshold row gesture stays a click and controls never become drag sources', async t => {
  const ui = inbox(t);
  await ui.settle();
  ui.press('strong');
  ui.move(null, { clientX: 12, clientY: 21 });
  ui.release();
  assert.equal(ui.click().defaultPrevented, false);
  assert.equal(ui.sourceNode.capture, null);
  for (const [surface, props] of [['.row-actions', {}], ['strong', { button: 2 }], ['strong', { isPrimary: false }]]) {
    ui.press(surface, props);
    ui.move();
    assert.equal(ui.sourceNode.capture, null);
    assert.equal(ui.target('task-drag-ghost'), undefined);
  }
  ui.press('strong', { pointerType: 'touch' });
  assert.equal(ui.move(null, { clientX: 12, clientY: 40 }).defaultPrevented, false);
  ui.move();
  assert.equal(ui.target('task-drag-ghost'), undefined, 'A vertical start never becomes a drag later');
  ui.press('strong', { pointerType: 'touch' });
  assert.equal(ui.move().defaultPrevented, true);
  assert.ok(ui.target('task-drag-ghost'), 'A horizontal start takes the drag');
});

test('PT-027 keeps the focusable row move menu working without dragging', async t => {
  const ui = inbox(t);
  await ui.settle();
  const move = ui.target('row-move icon-button flat');
  assert.equal(move.type, 'button');
  assert.equal(move.props.disabled, false);
  move.props.onClick();
  await ui.settle();
  assert.ok(ui.byId('task-move-menu'));
  const option = ui.find(node => node.props.className === 'move-option flat' &&
    elements(node).some(child => child.props.children === '乙项目'));
  option.props.onClick();
  await ui.settle();
  assert.equal(ui.changes.length, 1);
  assert.deepEqual(ui.changes[0].target, { kind: 'project', projectId: 'beta' });
});

test('AC-34 Today stays global and can switch views or drop on Unassigned with the sidebar collapsed', async t => {
  const ui = inbox(t);
  await ui.settle();
  ui.byId('filter-today').props.onClick();
  await ui.settle();
  ui.target('workspace-toggle icon-button').props.onClick();
  ui.render();
  assert.ok(ui.target('project-chips'));
  assert.equal(ui.byId('filter-today').props['aria-pressed'], true);
  assert.equal(ui.byId('filter-all').props['aria-pressed'], false);
  const reads = ui.reads.length;
  ui.start();
  ui.move(ui.byId('filter-today'));
  assert.equal(ui.byId('filter-today').props['data-task-drop-key'], undefined);
  ui.release(ui.byId('filter-today'));
  await ui.settle();
  assert.equal(ui.changes.length, 0);
  ui.start();
  const unassigned = ui.target('project-chip', { title: '未归类' });
  assert.ok(unassigned);
  ui.release(unassigned);
  await ui.settle();
  assert.equal(ui.byId('inbox-heading').props.children, '今日关注');
  assert.ok(ui.target('project-chips'));
  assert.equal(ui.changes.length, 1);
  assert.deepEqual(ui.changes[0].target, { kind: 'project', projectId: null });
  assert.equal(ui.reads.length, reads, 'Today never reads the filtered queue');
  ui.byId('filter-all').props.onClick();
  await ui.settle();
  assert.equal(ui.byId('filter-all').props['aria-pressed'], true);
  assert.equal(ui.reads.at(-1).projectId, null);
  ui.byId('filter-today').props.onClick();
  await ui.settle();
  ui.target('project-chip', { title: '乙项目' }).props.onClick();
  await ui.settle();
  assert.equal(ui.reads.at(-1).projectId, 'beta');
  assert.equal(ui.byId('filter-today').props['aria-pressed'], false);
});

test('AC-34 task search disclosure keeps applied search and filters across Today', async t => {
  const ui = inbox(t);
  await ui.settle();
  const search = () => ui.byId('toggle-task-search');
  const searchField = () => ui.byId('task-search-field');
  const form = () => ui.target('queue-filters');
  assert.equal(search().props['aria-expanded'], false);
  assert.equal(searchField().props.hidden, true);
  search().props.onClick();
  ui.render();
  assert.equal(searchField().props.hidden, false);
  ui.byId('task-search').props.onChange({ target: { value: '来源' } });
  ui.find(node => node.type === 'input' && node.props.type === 'checkbox').props.onChange({ target: { checked: true } });
  ui.render();
  form().props.onSubmit({ preventDefault() {} });
  await ui.settle();
  const committed = { text: '来源', highOnly: true, waitingOnly: false };
  assert.deepEqual(ui.reads.at(-1).filters, committed);
  const count = ui.reads.length;
  ui.byId('task-search').props.onChange({ target: { value: '待应用' } });
  ui.render();
  search().props.onClick();
  ui.render();
  assert.equal(ui.reads.length, count, 'Closing the disclosure does not apply pending text');
  assert.equal(searchField().props.hidden, true);
  assert.equal(search().props['data-search-active'], true);
  assert.match(search().props['aria-label'], /来源/);
  ui.byId('filter-today').props.onClick();
  await ui.settle();
  assert.equal(search(), undefined);
  ui.byId('filter-all').props.onClick();
  await ui.settle();
  assert.deepEqual(ui.reads.at(-1).filters, committed);
  search().props.onClick();
  ui.render();
  assert.equal(ui.byId('task-search').props.value, '待应用');
});

test('PT-027 passes the settings tools in three slots without changing action IDs', async t => {
  const ui = inbox(t);
  await ui.settle();
  ui.settingsRequested();
  await ui.settle();
  const settings = () => ui.find(node => node.type.name === 'SettingsPanel').props;
  const props = settings();
  assert.equal(props.tools, undefined);
  assert.equal(props.dataRequest, null);
  const ids = slot => elements(slot).flatMap(node => node.props.id ? [node.props.id] : []);
  assert.deepEqual(ids(props.globalTools), ['help-heading', 'desktop-heading', 'desktop-status',
    'hide-window', 'quit-app', 'diagnostics-heading']);
  assert.deepEqual(ids(props.pinTools), ['pin-tools-heading', 'pins-count', 'show-pins', 'hide-pins', 'recover-pins']);
  assert.deepEqual(ids(props.dataTools), ['backup-heading', 'export-backup', 'restore-backup']);
  assert.ok(elements(props.dataTools).some(node => node.type.name === 'DataPanel'));
  ui.captureRecycled('recycled-fixture');
  await ui.settle();
  ui.button('在回收站查看').props.onClick();
  await ui.settle();
  assert.equal(settings().dataRequest, 1);
  assert.equal(elements(settings().dataTools).find(node => node.type.name === 'DataPanel').props.locate, 'recycled-fixture');
});

test('PT-023 image-only creation needs explicit submit and replays the exact command after a lost receipt', async t => {
  const images = [Uint8Array.of(1), Uint8Array.of(2, 3)];
  let attempts = 0;
  const ui = editor(t, { active: true, api: {
    pickTaskImages: async () => images,
    async writeTaskEditor(command) {
      if (++attempts === 1) throw new Error('Lost acknowledgement');
      const attachments = command.patch.attachments.map(({ id, png }) => stored(id, png.byteLength));
      return committed(command, snapshot({ id: command.taskId, attachments }), true);
    },
  } });
  assert.equal(ui.byId('save-task').props.disabled, true);
  ui.button('添加图片…').props.onClick();
  await ui.settle();
  assert.equal(ui.byId('task-title').props.value, '');
  assert.equal(ui.byId('task-notes').props.value, '');
  assert.equal(ui.byId('save-task').props.disabled, false);
  assert.equal(ui.button('截图 1 · 默认').props['aria-pressed'], true);
  assert.equal(ui.byId('image').props.src, ui.urls[0].url);
  assert.deepEqual(ui.reads, []);

  ui.button('截图 2').props.onClick();
  await ui.settle();
  assert.notEqual(ui.urls[0].url, ui.urls[1].url);
  assert.equal(ui.byId('image').props.src, ui.urls[1].url);
  assert.deepEqual(ui.revoked, [ui.urls[0].url]);
  assert.deepEqual(new Uint8Array(await ui.urls[1].blob.arrayBuffer()), images[1]);
  ui.advance(2100);
  await ui.settle();
  assert.equal(await ui.controls.current.flush(), false);
  assert.deepEqual(ui.writes, []);

  let prevented = false;
  ui.find(node => node.type === 'form').props.onSubmit({ preventDefault() { prevented = true; } });
  await ui.settle();
  assert.equal(prevented, true);
  assert.equal(ui.byId('task-detail').props['data-new-task'], 'true');
  assert.equal(ui.saved.length, 0);
  const [first] = ui.writes;
  const ids = first.patch.attachments.map(item => item.id);
  assert.ok(Number.isSafeInteger(first.version) && first.version > 0);
  for (const id of [first.taskId, first.mutationId, ...ids]) assert.match(id, /^[a-f0-9-]{36}$/i);
  assert.equal(new Set([first.taskId, first.mutationId, ...ids]).size, 4);
  assert.deepEqual(ui.writes, [{ epoch, taskId: first.taskId, mutationId: first.mutationId, version: first.version,
    operation: 'create', expected: {}, patch: { content: emptyContent,
      attachments: images.map((png, index) => ({ id: ids[index], png })) } }]);
  assert.equal(await ui.controls.current.flush(), false);
  assert.equal(ui.writes.length, 1);

  assert.equal(await ui.controls.current.save(), true);
  await ui.settle();
  assert.deepEqual(ui.writes, [first, first]);
  assert.equal(ui.saved.length, 1);
  assert.equal(ui.byId('task-detail').props['data-task-id'], first.taskId);
  assert.equal(ui.byId('save-task'), undefined);
  assert.deepEqual(ui.reads, [[first.taskId, ids[1]]]);
  assert.equal(ui.byId('image').props.src, preview(ids[1]).dataUrl);
  assert.deepEqual(ui.revoked, ui.urls.map(entry => entry.url));
});

test('PT-023 keeps text and mixed paste native in text fields, but image edits require manual save', async t => {
  const attachment = stored('original');
  const png = Uint8Array.of(4, 5);
  const notes = '备注 from the clipboard';
  const content = { ...emptyContent, notes };
  let pastes = 0;
  const ui = editor(t, { initial: snapshot({ attachments: [attachment] }), api: {
    pasteTaskImage: async () => { pastes++; return png; },
    async writeTaskEditor(command) {
      const attachments = command.patch.attachments?.map(item => item.png ? stored(item.id, item.png.byteLength) : attachment);
      return committed(command, snapshot({ content, attachments: attachments ?? [attachment] }));
    },
  } });
  const textItem = { kind: 'string', type: 'text/plain' };
  const imageItem = { kind: 'file', type: 'image/png' };
  function paste(items) {
    let prevented = false;
    ui.byId('task-detail').props.onPaste({ target: new HTMLElement('textarea'), clipboardData: { items },
      preventDefault() { prevented = true; } });
    return prevented;
  }
  assert.equal(paste([textItem]), false);
  assert.equal(paste([textItem, imageItem]), false);
  assert.equal(pastes, 0);
  // Native text insertion is represented by its subsequent change event.
  ui.byId('task-notes').props.onChange({ target: { value: notes } });
  ui.advance(500);
  await ui.settle();
  assert.deepEqual(ui.writes.map(command => command.patch), [{ content }]);

  assert.equal(paste([imageItem]), true);
  await ui.settle();
  assert.equal(pastes, 1);
  assert.equal(ui.byId('task-notes').props.value, notes);
  ui.button('截图 2').props.onClick();
  ui.render();
  ui.button('左移').props.onClick();
  ui.render();
  assert.equal(ui.button('截图 1 · 默认').props['aria-pressed'], true);
  assert.equal(ui.byId('complete-task').props.disabled, true);
  assert.equal(ui.byId('save-task').props.children, '保存附件和修改');
  ui.advance(2100);
  await ui.settle();
  assert.equal(await ui.controls.current.flush(), false);
  assert.equal(ui.writes.length, 1);

  assert.equal(await ui.controls.current.save(), true);
  await ui.settle();
  const patch = ui.writes[1];
  assert.equal(patch.operation, 'patch');
  assert.deepEqual(patch.expected, { lifecycle_revision: revisions.lifecycle_revision, attachments_revision: revisions.attachments_revision });
  assert.notEqual(patch.patch.attachments[0].id, attachment.id);
  assert.deepEqual(patch.patch, { attachments: [{ id: patch.patch.attachments[0].id, png }, { id: attachment.id }] });
});

test('PT-023 displays the latest local completion time only while the task is done', async t => {
  const earlier = '2026-01-10T03:44:00.000Z';
  const latest = '2026-01-11T16:32:00.000Z';
  const ui = editor(t, { initial: snapshot({ status: 'done', completedAt: earlier }), api: {
    async writeTaskEditor(command) {
      // A reopen does not erase the most recent completion event.
      const reopened = command.operation === 'reopen';
      return committed(command, snapshot({ status: reopened ? 'todo' : 'done', completedAt: reopened ? earlier : latest }));
    },
  } });
  const time = () => ui.find(node => node.type === 'time');
  const expectTime = at => {
    assert.equal(time().props.dateTime, at);
    assert.equal(time().props.children, new Date(at).toLocaleString());
  };
  expectTime(earlier);
  ui.byId('reopen-task').props.onClick();
  await ui.settle();
  assert.equal(time(), undefined);
  ui.byId('complete-task').props.onClick();
  await ui.settle();
  expectTime(latest);
  assert.deepEqual(ui.writes.map(command => command.operation), ['reopen', 'complete']);
});

test('PT-023 reads only the active attachment on demand and uses the default pin callbacks', async t => {
  const calls = [];
  const pin = { lifetime: { label: '已关闭', action: '打开贴图', toggle: (...args) => calls.push(['toggle', ...args]) },
    openOrShow: () => calls.push(['open-or-show']) };
  let resolveFirst;
  const first = new Promise(resolve => { resolveFirst = resolve; });
  const ui = editor(t, { initial: snapshot({ attachments: [stored('first'), stored('second')] }), pin, api: {
    readTaskAttachment: async (_taskId, id) => id === 'first' ? first : preview(id),
  } });
  assert.deepEqual(ui.reads, []);
  assert.equal(ui.byId('image'), undefined);
  ui.props.active = true;
  ui.render();
  assert.deepEqual(ui.reads, [['saved-task', 'first']]);
  ui.button('截图 2').props.onClick();
  await ui.settle();
  resolveFirst(preview('first'));
  await ui.settle();
  assert.deepEqual(ui.reads, [['saved-task', 'first'], ['saved-task', 'second']]);
  assert.equal(ui.byId('image').props.src, preview('second').dataUrl);
  assert.match(ui.byId('open-selected-pin').props.title, /已保存的第一张/);
  // Neither the selected preview nor an uncommitted reorder is a pin target.
  ui.byId('open-selected-pin').props.onClick();
  ui.button('左移').props.onClick();
  await ui.settle();
  assert.equal(ui.button('截图 1 · 默认').props['aria-pressed'], true);
  assert.equal(ui.byId('image').props.src, preview('second').dataUrl);
  ui.byId('image').props.onDoubleClick();
  assert.deepEqual(calls, [['toggle'], ['open-or-show']]);
  assert.equal(ui.writes.length, 0);
});

test('AC-26 task detail menu copies only the selected persisted attachment without saving the draft', async t => {
  const calls = [];
  let finishCopy, pinsOpened = 0;
  const pin = { lifetime: { label: '已关闭', action: '打开贴图', toggle() {} },
    openOrShow: () => { pinsOpened++; } };
  const ui = editor(t, { initial: snapshot({ attachments: [stored('first'), stored('second')] }), active: true, pin, api: {
    copyTaskAttachment(...args) {
      calls.push(args);
      return new Promise(resolve => { finishCopy = resolve; });
    },
    async pasteTaskImage() { return Uint8Array.of(1, 2, 3); },
  } });
  const trigger = () => ui.button('图片菜单');
  const action = () => ui.button('复制图片');
  const menu = () => ui.byId('selected-image-menu');
  function rightClick() {
    let prevented = false, stopped = false;
    ui.byId('image').props.onContextMenu({ clientX: 120, clientY: 100,
      preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
    assert.ok(prevented && stopped);
    ui.render();
  }
  await ui.settle();
  assert.equal(action(), undefined);
  assert.equal(trigger().props['aria-haspopup'], 'menu');
  rightClick();
  assert.equal(trigger().props['aria-expanded'], true);
  assert.equal(menu().props.role, 'menu');
  ui.button('截图 2').props.onClick();
  await ui.settle();
  assert.equal(menu(), undefined);
  ui.button('左移').props.onClick();
  await ui.settle();
  rightClick();
  assert.equal(action().props.role, 'menuitem');
  action().props.onClick();
  ui.render();
  assert.equal(trigger().props['aria-expanded'], false);
  assert.equal(pinsOpened, 0);
  assert.deepEqual(calls, [['saved-task', 'second']]);

  let prevented = false;
  trigger().props.onKeyDown({ key: 'ArrowDown', preventDefault() { prevented = true; } });
  ui.render();
  assert.ok(prevented);
  assert.equal(action().props['aria-disabled'], true);
  action().props.onClick();
  assert.deepEqual(calls, [['saved-task', 'second']]);
  const escape = ui.find(node => node.type === 'div' && node.props.onBlur && node.props.onKeyDown);
  let stopped = false;
  escape.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() { stopped = true; } });
  ui.render();
  assert.ok(stopped);
  assert.equal(menu(), undefined);
  finishCopy(true);
  await ui.settle();
  assert.ok(ui.find(node => node.props.children === '已复制图片。'));
  ui.byId('image').props.onDoubleClick();
  assert.equal(pinsOpened, 1);

  trigger().props.onClick();
  ui.render();
  assert.ok(action());
  ui.props.locked = true;
  ui.render();
  assert.equal(trigger().props.disabled, true);
  assert.equal(action(), undefined);
  rightClick();
  assert.equal(action(), undefined);
  ui.props.locked = false;
  ui.render();
  assert.equal(action(), undefined);

  ui.button('粘贴图片').props.onClick();
  await ui.settle();
  ui.button('截图 3').props.onClick();
  await ui.settle();
  assert.equal(action(), undefined);
  assert.equal(trigger(), undefined);
  assert.equal(ui.byId('image').props.onContextMenu, undefined);
  assert.deepEqual(calls, [['saved-task', 'second']]);
  assert.equal(ui.writes.length, 0);
});

test('PT-026 task detail shows separate pin lifetime and visibility with independent buttons', async t => {
  const calls = [];
  const pin = { lifetime: { label: '已关闭', action: '打开贴图', toggle: () => calls.push('lifetime') },
    openOrShow: () => calls.push('open-or-show') };
  const ui = editor(t, { initial: snapshot({ status: 'waiting', attachments: [stored('first')] }), active: true, pin });
  const lifetime = () => ui.byId('open-selected-pin');
  const visibility = () => ui.byId('toggle-selected-pin-visibility');
  const labels = () => elements(ui.find(node => node.props.className === 'pin-status').props.children)
    .map(node => node.props.children.join(''));
  await ui.settle();
  assert.deepEqual(labels(), ['贴图：已关闭']);
  assert.equal(lifetime().props.children, '打开贴图');
  assert.equal(visibility(), undefined);
  assert.match(ui.byId('image').props.title, /双击打开或显示默认贴图/);

  const opened = { ...pin, lifetime: { ...pin.lifetime, label: '已打开', action: '关闭贴图' } };
  const toggleVisibility = () => calls.push('visibility');
  ui.props.pin = { ...opened, visibility: { label: '已隐藏', action: '显示贴图', toggle: toggleVisibility } };
  ui.render();
  assert.deepEqual(labels(), ['贴图：已打开', '可见性：已隐藏']);
  assert.equal(lifetime().props.children, '关闭贴图');
  assert.equal(visibility().props.children, '显示贴图');
  assert.equal(visibility().props.type, 'button');
  assert.match(visibility().props.title, /不关闭贴图/);
  lifetime().props.onClick();
  visibility().props.onClick();
  ui.byId('image').props.onDoubleClick();
  assert.deepEqual(calls, ['lifetime', 'visibility', 'open-or-show']);

  ui.props.pin = { ...opened, visibility: { label: '已显示', action: '隐藏贴图', toggle: toggleVisibility } };
  ui.render();
  assert.deepEqual(labels(), ['贴图：已打开', '可见性：已显示']);
  assert.equal(lifetime().props.children, '关闭贴图');
  assert.equal(visibility().props.children, '隐藏贴图');
  ui.props.locked = true;
  ui.render();
  assert.equal(lifetime().props.disabled, true);
  assert.equal(visibility().props.disabled, true);
  assert.equal(ui.byId('image').props.onDoubleClick, undefined);
  assert.equal(ui.writes.length, 0);
});
