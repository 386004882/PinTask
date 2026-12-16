'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const dir = process.argv.find(arg => arg.startsWith('--fixture='))?.slice(10);
if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const scratch = join(__dirname, `.pt028-workbench-${process.pid}`);
  const profile = join(scratch, 'profile');
  const ui = join(__dirname, '..', 'ui');
  fs.mkdirSync(scratch);
  try {
    fs.mkdirSync(profile);
    for (const name of ['inbox.css', 'settings-panel.css', 'dashboard.css']) fs.copyFileSync(join(ui, name), join(scratch, name));
    require('esbuild').buildSync({ entryPoints: [join(ui, 'inbox.tsx')], bundle: true, jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' }, outfile: join(scratch, 'inbox.js') });
    fs.writeFileSync(join(scratch, 'fixture.js'), `(${installFixture.toString()})();`);
    fs.writeFileSync(join(scratch, 'index.html'), fs.readFileSync(join(ui, 'index.html'), 'utf8')
      .replace('<script defer src="inbox.js">', '<script defer src="fixture.js"></script><script defer src="inbox.js">'));
    const env = { ...process.env, TMP: scratch, TEMP: scratch };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawnSync(require('electron'), [`--user-data-dir=${profile}`, '--disable-background-networking',
      '--disable-component-update', __filename, `--fixture=${scratch}`], { env, windowsHide: true, stdio: 'inherit', timeout: 120_000 });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
} else {
  const { app, BrowserWindow } = require('electron');
  assert.ok(dir);
  app.setPath('userData', join(dir, 'profile'));
  app.setPath('sessionData', join(dir, 'profile'));
  app.whenReady().then(() => verify(BrowserWindow)).then(() => app.exit(0), error => {
    console.error(error);
    app.exit(1);
  });
}

function installFixture() {
  const calls = window.fixture = { parents: [], edits: [], projects: [], errors: [], reports: [], history: [], quits: [], workQueue: 0 };
  calls.windowActions = [];
  const epoch = 'synthetic-pt028';
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII=';
  const projects = [{ id: 'alpha', name: 'Alpha', color: null }, { id: 'beta', name: 'Beta', color: null }];
  const make = (id, title, projectId, parentId = null, status = 'todo') => ({
    task: { id, title, status, width: null, height: null, createdAt: '2026-01-01T00:00:00.000Z', notes: '', sourceUrl: null },
    plan: { projectId, priority: 'normal', dueAt: null, followUpAt: null, dueReminder: false, followUpReminder: false, focusDate: null },
    revisions: { revision: 1, lifecycle_revision: 1, content_revision: 1, classification_revision: 1,
      priority_revision: 0, due_revision: 0, follow_up_revision: 0, focus_revision: 0, attachments_revision: 0 },
    relation: { parentId, revision: 0, childCount: 0 }, attachments: [],
    completedAt: status === 'done' ? '2026-01-01T12:00:00.000Z' : null,
  });
  const tasks = new Map([
    ['leaf', make('leaf', 'Synthetic Leaf', 'alpha', 'parent')],
    ['parent', make('parent', 'Synthetic Parent', 'beta')],
    ['other', make('other', 'Synthetic Other', 'alpha')],
    ['done', make('done', 'Synthetic Completed', 'beta', 'parent', 'done')],
  ]);
  const history = [{ taskId: 'done', eventId: 'initial-completion', completedAt: tasks.get('done').completedAt }];
  let version = 1, changed = () => {}, heldRead;
  const noopSubscribe = () => () => {};
  const notify = () => { version++; changed(); };
  const localDay = value => {
    const date = new Date(value);
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  };
  const snapshot = head => head && structuredClone({ ...head, relation: { ...head.relation,
    childCount: [...tasks.values()].filter(item => item.relation.parentId === head.task.id).length } });
  const item = head => {
    const { task, plan, relation } = snapshot(head);
    return { ...task, plan, relation, projectName: projects.find(project => project.id === plan.projectId)?.name ?? null };
  };
  calls.head = id => snapshot(tasks.get(id));
  calls.mutateLifecycle = id => { tasks.get(id).revisions.lifecycle_revision++; };
  calls.mutateRelation = (id, parentId) => {
    const relation = tasks.get(id).relation;
    relation.parentId = parentId;
    relation.revision++;
    notify();
  };
  calls.holdEditorRead = id => { heldRead = id; };
  calls.refresh = notify;
  window.addEventListener('error', event => calls.errors.push(event.message));
  window.addEventListener('unhandledrejection', event => calls.errors.push(String(event.reason)));
    window.pinTask = {
    async readSettings() {
      const shortcuts = { capture: null, toggleMain: null, togglePins: null, reopenPin: null, switchPinScope: null,
        closePin: null, togglePinMode: null, previousPinImage: null, nextPinImage: null };
      return { requested: { density: 'compact', autoOpenCapturedPin: true, shortcuts,
        mouse: { wheelStepPercent: 5, doubleClickClose: false },
        pin: { toolbar: 'none', closeKey: null, alwaysOnTop: true, shadow: true, borderWidth: 2,
          thumbnailWidth: 64, thumbnailHeight: 64, titleLength: 24 } }, active: shortcuts, unavailable: [],
        shadowed: [], focusedShortcuts: { closeKeys: [] } };
    },
    async readDataStats() { return null; },
    async setSettingsEditing() {},
    async requestSettings() { calls.openSettings(); },
    onMainWindowMaximizedChanged(callback) { calls.setMaximized = callback; return noopSubscribe(); },
    async readMainWindowMaximized() { return false; },
    async controlMainWindow(action) {
      calls.windowActions.push(action);
      if (action === 'close' && calls.failClose) throw new Error('Synthetic close unavailable');
    },
    async readState() { return { status: 'ready', captureSequence: 0, taskRevision: version, pins: [],
      pinStatuses: {}, mainVisible: true, desktop: { trayAvailable: true } }; },
    async readProjects() { return projects; },
    async readTaskPage({ projectId, filters }, cursor) {
      calls.workQueue++;
      calls.lastQueue = { projectId, filters, cursor };
      const all = [...tasks.values()].filter(head => pending(head) &&
        (projectId === null || (head.plan.projectId ?? '') === projectId) && head.task.title.includes(filters.text));
      const offset = Number(cursor || 0);
      const end = offset + (projectId === null && !cursor ? 1 : 2);
      return { items: all.slice(offset, end).map(item), total: all.length, nextCursor: all.length > end ? String(end) : null };
    },
    async readToday() {
      calls.workQueue++;
      return { date: '2026-01-01', due: ['leaf', 'other'].map(id => tasks.get(id)).filter(pending).map(item),
        followUp: [tasks.get('leaf')].filter(pending).map(item), focus: [] };
    },
    async readDashboard(year) {
      calls.reports.push(year);
      const { items } = await window.pinTask.readProjectHistory({ text: '', fromDate: '', toDate: '' }, null, null, 'tasks', true);
      const years = new Map(), days = new Map();
      for (const row of items) {
        const day = localDay(row.completedAt), eventYear = Number(day.slice(0, 4));
        years.set(eventYear, (years.get(eventYear) ?? 0) + 1);
        if (eventYear === year) days.set(day, (days.get(day) ?? 0) + 1);
      }
      return { year, years: [...years].map(([year, count]) => ({ year, count })),
        days: [...days].map(([date, count]) => ({ date, count })), projects: [], total: years.get(year) ?? 0,
        averageDurationMs: null, longestDurationMs: null };
    },
    async readProjectHistory(query, projectId, before, category, summary = false) {
      if (!summary) calls.history.push({ query, projectId, before, category });
      const items = [...tasks.values()].flatMap(head => {
        const { parentId } = head.relation;
        if (!!parentId !== (category === 'subtasks') || (projectId !== null && head.plan.projectId !== projectId) ||
            !head.task.title.includes(query.text)) return [];
        const isDone = head.task.status === 'done';
        const id = isDone ? head.task.id : parentId && tasks.get(parentId)?.task.status === 'done' ? parentId : null;
        const event = history.find(record => record.taskId === id);
        const date = event && localDay(event.completedAt);
        return event && (!query.fromDate || date >= query.fromDate) && (!query.toDate || date <= query.toDate)
          ? [{ ...item(head), eventId: event.eventId, completedAt: event.completedAt,
          ...(!isDone && { archivedWithParent: true }) }] : [];
      }).sort((a, b) => b.completedAt.localeCompare(a.completedAt) || a.title.localeCompare(b.title));
      const offset = Number(before || 0);
      return { items: summary ? items : items.slice(offset, offset + 1), total: items.length,
        nextCursor: items.length > offset + 1 ? String(offset + 1) : null };
    },
    async readTaskEditor(id) {
      if (heldRead === id) {
        heldRead = undefined;
        await new Promise(resolve => {
          calls.releaseEditorRead = () => { delete calls.releaseEditorRead; resolve(); };
        });
      }
      return { epoch, snapshot: snapshot(tasks.get(id)) ?? null };
    },
    async readTaskChildren(id) { return [...tasks.values()].filter(head => head.relation.parentId === id).map(item); },
    async pickTaskImages() { return [Uint8Array.from(atob(pngBase64), byte => byte.charCodeAt(0))]; },
    async readTaskAttachment() { return { dataUrl: `data:image/png;base64,${pngBase64}` }; },
    async setTaskDraftDirty() {},
    async setTaskParent(command) {
      calls.parents.push(command);
      const { taskId, expected, parent } = command;
      const head = tasks.get(taskId);
      const target = parent && tasks.get(parent.taskId);
      if (command.epoch !== epoch) return { kind: 'stale-dataset' };
      if (!head || head.revisions.lifecycle_revision !== expected.lifecycle) return { kind: 'stale-lifecycle' };
      if (head.relation.revision !== expected.relation) return { kind: 'stale-relation' };
      if (parent && (!target || target === head || target.relation.parentId || snapshot(head).relation.childCount ||
          parent.epoch !== epoch || parent.lifecycle !== target.revisions.lifecycle_revision)) return { kind: 'invalid-parent' };
      const previous = head.relation.parentId;
      if (previous === (parent?.taskId ?? null)) return { kind: 'unchanged', head: snapshot(head) };
      head.relation.parentId = parent?.taskId ?? null;
      head.relation.revision++;
      notify();
      return { kind: 'committed', head: snapshot(head), undo: {
        epoch, taskId, expected: { lifecycle: expected.lifecycle, relation: head.relation.revision },
        parent: previous ? { epoch, taskId: previous, lifecycle: tasks.get(previous).revisions.lifecycle_revision } : null,
      } };
    },
    async writeTaskEditor(command) {
      calls.edits.push(command);
      if (command.epoch !== epoch) return { kind: 'stale-dataset' };
      const parent = command.parent && tasks.get(command.parent.taskId);
      if (command.parent && (!parent || parent.relation.parentId !== null ||
          parent.revisions.lifecycle_revision !== command.parent.lifecycle)) return { kind: 'invalid-fields', field: 'parentId' };
      if (command.operation !== 'create') {
        const head = tasks.get(command.taskId);
        if (!head || head.revisions.lifecycle_revision !== command.expected.lifecycle_revision) return { kind: 'stale-lifecycle' };
        if (command.operation === 'patch') {
          if (command.patch.content) {
            Object.assign(head.task, command.patch.content);
            head.revisions.content_revision++;
          }
          if (command.patch.attachments) {
            head.attachments = command.patch.attachments.map(({ id, png }) => ({ id, width: 1, height: 1, bytes: png.byteLength }));
            head.revisions.attachments_revision++;
          }
        } else if (command.operation === (head.task.status === 'done' ? 'reopen' : 'complete')) {
          head.revisions.lifecycle_revision++;
          head.task.status = command.operation === 'complete' ? 'done' : 'todo';
          head.completedAt = head.task.status === 'done' ? new Date(Date.UTC(2026, 0, 2, 0, 0, calls.edits.length)).toISOString() : null;
          if (head.completedAt) history.unshift({ taskId: head.task.id, eventId: `event-${calls.edits.length}`, completedAt: head.completedAt });
        } else return { kind: 'invalid-command' };
        head.revisions.revision++;
        notify();
        return { kind: 'committed', version: command.version, head: snapshot(head), revisions: head.revisions };
      }
      const head = make(command.taskId, command.patch.content.title, command.patch.classification?.projectId ?? null,
        command.parent?.taskId ?? null);
      tasks.set(command.taskId, head);
      notify();
      return { kind: 'committed', version: command.version, head: snapshot(head), revisions: head.revisions };
    },
    async classifyTask(command) {
      calls.projects.push(command);
      const head = tasks.get(command.taskId);
      head.plan.projectId = command.target.projectId;
      head.revisions.revision++;
      head.revisions.classification_revision++;
      notify();
      return { kind: 'committed', head: snapshot(head), operation: command.operation, mutationId: command.mutationId, undo: command };
    },
    onStateChanged(callback) { changed = callback; return noopSubscribe(); },
    onMainVisibilityChanged: noopSubscribe,
    onSettingsRequested(callback) { calls.openSettings = callback; return noopSubscribe(); },
    onTaskRequested(callback) {
      calls.requestTask = (id, targetEpoch = epoch) =>
        callback(id, { taskId: id, epoch: targetEpoch, lifecycle: tasks.get(id).revisions.lifecycle_revision });
      return noopSubscribe();
    },
    onEditorQuitRequested(callback) { calls.requestQuit = callback; return noopSubscribe(); },
    onEditorQuitCancelled(callback) { calls.cancelQuit = callback; return noopSubscribe(); },
    async acknowledgeEditorQuit(token, response) { calls.quits.push([token, response]); },
  };
  function pending(head) {
    return head.task.status !== 'done' && tasks.get(head.relation.parentId)?.task.status !== 'done';
  }
}

async function verify(BrowserWindow) {
  const win = new BrowserWindow({ show: false, focusable: false, useContentSize: true, width: 1120, height: 900,
    title: 'PinTask', ...(process.platform === 'win32' && { titleBarStyle: 'hidden', thickFrame: true }),
    webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  try {
    const web = win.webContents;
    const js = code => web.executeJavaScript(code).catch(error => { throw new Error(code, { cause: error }); });
    const cdp = web.debugger;
    cdp.attach('1.3');
    await win.loadFile(join(dir, 'index.html'));
    const wait = async code => {
      for (let i = 0; i < 100; i++) {
        if (await js(code)) return;
        await delay(25);
      }
      assert.fail(`${code}\n${await js('document.body.innerText')}\n${JSON.stringify(await js('fixture.errors'))}`);
    };
    const q = selector => `document.querySelector(${JSON.stringify(selector)})`;
    const click = async selector => { await wait(`!!${q(selector)}`); await js(`${q(selector)}.click()`); };
    const button = (text, scope = 'body') => `Array.from(${q(scope)}?.querySelectorAll('button') ?? []).find(el => el.textContent.includes(${JSON.stringify(text)}))`;
    const clickButton = async (text, scope) => { const expr = button(text, scope); await wait(`!!${expr}`); await js(`${expr}.click()`); };
    const row = id => `.task-row[data-capture-id="${id}"]`;
    const detach = '.queue-title > .task-top-level';
    const projectDrop = '.project-chip[title="Beta"]';
    const revealChip = selector => js(`(() => { const chip = ${q(selector)}, strip = ${q('.project-chips')};
      strip.scrollLeft += chip.getBoundingClientRect().left - strip.getBoundingClientRect().left - 4; })()`);
    const windowAction = action => `[data-window-action="${action}"]`;
    const fold = id => `${row(id)} .row-fold`;
    const childStatus = label => `input.relation-status[aria-label="子任务完成状态：${label}"]`;
    const selected = id => wait(`${q('#task-detail')}?.dataset.taskId === ${JSON.stringify(id)}`);
    const allRows = () => js('Array.from(document.querySelectorAll(".task-row"), row => [row.dataset.captureId, !!row.dataset.subtask])');
    const point = async selector => {
      await wait(`!!${q(selector)}`);
      return js(`(() => { const rect = ${q(selector)}.getBoundingClientRect();
        return {x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2)}; })()`);
    };
    const mouse = (type, xy, buttons) => cdp.sendCommand('Input.dispatchMouseEvent', { type, ...xy, buttons,
      button: type === 'mouseMoved' && !buttons ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
    const rect = selector => js(`${q(selector)}.getBoundingClientRect().toJSON()`);
    const hits = async selector => {
      const {x, y} = await point(selector);
      return js(`!!document.elementFromPoint(${x}, ${y})?.closest(${JSON.stringify(selector)})`);
    };
    const key = async (key, windowsVirtualKeyCode, modifiers = 0) => {
      for (const type of ['keyDown', 'keyUp']) await cdp.sendCommand('Input.dispatchKeyEvent', {
        type, key, code: key, modifiers, windowsVirtualKeyCode, ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}),
      });
    };
    const start = async id => {
      const source = `${row(id)} .capture-row`;
      const xy = await point(source);
      const hit = await js(`(() => {
        const hit = document.elementFromPoint(${xy.x}, ${xy.y});
        if (hit?.closest(${JSON.stringify(source)})) return null;
        return { hit: hit?.outerHTML.slice(0, 160), viewport: [innerWidth, innerHeight],
          scroll: ${q('.inbox-pane')}.scrollTop, point: ${JSON.stringify(xy)},
          layout: ['.app-shell', '.workspace', '.inbox-pane', '.queue-navigation', '.project-chips', '#captures',
            '#today-due', '#today-followUp', ${JSON.stringify(source)}, '.create-dock'].map(selector => {
              const { top, left, width, height } = document.querySelector(selector)?.getBoundingClientRect() ?? {};
              return [selector, top, left, width, height];
            }) };
      })()`);
      assert.equal(hit, null, `Drag source must be visible: ${JSON.stringify(hit)}`);
      const base = await rect(row(id));
      await mouse('mouseMoved', xy, 0);
      await mouse('mousePressed', xy, 1);
      assert.equal(await js(`!!${q('.task-top-level')}`), false, 'A press is not a drag');
      await mouse('mouseMoved', { x: xy.x + 12, y: xy.y }, 1);
      await wait('!!document.querySelector(".task-drag-ghost")');
      assert.deepEqual(await rect(row(id)), base, 'Threshold must not shift rows');
      const isChild = !!await js(`fixture.head(${JSON.stringify(id)}).relation.parentId`);
      assert.equal(await js(`!!${q(detach)}`), isChild);
      assert.equal(await js(`!!${q('.app-header .task-top-level')}`), false);
      if (isChild) {
        assert.deepEqual(await rect(detach), await rect('.queue-title'), 'Use the list heading, not the software title');
        assert.equal(await hits(detach), true, 'Detach target is not covered by the project strip');
        assert.equal(await hits(projectDrop), true, 'The outside project drop still hits its chip');
      }
    };
    const drop = async (selector, accepted, cancel = false) => {
      const xy = await point(selector);
      await mouse('mouseMoved', xy, 1);
      await wait(`(${q(selector)}?.dataset.dropActive === 'true') === ${accepted}`);
      if (cancel) await key('Escape', 27);
      await mouse('mouseReleased', xy, 0);
      await wait('!document.querySelector(".task-drag-ghost")');
      assert.equal(await js(`!!${q('.task-top-level')}`), false, 'No detach target remains after drop or cancel');
    };
    const change = (seq, parentId) => wait(`fixture.parents.length === ${seq} && fixture.head('leaf').relation.parentId === ${JSON.stringify(parentId)}
      && !${q('#operation-pending')}`);

    await wait(`!!${q(row('leaf'))} && !!${q('#load-more')}`);
    const header = async width => {
      if (width) {
        win.setContentSize(width, 900);
        await wait(`innerWidth === ${width}`);
      }
      await wait(`!!${q(windowAction('close'))}`);
      assert.equal(await js('document.title'), 'PinTask');
      assert.equal(win.getTitle(), 'PinTask');
      assert.equal(await js(`${q('.identity')}.textContent`), 'PinTask');
      assert.equal(await js(`getComputedStyle(${q('.app-header')}).webkitAppRegion`), 'drag');
      const headerBounds = await rect('.app-header');
      assert.equal(headerBounds.height, 56);
      assert.ok((await rect('.brand')).right + 8 <= (await rect('.header-tools')).left, 'PinTask stays clear of controls');
      for (const action of ['minimize', 'toggle-maximized', 'close']) {
        const selector = windowAction(action);
        const bounds = await rect(selector);
        assert.ok(bounds.left >= headerBounds.left && bounds.right < headerBounds.right);
        assert.equal(await hits(selector), true);
        assert.equal(await js(`getComputedStyle(${q(selector)}).webkitAppRegion`), 'no-drag');
        assert.equal(await js(`${q(selector)}.title === ${q(selector)}.getAttribute('aria-label') && ${q(selector)}.tabIndex === 0`), true);
      }
      if (await js(`!!${q('#view-dashboard')}`)) {
        assert.equal(await js(`${q('#view-dashboard')}.nextElementSibling.id`), 'open-settings');
        assert.equal(await js(`${q('#open-settings')}.nextElementSibling.className`), 'window-divider');
        assert.equal(await js(`${q('.window-divider')}.nextElementSibling.className`), 'window-controls');
      }
    };
    const create = '#new-text-task';
    const checkCreate = async (content = '.inbox-pane') => {
      const fab = await rect(create);
      const pane = await rect(content);
      assert.ok(fab.right < await js('innerWidth') && fab.right > await js('innerWidth') - 20);
      assert.ok(fab.bottom < await js('innerHeight') && fab.bottom > await js('innerHeight') - 20);
      if (pane.right > fab.left) assert.ok(fab.top >= pane.bottom, 'Floating create stays outside scrolling content');
      assert.equal(await hits(create), true);
      assert.equal(await js(`${q(create)}.closest('.app-header')`), null);
    };
    await header();
    assert.equal(win.isResizable(), true);
    const splitter = '[role="separator"][aria-controls="workspace-nav"]';
    const paneWidth = () => js(`${q('#workspace-nav')}.offsetWidth`);
    const splitterValue = name => js(`Number(${q(splitter)}.getAttribute('aria-value${name}'))`);
    const startWidth = await paneWidth();
    await js(`${q(splitter)}.focus()`);
    await key('Home', 36);
    assert.equal(await paneWidth(), await splitterValue('min'));
    assert.equal(await splitterValue('now'), await paneWidth());
    await key('ArrowLeft', 37);
    assert.equal(await paneWidth(), await splitterValue('min'));
    await key('ArrowRight', 39);
    assert.equal(await paneWidth(), (await splitterValue('min')) + 8);
    await key('End', 35);
    assert.equal(await paneWidth(), await splitterValue('max'));
    await key('ArrowRight', 39);
    assert.equal(await paneWidth(), await splitterValue('max'));
    const separatorPress = async delta => {
      const xy = await point(splitter);
      await mouse('mousePressed', xy, 1);
      const end = { x: xy.x + delta, y: xy.y };
      await mouse('mouseMoved', end, 1);
      return end;
    };
    const current = await paneWidth();
    const end = await separatorPress(startWidth + 24 - current);
    await wait(`${q('#workspace-nav')}.offsetWidth === ${startWidth + 24}`);
    assert.equal(await js(`!!${q('.task-drag-ghost')}`), false);
    await mouse('mouseReleased', end, 0);
    const canceled = await separatorPress(24);
    await wait(`${q('#workspace-nav')}.offsetWidth === ${startWidth + 48}`);
    await key('Escape', 27);
    await mouse('mouseReleased', canceled, 0);
    assert.equal(await paneWidth(), startWidth + 24, 'Canceled drag restores the prior width');
    await win.loadFile(join(dir, 'index.html'));
    await wait(`!!${q('#load-more')} && !${q(create)}.disabled`);
    assert.equal(await paneWidth(), startWidth + 24, 'A committed width survives a renderer reload');
    for (const width of [320, 560]) {
      await header(width);
      await wait(`${q('#workspace-nav')}.offsetWidth === Number(${q(splitter)}.getAttribute('aria-valuenow'))`);
      assert.ok(await paneWidth() <= await splitterValue('max'));
      assert.ok((await rect('.inbox-pane')).width >= 184);
      await checkCreate();
      await click('.workspace-toggle');
      await wait(`!${q(splitter)}`);
      await checkCreate();
      await click('.workspace-toggle');
    }
    await header(1120);
    await wait(`${q('#workspace-nav')}.offsetWidth === ${startWidth + 24}`);
    await checkCreate();
    await click(create);
    await wait(`${q('#editor-heading')}?.textContent === '新建任务' && document.activeElement.id === 'task-title'`);
    await checkCreate('.detail-scroll');
    assert.ok((await rect('.detail-footer')).bottom <= (await rect(create)).top);
    await header(320);
    await checkCreate('.detail-scroll');
    const createPoint = await point(create);
    const savePoint = await point('#save-task');
    assert.equal(await hits('#save-task'), true);
    await js(`${q('.detail-scroll')}.scrollTop = ${q('.detail-scroll')}.scrollHeight`);
    assert.deepEqual(await point(create), createPoint);
    assert.deepEqual(await point('#save-task'), savePoint);
    await click('#cancel-new');
    await wait(`!${q('#task-form')}`);
    await key('n', 78, 2);
    await wait(`${q('#editor-heading')}?.textContent === '新建任务' && document.activeElement.id === 'task-title'`);
    await click('#cancel-new');
    await wait(`!${q('#task-form')}`);
    await header(1120);
    assert.equal(await js('fixture.edits.length'), 0);
    const strip = q('.project-chips');
    const pane = q('.inbox-pane');
    const scrollStrip = position => js(`${strip}.scrollLeft = ${position}`);
    const stripWheel = options => js(`(() => {
      const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ${options} });
      ${q('#filter-today')}.dispatchEvent(event);
      return event.defaultPrevented;
    })()`);
    await header(320);
    assert.equal(await js(`getComputedStyle(${strip}).scrollbarWidth`), 'none');
    assert.ok(await js(`${strip}.scrollWidth - ${strip}.clientWidth > 50`));
    await scrollStrip(0);
    assert.equal(await stripWheel('deltaMode: 1, deltaY: 2'), true);
    assert.equal(await js(`${strip}.scrollLeft`), 32);
    assert.equal(await stripWheel('deltaX: 5, deltaY: 20'), false);
    assert.equal(await stripWheel('deltaY: 20, shiftKey: true'), false);
    assert.equal(await stripWheel('deltaY: 20, ctrlKey: true'), false);
    assert.equal(await js(`${strip}.scrollLeft`), 32);
    assert.equal(await stripWheel('deltaMode: 2, deltaY: 1'), true);
    assert.equal(await js(`${strip}.scrollLeft`), await js(`${strip}.scrollWidth - ${strip}.clientWidth`));
    assert.equal(await stripWheel('deltaY: 20'), false, 'Wheel can reach the list at the end');
    assert.equal(await stripWheel('deltaY: -20'), true, 'Wheel can reverse at the end');
    await scrollStrip(0);
    assert.equal(await stripWheel('deltaY: -20'), false, 'Wheel can reach the list at the start');
    const todayChip = '#filter-today';
    const allChip = '#filter-all';
    const clickAt = async xy => {
      await mouse('mousePressed', xy, 1);
      await mouse('mouseReleased', xy, 0);
    };
    const todayPoint = await point(todayChip);
    const dragEnd = { ...todayPoint, x: todayPoint.x - 24 };
    await mouse('mousePressed', todayPoint, 1);
    await mouse('mouseMoved', { ...todayPoint, x: todayPoint.x - 2 }, 1);
    assert.equal(await js(`${strip}.scrollLeft`), 0);
    await mouse('mouseMoved', dragEnd, 1);
    await wait(`${strip}.scrollLeft === 24 && ${strip}.dataset.scrolling === 'true'`);
    assert.equal(await js(`!!${q('.task-drag-ghost')}`), false);
    assert.ok(await js(`document.elementFromPoint(${dragEnd.x}, ${dragEnd.y}).closest('${todayChip}')`));
    await mouse('mouseReleased', dragEnd, 0);
    await wait(`!${strip}.dataset.scrolling`);
    assert.equal(await js(`${q(todayChip)}.getAttribute('aria-pressed')`), 'false', 'Releasing over the same chip does not select it');
    await clickAt(await point(todayChip));
    await wait(`${q(todayChip)}.getAttribute('aria-pressed') === 'true'`);
    await scrollStrip(0);
    await clickAt(await point(allChip));
    await wait(`${q(allChip)}.getAttribute('aria-pressed') === 'true'`);
    const wheel = (deltaX, deltaY) => cdp.sendCommand('Input.dispatchMouseEvent',
      { type: 'mouseWheel', ...todayPoint, deltaX, deltaY });
    await wheel(28, 0);
    await wait(`${strip}.scrollLeft > 0`);
    await wheel(0, 28);
    await wait(`${strip}.scrollLeft > 28`);
    await js(`(() => {
      const spacer = document.createElement('div');
      spacer.id = 'fixture-list-spacer';
      spacer.style.height = '1200px';
      ${pane}.append(spacer);
    })()`);
    await scrollStrip(10000);
    await wheel(0, 80);
    await wait(`${pane}.scrollTop > 0`);
    await js(`${q('#fixture-list-spacer')}.remove(); ${pane}.scrollTop = 0`);

    await scrollStrip(0);
    const touch = (type, x) => cdp.sendCommand('Input.dispatchTouchEvent', {
      type, touchPoints: type === 'touchEnd' ? [] : [{ x, y: todayPoint.y }],
    });
    await touch('touchStart', todayPoint.x);
    for (const dx of [8, 20, 36, 52]) await touch('touchMove', todayPoint.x - dx);
    await touch('touchEnd');
    await wait(`${strip}.scrollLeft > 0`);
    assert.equal(await js(`${q(todayChip)}.getAttribute('aria-pressed')`), 'false');
    await scrollStrip(0);
    await js(`${q(todayChip)}.focus()`);
    for (let i = 0; i < 3; i++) await key('Tab', 9);
    const unassigned = '.project-chip[title="未归类"]';
    await wait(`document.activeElement === ${q(unassigned)} && ${strip}.scrollLeft > 0`);
    assert.equal(await hits(unassigned), true, 'Keyboard focus reveals offscreen chips');
    await key('Enter', 13);
    await wait(`${q(unassigned)}.getAttribute('aria-pressed') === 'true'`);
    await scrollStrip(0);
    await clickAt(await point(allChip));
    await wait(`${q(allChip)}.getAttribute('aria-pressed') === 'true'`);
    await header(560);
    await click('.workspace-toggle');
    await wait(`${strip}.scrollWidth === ${strip}.clientWidth`);
    assert.equal(await stripWheel('deltaY: 20'), false, 'Non-overflowing strip does not consume the wheel');
    await click('.workspace-toggle');

    const searchToggle = '#toggle-task-search';
    const searchInput = '#task-search';
    const filterButton = '.filter-button';
    const searchField = '#task-search-field';
    await header(320);
    assert.equal(await js(`${q('#task-search-field')}.hidden`), true);
    await cdp.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await js(`${q(searchToggle)}.focus()`);
    await key('Enter', 13);
    await wait(`document.activeElement === ${q(searchInput)}`);
    assert.equal(await js(`getComputedStyle(${q('#task-search-field')}).animationName`), 'none');
    for (const width of [320, 560, 1120]) {
      await header(width);
      const [toolbar, toggle, field, input, submit, filter] = await Promise.all(
        ['.queue-filter-tools', searchToggle, searchField, searchInput, '#search-tasks', filterButton].map(rect));
      assert.ok(toggle.right <= field.left && field.right <= filter.left && filter.right <= toolbar.right);
      assert.ok(Math.abs(toggle.top - field.top) <= 1 && Math.abs(filter.top - field.top) <= 1, 'Controls stay on one row');
      assert.ok(input.width >= 40 && input.right <= submit.left, 'Search keeps usable input width');
      for (const selector of [searchToggle, searchInput, '#search-tasks', filterButton]) assert.equal(await hits(selector), true);
    }
    await header(320);
    await key('Tab', 9);
    await wait(`document.activeElement === ${q('#search-tasks')}`);
    await key('Tab', 9);
    await wait(`document.activeElement === ${q(filterButton)}`);
    await key('Tab', 9, 8);
    await key('Tab', 9, 8);
    await wait(`document.activeElement === ${q(searchInput)}`);
    await cdp.sendCommand('Input.insertText', { text: 'Synthetic Leaf' });
    await key('Enter', 13);
    await wait(`fixture.lastQueue?.filters.text === 'Synthetic Leaf' && !!${q(row('leaf'))} && !${q('#load-more')}`);
    await key('Escape', 27);
    await wait(`${q('#task-search-field')}.hidden && document.activeElement === ${q(searchToggle)}`);
    assert.equal(await js(`${q(searchToggle)}.dataset.searchActive`), 'true');
    await click(searchToggle);
    await wait(`document.activeElement === ${q(searchInput)} && ${q(searchInput)}.value === 'Synthetic Leaf'`);
    await cdp.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    assert.equal(await js(`getComputedStyle(${q('#task-search-field')}).animationName`), 'task-search-enter');
    await click('.filter-button');
    await wait(`!${q('#queue-filter-panel')}.hidden`);
    await js(`${q('#clear-task-filters')}.focus()`);
    await click('#clear-task-filters');
    await wait(`fixture.lastQueue?.filters.text === '' && !!${q('#load-more')} && document.activeElement === ${q('.filter-button')}`);
    await click(searchToggle);
    await header(1120);
    console.log('AC-34 task-list strip and inline search/filters checked');
    const maximize = windowAction('toggle-maximized');
    const maximizePoint = await point(maximize);
    await mouse('mousePressed', maximizePoint, 1);
    await mouse('mouseReleased', maximizePoint, 0);
    await wait('fixture.windowActions[0] === "toggle-maximized"');
    await js('fixture.setMaximized(true)');
    await wait(`${q(maximize)}.getAttribute('aria-label') === '还原窗口'`);
    await js(`${q(maximize)}.focus()`);
    await key('Enter', 13);
    await wait('fixture.windowActions[1] === "toggle-maximized"');
    await js('fixture.setMaximized(false)');
    await wait(`${q(maximize)}.getAttribute('aria-label') === '最大化'`);
    await click('#open-settings');
    await wait(`!!${q('#settings-heading')}`);
    await header();
    await click(windowAction('minimize'));
    await wait('fixture.windowActions[2] === "minimize"');
    await click('[data-pane-back="settings"]');
    await wait(`!${q('#settings-heading')}`);
    console.log('AC-31 workbench chrome and settings checked');
    assert.deepEqual(await allRows(), [['leaf', false]], 'A child remains visible before loading its parent');
    await click('#load-more');
    await wait(`!!${q(row('other'))}`);
    assert.deepEqual(await allRows(), [['parent', false], ['leaf', true], ['other', false]]);
    assert.equal(await js(`${q(row('parent'))}.parentElement.tagName`), 'UL');
    assert.equal(await js(`${q(row('parent'))}.dataset.groupParent`), 'true');
    assert.equal(await js(`getComputedStyle(${q(row('parent'))}).backgroundColor === getComputedStyle(${q(row('leaf'))}).backgroundColor`), true);
    assert.equal(await js(`getComputedStyle(${q(fold('parent'))}).backgroundColor`), 'rgba(0, 0, 0, 0)');
    await start('leaf'); await drop(row('leaf'), false);
    await start('parent'); await drop(row('other'), false);
    assert.equal(await js(`!!${q('.task-grip')}`), false);
    assert.equal(await js(`${q(row('parent'))}.firstElementChild === ${q(fold('parent'))}`), true);
    await start('other'); await drop(row('leaf'), false);
    await start('leaf'); await drop(row('other'), true, true);
    assert.equal(await js('fixture.parents.length'), 0);
    assert.equal(await js(`${q('.workspace')}.dataset.detail`), 'false', 'A drag must not select the row');

    await start('leaf'); await drop(row('other'), true);
    await change(1, 'other');
    await wait(`${q(row('leaf'))}?.previousElementSibling?.dataset.captureId === 'other'`);
    assert.deepEqual(await allRows(), [['parent', false], ['other', false], ['leaf', true]]);
    assert.deepEqual(await js('fixture.parents[0].expected'), { lifecycle: 1, relation: 0 });
    assert.equal(await js("fixture.head('leaf').plan.projectId"), 'alpha');
    await click('[aria-label="撤销任务关系修改"]'); await change(2, 'parent');
    await start('leaf'); await drop(detach, true); await change(3, null);
    await click('[aria-label="撤销任务关系修改"]'); await change(4, 'parent');
    await wait(`${q(row('leaf'))}?.dataset.subtask === 'true'`);

    await start('leaf');
    const previousHover = await point(row('other'));
    await mouse('mouseMoved', previousHover, 1);
    await wait(`${q(row('other'))}?.dataset.dropActive === 'true'`);
    const ghostLabel = `${q('.task-drag-ghost span')}?.textContent`;
    assert.match(await js(ghostLabel), /设为.*Synthetic Other.*的子任务/);
    await js("fixture.mutateRelation('other', 'parent')");
    await wait(`${q(row('other'))}?.dataset.subtask === 'true'`);
    assert.equal(await js(`${q(row('other'))}?.dataset.dropAvailable`), undefined);
    assert.equal(await js(`${q(row('other'))}?.dataset.dropActive`), undefined);
    assert.doesNotMatch(await js(ghostLabel), /Synthetic Other/);
    await mouse('mouseReleased', previousHover, 0);
    await wait('document.body.innerText.includes("任务或关系已变化，未修改任务关系。")');
    await change(4, 'parent');
    await js("fixture.mutateRelation('other', null)");
    await wait(`${q(row('other'))} && !${q(row('other'))}.dataset.subtask`);

    await click(`${row('leaf')} .capture-row`);
    await selected('leaf');
    let xy = await point(fold('parent'));
    await mouse('mouseMoved', xy, 0);
    await mouse('mousePressed', xy, 1);
    await mouse('mouseMoved', { x: xy.x + 12, y: xy.y }, 1);
    assert.equal(await js(`!!${q('.task-drag-ghost')}`), false, 'The chevron is not a drag source');
    await mouse('mouseReleased', { x: xy.x + 12, y: xy.y }, 0);
    await js(`${q(fold('parent'))}.focus()`);
    if (await js(`${q(fold('parent'))}.getAttribute('aria-expanded') === 'true'`)) await key('Enter', 13);
    await wait(`${q(fold('parent'))}?.getAttribute('aria-expanded') === 'false' && !${q(row('leaf'))}`);
    assert.equal(await js(`getComputedStyle(${q(fold('parent'))}).backgroundColor`), 'rgba(0, 0, 0, 0)');
    assert.equal(await js(`getComputedStyle(${q(fold('parent'))}).outlineStyle`), 'solid');
    await selected('leaf');
    await js('fixture.refresh()');
    await delay(50);
    await wait(`${q(fold('parent'))}?.getAttribute('aria-expanded') === 'false' && !${q(row('leaf'))}`);

    await click('.nav-item[data-project-id="alpha"]');
    await wait(`!!${q(row('leaf'))} && !${q(row('parent'))}`);
    assert.deepEqual(await allRows(), [['leaf', false], ['other', false]], 'A cross-project child remains visible');
    const move = `${row('leaf')} .row-move`;
    const projectMenu = async () => {
      const options = await js(`Array.from(${q('#task-move-menu')}.querySelectorAll('button > span:not(.project-dot)'), option => option.textContent)`);
      assert.deepEqual(options, ['Alpha', 'Beta', '未归类']);
      assert.equal(await js(`${q('#task-move-menu')}.getAttribute('aria-label')`), '移动到项目：Synthetic Leaf');
    };
    await js(`${q(move)}.focus()`);
    await key('Enter', 13);
    await wait(`!!${q('#task-move-menu')}`);
    await projectMenu();
    await key('End', 35);
    assert.match(await js('document.activeElement.textContent'), /未归类/);
    await key('Escape', 27);
    await wait(`document.activeElement === ${q(move)}`);
    xy = await point(`${row('leaf')} .capture-row`);
    for (const [type, buttons] of [['mousePressed', 2], ['mouseReleased', 0]]) {
      await cdp.sendCommand('Input.dispatchMouseEvent', { type, ...xy, button: 'right', buttons, clickCount: 1 });
    }
    await wait(`!!${q('#task-move-menu')}`);
    await projectMenu();
    await key('Escape', 27);
    assert.equal(await js('fixture.parents.length'), 4);
    await start('leaf'); await drop(row('other'), true);
    await change(5, 'other');

    await click(`${row('other')} .capture-row`);
    await selected('other');
    await clickButton('Synthetic Leaf', '.task-relations');
    await selected('leaf');
    await clickButton('查看父任务', '.task-relations');
    await selected('other');
    await clickButton('新建子任务', '.task-relations');
    await wait(`${q('#editor-heading')}?.textContent === '新建子任务'`);
    assert.equal(await js(`${q('#save-task')}.disabled`), true, 'An empty draft cannot be saved');
    await wait('document.activeElement.id === "task-title"');
    await cdp.sendCommand('Input.insertText', { text: 'Synthetic New Child' });
    await wait(`${q('#task-title')}?.value === 'Synthetic New Child'`);
    await delay(750);
    assert.equal(await js('fixture.edits.length'), 0, 'No autosave for a newly opened child draft');
    await start('leaf'); await drop(detach, true);
    await wait(`!${q('#operation-pending')}`);
    assert.equal(await js('fixture.parents.length'), 5, 'Unsaved child draft blocks a hierarchy operation');
    const footer = async () => {
      assert.equal(await js(`${q('#save-task')}.form.id`), 'task-form');
      assert.equal(await js(`${q('.detail-scroll')}.nextElementSibling === ${q('.detail-footer')}`), true);
      const foot = await point('#save-task');
      await js(`${q('.detail-scroll')}.scrollTop = ${q('.detail-scroll')}.scrollHeight`);
      assert.deepEqual(await point('#save-task'), foot, 'Save action stays at the bottom when detail scrolls');
      return foot;
    };
    const save = await footer();
    assert.equal(await js(`document.elementFromPoint(${save.x}, ${save.y})?.id`), 'save-task');
    await mouse('mouseMoved', save, 0);
    await mouse('mousePressed', save, 1);
    await mouse('mouseReleased', save, 0);
    await wait(`fixture.edits.length === 1 && ${q('#editor-heading')}?.textContent === '任务详情'`);
    assert.deepEqual(await js('fixture.edits[0].parent'), { epoch: 'synthetic-pt028', taskId: 'other', lifecycle: 1 });
    assert.equal(await js("fixture.head(fixture.edits[0].taskId).relation.parentId"), 'other');
    // The very first threshold-crossing move can already be in the project chip.
    const firstDropStart = await point(`${row('leaf')} .capture-row`);
    const firstDropTarget = '.project-chip[title="Beta"]';
    const firstDrop = await point(firstDropTarget);
    await mouse('mouseMoved', firstDropStart, 0);
    await mouse('mousePressed', firstDropStart, 1);
    await mouse('mouseMoved', firstDrop, 1);
    await wait(`${q(firstDropTarget)}?.dataset.dropActive === 'true'`);
    await mouse('mouseReleased', firstDrop, 0);
    await wait(`fixture.projects.length === 1 && !${q(row('leaf'))}`);
    assert.equal(await js("fixture.head('leaf').relation.parentId"), 'other', 'Project drop preserves the relation');

    await click('.nav-item[data-project-id="beta"]');
    await click(`${row('parent')} .capture-row`);
    await selected('parent');
    await clickButton('Synthetic Completed', '.task-relations');
    await selected('done');
    await js("fixture.mutateLifecycle('parent')");
    await clickButton('查看父任务', '.task-relations');
    await wait('document.body.innerText.includes("任务或关系已变化，未切换。")');
    await selected('done');
    await click(`${row('parent')} .capture-row`);
    await selected('parent');
    await clickButton('新建子任务', '.task-relations');
    await wait('document.activeElement.id === "task-title"');
    await cdp.sendCommand('Input.insertText', { text: 'Synthetic Draft Kept' });
    await js("fixture.mutateLifecycle('parent')");
    await click('#save-task');
    await wait(`${q('#task-error')}?.textContent.includes('父任务已变化或不可用')`);
    assert.equal(await js(`${q('#task-title')}.value`), 'Synthetic Draft Kept');
    await click('#cancel-new');
    await js("fixture.holdEditorRead('parent')");
    await click('#discard-and-switch');
    await wait(`!!fixture.releaseEditorRead`);
    await js(`${q('#task-title')}.focus(); ${q('#task-title')}.select();`);
    await cdp.sendCommand('Input.insertText', { text: 'Synthetic Newer Draft' });
    await wait(`${q('#task-title')}?.value === 'Synthetic Newer Draft'`);
    await js('fixture.releaseEditorRead()');
    await wait(`${q('#editor-heading')}?.textContent === '新建子任务' && !!${q('#draft-warning')}`);
    await click('#discard-and-switch');
    await wait(`!${q('#task-detail')}`);
    assert.equal(await js('fixture.edits.length'), 2, 'Cancelling with a fresh confirmation must not write either draft');
    await click('#filter-today');
    console.log('AC-34 starting compact Today checks');
    await wait(`!!${q(`#today-due ${row('leaf')}[data-subtask]`)}`);
    assert.equal(await js(`${q('#filter-today')}.getAttribute('aria-pressed')`), 'true');
    assert.deepEqual(await allRows(), [['other', false], ['leaf', true], ['leaf', false]], 'Today preserves each bucket');
    await click(`#today-due ${fold('other')}`);
    for (const width of [320, 560, 1120]) {
      await header(width);
      await wait(`${q('#inbox-heading')}.textContent === '今日关注'`);
      await js(`${q('.inbox-pane')}.scrollTop = 0`);
      await checkCreate();
      await revealChip(projectDrop);
      await start('leaf');
      await drop(detach, true, true);
      await start('leaf');
      await drop(projectDrop, true, true);
    }
    await revealChip('#filter-today');
    await start('leaf');
    await drop('#filter-today', false);
    assert.equal(await js('fixture.projects.length'), 1, 'Today never classifies drops');
    assert.equal(await js(`${q('#filter-today')}.getAttribute('aria-pressed')`), 'true');
    await click('#filter-all');
    await wait(`${q('#filter-all')}.getAttribute('aria-pressed') === 'true' && fixture.lastQueue.projectId === null`);
    await click('#filter-today');
    await wait(`!${q(`#today-due ${row('leaf')}`)} && !!${q(`#today-followUp ${row('leaf')}`)}`);
    await click(`#today-due ${fold('other')}`);
    await click(`${row('other')} .capture-row`);
    await selected('other');
    await click('#complete-task');
    await wait(`!${q(row('leaf'))} && fixture.head('leaf').task.status === 'todo'`);
    const dashboard = '.dashboard-page .ptdash';
    const results = 'dialog.ptdash-dialog[open]';
    const inlineResults = '.ptdash-inline-results';
    const search = '.ptdash-search button[type="submit"]';
    const type = '.ptdash-search select';
    const dashboardTitle = '.ptdash h1';
    const changeSelect = (selector, value) => js(`${q(selector)}.value = ${JSON.stringify(value)};
      ${q(selector)}.dispatchEvent(new Event('change', { bubbles: true }));`);
    assert.equal(await js(`${q('#view-dashboard')}.title`), '任务仪表盘');
    assert.equal(await js(`${q('#view-dashboard')}.getAttribute('aria-label')`), '任务仪表盘');
    assert.equal(await js(`!!${q('#view-dashboard svg path')}`), true);
    assert.equal(await js(`!!${q('#view-history')}`), false);
    assert.ok(await js(`Array.from(document.styleSheets).some(sheet => sheet.href.endsWith('/dashboard.css') && sheet.cssRules.length > 0)`));
    await click('#view-dashboard');
    console.log('AC-31 starting dashboard chrome checks');
    await wait(`document.activeElement === ${q(dashboardTitle)} && fixture.reports.length === 1`);
    await header(320);
    await header(560);
    await header(1120);
    assert.equal(await js(`${q('.workspace')}.hidden`), true);
    assert.equal(await js('fixture.history.length'), 0, 'No background history query on opening the dashboard');
    const workQueue = await js('fixture.workQueue');
    await js('fixture.refresh()');
    await delay(50);
    assert.equal(await js('fixture.workQueue'), workQueue, 'Dashboard does not refresh the hidden work queue');
    const dateButton = '.ptdash-day[aria-current="date"]';
    const date = await js(`${q(dateButton)}.getAttribute('aria-label').slice(0, 10)`);
    await click(dateButton);
    await wait(`!!${q(results)} && fixture.history.length === 1`);
    assert.deepEqual(await js('fixture.history[0]'), {
      query: { text: '', fromDate: date, toDate: date }, projectId: null, before: null, category: 'tasks',
    });
    await key('Escape', 27);
    await wait(`!${q(results)} && document.activeElement === ${q(dateButton)}`);
    const searchFor = async (label, category = 'tasks') => {
      await changeSelect(`${type}:has(option[value="subtasks"])`, category);
      await click(search);
      await wait(`!!${q(inlineResults)} && !${q(results)}`);
      if (label) await clickButton(label, '.ptdash-result-list');
    };
    const openEditor = async () => {
      await wait(`!!${q(`${results} .ptdash-task-detail`)} && !${q('#task-title')}`);
      assert.match(await js(`${q(`${results} .ptdash-dialog-head`)}.textContent`), /只读/);
      assert.equal(await js(`!!${q(`${inlineResults} .ptdash-result-list`)} && !${q(`${inlineResults} .ptdash-task-detail`)}`), true);
      await clickButton('在工作台编辑', results);
      await wait(`!${q(inlineResults)} && !!${q('#back-to-dashboard')} && document.activeElement === ${q('#editor-heading')}`);
      assert.equal(await js(`getComputedStyle(${q('.list-column')}).display`), 'none');
      await header(320);
      await header(560);
      await header(1120);
    };
    await searchFor('Synthetic Other');
    await wait(`!!${q(`${results} .ptdash-task-detail`)}`);
    const detailWrites = await js('fixture.edits.length');
    await key('n', 78, 2);
    await key('s', 83, 2);
    assert.equal(await js(`!!${q(results)} && !${q('#task-title')}`), true);
    assert.equal(await js('fixture.edits.length'), detailWrites);
    await js('fixture.requestTask("leaf", "stale-dataset")');
    await wait(`document.body.innerText.includes('任务或关系已变化，未切换。') && !!${q(results)}`);
    await openEditor();
    await selected('other');
    const leafCheck = childStatus('Synthetic Leaf');
    await wait(`${q(leafCheck)}?.checked === false && !${q(row('leaf'))}`);
    await click(leafCheck);
    await wait(`${q(leafCheck)}?.checked === true && !${q(row('leaf'))}`);
    await selected('other');
    await click(leafCheck);
    await wait(`${q(leafCheck)}?.checked === false && fixture.head('leaf').task.status === 'todo'`);
    await click('#back-to-dashboard');
    await wait(`!!${q(dashboard)}`);
    await searchFor(null, 'subtasks');
    await wait(`${q('.ptdash-result-list')}?.textContent.includes('Synthetic Leaf')`);
    assert.match(await js(`${q('.ptdash-result-list')}.textContent`), /待办.*随父任务归档/);
    assert.equal(new Date(await js(`${q('.ptdash-result-list time')}.dateTime`)).getTime(),
      new Date(await js("fixture.head('other').completedAt")).getTime());
    await clickButton('下一页', inlineResults);
    await wait(`${q('.ptdash-result-list')}?.textContent.includes('Synthetic New Child')`);
    assert.match(await js(`${q('.ptdash-result-list')}.textContent`), /待办.*随父任务归档/);
    assert.equal(await js('fixture.history.at(-1).before'), '1');
    await clickButton('上一页', inlineResults);
    await clickButton('Synthetic Leaf', '.ptdash-result-list');
    await openEditor();
    await selected('leaf');
    assert.match(await js(`${q('.history-context')}.textContent`), /随父任务归档.*当前：待办/);
    await click('#back-to-dashboard');
    await wait(`!!${q(dashboard)}`);
    await searchFor('Synthetic Other');
    await openEditor();
    await selected('other');
    assert.equal(await js("fixture.head('other').task.status"), 'done');
    await click('#reopen-task');
    await wait(`fixture.head('other').task.status === 'todo' && !${q('#reopen-task')}`);
    await click('#back-to-dashboard');
    await wait(`!!${q(dashboard)}`);
    await click('[data-pane-back="dashboard"]');
    await wait(`document.activeElement.id === 'view-dashboard'`);
    await selected('other');
    await wait(`!!${q(`#today-due ${row('leaf')}`)}`);
    await click(`${row('other')} .capture-row`);
    await selected('other');
    assert.equal(await js(`!!${q('.detail-footer')}`), false);
    await clickButton('添加图片…', '.task-attachments');
    await wait(`${q('#save-task')}?.textContent.includes('保存附件和修改')`);
    const previousWrites = await js('fixture.edits.length');
    await delay(600);
    assert.equal(await js('fixture.edits.length'), previousWrites, 'Attachment drafts do not autosave');
    await click('#view-dashboard');
    await wait(`!!${q('#draft-warning')}`);
    assert.equal(await js(`!!${q(dashboard)}`), false, 'The dashboard entry may not discard an explicit draft');
    await click('#keep-editing');
    await click(create);
    await wait(`!!${q('#draft-warning')} && ${q('#task-detail')}.dataset.taskId === 'other'`);
    await click('#keep-editing');
    await footer();
    await key('s', 83, 2);
    await wait(`fixture.edits.length === ${previousWrites + 1} && !${q('.detail-footer')}`);
    await click('#view-dashboard');
    await wait(`!!${q(dashboard)}`);
    await searchFor(null);
    await click(dateButton);
    await wait(`!!${q(results)} && !!${q(inlineResults)}`);
    await js('fixture.requestQuit("clean-dashboard")');
    await wait('fixture.quits.some(([token, response]) => token === "clean-dashboard" && response === "drained")');
    await js('fixture.cancelQuit("clean-dashboard")');
    await js('fixture.requestTask("leaf")');
    await selected('leaf');
    assert.equal(await js(`!!${q(results)} || !!${q(dashboard)} || ${q('.workspace')}.hidden`), false);
    await wait(`document.activeElement === ${q('#editor-heading')}`);
    await js('fixture.failClose = true');
    await click(windowAction('close'));
    await wait(`fixture.windowActions.at(-1) === 'close' && document.body.innerText.includes('窗口操作失败，请重试。')`);
    assert.deepEqual(await js('fixture.errors'), []);
    console.log(`PT-028 workbench regressions and PT-029 AC-31/34 workbench layout, drops, search and routing passed (hidden Electron ${process.versions.electron}, Chromium ${process.versions.chrome})`);
  } finally { win.destroy(); }
}
