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
    for (const name of ['inbox.css', 'dashboard.css']) copyFileSync(join(ui, name), join(scratch, name));
    require('esbuild').buildSync({
      stdin: { contents: `
        import { createRoot } from 'react-dom/client';
        import { Dashboard } from './dashboard';
        const root = createRoot(document.querySelector('#app'));
        const showHome = () => root.render(<main><h1>合成数据工作台</h1><button onClick={showDashboard}>打开仪表盘</button></main>);
        const showDashboard = () => root.render(<><div /><div /><Dashboard projects={window.fixture.projects} onBack={showHome} /></>);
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
      <link rel="stylesheet" href="inbox.css"><link rel="stylesheet" href="dashboard.css">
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
  const calls = { dashboard: [], history: [], editor: [], attachment: [] };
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
  const selectedDay = `.ptdash-day[aria-label^="${date}"]`;
  await until(`dom.q('${selectedDay}')?.getAttribute('aria-label').includes('完成 3')`, 'completion count');
  assert.equal(await evaluate('document.activeElement.textContent'), '任务仪表盘');
  assert.equal(await evaluate('dom.q(".ptdash").scrollWidth === dom.q(".ptdash").clientWidth'), true);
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
  await change(keyword, '子任务备注');
  await change(project, 'beta');
  await change(category, 'subtasks');
  await change(start, date);
  await change(end, date);
  await evaluate('fixture.setHold("history:子任务备注")');
  await click('搜索');
  await until('fixture.waiting("history:子任务备注")');
  assert.match(await evaluate('dom.text(".ptdash-dialog-body")'), /正在读取历史/);
  assert.equal(await evaluate('document.activeElement.textContent'), '历史搜索结果');
  assert.deepEqual(await evaluate('fixture.calls.history.at(-1)'), {
    query: { text: '子任务备注', fromDate: date, toDate: date }, projectId: 'beta', category: 'subtasks', before: null,
  });
  assert.equal(await evaluate(`dom.q('${selectedDay}').focus(); document.activeElement.textContent`), '历史搜索结果');
  await click('关闭');
  assert.equal(await evaluate('document.activeElement.textContent'), '搜索');

  await evaluate(`dom.q('${selectedDay}').click()`);
  await until(`dom.text('.ptdash-result-list')?.includes('合成顶级任务 一')`);
  await evaluate('fixture.release("history:子任务备注")');
  assert.deepEqual(await evaluate('fixture.calls.history.at(-1)'), {
    query: { text: '', fromDate: date, toDate: date }, projectId: null, category: 'tasks', before: null,
  });
  await click('下一页');
  await until(`dom.text('.ptdash-result-list')?.includes('合成顶级任务 二')`);
  assert.equal(await evaluate('fixture.calls.history.at(-1).before'), 'tasks\0' + '1\0synthetic-id');
  await evaluate('fixture.setHold("editor:none-1"); dom.q("[data-result-index]").click()');
  await until('fixture.waiting("editor:none-1")');
  await evaluate('dom.q("dialog").dispatchEvent(new Event("cancel", {cancelable: true}))');
  await evaluate('fixture.release("editor:none-1")');
  assert.match(await evaluate('document.activeElement.textContent'), /合成顶级任务 二/);
  assert.equal(await evaluate('!!dom.q(".ptdash-task-detail")'), false);
  await evaluate('dom.q("[data-result-index]").click()');
  await until('dom.q(".ptdash-attachment img")?.naturalWidth === 1');
  assert.equal(await evaluate('document.activeElement.textContent'), '任务详情');
  assert.match(await evaluate('dom.text(".ptdash-dialog-body")'), /合成顶级任务 二.*已完成.*未归类.*合成笔记/s);
  await click('截图 2');
  await until('dom.q(".ptdash-attachment img")?.alt.endsWith("2")');
  assert.deepEqual(await evaluate('fixture.calls.attachment.at(-1)'), ['none-1', 'second']);
  await click('返回结果');
  assert.match(await evaluate('document.activeElement.textContent'), /合成顶级任务 二/);
  assert.match(await evaluate('dom.text(".ptdash-dialog-foot")'), /第 2 页/);
  await click('上一页');
  await until(`dom.text('.ptdash-result-list')?.includes('合成顶级任务 一')`);
  await evaluate('dom.q("dialog").dispatchEvent(new Event("cancel", {cancelable: true}))');
  assert.equal(await evaluate('document.activeElement.className'), 'ptdash-day');

  await click('搜索');
  await until('dom.text(".ptdash-result-list")?.includes("合成独立查询子任务")');
  assert.match(await evaluate('dom.text(".ptdash-result-list")'), /等待.*随父任务归档/s);
  await evaluate('dom.q("[data-result-index]").click()');
  await until('dom.text(".ptdash-task-detail")?.includes("子任务备注")');
  assert.match(await evaluate('dom.text(".ptdash-task-detail")'), /等待.*未完成.*随父任务归档/s);
  await click('关闭');

  await change(project, '');
  await change(category, 'tasks');
  await change(keyword, '合成笔记');
  await evaluate('fixture.failOnce("history:合成笔记")');
  await click('搜索');
  await until('dom.text(".ptdash-dialog [role=alert]")?.includes("无法读取")');
  assert.equal(await evaluate('fixture.calls.history.at(-1).projectId'), '');
  await click('重试');
  await until('dom.text(".ptdash-result-list")?.includes("合成顶级任务 二")');
  await click('关闭');
  await change(end, `${year - 1}-01-01`);
  await click('搜索');
  await until('dom.text(".ptdash-search [role=alert]")?.includes("不能晚于")');
  await click('清除筛选');
  assert.equal(await evaluate(`dom.q('${keyword}').value`), '');
  await evaluate('document.querySelector(".ptdash-day[data-heat=\\"0\\"]").click()');
  await until('dom.text(".ptdash-dialog-body")?.includes("没有符合条件")');
  await click('关闭');
  await evaluate('dom.q(".ptdash-page-head button").click()');
  await until('dom.text("main h1") === "合成数据工作台" && !dom.q("dialog")');
  win.setContentSize(320, 420);
  await click('打开仪表盘');
  await until('innerWidth <= 320 && !!dom.q(".ptdash-projects")');
  assert.equal(await evaluate('dom.q(".ptdash").scrollWidth === dom.q(".ptdash").clientWidth'), true);
  await evaluate('dom.q(".ptdash").scrollTop = 500');
  assert.equal(await evaluate('dom.q(".ptdash-page-head").getBoundingClientRect().top'), 0);
}
