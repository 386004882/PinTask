'use strict';

// Opt-in: run `node scripts\verify-pt027-drag.cjs` for an isolated renderer build.
// `--legacy` probes the unchanged R5 renderer using Chromium's native drag interception.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const root = join(__dirname, '..');
const legacy = process.argv.includes('--legacy');
const scratch = process.argv.find(arg => arg.startsWith('--fixture='))?.slice('--fixture='.length);

if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const dir = join(__dirname, `.pt027-drag-${process.pid}`);
  const profile = join(dir, 'profile');
  fs.mkdirSync(dir);
  fs.mkdirSync(profile);
  try {
    const env = { ...process.env, TMP: dir, TEMP: dir };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawnSync(require('electron'), [
      `--user-data-dir=${profile}`, '--disable-background-networking', '--disable-component-update',
      __filename, `--fixture=${dir}`, ...(legacy ? ['--legacy'] : []),
    ], { env, windowsHide: true, stdio: 'inherit', timeout: 120_000 });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
} else {
  const { app, BrowserWindow } = require('electron');
  assert.ok(scratch, 'Start this check with Node to create an isolated profile');
  app.setPath('userData', join(scratch, 'profile'));
  app.setPath('sessionData', join(scratch, 'profile'));
  app.whenReady().then(() => verify(BrowserWindow)).then(
    () => app.exit(0), error => { console.error(error); app.exit(1); },
  );
}

function installFixture() {
  const calls = window.fixture = { changes: [], orders: [], pins: 0, events: [] };
  const listen = () => () => {};
  const epoch = 'synthetic-pt027';
  let projects = [{ id: 'alpha', name: 'Alpha', color: 'blue' }, { id: 'beta', name: 'Beta', color: 'green' }];
  const task = { id: 'source', title: 'Synthetic task', notes: 'Keep notes', sourceUrl: '', status: 'todo',
    width: 1, height: 1, createdAt: '2026-01-01T00:00:00.000Z' };
  const plan = { projectId: 'alpha', priority: 'normal', dueAt: null, followUpAt: null,
    dueReminder: false, followUpReminder: false, focusDate: null };
  const revisions = { revision: 3, lifecycle_revision: 1, content_revision: 2, attachments_revision: 3,
    classification_revision: 2, priority_revision: 0, due_revision: 0, follow_up_revision: 0, focus_revision: 0 };
  const snapshot = () => ({ task, plan: { ...plan }, revisions: { ...revisions }, completedAt: null, attachments: [] });
  const item = () => ({ ...task, plan: { ...plan }, projectName: projects.find(project => project.id === plan.projectId)?.name });
  window.pinTask = {
    async readSettings() { return { requested: { density: 'compact' } }; },
    async readState() { return { status: 'ready', captureSequence: 0, taskRevision: 0, pins: [],
      pinStatuses: { source: 'visible' }, mainVisible: true, desktop: { trayAvailable: true, notificationAvailable: true } }; },
    async readProjects() { return projects; },
    async readTaskPage({ projectId }) {
      const items = projectId === null || (plan.projectId ?? '') === projectId ? [item()] : [];
      return { items, total: items.length, nextCursor: null };
    },
    async readToday() { return { date: '2026-01-01', due: [item()], followUp: [], focus: [] }; },
    async readTaskEditor(id) { return { epoch, snapshot: id === task.id ? snapshot() : null }; },
    async setTaskDraftDirty() {},
    async classifyTask(command) {
      calls.changes.push(command);
      plan.projectId = command.operation === 'move' ? command.target.projectId : command.move.previous.projectId;
      revisions.revision++;
      revisions.classification_revision++;
      return { kind: 'committed', operation: command.operation, mutationId: command.mutationId, head: snapshot(),
        undo: command.operation === 'move' ? command : null };
    },
    async reorderProjects(ids) {
      calls.orders.push(ids);
      projects = ids.map(id => projects.find(project => project.id === id));
      return projects;
    },
    async toggleTaskPin() { calls.pins++; },
    onStateChanged: listen, onMainVisibilityChanged: listen, onTaskRequested: listen,
    onEditorQuitRequested: listen, onEditorQuitCancelled: listen, onSettingsRequested: listen,
  };
  for (const type of ['pointerdown', 'pointercancel', 'pointerup', 'gotpointercapture', 'lostpointercapture', 'click',
    'dragstart', 'dragenter', 'dragover', 'drop', 'dragend', 'blur']) {
    window.addEventListener(type, event => {
      const record = { type, trusted: event.isTrusted, target: event.target.className?.baseVal ?? event.target.className };
      const types = [...(event.dataTransfer?.types ?? [])];
      setTimeout(() => calls.events.push({ ...record, prevented: event.defaultPrevented, types }));
    }, true);
  }
}

async function verify(BrowserWindow) {
  const assets = legacy ? join(root, 'release', 'PinTask-v03-R5-POC-win32-x64', 'resources', 'app', 'ui') : join(root, 'ui');
  for (const file of ['inbox.css', 'settings-panel.css', ...(legacy ? [] : ['dashboard.css'])]) {
    fs.copyFileSync(join(assets, file), join(scratch, file));
  }
  if (legacy) fs.copyFileSync(join(assets, 'inbox.js'), join(scratch, 'inbox.js'));
  else require('esbuild').buildSync({ entryPoints: [join(assets, 'inbox.tsx')], bundle: true, jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' }, outfile: join(scratch, 'inbox.js') });
  fs.writeFileSync(join(scratch, 'fixture.js'), `(${installFixture.toString()})();`);
  fs.writeFileSync(join(scratch, 'index.html'), fs.readFileSync(join(assets, 'index.html'), 'utf8')
    .replace('<script defer src="inbox.js">', '<script defer src="fixture.js"></script><script defer src="inbox.js">'));
  const win = new BrowserWindow({ show: false, focusable: false, useContentSize: true, width: 1050, height: 760,
    webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  try {
    const web = win.webContents;
    const js = code => web.executeJavaScript(code);
    const cdp = web.debugger;
    cdp.attach('1.3');
    let intercepted = null;
    cdp.on('message', (_event, method, params) => { if (method === 'Input.dragIntercepted') intercepted = params.data; });
    await cdp.sendCommand('Input.setInterceptDrags', { enabled: true });
    await win.loadFile(join(scratch, 'index.html'));
    async function until(predicate, description) {
      for (let i = 0; i < 80; i++) {
        const result = await predicate();
        if (result) return result;
        await delay(25);
      }
      assert.fail(`${description}\nRecent Chromium events: ${JSON.stringify(await js('fixture.events.slice(-12)'))}`);
    }
    const wait = (code, description = code) => until(() => js(code), description);
    const getPoint = async selector => {
      await wait(`!!document.querySelector(${JSON.stringify(selector)})`);
      return js(`(() => {
        const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`);
    };
    const mouse = (type, point, buttons) => cdp.sendCommand('Input.dispatchMouseEvent', {
      type, ...point, buttons, button: type === 'mouseMoved' && !buttons ? 'none' : 'left',
      clickCount: type === 'mouseMoved' ? 0 : 1,
    });
    const move = (point, buttons = 1) => mouse('mouseMoved', point, buttons);
    const down = async point => { await move(point, 0); await mouse('mousePressed', point, 1); };
    const up = point => mouse('mouseReleased', point, 0);
    const click = async point => { await down(point); await up(point); };
    const start = async point => { await down(point); await move({ x: point.x + 14, y: point.y }); };
    const startNative = async point => {
      await down(point);
      await move({ x: point.x, y: point.y + 3 });
      await move({ x: point.x, y: point.y + 10 });
    };
    const active = async selector => wait(`document.querySelector(${JSON.stringify(selector)})?.dataset.dropActive === 'true'`);
    const noPreview = () => wait('!document.querySelector(".task-drag-ghost")');
    const row = '.task-row .capture-row strong';
    const betaNav = '.nav-project-row:has([data-project-id="beta"])';
    const betaChip = '.project-chip[title="Beta"]';
    const press = async key => {
      for (const type of ['keyDown', 'keyUp']) await cdp.sendCommand('Input.dispatchKeyEvent', {
        type, key, code: key, windowsVirtualKeyCode: key === 'Escape' ? 27 : 13,
      });
    };
    const dispatchDrag = (type, point, data = intercepted) =>
      cdp.sendCommand('Input.dispatchDragEvent', { type, ...point, data });

    await getPoint(row);
    if (legacy) {
      await start(await getPoint(row));
      await move(await getPoint(betaChip));
      await up(await getPoint(betaChip));
      assert.equal(await js('fixture.changes.length'), 0);
      assert.equal(intercepted, null, 'Ordinary task surface does not start a native drag');
      await startNative(await getPoint('.task-row .task-grip'));
      await until(() => intercepted, 'native task drag was not intercepted');
      await wait(`document.querySelector(${JSON.stringify(betaChip)}).dataset.dropAvailable === 'true'`);
      const chip = await getPoint(betaChip);
      await dispatchDrag('dragEnter', chip);
      await dispatchDrag('dragOver', chip);
      await active(betaChip);
      const before = await js('fixture.events.slice(-4)');
      await js('window.dispatchEvent(new Event("blur"))');
      await wait(`!document.querySelector(${JSON.stringify(betaChip)}).dataset.dropAvailable`);
      const afterBlur = await getPoint(betaChip);
      await dispatchDrag('dragOver', afterBlur);
      await dispatchDrag('drop', afterBlur);
      assert.equal(await js('fixture.changes.length'), 0);
      await wait('fixture.events.some(e => e.type === "dragend")');
      console.log(JSON.stringify({ chrome: process.versions.chrome, legacy: 'row drag never started; grip drop refused after simulated blur',
        before, after: await js('fixture.events.slice(-5)') }, null, 2));
      return;
    }

    const before = await getPoint(row);
    assert.equal(await js('document.querySelector(".task-row .task-grip")'), null);
    await wait('document.querySelector(".capture-row").getAttribute("aria-pressed") === "true"');
    const detailOpen = () => js('document.querySelector(".workspace").dataset.detail');
    assert.equal(await detailOpen(), 'false');
    await start(before);
    const gripTarget = await getPoint(`${betaNav} .project-grip`);
    await move(gripTarget);
    await active(betaNav);
    assert.equal(await js('document.querySelector(".task-drag-ghost span").textContent'), '移动到「Beta」');
    assert.equal(await js('getComputedStyle(document.querySelector(".task-drag-ghost")).pointerEvents'), 'none');
    assert.equal(await js('getComputedStyle(document.querySelector(".project-grip")).cursor'), 'grabbing');
    await up(gripTarget);
    await wait('fixture.changes.length === 1 && !document.querySelector("#operation-pending")');
    const command = await js('fixture.changes[0]');
    assert.deepEqual(command.expected, { classification_revision: 2, lifecycle_revision: 1 });
    assert.equal(command.target.projectId, 'beta');
    assert.equal(await js('document.querySelector(".task-row .row-summary").textContent.includes("Beta")'), true);
    assert.equal(await detailOpen(), 'false');
    assert.equal(await js('fixture.orders.length'), 0);
    assert.equal(intercepted, null);
    assert.ok(await js('fixture.events.some(e => e.trusted && e.type === "gotpointercapture")'));
    await click(await getPoint('[aria-label="撤销任务移动"]'));
    await wait('fixture.changes.length === 2 && !document.querySelector("#operation-pending")');
    assert.equal(await js('fixture.changes[1].operation'), 'undo');

    const chip = await getPoint(`${betaChip} span:not(.project-dot)`);
    const cancelCases = [
      ['all', () => getPoint('#view-all')], ['today', () => getPoint('#view-today')],
      ['outside', async () => ({ x: -10, y: chip.y })],
      ['Escape', async () => { await press('Escape'); await noPreview(); return getPoint(row); }],
      ['blur', async () => { await js('window.dispatchEvent(new Event("blur"))'); await noPreview(); return getPoint(row); }],
    ];
    for (const [label, target] of cancelCases) {
      await start(await getPoint(row));
      await move(chip);
      await active(betaChip);
      const point = await target();
      await move(point);
      if (label === 'all' || label === 'today') {
        await wait('document.querySelector(".app-shell").dataset.taskDrag === "outside"');
        assert.equal(await js('getComputedStyle(document.querySelector("#view-today")).cursor'), 'no-drop');
      }
      await up(point);
      await noPreview();
      assert.equal(await js('fixture.changes.length'), 2, label);
      assert.equal(await detailOpen(), 'false', label);
      assert.equal(await js('document.querySelector("#inbox-heading").textContent'), '全部待办', label);
    }
    const clickPoint = await getPoint(row);
    await down(clickPoint);
    const jitter = { x: clickPoint.x + 2, y: clickPoint.y };
    await move(jitter);
    await noPreview();
    await up(jitter);
    await wait('document.querySelector(".workspace").dataset.detail === "true"', 'ordinary row click still opens detail');

    const bodyPoint = await getPoint(row);
    const touch = (type, point) => cdp.sendCommand('Input.dispatchTouchEvent', {
      type, touchPoints: point ? [{ ...point, id: 1 }] : [],
    });
    await touch('touchStart', bodyPoint);
    await touch('touchMove', { x: bodyPoint.x + 24, y: bodyPoint.y });
    await wait('!!document.querySelector(".task-drag-ghost")', 'horizontal touch on the row starts a drag');
    await touch('touchCancel');
    await noPreview();
    assert.ok(await wait('fixture.events.some(e => e.trusted && e.type === "pointercancel")'));
    assert.equal(await js('fixture.changes.length'), 2);
    await js('document.querySelector("#captures").style.paddingBottom = "1000px"');
    await touch('touchStart', bodyPoint);
    await touch('touchMove', { x: bodyPoint.x, y: bodyPoint.y - 20 });
    await touch('touchMove', { x: bodyPoint.x, y: bodyPoint.y - 90 });
    await touch('touchEnd');
    await wait('document.querySelector(".inbox-pane").scrollTop > 0', 'vertical touch on the same row scrolls');
    await noPreview();
    await delay(250);
    await js('document.querySelector("#captures").style.paddingBottom = ""; document.querySelector(".inbox-pane").scrollTop = 0');

    const unassigned = '.project-chip[title="未归类"]';
    await js(`(() => { const strip = document.querySelector('.project-chips');
      const chip = document.querySelector(${JSON.stringify(unassigned)});
      strip.scrollLeft += chip.getBoundingClientRect().right - strip.getBoundingClientRect().right + 4; })()`);
    await start(await getPoint(row));
    const destination = await getPoint(`${unassigned} span:not(.project-dot)`);
    await move(destination);
    await active(unassigned);
    await up(destination);
    await wait('fixture.changes.length === 3 && !document.querySelector("#operation-pending")');
    assert.equal(await js('fixture.changes[2].target.projectId'), null);
    assert.equal(await js('fixture.events.some(e => e.type === "dragstart")'), false);

    await startNative(await getPoint('.nav-project-row:has([data-project-id="alpha"]) .project-grip'));
    await until(() => intercepted, 'native project reorder drag was not intercepted');
    const to = await getPoint(betaNav);
    await dispatchDrag('dragEnter', to);
    await dispatchDrag('dragOver', to);
    await wait(`document.querySelector(${JSON.stringify(betaNav)}).dataset.orderTarget === 'true'`);
    await dispatchDrag('drop', to);
    await wait('fixture.orders.length === 1');
    assert.deepEqual(await js('fixture.orders[0]'), ['beta', 'alpha']);
    assert.equal(await js('fixture.changes.length'), 3);
    assert.equal(win.isVisible(), false);
    console.log(`PT-027 hidden Electron ${process.versions.electron} / Chromium ${process.versions.chrome}: ` +
      'trusted mouse and touch row dragging, native touch scrolling, project drops, undo, clicks and native reorder passed.');
  } finally { win.destroy(); }
}
