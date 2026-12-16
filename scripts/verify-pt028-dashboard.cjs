'use strict';

const assert = require('node:assert/strict');
const { copyFileSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const openPreview = process.argv.includes('--preview');
const dir = process.argv.find(arg => arg.startsWith('--fixture='))?.slice(10);
if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const scratch = join(__dirname, `.pt028-dashboard-${process.pid}`);
  const ui = join(__dirname, '..', 'ui');
  mkdirSync(scratch);
  try {
    const profile = join(scratch, 'profile');
    mkdirSync(profile);
    for (const name of ['inbox.css', 'settings-panel.css', 'dashboard.css']) copyFileSync(join(ui, name), join(scratch, name));
    require('esbuild').buildSync({
      stdin: { contents: `
        import { createRoot } from 'react-dom/client';
        import { useLayoutEffect, useRef, useState } from 'react';
        import { Dashboard } from './dashboard';
        import { SettingsPanel } from './settings-panel';
        const root = createRoot(document.querySelector('#app'));
        function Home({ origin }) {
          const main = useRef(null);
          useLayoutEffect(() => { main.current.querySelector('#' + origin)?.focus(); }, [origin]);
          return <main ref={main}><h1>合成数据工作台</h1>
            <button id="open-dashboard" onClick={showDashboard}>打开仪表盘</button>
            <button id="open-settings" onClick={showSettings}>打开设置</button></main>;
        }
        function Shell({ renderBody }) {
          const [slot, setSlot] = useState(null);
          return <><header className="app-header" data-window-chrome>
            <div className="pane-back-slot" ref={setSlot} />
            <div className="identity"><strong className="brand">PinTask</strong></div>
            <div className="window-controls">
              {['最小化', '最大化', '关闭窗口'].map(name =>
                <button key={name} type="button" className="icon-button flat" aria-label={name} />)}
            </div>
          </header><div />{renderBody(slot)}</>;
        }
        const render = renderBody => root.render(<Shell renderBody={renderBody} />);
        const showHome = origin => render(() => <Home origin={origin} />);
        const showDashboard = () => render(slot => <Dashboard projects={window.fixture.projects} backSlot={slot}
          onBack={() => showHome('open-dashboard')} onOpenTask={record => {
            window.fixture.calls.open.push(record.id);
            showHome('open-dashboard');
          }} />);
        const showSettings = () => render(slot => <SettingsPanel locked={false} backSlot={slot} onClose={() => showHome('open-settings')}
          onDensity={() => {}} onNotice={() => {}} globalTools={null} pinTools={null} dataTools={<p id="fixture-data-tools">合成数据工具</p>} />);
        showDashboard();
      `, resolveDir: ui, loader: 'tsx' },
      bundle: true, jsx: 'automatic', platform: 'browser', target: 'chrome150',
      define: { 'process.env.NODE_ENV': '"production"' }, outfile: join(scratch, 'fixture-ui.js'),
    });
    writeFileSync(join(scratch, 'mock-api.js'), `(${installFixture.toString()})();`);
    writeFileSync(join(scratch, 'index.html'), `<!doctype html>
      <html lang="zh-CN"><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>PinTask · 仪表盘（合成数据）</title>
      <link rel="stylesheet" href="inbox.css"><link rel="stylesheet" href="settings-panel.css"><link rel="stylesheet" href="dashboard.css">
      <script defer src="mock-api.js"></script><script defer src="fixture-ui.js"></script>
      <body><div id="app" class="app-shell"><div></div><div></div></div></body></html>`);
    const env = { ...process.env, TMP: scratch, TEMP: scratch };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawnSync(require('electron'), [`--user-data-dir=${profile}`, '--disable-background-networking',
      '--disable-component-update', __filename, `--fixture=${scratch}`, ...(openPreview ? ['--preview'] : [])],
    { env, windowsHide: true, stdio: 'inherit', timeout: openPreview ? undefined : 45_000 });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally { rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
} else {
  const { app, BrowserWindow } = require('electron');
  assert.ok(dir);
  app.setPath('userData', join(dir, 'profile'));
  app.setPath('sessionData', join(dir, 'profile'));
  app.whenReady().then(async () => {
    const win = new BrowserWindow({ show: openPreview, width: openPreview ? 980 : 560, height: 750,
      webPreferences: { contextIsolation: true, sandbox: true } });
    const messages = [];
    win.webContents.on('console-message', entry => {
      if (['warning', 'error'].includes(entry.level)) messages.push(entry.message);
    });
    await win.loadFile(join(dir, 'index.html'));
    if (!openPreview) {
      try { await verify(win); } catch (error) {
        console.error('Renderer console:', messages);
        throw error;
      }
      assert.deepEqual(messages, []);
      console.log(`Dashboard fixture passed (Electron ${process.versions.electron}, Chromium ${process.versions.chrome})`);
      app.exit(0);
    }
  }).catch(error => { console.error(error); app.exit(1); });
}

function installFixture() {
  const now = new Date();
  const year = now.getFullYear(), month = String(now.getMonth() + 1).padStart(2, '0');
  const date = `${year}-${month}-01`;
  const done = new Date(year, now.getMonth(), 1, 13).toISOString();
  const created = new Date(+new Date(done) - 93_600_000).toISOString();
  const projects = [{ id: 'alpha', name: '合成项目甲', color: 'green' }, { id: 'beta', name: '合成项目乙', color: null }];
  const calls = { dashboard: [], history: [], editor: [], attachment: [], open: [], editing: [] };
  const pending = new Map(), hold = new Set(), fail = new Set();
  const setHold = key => hold.add(key);
  const release = key => {
    const deliver = pending.get(key);
    pending.delete(key);
    deliver();
  };
  const reply = (key, value) => fail.delete(key) ? Promise.reject(new Error('Synthetic read failure'))
    : hold.delete(key) ? new Promise(resolve => pending.set(key, () => resolve(value))) : Promise.resolve(value);
  window.fixture = { projects, calls, setHold, release, failOnce: key => fail.add(key),
    waiting: key => pending.has(key), year, month: Number(month), date };
  const item = (id, title, status = 'done', inherited = false) => ({
    id, title, eventId: inherited ? 'parent-event' : `${id}-event`, status, width: null, height: null,
    archivedWithParent: inherited, createdAt: created, completedAt: done,
  });
  const records = [
    { ...item('alpha-1', '合成顶级任务 一'), project: 'alpha', notes: '本地校验关键字' },
    { ...item('none-1', '合成顶级任务 二'), project: '', notes: '合成笔记' },
    { ...item('beta-1', '合成顶级任务 三'), project: 'beta', notes: '' },
    { ...item('child', '合成独立查询子任务', 'waiting', true), project: 'beta', notes: '子任务备注关键字' },
    { ...item('child-2', '合成同事件子任务', 'todo', true), project: 'alpha', notes: '另一个子任务' },
  ];
  window.pinTask = {
    async setSettingsEditing(active) { calls.editing.push(active); },
    async readSettings() {
      return {
        requested: { density: 'compact', autoOpenCapturedPin: true,
          shortcuts: { capture: null, toggleMain: null, togglePins: null, reopenPin: null, switchPinScope: null,
            closePin: null, togglePinMode: null, previousPinImage: 'ArrowLeft', nextPinImage: 'ArrowRight' },
          pin: { toolbar: 'none', alwaysOnTop: true, closeKey: null, shadow: false, borderWidth: 2, thumbnailWidth: 64, thumbnailHeight: 64 },
          mouse: { drag: true, doubleClickClose: true, wheelZoom: true, wheelStepPercent: 5 } },
        active: {}, unavailable: [], shadowed: [], configWarning: null,
        focusedShortcuts: { closeKeys: [], modeKey: null, previousImageKey: 'ArrowLeft', nextImageKey: 'ArrowRight' },
      };
    },
    readDashboard(requestYear) {
      calls.dashboard.push(requestYear);
      const current = requestYear === year;
      return reply(`year:${requestYear}`, {
        year: requestYear, days: current ? [{ date, count: 3 }] : [],
        years: [{ year: 2020, count: 2 }, { year: 2024, count: 3 }, { year, count: 3 }],
        projects: current ? [
          { id: 'alpha', name: projects[0].name, count: 1, averageDurationMs: 93_600_000, longestDurationMs: 93_600_000 },
          { id: 'beta', name: projects[1].name, count: 1, averageDurationMs: 93_600_000, longestDurationMs: 93_600_000 },
          { id: null, name: '未归类', count: 1, averageDurationMs: 93_600_000, longestDurationMs: 93_600_000 },
        ] : [],
        total: current ? 3 : 0, averageDurationMs: current ? 93_600_000 : null,
        longestDurationMs: current ? 93_600_000 : null,
      });
    },
    readProjectHistory(query, projectId, before, category) {
      calls.history.push({ query, projectId, before, category });
      const offset = before === null ? 0 : Number(before.split('\0')[1]);
      const filtered = records.filter(record =>
        record.archivedWithParent === (category === 'subtasks')
        && (projectId === null || record.project === projectId)
        && (record.title.includes(query.text) || record.notes.includes(query.text))
        && (!query.fromDate || query.fromDate <= date) && (!query.toDate || date <= query.toDate));
      return reply(`history:${query.text || query.fromDate}`, {
        items: filtered.slice(offset, offset + 1), total: filtered.length,
        nextCursor: offset + 1 < filtered.length ? `${category}\0${offset + 1}\0synthetic-id` : null,
      });
    },
    readTaskEditor(id) {
      calls.editor.push(id);
      const record = records.find(entry => entry.id === id);
      return reply(`editor:${id}`, { epoch: 'fixture', snapshot: {
        task: { ...record, sourceUrl: '' }, plan: { projectId: record.project || null },
        attachments: id === 'none-1' ? [
          { id: 'first', width: 1, height: 1 }, { id: 'second', width: 1, height: 1 },
        ] : [],
        completedAt: record.archivedWithParent ? null : record.completedAt,
      } });
    },
    readTaskAttachment(id, attachmentId) {
      calls.attachment.push([id, attachmentId]);
      return reply(`image:${attachmentId}`, {
        dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII=',
      });
    },
  };
  window.dom = {
    q: selector => document.querySelector(selector),
    text: selector => document.querySelector(selector)?.textContent,
    click(label, selector = 'button') {
      const target = Array.from(document.querySelectorAll(selector)).find(node => node.textContent.trim() === label.trim());
      if (!target) throw new Error(`Missing control ${label}`);
      target.click();
    },
    change(selector, value) {
      const target = document.querySelector(selector);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), 'value').set.call(target, value);
      target.dispatchEvent(new Event('input', { bubbles: true }));
      target.dispatchEvent(new Event('change', { bubbles: true }));
    },
  };
}

async function verify(win) {
  const contents = win.webContents;
  contents.debugger.attach('1.3');
  const key = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) {
      await contents.debugger.sendCommand('Input.dispatchKeyEvent', {
        type, key, code: key, windowsVirtualKeyCode, text: key === 'Enter' && type === 'keyDown' ? '\r' : undefined,
      });
    }
  };
  const evaluate = async source => {
    try { return await contents.executeJavaScript(source); }
    catch (error) { throw new Error(`Evaluation failed: ${source}`, { cause: error }); }
  };
  const until = async (condition, name = condition) => {
    for (let attempt = 0; attempt < 120; attempt++) {
      if (await evaluate(condition)) return;
      await delay(25);
    }
    throw new Error(`Timed out: ${name}`);
  };
  const click = (name, selector) => evaluate(`dom.click(${JSON.stringify(name)}, ${JSON.stringify(selector)})`);
  const change = (selector, value) => evaluate(`dom.change(${JSON.stringify(selector)}, ${JSON.stringify(value)})`);
  const { date, year, month } = await evaluate('({date: fixture.date, year: fixture.year, month: fixture.month})');
  const backDashboard = '[data-pane-back=dashboard]', backSettings = '[data-pane-back=settings]';
  const rect = selector => evaluate(`dom.q(${JSON.stringify(selector)}).getBoundingClientRect().toJSON()`);
  const verifyChrome = async (back, scroll, content) => {
    const anchor = await rect(back), chrome = await rect('.app-header');
    assert.equal(await evaluate(`dom.q("${back}").parentElement.parentElement === dom.q(".app-header") &&
      getComputedStyle(dom.q("${back}")).webkitAppRegion === "no-drag" &&
      document.elementFromPoint(${anchor.x + anchor.width / 2}, ${anchor.y + anchor.height / 2}).closest("button") === dom.q("${back}")`), true);
    assert.ok(anchor.top >= chrome.top && anchor.bottom <= chrome.bottom);
    assert.ok(anchor.right <= (await rect('.brand')).left);
    assert.ok(anchor.right <= (await rect('.window-controls')).left);
    assert.equal((await rect(scroll)).top, chrome.bottom, 'No extra pane header row');
    assert.ok((await rect(content)).left < anchor.right, 'Pane content uses the space below the button');
    assert.equal(await evaluate(`dom.q("${scroll}").scrollWidth === dom.q("${scroll}").clientWidth`), true);
    return anchor;
  };
  const selectedDay = `.ptdash-day[aria-label^="${date}"]`;
  await until(`dom.q('${selectedDay}')?.getAttribute('aria-label').includes('完成 3')`, 'completion count');
  assert.equal(await evaluate('document.activeElement.textContent'), '任务仪表盘');
  await verifyChrome(backDashboard, '.ptdash-scroll', '.ptdash-overview');
  assert.equal(await evaluate('dom.text(".app-header")'), 'PinTask');
  assert.equal(await evaluate('!!dom.q(".ptdash-page-head")'), false);
  await key('Tab', 9);
  assert.equal(await evaluate(`document.activeElement === dom.q("${backDashboard}")`), true);
  assert.equal(await evaluate('dom.q(".ptdash-day[data-heat=\\"4\\"]").querySelector("span:last-child").textContent'), '3');
  assert.match(await evaluate('dom.text(".ptdash-metrics")'), /1 天 2 小时/);
  assert.match(await evaluate('dom.text(".ptdash-projects")'), /未归类/);
  await click('日');
  assert.equal(await evaluate('dom.q(".ptdash-trend-chart li strong").textContent.trim()'), '完成 3');
  await click('年');
  assert.equal(await evaluate('Array.from(document.querySelectorAll(".ptdash-trend-label")).some(x => x.textContent === "2021年")'), true);
  await click('月');
  assert.equal(await evaluate(`document.querySelectorAll(".ptdash-trend-chart li")[${month - 1}].querySelector('strong').textContent.trim()`), '完成 3');

  const yearSelect = '.ptdash-period label:first-child select', monthSelect = '.ptdash-period label:nth-child(2) select';
  await evaluate('fixture.setHold("year:2020")');
  await change(yearSelect, '2020');
  await until('fixture.waiting("year:2020")');
  assert.match(await evaluate('dom.text(".ptdash-overview [role=status]")'), /2020/);
  await change(yearSelect, '2024');
  await change(monthSelect, '2');
  await until('document.querySelectorAll(".ptdash-day").length === 29 && !!dom.q(".ptdash-projects") === false && !dom.q(".ptdash-overview [role=status]")');
  await evaluate('fixture.release("year:2020")');
  assert.match(await evaluate('dom.text(".ptdash-calendar h2 + p")'), /2024 年 2 月/);
  assert.equal(await evaluate('document.querySelectorAll(".ptdash-day").length'), 29);
  await change(monthSelect, '1');
  await click('上个月');
  await until('dom.q(".ptdash-period select").value === "2023"');
  assert.match(await evaluate('dom.text(".ptdash-calendar h2 + p")'), /2023 年 12 月/);
  await click('本月');
  await until(`dom.q('${selectedDay}')?.getAttribute('aria-label').includes('完成 3')`);
  await evaluate('fixture.failOnce("year:2020")');
  await change(yearSelect, '2020');
  await until('dom.text(".ptdash-overview [role=alert]")?.includes("2020")');
  await click('重试统计');
  await until('!dom.q(".ptdash-overview [role=alert]") && !dom.q(".ptdash-overview [role=status]")');
  await click('本月');
  await until(`dom.q('${selectedDay}')?.getAttribute('aria-label').includes('完成 3')`);

  const search = '.ptdash-search', keyword = `${search} input[type=search]`;
  const project = `${search} label:nth-child(2) select`, category = `${search} label:nth-child(3) select`;
  const start = `${search} label:nth-child(4) input`, end = `${search} label:nth-child(5) input`;
  const inline = '.ptdash-inline-results', dialog = 'dialog.ptdash-dialog[open]';
  const textIn = (surface, selector, text) => until(`dom.text(${JSON.stringify(`${surface} ${selector}`)})?.includes(${JSON.stringify(text)})`);
  assert.ok(await evaluate(`dom.q(".ptdash-projects").compareDocumentPosition(dom.q("${search}")) & Node.DOCUMENT_POSITION_FOLLOWING`));
  assert.equal(await evaluate(`dom.q("${search} button[type=submit]").hasAttribute("aria-haspopup")`), false);
  assert.equal(await evaluate('fixture.calls.history.length'), 0);
  await change(keyword, '子任务备注');
  await change(project, 'beta');
  await change(category, 'subtasks');
  await change(start, date);
  await change(end, date);
  await evaluate('fixture.setHold("history:子任务备注")');
  await evaluate(`dom.q("${keyword}").focus()`);
  await key('Enter', 13);
  await until('fixture.waiting("history:子任务备注")');
  await textIn(inline, '[role=status]', '正在读取历史');
  assert.equal(await evaluate(`!!dom.q("${dialog}")`), false);
  assert.equal(await evaluate('document.activeElement.textContent'), '历史搜索结果');
  assert.deepEqual(await evaluate('fixture.calls.history.at(-1)'), {
    query: { text: '子任务备注', fromDate: date, toDate: date }, projectId: 'beta', category: 'subtasks', before: null,
  });
  assert.equal(await evaluate(`dom.q('${selectedDay}').focus(); document.activeElement.className`), 'ptdash-day');

  await evaluate(`dom.q('${selectedDay}').click()`);
  await textIn(dialog, '.ptdash-result-list', '合成顶级任务 一');
  await evaluate('fixture.release("history:子任务备注")');
  await textIn(inline, '.ptdash-result-list', '合成独立查询子任务');
  assert.equal(await evaluate(`dom.q("${keyword}").focus(); document.activeElement.textContent`), `${date} 完成的任务`);
  assert.deepEqual(await evaluate('fixture.calls.history.at(-1)'), {
    query: { text: '', fromDate: date, toDate: date }, projectId: null, category: 'tasks', before: null,
  });
  await click('下一页', `${dialog} button`);
  await textIn(dialog, '.ptdash-result-list', '合成顶级任务 二');
  assert.equal(await evaluate('fixture.calls.history.at(-1).before'), 'tasks\0' + '1\0synthetic-id');
  await evaluate(`fixture.setHold("editor:none-1"); dom.q("${dialog} [data-result-index]").click()`);
  await until('fixture.waiting("editor:none-1")');
  await key('Escape', 27);
  await until('!dom.q(".ptdash-task-detail") && document.activeElement.textContent.includes("合成顶级任务 二")');
  await evaluate('fixture.release("editor:none-1")');
  assert.match(await evaluate('document.activeElement.textContent'), /合成顶级任务 二/);
  assert.equal(await evaluate('!!dom.q(".ptdash-task-detail")'), false);
  await evaluate(`dom.q("${dialog} [data-result-index]").click()`);
  await until('dom.q(".ptdash-attachment img")?.naturalWidth === 1');
  assert.equal(await evaluate('document.activeElement.textContent'), '任务详情');
  assert.match(await evaluate('dom.text(".ptdash-dialog-body")'), /合成顶级任务 二.*已完成.*未归类.*合成笔记/s);
  await click('截图 2');
  await until('dom.q(".ptdash-attachment img")?.alt.endsWith("2")');
  assert.deepEqual(await evaluate('fixture.calls.attachment.at(-1)'), ['none-1', 'second']);
  await click('返回结果');
  assert.match(await evaluate('document.activeElement.textContent'), /合成顶级任务 二/);
  assert.match(await evaluate('dom.text(".ptdash-dialog-foot")'), /第 2 页/);
  await click('上一页', `${dialog} button`);
  await textIn(dialog, '.ptdash-result-list', '合成顶级任务 一');
  await key('Escape', 27);
  await until(`!dom.q("dialog.ptdash-dialog") && document.activeElement === dom.q('${selectedDay}')`);

  assert.equal(await evaluate(`!!dom.q("${dialog}")`), false);
  await textIn(inline, '.ptdash-result-list', '合成独立查询子任务');
  assert.match(await evaluate('dom.text(".ptdash-result-list")'), /等待.*随父任务归档/s);
  const inlineResult = `${inline} [data-result-index]`;
  await evaluate(`fixture.resultOpener = dom.q("${inlineResult}"); fixture.resultOpener.focus()`);
  assert.equal(await evaluate('fixture.resultOpener.getAttribute("aria-haspopup")'), 'dialog');
  await key('Enter', 13);
  await textIn(dialog, '.ptdash-task-detail', '子任务备注');
  assert.match(await evaluate('dom.text(".ptdash-task-detail")'), /等待.*未完成.*随父任务归档/s);
  assert.equal(await evaluate(`dom.q("${dialog}").matches(":modal") && !dom.q("${inline} .ptdash-task-detail")`), true);
  assert.equal(await evaluate(`document.activeElement === dom.q("${dialog} h2")`), true);
  await textIn(inline, '.ptdash-result-list', '合成独立查询子任务');
  await evaluate(`dom.q('${selectedDay}').click(); dom.q("${keyword}").focus()`);
  assert.equal(await evaluate(`document.querySelectorAll("dialog:modal").length === 1 && dom.text("${dialog} h2") === "任务详情" &&
    dom.q("${dialog}").contains(document.activeElement)`), true);
  await key('Escape', 27);
  await until(`!dom.q("dialog.ptdash-dialog") && document.activeElement === fixture.resultOpener`);

  // Returning to a page or the result list invalidates an in-flight page or detail request.
  await change(category, 'tasks');
  await change(project, 'all');
  await change(keyword, '合成顶级任务');
  await click('搜索');
  await textIn(inline, '.ptdash-result-list', '合成顶级任务 一');
  await evaluate('fixture.setHold("history:合成顶级任务")');
  await click('下一页');
  await until('fixture.waiting("history:合成顶级任务")');
  assert.equal(await evaluate('document.activeElement.textContent'), '历史搜索结果');
  await click('上一页');
  await textIn(inline, '.ptdash-result-list', '合成顶级任务 一');
  await evaluate('fixture.release("history:合成顶级任务")');
  await click('下一页');
  await textIn(inline, '.ptdash-result-list', '合成顶级任务 二');
  await evaluate(`fixture.setHold("editor:none-1");
    fixture.resultOpener = dom.q("${inlineResult}"); fixture.resultOpener.focus(); fixture.resultOpener.click();
    fixture.resultsScroll = dom.q(".ptdash-scroll").scrollTop; fixture.historyCount = fixture.calls.history.length;`);
  await until('fixture.waiting("editor:none-1")');
  await textIn(dialog, '[role=status]', '正在读取任务详情');
  await textIn(inline, '.ptdash-inline-foot', '第 2 页');
  await click('关闭', `${dialog} button`);
  await until(`!dom.q("dialog.ptdash-dialog") && document.activeElement === fixture.resultOpener`);
  assert.equal(await evaluate(`dom.q("${inlineResult}") === fixture.resultOpener &&
    dom.q(".ptdash-scroll").scrollTop === fixture.resultsScroll && fixture.calls.history.length === fixture.historyCount`), true);
  await evaluate('fixture.release("editor:none-1")');
  assert.equal(await evaluate('!!dom.q(".ptdash-task-detail")'), false);
  await evaluate(`dom.q("${inlineResult}").click()`);
  await until('dom.q(".ptdash-attachment img")?.naturalWidth === 1');
  await evaluate(`dom.q("${dialog}").close()`);
  await until(`!dom.q("dialog.ptdash-dialog") && document.activeElement === fixture.resultOpener`);
  await click('搜索');
  await textIn(inline, '.ptdash-result-list', '合成顶级任务 一');
  assert.equal(await evaluate('fixture.calls.history.at(-1).before'), null);

  await change(project, '');
  await change(category, 'tasks');
  await change(keyword, '合成笔记');
  await evaluate('fixture.setHold("history:合成笔记")');
  await click('搜索');
  await until('fixture.waiting("history:合成笔记")');
  await change(project, 'alpha');
  await change(keyword, '本地校验');
  await click('搜索');
  await textIn(inline, '.ptdash-result-list', '合成顶级任务 一');
  await evaluate('fixture.release("history:合成笔记")');
  assert.match(await evaluate('dom.text(".ptdash-result-list")'), /合成顶级任务 一/);
  await change(project, '');
  await change(keyword, '合成笔记');
  await evaluate('fixture.setHold("history:合成笔记")');
  await click('搜索');
  await until('fixture.waiting("history:合成笔记")');
  await click('清除筛选');
  await evaluate('fixture.release("history:合成笔记")');
  assert.equal(await evaluate(`!!dom.q("${inline}")`), false);
  assert.equal(await evaluate('document.activeElement.textContent'), '清除筛选');
  await change(project, '');
  await change(keyword, '合成笔记');
  await evaluate('fixture.failOnce("history:合成笔记")');
  await click('搜索');
  await textIn(inline, '[role=alert]', '无法读取');
  assert.equal(await evaluate('fixture.calls.history.at(-1).projectId'), '');
  await click('重试');
  await until('dom.text(".ptdash-result-list")?.includes("合成顶级任务 二")');
  await change(start, date);
  await change(end, `${year - 1}-01-01`);
  await click('搜索');
  await until('dom.text(".ptdash-search [role=alert]")?.includes("不能晚于")');
  assert.equal(await evaluate(`document.activeElement === dom.q("${end}")`), true);
  await click('清除筛选');
  assert.equal(await evaluate(`dom.q('${keyword}').value`), '');
  await evaluate('document.querySelector(".ptdash-day[data-heat=\\"0\\"]").click()');
   await until('dom.text(".ptdash-dialog-body")?.includes("没有符合条件")');
  await click('关闭');
  await until('!dom.q("dialog.ptdash-dialog")');
  await change(keyword, '没有结果的合成查询');
  await click('搜索');
  await textIn(inline, '[role=status]', '没有符合条件');
  await change(keyword, '合成笔记');
  await click('搜索');
  await textIn(inline, '.ptdash-result-list', '合成顶级任务 二');
  await evaluate('dom.q("[data-result-index]").click()');
  await until('!!dom.q(".ptdash-task-detail")');
  await click('在工作台编辑');
  await until('document.activeElement.id === "open-dashboard"');
  assert.deepEqual(await evaluate('fixture.calls.open'), ['none-1']);

  await click('打开仪表盘');
  await until(`!!dom.q("${backDashboard}")`);
  await evaluate(`dom.q("${backDashboard}").click()`);
  await until('dom.text("main h1") === "合成数据工作台" && !dom.q("dialog")');
  assert.equal(await evaluate('document.activeElement.id'), 'open-dashboard');
  win.setContentSize(320, 420);
  await click('打开仪表盘');
  await until('innerWidth <= 320 && !!dom.q(".ptdash-projects")');
  const dashboardAnchor = await verifyChrome(backDashboard, '.ptdash-scroll', '.ptdash-overview');
  await evaluate('dom.q(".ptdash-scroll").scrollTop = 500');
  assert.ok(await evaluate('dom.q(".ptdash-scroll").scrollTop > 0'));
  assert.deepEqual(await rect(backDashboard), dashboardAnchor);
  await evaluate(`dom.q("${backDashboard}").click()`);

  await click('打开设置');
  await until('!!dom.q("#density")');
  assert.equal(await evaluate(`document.activeElement === dom.q("${backSettings}")`), true);
  assert.equal(await evaluate(`dom.q("${backSettings}").getAttribute("aria-label")`), '返回工作台');
  assert.equal(await evaluate('dom.q("[data-settings-back]") === document.activeElement'), true);
  assert.deepEqual(await verifyChrome(backSettings, '#settings-scroll-body', '.settings-heading'), dashboardAnchor);
  await change('#density', 'comfortable');
  await until('!!dom.q("#settings-apply-bar")');
  const applyBar = await rect('#settings-apply-bar');
  await evaluate('dom.q("#settings-scroll-body").scrollTop = 500');
  assert.ok(await evaluate('dom.q("#settings-scroll-body").scrollTop > 0'));
  assert.deepEqual(await rect(backSettings), dashboardAnchor);
  assert.deepEqual(await rect('#settings-apply-bar'), applyBar);
  await evaluate(`dom.q("${backSettings}").focus()`);
  await key('Enter', 13);
  await until('document.activeElement.textContent === "继续编辑"');
  assert.match(await evaluate('dom.text(".settings-panel .draft-notice")'), /尚未应用/);
  await click('继续编辑');
  assert.equal(await evaluate(`document.activeElement === dom.q("${backSettings}")`), true);
  assert.equal(await evaluate('dom.q("#density").value'), 'comfortable');
  await evaluate(`dom.q("${backSettings}").click()`);
  await click('放弃设置并返回');
  await until('document.activeElement.id === "open-settings"');
  assert.deepEqual(await evaluate('fixture.calls.editing'), [true, false]);
}
