'use strict';

const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, statSync, readdirSync } = require('node:fs');
const { join, resolve, dirname } = require('node:path');
const { cpus, totalmem, release, version } = require('node:os');
const { createHash } = require('node:crypto');
const { deflateSync, inflateSync } = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');

if (process.platform !== 'win32') throw new Error('Run this smoke test on Windows.');
const scope = process.env.PINTASK_TEST_SCOPE ?? 'full';
assert.ok(['full', 'pt003', 'pt004'].includes(scope), 'PINTASK_TEST_SCOPE must be full, pt003 or pt004');
const evidenceTask = scope === 'pt003' ? 'PT-003' : 'PT-004';
const clipboardOptIn = process.env.PINTASK_TEST_CLIPBOARD === '1';

const exe = resolve(__dirname, '..', 'release', `PinTask-win32-${process.arch}`, 'PinTask.exe');
assert.ok(existsSync(exe), 'Build the portable app first: npm run package:win');
const Store = require(join(dirname(exe), 'resources', 'app', 'dist', 'storage.js')).SqliteCaptureStore;
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFGQAAAAASUVORK5CYII=',
  'base64',
);

async function eventually(fn, label, timeout = 15000) {
  const end = Date.now() + timeout;
  let error;
  while (Date.now() < end) {
    try { return await fn(); } catch (e) { error = e; }
    await delay(150);
  }
  throw new Error(label, { cause: error });
}

async function waitAtLeast(start, milliseconds) {
  while (performance.now() - start < milliseconds) {
    await delay(Math.max(1, Math.ceil(milliseconds - (performance.now() - start))));
  }
}

async function connectCDP(url) {
  assert.match(url, /^ws:\/\/127\.0\.0\.1:\d+\//, 'CDP must stay on loopback');
  const socket = new WebSocket(url);
  const pending = new Map();
  const listeners = new Set();
  let nextId = 0;
  const rejectPending = error => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  };
  socket.addEventListener('message', ({ data }) => {
    let reply;
    try { reply = JSON.parse(data); } catch (error) { rejectPending(error); return; }
    if (reply.id) {
      const request = pending.get(reply.id);
      if (!request) return;
      pending.delete(reply.id);
      clearTimeout(request.timer);
      if (reply.error) request.reject(new Error(`${request.method}: ${JSON.stringify(reply.error)}`));
      else request.resolve(reply.result);
    } else {
      for (const listener of listeners) listener(reply);
    }
  });
  socket.addEventListener('close', () => rejectPending(new Error('CDP socket closed')));
  socket.addEventListener('error', () => rejectPending(new Error('CDP socket error')));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('CDP connection timeout'));
    }, 5000);
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('CDP connection error'));
    }, { once: true });
  });
  return {
    onEvent(listener) { listeners.add(listener); },
    send(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        if (socket.readyState !== WebSocket.OPEN) {
          reject(new Error(`CDP socket not open: ${method}`));
          return;
        }
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP timeout: ${method} (session ${sessionId ?? 'browser'})`));
        }, 15000);
        pending.set(id, { resolve, reject, timer, method });
        try { socket.send(JSON.stringify({ id, method, params, sessionId })); } catch (error) {
          pending.delete(id);
          clearTimeout(timer);
          reject(error);
        }
      });
    },
    close() {
      rejectPending(new Error('CDP connection disposed'));
      socket.close();
    },
  };
}

async function evaluate(cdp, sessionId, expression, contextId) {
  const result = await cdp.send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true, timeout: 10000, contextId,
  }, sessionId);
  if (result.exceptionDetails) {
    const details = result.exceptionDetails;
    throw new Error(`Renderer evaluation failed: ${details.exception?.description ?? details.text}\n${JSON.stringify(details)}`);
  }
  assert.notEqual(result.result.subtype, 'error', 'CDP returned a renderer error');
  return result.result.value;
}

function stopOwnedProcess(child) {
  if (!child.pid || child.exitCode !== null) return;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $process = Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue
    if ($process) {
      if (-not $process.CloseMainWindow() -or -not $process.WaitForExit(3000)) {
        Stop-Process -Id ${child.pid} -ErrorAction Stop
      }
    }
  `], { windowsHide: true, timeout: 10000, env: { ...process.env, TEMP: temp, TMP: temp } });
}

async function withApp(profileName, run, { inspectMain = false } = {}) {
  assert.ok(!inspectMain || clipboardOptIn, 'Main inspector is only enabled for authorized synthetic clipboard tests');
  const profile = join(temp, profileName);
  mkdirSync(profile, { recursive: true });
  const child = spawn(exe, [
    `--user-data-dir=${profile}`, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    ...(inspectMain ? ['--inspect=127.0.0.1:0'] : []),
  ], {
    stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    env: { ...process.env, TEMP: profile, TMP: profile },
  });
  let stderr = '';
  let spawnError;
  let cdp;
  let mainCDP;
  const expectedMainDiagnostics = [];
  const expectedTaskErrors = [];
  const remoteRequests = [];
  const rendererErrors = [];
  const recordRendererError = error => {
    if (error.method === 'Runtime.consoleAPICalled' && error.details.type === 'error') {
      const args = error.details.args;
      const expected = expectedTaskErrors.find(item => item.active && item.observed === 0 &&
        error.sessionId === item.sessionId &&
        args.length === 2 && args[0].value === 'PinTask task command failed' &&
        args[1].type === 'object' && args[1].subtype === 'error' &&
        args[1].description?.split(/\r?\n/)[0] === item.errorFirstLine);
      if (expected) {
        expected.observed++;
        evidence.pt004.expectedRendererDiagnostics.push({ profile: profileName, ...expected, active: undefined });
        return;
      }
    }
    rendererErrors.push(error);
    evidence.rendererErrors.push({ profile: profileName, ...error });
  };
  const sessions = new Map();
  child.on('error', error => { spawnError = error; });
  child.stderr.setEncoding('utf8').on('data', data => {
    stderr += data;
    if (stderr.length > 1024 * 1024) {
      recordRendererError({ method: 'Harness.stderrOverflow', details: 'Owned app diagnostics exceeded 1 MiB; evidence would be incomplete.' });
      stderr = stderr.slice(-1024 * 1024);
    }
  });
  try {
    const endpoint = await eventually(async () => {
      if (spawnError) throw spawnError;
      const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/);
      const portFile = join(profile, 'DevToolsActivePort');
      const port = match?.[1] || (existsSync(portFile) && readFileSync(portFile, 'utf8').split(/\r?\n/)[0]);
      assert.ok(port, `No CDP port, process exit = ${child.exitCode}, stderr = ${stderr}`);
      const origin = `http://127.0.0.1:${port}`;
      const response = await fetch(`${origin}/json/version`, { signal: AbortSignal.timeout(3000) });
      assert.equal(response.status, 200);
      const browser = await response.json();
      return { origin, url: browser.webSocketDebuggerUrl };
    }, `Start packaged app (${profileName})`);
    cdp = await connectCDP(endpoint.url);
    cdp.onEvent(({ method, params, sessionId }) => {
      const session = Array.from(sessions.values()).find(value => value.id === sessionId);
      if (method === 'Runtime.executionContextCreated') {
        session?.contexts.set(params.context.id, params.context);
      } else if (method === 'Runtime.executionContextDestroyed') {
        session?.contexts.delete(params.executionContextId);
      } else if (method === 'Runtime.executionContextsCleared') {
        session?.contexts.clear();
      } else if (method === 'Network.requestWillBeSent' && !/^(?:file|data|blob):|^about:blank$/i.test(params.request.url)) {
        remoteRequests.push({ sessionId, url: params.request.url, type: params.type });
      } else if (method === 'Runtime.exceptionThrown' ||
                 (method === 'Runtime.consoleAPICalled' && params.type === 'error') ||
                 (method === 'Log.entryAdded' && params.entry.level === 'error') ||
                 method === 'Target.targetCrashed' || method === 'Inspector.targetCrashed') {
        recordRendererError({ timestamp: new Date().toISOString(), method, sessionId, details: params });
      }
    });
    const getPages = async () => {
      const response = await fetch(`${endpoint.origin}/json/list`, { signal: AbortSignal.timeout(3000) });
      assert.equal(response.status, 200);
      return (await response.json()).filter(page => page.type === 'page');
    };
    const page = await eventually(async () => {
      const pages = await getPages();
      const page = pages.find(page => page.url.includes('ui/index.html'));
      assert.ok(page);
      return page;
    }, `Start packaged app (${profileName})`);
    const sessionFor = async target => {
      let session = sessions.get(target.id);
      if (!session) {
        const attached = await cdp.send('Target.attachToTarget', { targetId: target.id, flatten: true });
        session = { id: attached.sessionId, contexts: new Map(), ready: false };
        sessions.set(target.id, session);
        // Do not create inspector worlds in Electron's provisional about:blank document.
        await eventually(async () => {
          assert.equal(await evaluate(cdp, session.id,
            "document.readyState === 'complete' && typeof window.pinTask === 'object'"), true);
        }, `Wait for loaded local renderer ${target.id}`);
        // Runtime.enable replays buffered console messages, including startup errors.
        await cdp.send('Runtime.enable', {}, session.id);
        await cdp.send('Log.enable', {}, session.id);
        await cdp.send('Network.enable', {}, session.id);
        session.ready = true;
      }
      assert.ok(session.ready, `Renderer observer unavailable for ${target.id}`);
      return session;
    };
    let lastMetricsRead = -Infinity;
    const app = {
      pid: child.pid,
      getPages,
      evaluate: async (expression, target = page) => evaluate(cdp, (await sessionFor(target)).id, expression),
      async observeInboxLayout(width, height) {
        const session = await sessionFor(page);
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width, height, deviceScaleFactor: 1, mobile: false,
        }, session.id);
        try {
          const layout = await app.evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
            const preview = document.querySelector('.preview-pane').getBoundingClientRect();
            const list = document.querySelector('.inbox-pane').getBoundingClientRect();
            resolve({
              width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth,
              preview: { x: preview.x, y: preview.y, width: preview.width, right: preview.right },
              list: { x: list.x, y: list.y, width: list.width, right: list.right },
              imageDecoded: document.getElementById('image')?.naturalWidth > 0,
            });
          })))`);
          assert.equal(layout.width, width);
          assert.ok(layout.scrollWidth <= width, 'Inbox must not overflow horizontally');
          assert.ok(layout.preview.width > 0 && layout.preview.x >= 0 && layout.preview.right <= width);
          assert.ok(layout.list.width > 0 && layout.list.x >= 0 && layout.list.right <= width);
          assert.equal(layout.imageDecoded, true);
          if (width <= 720) assert.ok(layout.preview.y > layout.list.y, 'Compact layout must stack the preview');
          else assert.equal(layout.preview.y, layout.list.y, 'Desktop layout must show side-by-side panes');
          if (process.env.PINTASK_EVIDENCE_DIR) {
            const directory = resolve(process.env.PINTASK_EVIDENCE_DIR);
            mkdirSync(directory, { recursive: true });
            const filename = join(directory, `${profileName.startsWith('pt004-') ? 'pt004' : 'pt003'}-inbox-${width}-${evidence.startedAt.replace(/[:.]/g, '-')}.png`);
            const screenshot = await cdp.send('Page.captureScreenshot', { format: 'png' }, session.id);
            writeFileSync(filename, Buffer.from(screenshot.data, 'base64'), { flag: 'wx' });
            layout.syntheticScreenshot = filename;
          }
          return layout;
        } finally {
          await cdp.send('Emulation.clearDeviceMetricsOverride', {}, session.id);
        }
      },
      async getMetrics() {
        await waitAtLeast(lastMetricsRead, 100);
        const metrics = await app.evaluate('window.pinTask.readRiskMetrics()');
        lastMetricsRead = performance.now();
        return metrics;
      },
      assertRendererHealthy() {
        assert.deepEqual(rendererErrors, [], 'Renderer errors/crashes or CDP observer failures');
        assert.doesNotMatch(stderr, /PinTask pin renderer exited|PinTask pin operation failed|Stored image failed to decode/);
        assert.equal(child.exitCode, null, 'Packaged app exited unexpectedly');
      },
      async withExpectedTaskError(command, diagnostic, run) {
        assert.ok(['create-text-task', 'update-task'].includes(command), 'Only deliberate task-save failures may be expected');
        const expected = {
          command, diagnostic, observed: 0, active: true,
          sessionId: (await sessionFor(page)).id,
          errorFirstLine: `Error: Error invoking remote method 'pintask:${command}': Error: ${diagnostic}`,
        };
        expectedTaskErrors.push(expected);
        try {
          const result = await run();
          await eventually(() => assert.equal(expected.observed, 1), `Observe exact ${command}/${diagnostic} renderer diagnostic`);
          app.assertPt003Healthy();
          return result;
        } finally {
          expected.active = false;
        }
      },
      async evaluateMain(expression) {
        assert.ok(inspectMain && clipboardOptIn, 'System clipboard access requires explicit opt-in');
        if (!mainCDP) {
          const url = await eventually(() => {
            const match = stderr.match(/Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/);
            assert.ok(match, `No loopback main-process inspector URL: ${stderr}`);
            return match[1];
          }, 'Discover owned Electron main-process inspector');
          mainCDP = await connectCDP(url);
        }
        return evaluate(mainCDP, undefined, `(() => {
          const require = process.getBuiltinModule('module').createRequire(process.execPath);
          return (${expression});
        })()`);
      },
      expectMainDiagnostic(prefix, detail) {
        expectedMainDiagnostics.push({ prefix, detail, observed: false });
      },
      assertPt003Healthy() {
        app.assertRendererHealthy();
        assert.deepEqual(remoteRequests, [], 'Local renderer must not request remote resources');
        for (const line of stderr.split(/\r?\n/).filter(line => /^PinTask\b/.test(line))) {
          const expected = expectedMainDiagnostics.find(item => line.startsWith(item.prefix) && line.includes(item.detail));
          assert.ok(expected, `Unexpected production main-process diagnostic: ${line}`);
          expected.observed = true;
        }
      },
      assertExpectedMainDiagnostics() {
        app.assertPt003Healthy();
        for (const item of expectedMainDiagnostics) {
          assert.equal(item.observed, true, `Expected main-process diagnostic was not observed: ${item.prefix}`);
        }
        evidence.pt003.expectedMainDiagnostics = [
          ...evidence.pt003.expectedMainDiagnostics.filter(item => item.profile !== profileName),
          ...expectedMainDiagnostics.map(item => ({
            profile: profileName, ...item,
            occurrences: stderr.split(/\r?\n/).filter(line => line.startsWith(item.prefix) && line.includes(item.detail)).length,
          })),
        ];
      },
      async inspectIsolation(target) {
        const session = await sessionFor(target);
        const isolated = Array.from(session.contexts.values()).find(context =>
          context.name === 'Electron Isolated Context' && context.auxData?.isDefault === false);
        assert.ok(isolated, 'Pin must have a separate Electron isolated preload context');
        const flags = await evaluate(cdp, session.id, `({
          sandboxed: typeof process === 'undefined' ? undefined : process.sandboxed,
          contextIsolated: typeof process === 'undefined' ? undefined : process.contextIsolated
        })`, isolated.id);
        // Sandboxed preload globals may be wrapper parameters, not world globals.
        const packagedPins = readFileSync(join(dirname(exe), 'resources', 'app', 'dist', 'pins.js'), 'utf8');
        const preferences = [...packagedPins.matchAll(/webPreferences:\s*\{([^}]+)\}/g)];
        assert.equal(preferences.length, 1, 'Expected one explicit packaged pin webPreferences definition');
        assert.match(preferences[0][1], /\bsandbox:\s*true\b/, 'Packaged pin constructor must enable sandbox');
        assert.match(preferences[0][1], /\bcontextIsolation:\s*true\b/, 'Packaged pin constructor must enable context isolation');
        assert.match(preferences[0][1], /\bnodeIntegration:\s*false\b/, 'Packaged pin constructor must disable Node integration');
        if (flags.sandboxed !== undefined) assert.equal(flags.sandboxed, true, 'Pin preload must be sandboxed');
        if (flags.contextIsolated !== undefined) assert.equal(flags.contextIsolated, true, 'Pin preload must be context isolated');
        if (flags.sandboxed === undefined) {
          const limitation = 'Direct runtime sandbox process flag UNVERIFIED: sandbox preload process is not a world global. Packaged sandbox:true/contextIsolation:true/nodeIntegration:false and the live isolated context/no-require boundary are checked.';
          if (!evidence.unverified.includes(limitation)) evidence.unverified.push(limitation);
          console.log(limitation);
        }
        const globals = await app.evaluate('({require: typeof require, process: typeof process, ipc: typeof window.ipcRenderer})', target);
        assert.deepEqual(globals, { require: 'undefined', process: 'undefined', ipc: 'undefined' });
        return {
          packagedConstructor: { sandbox: true, contextIsolation: true, nodeIntegration: false },
          runtimePreloadFlags: flags,
          runtimePreloadFlagsExposed: flags.sandboxed !== undefined && flags.contextIsolated !== undefined,
          isolatedContext: true, globals,
        };
      },
    };
    const getState = () => eventually(async () => {
      const state = await app.evaluate(`JSON.stringify({
        status: document.getElementById('status')?.textContent,
        warning: document.getElementById('shortcut-warning')?.hidden === false,
        shortcut: document.getElementById('shortcut')?.textContent,
        imageSrc: document.getElementById('image')?.getAttribute('src') ?? null,
        width: document.getElementById('image')?.naturalWidth,
      })`);
      const parsed = JSON.parse(state);
      assert.match(parsed.shortcut, /Ctrl/);
      return parsed;
    }, 'Wait for renderer state');
    await run(profile, getState, app);
  } finally {
    mainCDP?.close();
    cdp?.close();
    stopOwnedProcess(child);
    if (child.pid && !spawnError) {
      await eventually(() => assert.notEqual(child.exitCode, null), 'Wait for app exit', 5000);
    }
  }
}

const evidence = {
  task: evidenceTask,
  scope,
  acceptance: [
    ...(scope !== 'pt004' ? ['AC-01', 'M1 20 actual keypresses, P95 <= 3000ms'] : []),
    ...(scope !== 'pt003' ? ['AC-02', 'R02 task details, pure text and inbox organization'] : []),
    ...(scope === 'full' ? ['M0 desktop/resource risk regression'] : []),
  ],
  regressionTasks: scope === 'full' ? ['PT-001', 'PT-002', 'PT-003'] : [],
  regressionScope: scope === 'full'
    ? 'All existing PT-001/PT-002/PT-003 checks, focus rules and resource samples retained; PT-004 added.'
    : `${evidenceTask} only; other task regressions NOT run in this iteration.`,
  startedAt: new Date().toISOString(),
  status: 'running',
  resourceBudget: 'Not assessed; owner must decide the acceptable budget.',
  environment: {
    platform: process.platform, arch: process.arch, node: process.versions.node,
    osReleaseAndBuild: release(), osVersion: version(),
    logicalCpuCores: cpus().length, cpuModels: [...new Set(cpus().map(cpu => cpu.model))],
    physicalMemoryMiB: totalmem() / 1024 ** 2,
    executable: 'release\\PinTask-win32-' + process.arch + '\\PinTask.exe',
    executableBytes: statSync(exe).size,
    packagedCodeSha256: Object.fromEntries(['main.js', 'pins.js', 'preload.js', 'storage.js'].map(file =>
      [file, createHash('sha256').update(readFileSync(join(dirname(exe), 'resources', 'app', 'dist', file))).digest('hex')])),
    packagedUiSha256: Object.fromEntries(['index.html', 'inbox.js', 'inbox.css', 'pin.html', 'pin.js', 'pin.css'].map(file =>
      [file, createHash('sha256').update(readFileSync(join(dirname(exe), 'resources', 'app', 'ui', file))).digest('hex')])),
    sourceSha256: Object.fromEntries([
      'scripts\\smoke-windows.cjs', 'src\\main.ts', 'src\\preload.ts', 'src\\protocol.ts', 'src\\storage.ts',
      'src\\tasks.ts', 'ui\\inbox.tsx', 'ui\\task-editor.tsx', 'ui\\inbox.css',
    ].filter(file => existsSync(resolve(__dirname, '..', file))).map(file =>
      [file, createHash('sha256').update(readFileSync(resolve(__dirname, '..', file))).digest('hex')])),
  },
  measurement: {
    cpu: 'Sum of Electron raw per-process cpu.percentCPUUsage; NOT machine CPU percent.',
    polling: 'Idle app after full image decode, with loopback CDP/restricted IPC metric polling; harness/helper CPU and memory are excluded.',
    workingSet: 'Sum of per-process workingSetKiB / 1024, MiB; shared pages are double-counted.',
    privateMemory: 'Sum of privateKiB / 1024, MiB, only when defined for every process.',
    warmupMilliseconds: 10000, minimumSampleIntervalMilliseconds: 1000, samplesPerScenario: 30,
  },
  images: [],
  checks: [],
  scenarios: [],
  rendererErrors: [],
  nativeForeground: [],
  pt003: {
    clipboardOptIn,
    clipboardPolicy: 'Default: no clipboard reads/writes or injected keys. Opt-in: overwrite only with synthetic images/text; never read or back up the original clipboard, never restore it.',
    images: [], keypresses: [], failures: [], expectedMainDiagnostics: [],
    performance: { status: 'unverified', reason: 'Twenty actual successful keypress measurements have not completed.' },
  },
  pt004: {
    policy: 'Synthetic isolated profiles only. Never open a valid source URL. No main inspector, clipboard or injected keys used by PT-004 checks.',
    expectedRendererDiagnostics: [], failures: [], layouts: [],
    incomingCaptureWhileDirty: {
      status: 'unverified',
      reason: 'Requires the main agent authorized capture/inspector run; no test IPC or clipboard access added.',
    },
    validSourceOpening: { status: 'unverified', reason: 'User confirmation and external browser launch intentionally not exercised.' },
  },
  unverified: [
    'External-app continuous input is not automated; no foreground window is activated. Opt-in sends only the approved capture shortcut, never arbitrary text. Read-only HWND comparisons are not proof of uninterrupted typing.',
    'Physical mixed-DPI dual displays and actual external-monitor unplug/reconnect require owner hardware checks; this harness does not mock unplug.',
    'macOS Retina/external displays, Spaces, fullscreen and non-focus display were not tested on Windows.',
  ],
};

const temp = mkdtempSync(join(resolve(__dirname, '..'), '.pintask-smoke-'));

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc >>> 0;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, bytes) {
  const name = Buffer.from(type, 'ascii');
  const chunk = Buffer.alloc(12 + bytes.length);
  chunk.writeUInt32BE(bytes.length, 0);
  name.copy(chunk, 4);
  bytes.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + bytes.length)), 8 + bytes.length);
  return chunk;
}

function syntheticPng(width, height, index) {
  const scanlines = Buffer.alloc((width * 3 + 1) * height);
  let random = (0x13579bdf + index * 0x10203) >>> 0;
  for (let y = 0; y < height; y++) {
    let offset = y * (width * 3 + 1) + 1;
    for (let x = 0; x < width; x++) {
      random ^= random << 13;
      random ^= random >>> 17;
      random ^= random << 5;
      const noise = random & 7;
      const header = y < 70;
      const sidebar = x < 180;
      const card = x > 210 && x < width * 0.64 && y > 110 && y % 180 < 150;
      const text = card && (y % 28 < 3) && (x % 230 < 140 + index * 3);
      const chart = x > width * 0.68 && y > 150 &&
        y > height - 130 - ((x * (index + 3)) % Math.floor(height * 0.55));
      const base = header ? 35 : sidebar ? 58 : text ? 90 : card ? 228 : 245;
      scanlines[offset++] = chart ? 50 + ((random >>> 8) & 127) : base - noise;
      scanlines[offset++] = chart ? 90 + ((random >>> 16) & 127) : Math.max(0, base - noise - index % 12);
      scanlines[offset++] = chart ? 100 + ((random >>> 24) & 127) : Math.max(0, base - noise - index % 17);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(scanlines, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function seedResources() {
  const profile = join(temp, 'resources');
  mkdirSync(profile, { recursive: true });
  const store = new Store(join(profile, 'captures.sqlite'));
  const sizes = [[1280, 720], [1600, 900], [900, 1200], [1920, 1080]];
  const images = [];
  try {
    for (let index = 0; index < 20; index++) {
      const [width, height] = sizes[index % sizes.length];
      const png = syntheticPng(width, height, index);
      const record = {
        id: `pt002-synthetic-${String(index + 1).padStart(2, '0')}`,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
        width, height, png,
      };
      store.save(record);
      const saved = store.get(record.id);
      assert.deepEqual(Buffer.from(saved.png), png, 'Seed must preserve exact generated bytes');
      images.push({ ...record, sha256: createHash('sha256').update(png).digest('hex') });
    }
    assert.equal(store.recent().length, 20);
  } finally { store.close(); }
  assert.equal(new Set(images.map(image => image.sha256)).size, 20, 'All images must be distinct');
  evidence.images = images.map(({ png, ...image }) => ({ ...image, pngBytes: png.length, generator: 'deterministic synthetic dashboard, RGB8 PNG/zlib/CRC32' }));
  return images;
}

function validateMetrics(metrics, validateCpu = false) {
  assert.equal(metrics.platform, 'win32');
  assert.equal(metrics.arch, process.arch);
  assert.ok(Number.isFinite(Date.parse(metrics.timestamp)), 'Metrics timestamp is required');
  assert.ok(metrics.electron && Number.isInteger(metrics.logicalProcessors) && metrics.logicalProcessors > 0);
  assert.ok(Array.isArray(metrics.processes) && metrics.processes.length > 0, 'Per-process metrics are required');
  assert.equal(new Set(metrics.processes.map(process => process.pid)).size, metrics.processes.length);
  for (const process of metrics.processes) {
    assert.ok(Number.isInteger(process.pid) && process.pid > 0 && typeof process.type === 'string');
    for (const field of ['cpuPercent', 'workingSetKiB']) {
      // Startup CPU deltas can be negative; only the post-warmup samples are resource evidence.
      assert.ok(Number.isFinite(process[field]) &&
        (field === 'cpuPercent' && !validateCpu || process[field] >= 0),
        `Invalid ${field} for PID ${process.pid}: ${JSON.stringify(process)}`);
    }
    if (process.privateKiB !== undefined) {
      assert.ok(Number.isFinite(process.privateKiB) && process.privateKiB >= 0, `Invalid private memory for PID ${process.pid}`);
    }
  }
  assert.ok(metrics.displays.length > 0, 'Display/work-area observations are required');
  for (const display of metrics.displays) {
    assert.ok(Number.isFinite(display.id) && Number.isFinite(display.scaleFactor) && display.scaleFactor > 0);
    for (const coordinate of ['x', 'y', 'width', 'height']) assert.ok(Number.isFinite(display.workArea[coordinate]));
    assert.ok(display.workArea.width > 0 && display.workArea.height > 0);
  }
  assert.equal(new Set(metrics.pins.map(pin => pin.id)).size, metrics.pins.length);
  for (const pin of metrics.pins) {
    assert.equal(typeof pin.id, 'string');
    for (const flag of ['visible', 'focused', 'alwaysOnTop']) assert.equal(typeof pin[flag], 'boolean');
    for (const coordinate of ['x', 'y', 'width', 'height']) assert.ok(Number.isFinite(pin.bounds[coordinate]));
    assert.ok(pin.bounds.width > 0 && pin.bounds.height > 0);
  }
  return metrics;
}

async function pinPages(app, expectedIds) {
  return eventually(async () => {
    const pages = (await app.getPages()).filter(page => page.url.includes('ui/pin.html'));
    assert.equal(pages.length, expectedIds.length, 'Unexpected number of actual pin renderer pages');
    const entries = await Promise.all(pages.map(async page => {
      const state = await app.evaluate('window.pinTask.readPinState()', page);
      assert.ok(expectedIds.includes(state.id), `Unexpected pin ${state.id}`);
      return [state.id, page];
    }));
    assert.equal(new Set(entries.map(([id]) => id)).size, expectedIds.length, 'Duplicate pin renderer');
    return new Map(entries);
  }, 'Discover all expected pin renderers');
}

async function decodedImages(app, images, pages) {
  const observations = await Promise.all(images.map(image => eventually(async () => {
    const observation = await app.evaluate(`(async () => {
      const image = document.getElementById('pin-image');
      if (!image || !image.getAttribute('src')) return { ready: false };
      await image.decode();
      const apiDataUrl = await window.pinTask.readPinImage();
      const prefix = 'data:image/png;base64,';
      if (!apiDataUrl.startsWith(prefix)) throw new Error('Invalid stored PNG data URL');
      const bytes = Uint8Array.from(atob(apiDataUrl.slice(prefix.length)), char => char.charCodeAt(0));
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      return {
        id: (await window.pinTask.readPinState()).id,
        complete: image.complete, width: image.naturalWidth, height: image.naturalHeight,
        domMatchesApi: image.src === apiDataUrl, pngBytes: bytes.length,
        sha256: Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join(''),
        errorVisible: document.getElementById('pin-error').hidden === false
      };
    })()`, pages.get(image.id));
    assert.notEqual(observation.ready, false, 'Pin image not loaded yet');
    assert.equal(observation.id, image.id);
    assert.equal(observation.complete, true);
    assert.equal(observation.errorVisible, false, `Visible renderer error for ${image.id}`);
    assert.equal(observation.width, image.width);
    assert.equal(observation.height, image.height);
    assert.equal(observation.pngBytes, image.png.length, 'Pin IPC must preserve original PNG byte length');
    assert.equal(observation.sha256, image.sha256, 'Pin IPC must preserve original PNG byte hash');
    assert.equal(observation.domMatchesApi, true, 'Decoded DOM image must use exact saved IPC image bytes');
    return { id: image.id, width: observation.width, height: observation.height, decoded: true, sha256: image.sha256 };
  }, `Decode and verify exact image ${image.id}`)));
  app.assertRendererHealthy();
  return observations;
}

async function assertPins(app, images, visible, validateCpu = false, checkFocus = true) {
  const metrics = validateMetrics(await app.getMetrics(), validateCpu);
  assert.deepEqual(metrics.pins.map(pin => pin.id).sort(), images.map(image => image.id).sort());
  for (const pin of metrics.pins) {
    assert.equal(pin.visible, visible, `Wrong visibility for ${pin.id}`);
    if (checkFocus) assert.equal(pin.focused, false, `showInactive must not focus ${pin.id}`);
  }
  return metrics;
}

function summary(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    mean: values.reduce((sum, value) => sum + value, 0) / values.length,
    median: (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2,
    max: sorted.at(-1),
  };
}

async function sampleResources(app, images, label) {
  const pages = await pinPages(app, images.map(image => image.id));
  const decoded = await decodedImages(app, images, pages);
  const scenario = {
    label, visiblePinCount: images.length, decodedImageCount: decoded.length, decoded,
    samples: [], discardedInitialCpuSample: true,
    warmupStartedAt: new Date().toISOString(),
  };
  evidence.scenarios.push(scenario);
  // Focus is checked at display commands; later deliberate user focus is recorded, not called a focus steal.
  await assertPins(app, images, true, false, false); // Discard initial CPU observation.
  const warmupStart = performance.now();
  await waitAtLeast(warmupStart, 10000);
  scenario.actualWarmupMilliseconds = performance.now() - warmupStart;
  assert.ok(scenario.actualWarmupMilliseconds >= 10000, 'Warmup must last at least ten seconds after decoding');
  let previous = performance.now();
  let previousTimestamp;
  for (let index = 0; index < 30; index++) {
    await waitAtLeast(previous, 1005);
    const start = performance.now();
    assert.ok(start - previous >= 1000, 'Resource sample interval must be at least one second');
    const metrics = await assertPins(app, images, true, true, false);
    const timestamp = Date.parse(metrics.timestamp);
    if (previousTimestamp !== undefined) {
      assert.ok(timestamp - previousTimestamp >= 1000, 'App-side metric timestamps must be at least one second apart');
    }
    app.assertRendererHealthy();
    const privateDefined = metrics.processes.every(process => process.privateKiB !== undefined);
    scenario.samples.push({
      index: index + 1, intervalMilliseconds: start - previous, ...metrics,
      electronRawSumCpuPercent: metrics.processes.reduce((sum, process) => sum + process.cpuPercent, 0),
      aggregateWorkingSetMiB: metrics.processes.reduce((sum, process) => sum + process.workingSetKiB, 0) / 1024,
      aggregatePrivateMiB: privateDefined ? metrics.processes.reduce((sum, process) => sum + process.privateKiB, 0) / 1024 : null,
    });
    previous = performance.now();
    previousTimestamp = timestamp;
  }
  const finalDecoded = await decodedImages(app, images, await pinPages(app, images.map(image => image.id)));
  assert.equal(finalDecoded.length, images.length);
  scenario.summary = {
    electronRawSumCpuPercent: summary(scenario.samples.map(sample => sample.electronRawSumCpuPercent)),
    aggregateWorkingSetMiB: summary(scenario.samples.map(sample => sample.aggregateWorkingSetMiB)),
    aggregatePrivateMiB: scenario.samples.every(sample => sample.aggregatePrivateMiB !== null)
      ? summary(scenario.samples.map(sample => sample.aggregatePrivateMiB)) : null,
  };
  const byProcess = new Map();
  for (const sample of scenario.samples) {
    for (const process of sample.processes) {
      const key = `${process.pid}:${process.type}`;
      if (!byProcess.has(key)) byProcess.set(key, []);
      byProcess.get(key).push(process);
    }
  }
  scenario.perProcess = Array.from(byProcess.values(), observations => ({
    pid: observations[0].pid, type: observations[0].type, observations: observations.length,
    cpuPercent: summary(observations.map(process => process.cpuPercent)),
    workingSetMiB: summary(observations.map(process => process.workingSetKiB / 1024)),
    privateMiB: observations.every(process => process.privateKiB !== undefined)
      ? summary(observations.map(process => process.privateKiB / 1024)) : null,
  }));
  scenario.rendererErrorCount = 0;
  console.log(`${label}: ${JSON.stringify({ decodedImageCount: decoded.length, ...scenario.summary })}; resource budget NOT assessed.`);
}

async function expectRejected(app, expression, pattern, target) {
  const result = await app.evaluate(`(async () => {
    try { await (${expression}); return { rejected: false }; }
    catch (error) { return { rejected: true, message: String(error?.message ?? error) }; }
  })()`, target);
  assert.equal(result.rejected, true, `Restricted/invalid API unexpectedly accepted: ${expression}`);
  assert.match(result.message, pattern, `Unexpected rejection details for ${expression}`);
  evidence.checks.push({ expression, rejected: true, message: result.message });
}

function foregroundSnapshot() {
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PinTaskForeground {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
}
'@
    $hwnd = [PinTaskForeground]::GetForegroundWindow()
    [uint32]$foregroundPid = 0
    [void][PinTaskForeground]::GetWindowThreadProcessId($hwnd, [ref]$foregroundPid)
    @{ hwnd = $hwnd.ToInt64().ToString(); pid = $foregroundPid } | ConvertTo-Json -Compress
  `], {
    encoding: 'utf8', windowsHide: true, timeout: 15000,
    env: { ...process.env, TEMP: temp, TMP: temp },
  });
  return JSON.parse(output.trim());
}

function assertForegroundPreserved(app, before, label) {
  const after = foregroundSnapshot();
  evidence.nativeForeground.push({ action: label, before, after, passiveReadOnly: true });
  if (before.hwnd === after.hwnd && before.pid === after.pid) return;
  assert.notEqual(after.pid, app.pid, `${label} must not activate a PinTask test window`);
  evidence.unverified.push(`${label}: foreground changed between external windows during the passive check; exact HWND preservation is unverified for this operation.`);
}

function pinWindowSnapshot(pid, mainTitle, pinTitle, action = 'read') {
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class PinTaskWindowProbe {
  public delegate bool EnumCallback(IntPtr hwnd, IntPtr parameter);
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumCallback callback, IntPtr parameter);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll", EntryPoint="GetWindowLongW")] public static extern int GetWindowLong(IntPtr hwnd, int index);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, uint attribute, out int value, int size);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hwnd, uint command);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hwnd, int command);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);
  public static IntPtr FindOwnedWindow(uint owner, string expectedTitle) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hwnd, parameter) => {
      uint pid;
      GetWindowThreadProcessId(hwnd, out pid);
      if (pid == owner) {
        var title = new StringBuilder(256);
        GetWindowText(hwnd, title, title.Capacity);
        if (title.ToString() == expectedTitle) { found = hwnd; return false; }
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static string DescribeWindows(uint owner) {
    var result = new StringBuilder();
    EnumWindows((hwnd, parameter) => {
      uint pid;
      GetWindowThreadProcessId(hwnd, out pid);
      if (pid == owner) {
        var title = new StringBuilder(256);
        GetWindowText(hwnd, title, title.Capacity);
        result.Append(hwnd.ToInt64()).Append(": ").Append(title).Append("; ");
      }
      return true;
    }, IntPtr.Zero);
    return result.ToString();
  }
}
'@
    $main = [PinTaskWindowProbe]::FindOwnedWindow(${pid}, '${mainTitle}')
    $pin = [PinTaskWindowProbe]::FindOwnedWindow(${pid}, '${pinTitle}')
    foreach ($hwnd in @($main, $pin)) {
      if ($hwnd -eq [IntPtr]::Zero) {
        throw ('Synthetic window not found: main=' + $main + ' pin=' + $pin + ' owned=' + [PinTaskWindowProbe]::DescribeWindows(${pid}))
      }
      [uint32]$windowPid = 0
      [void][PinTaskWindowProbe]::GetWindowThreadProcessId($hwnd, [ref]$windowPid)
      if ($windowPid -ne ${pid}) { throw 'Refusing to manipulate a window outside the isolated test process' }
    }
    if ('${action}' -eq 'cover' -or '${action}' -eq 'cover-topmost') {
      [void][PinTaskWindowProbe]::ShowWindowAsync($main, 4)
      Start-Sleep -Milliseconds 100
      $rect = New-Object PinTaskWindowProbe+Rect
      if (-not [PinTaskWindowProbe]::GetWindowRect($main, [ref]$rect)) { throw 'Main bounds unavailable' }
      if ('${action}' -eq 'cover-topmost' -and
          -not [PinTaskWindowProbe]::SetWindowPos($main, [IntPtr](-1), 0, 0, 0, 0, 0x613)) {
        throw 'Could not create an isolated topmost occluder'
      }
      if (-not [PinTaskWindowProbe]::SetWindowPos($pin, $main, $rect.Left + 40, $rect.Top + 100, 320, 220, 0x610)) {
        throw 'Could not position synthetic pin behind its own main window'
      }
    } elseif ('${action}' -eq 'minimize') {
      [void][PinTaskWindowProbe]::ShowWindowAsync($pin, 6)
    } elseif ('${action}' -eq 'normalize-main') {
      if (-not [PinTaskWindowProbe]::SetWindowPos($main, [IntPtr](-2), 0, 0, 0, 0, 0x613)) {
        throw 'Could not restore isolated main window z-order'
      }
    }
    $rect = New-Object PinTaskWindowProbe+Rect
    if (-not [PinTaskWindowProbe]::GetWindowRect($pin, [ref]$rect)) { throw 'Pin bounds unavailable' }
    $point = New-Object PinTaskWindowProbe+Point
    $point.X = [int](($rect.Left + $rect.Right) / 2)
    $point.Y = [int](($rect.Top + $rect.Bottom) / 2)
    $hit = [PinTaskWindowProbe]::GetAncestor([PinTaskWindowProbe]::WindowFromPoint($point), 2)
    $above = [PinTaskWindowProbe]::GetWindow($pin, 3)
    [int]$cloaked = 0
    if ([PinTaskWindowProbe]::DwmGetWindowAttribute($pin, 14, [ref]$cloaked, 4) -ne 0) { throw 'Window cloak state unavailable' }
    $mainAbove = $false
    while ($above -ne [IntPtr]::Zero) {
      if ($above -eq $main) { $mainAbove = $true; break }
      $above = [PinTaskWindowProbe]::GetWindow($above, 3)
    }
    @{
      pin = $pin.ToInt64().ToString()
      visible = [PinTaskWindowProbe]::IsWindowVisible($pin)
      minimized = [PinTaskWindowProbe]::IsIconic($pin)
      mainAbovePin = $mainAbove
      centerHitsPin = $hit -eq $pin
      mainTopmost = ([PinTaskWindowProbe]::GetWindowLong($main, -20) -band 8) -ne 0
      pinTopmost = ([PinTaskWindowProbe]::GetWindowLong($pin, -20) -band 8) -ne 0
      cloaked = $cloaked
      mainVisible = [PinTaskWindowProbe]::IsWindowVisible($main)
      mainMinimized = [PinTaskWindowProbe]::IsIconic($main)
      bounds = @{ x = $rect.Left; y = $rect.Top; width = $rect.Right - $rect.Left; height = $rect.Bottom - $rect.Top }
    } | ConvertTo-Json -Compress
  `], {
    encoding: 'utf8', windowsHide: true, timeout: 15000,
    env: { ...process.env, TEMP: temp, TMP: temp },
  });
  return JSON.parse(output.trim());
}

async function showWindowRegression(app, image, page) {
  const mainTitle = `PinTask-synthetic-main-${app.pid}`;
  const pinTitle = `PinTask-synthetic-pin-${app.pid}`;
  await app.evaluate(`document.title = ${JSON.stringify(mainTitle)}`);
  await app.evaluate(`document.title = ${JSON.stringify(pinTitle)}`, page);
  await app.evaluate("window.pinTask.controlPin('toggle-topmost')", page);
  assert.equal((await app.evaluate('window.pinTask.readPinState()', page)).alwaysOnTop, false);
  pinWindowSnapshot(app.pid, mainTitle, pinTitle, 'cover');
  const covered = pinWindowSnapshot(app.pid, mainTitle, pinTitle);
  assert.equal(covered.visible, true);
  assert.equal(covered.mainAbovePin, true, 'Regression must start with a real pin behind its main window');
  const before = foregroundSnapshot();
  await app.evaluate("document.getElementById('show-pins').click()");
  await eventually(async () => {
    assert.equal(await app.evaluate("document.getElementById('show-pins').disabled"), false);
  }, 'Wait for Show button command');
  app.assertRendererHealthy();
  assert.equal(await app.evaluate("document.getElementById('pins-error').hidden"), true, 'Show button must not report an operation error');
  const shown = pinWindowSnapshot(app.pid, mainTitle, pinTitle);
  evidence.checks.push({ check: 'Show raises an already-visible non-topmost pin without activation', covered, shown });
  assert.equal(shown.mainAbovePin, false, 'Show must raise an already-visible pin above its own main window');
  if (!shown.centerHitsPin) {
    evidence.unverified.push('Non-topmost pin center was covered by another desktop window; native ordering above the isolated main is checked, not visibility above unrelated topmost windows.');
  }
  assert.equal(shown.pinTopmost, false, 'Show must preserve the actual native topmost preference');
  assert.equal(shown.cloaked, 0, 'Shown pin must not be cloaked');
  assertForegroundPreserved(app, before, 'show-covered-pin');
  assert.equal((await app.evaluate('window.pinTask.readPinState()', page)).alwaysOnTop, false, 'Show must preserve the topmost preference');
  await app.evaluate("window.pinTask.controlPin('toggle-topmost')", page);
  pinWindowSnapshot(app.pid, mainTitle, pinTitle, 'cover-topmost');
  const topmostCovered = pinWindowSnapshot(app.pid, mainTitle, pinTitle);
  assert.equal(topmostCovered.pinTopmost, true);
  assert.equal(topmostCovered.mainAbovePin, true);
  assert.equal(topmostCovered.centerHitsPin, false, 'Topmost regression must begin with the pin actually occluded');
  const beforeTopmost = foregroundSnapshot();
  await app.evaluate("document.getElementById('show-pins').click()");
  await eventually(async () => {
    assert.equal(await app.evaluate("document.getElementById('show-pins').disabled"), false);
  }, 'Wait for topmost Show command');
  const topmostShown = pinWindowSnapshot(app.pid, mainTitle, pinTitle);
  evidence.checks.push({ check: 'Show reveals an already-visible topmost pin behind another topmost window', topmostCovered, topmostShown });
  assert.equal(topmostShown.mainAbovePin, false);
  assert.equal(topmostShown.centerHitsPin, true, 'Topmost pin must actually be reachable after Show');
  assert.equal(topmostShown.pinTopmost, true, 'Show must not cancel topmost');
  assertForegroundPreserved(app, beforeTopmost, 'show-topmost-pin');
  pinWindowSnapshot(app.pid, mainTitle, pinTitle, 'normalize-main');
  pinWindowSnapshot(app.pid, mainTitle, pinTitle, 'minimize');
  await eventually(() => assert.equal(pinWindowSnapshot(app.pid, mainTitle, pinTitle).minimized, true), 'Minimize synthetic pin');
  const minimized = pinWindowSnapshot(app.pid, mainTitle, pinTitle);
  const minimizedState = await app.evaluate('window.pinTask.readState()');
  assert.equal(minimizedState.pins[0].visible, false, 'Minimized windows must not be reported as displayed');
  const beforeRestore = foregroundSnapshot();
  await app.evaluate("document.getElementById('show-pins').click()");
  await eventually(async () => {
    assert.equal(await app.evaluate("document.getElementById('show-pins').disabled"), false);
  }, 'Wait for minimized pin Show command');
  const restored = pinWindowSnapshot(app.pid, mainTitle, pinTitle);
  evidence.checks.push({ check: 'Show restores minimized pin without activation', minimized, restored });
  assert.equal(restored.minimized, false, 'Show must restore the minimized native window');
  assert.equal(restored.centerHitsPin, true, 'Restored pin must actually be visible at its center');
  assert.deepEqual(restored.bounds, shown.bounds, 'Restoring must retain normal image geometry, not icon bounds');
  assertForegroundPreserved(app, beforeRestore, 'restore-minimized-pin');
  await assertPins(app, [image], true);
  pinWindowSnapshot(app.pid, mainTitle, pinTitle, 'minimize');
  await eventually(() => assert.equal(pinWindowSnapshot(app.pid, mainTitle, pinTitle).minimized, true), 'Minimize pin before global toggle');
  const beforeToggle = foregroundSnapshot();
  await app.evaluate("window.pinTask.controlPins('toggle')");
  const toggled = pinWindowSnapshot(app.pid, mainTitle, pinTitle);
  assert.equal(toggled.minimized, false, 'Global toggle must show a minimized pin, not hide it again');
  assert.equal(toggled.centerHitsPin, true);
  assertForegroundPreserved(app, beforeToggle, 'toggle-minimized-pin');
  await assertPins(app, [image], true);
  evidence.checks.push({ check: 'Global toggle restores minimized pins using actual display state', passed: true, toggled });
  console.log('Native covered/minimized Show-button regressions: OK');
}

async function batchVisibility(app, images, action, visible) {
  const before = foregroundSnapshot();
  await app.evaluate(`window.pinTask.controlPins(${JSON.stringify(action)})`);
  await assertPins(app, images, visible);
  if (before.hwnd === '0') {
    const limitation = 'Native foreground comparison UNVERIFIED: no foreground HWND is exposed in this desktop/session. Renderer focused=false checks are not external-input verification.';
    if (!evidence.unverified.includes(limitation)) evidence.unverified.push(limitation);
    console.log(limitation);
  } else {
    assertForegroundPreserved(app, before, `batch-${action}`);
  }
  await pinPages(app, images.map(image => image.id));
}

async function withExternalFocusProbe(run) {
  // Opt-in creates a harmless external window, but never activates it or sends input.
  if (process.env.PINTASK_NATIVE_FOCUS !== '1') {
    evidence.externalProbe = { status: 'manual-unverified', reason: 'PINTASK_NATIVE_FOCUS=1 not provided; no external GUI window created.' };
    return run();
  }
  const before = foregroundSnapshot();
  const helper = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -TypeDefinition @'
using System.Windows.Forms;
public class PinTaskSyntheticFocusForm : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
}
'@ -ReferencedAssemblies 'System.Windows.Forms.dll','System.Drawing.dll','System.dll'
    $form = New-Object PinTaskSyntheticFocusForm
    $form.Text = 'PinTask synthetic focus probe - no input injected'
    $form.Width = 460
    $form.Height = 180
    $textbox = New-Object System.Windows.Forms.TextBox
    $textbox.Multiline = $true
    $textbox.Dock = 'Fill'
    $textbox.Text = 'Synthetic input only. This probe never activates itself or sends keys.'
    $form.Controls.Add($textbox)
    $form.Add_Shown({
      [Console]::WriteLine((@{ hwnd = $form.Handle.ToInt64().ToString(); pid = $PID } | ConvertTo-Json -Compress))
    })
    [System.Windows.Forms.Application]::Run($form)
  `], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    env: { ...process.env, TEMP: temp, TMP: temp },
  });
  let stdout = '';
  let stderr = '';
  let spawnError;
  helper.on('error', error => { spawnError = error; });
  helper.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
  helper.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  try {
    const external = await eventually(() => {
      if (spawnError) throw spawnError;
      assert.equal(helper.exitCode, null, `Synthetic external window exited: ${stderr}`);
      const line = stdout.split(/\r?\n/).find(line => line.startsWith('{'));
      assert.ok(line, `Synthetic external window not ready: ${stderr}`);
      return JSON.parse(line);
    }, 'Start optional nonactivating external focus probe');
    assert.equal(external.pid, helper.pid);
    assert.notEqual(external.hwnd, '0');
    evidence.externalProbe = {
      ...external, status: 'created-without-activation', noKeysInjected: true,
      externalContinuousInput: 'manual-unverified',
    };
    if (before.hwnd !== '0') {
      assert.deepEqual(foregroundSnapshot(), before, 'Synthetic helper must not steal the current foreground');
    }
    console.log('Optional synthetic external window created WITHOUT activation or injected input; external continuous typing remains manual-unverified.');
    await run();
    assert.equal(helper.exitCode, null, 'External focus probe exited before checks completed');
  } finally {
    stopOwnedProcess(helper);
    if (helper.pid && !spawnError) {
      await eventually(() => assert.notEqual(helper.exitCode, null), 'Wait for owned external focus probe exit', 5000);
    }
  }
}

async function lifecycle(app, images) {
  const image = images[0];
  const id = JSON.stringify(image.id);
  assert.equal((await app.getMetrics()).pins.length, 0, 'Fresh launch must not restore any pin windows');
  await app.evaluate(`Promise.all([window.pinTask.openPin(${id}), window.pinTask.openPin(${id})])`);
  let pages = await pinPages(app, [image.id]);
  await assertPins(app, [image], true);
  await decodedImages(app, [image], pages);
  await showWindowRegression(app, image, pages.get(image.id));
  evidence.checks.push({ check: 'Concurrent duplicate opens reuse one actual pin window', passed: true });
  evidence.isolation = await app.inspectIsolation(pages.get(image.id));
  for (const expression of [
    'window.pinTask.readPinImage()', 'window.pinTask.readPinState()', "window.pinTask.controlPin('zoom-in')",
  ]) await expectRejected(app, expression, /Invalid pin request source/);
  for (const expression of [
    'window.pinTask.readState()', `window.pinTask.openPin(${id})`,
    "window.pinTask.controlPins('show')", 'window.pinTask.readRiskMetrics()',
  ]) await expectRejected(app, expression, /Invalid prototype request source/, pages.get(image.id));
  await expectRejected(app, "window.pinTask.openPin('pt002-synthetic-missing')", /Saved screenshot not found/);
  for (const value of ["''", 'null', '42', "'x'.repeat(129)"]) {
    await expectRejected(app, `window.pinTask.openPin(${value})`, /Invalid capture ID/);
  }
  for (const value of ["'invalid-action'", 'null', '42', "'__proto__'"]) {
    await expectRejected(app, `window.pinTask.controlPins(${value})`, /Invalid batch pin action/);
    await expectRejected(app, `window.pinTask.controlPin(${value})`, /Invalid pin action/, pages.get(image.id));
  }
  const original = (await assertPins(app, [image], true)).pins[0];
  await app.evaluate("window.pinTask.controlPin('toggle-topmost')", pages.get(image.id));
  let current = (await assertPins(app, [image], true)).pins[0];
  assert.equal(current.alwaysOnTop, !original.alwaysOnTop);
  assert.equal((await app.evaluate('window.pinTask.readPinState()', pages.get(image.id))).alwaysOnTop, current.alwaysOnTop);
  await app.evaluate("window.pinTask.controlPin('toggle-topmost')", pages.get(image.id));
  assert.equal((await assertPins(app, [image], true)).pins[0].alwaysOnTop, original.alwaysOnTop);
  await app.evaluate("window.pinTask.controlPin('zoom-out')", pages.get(image.id));
  current = (await assertPins(app, [image], true)).pins[0];
  assert.ok(current.bounds.width < original.bounds.width && current.bounds.height < original.bounds.height, 'Zoom-out must shrink geometry');
  await app.evaluate("window.pinTask.controlPin('zoom-in')", pages.get(image.id));
  const enlarged = (await assertPins(app, [image], true)).pins[0];
  assert.ok(enlarged.bounds.width > current.bounds.width && enlarged.bounds.height > current.bounds.height, 'Zoom-in must enlarge geometry');
  evidence.checks.push({ check: 'Topmost toggle and zoom +/- change native pin state/bounds', passed: true, original, zoomOut: current, zoomIn: enlarged });
  await batchVisibility(app, [image], 'hide', false);
  await batchVisibility(app, [image], 'show', true);
  const storedBefore = await app.evaluate('window.pinTask.readState()');
  // A closing renderer cannot receive its IPC reply; observe actual destruction instead.
  assert.equal(await app.evaluate(`(() => {
    setTimeout(() => {
      void window.pinTask.controlPin('close').catch(error => console.error('Pin close failed', error));
    }, 0);
    return 'close-requested';
  })()`, pages.get(image.id)), 'close-requested');
  await eventually(async () => {
    assert.equal((await app.getMetrics()).pins.length, 0);
    await pinPages(app, []);
  }, 'Close removes only the pin window');
  const storedAfter = await app.evaluate('window.pinTask.readState()');
  assert.deepEqual(storedAfter.captures, storedBefore.captures, 'Closing pin must preserve stored tasks and attachments');
  assert.deepEqual(storedAfter.latest, storedBefore.latest, 'Closing pin must not change stored/latest capture');
  await app.evaluate(`window.pinTask.openPin(${id})`);
  pages = await pinPages(app, [image.id]);
  await decodedImages(app, [image], pages);
  evidence.checks.push({ check: 'Close preserves task/image; reopening decodes the same exact bytes', passed: true });
}

async function responsiveness(app, images) {
  const pages = await pinPages(app, images.map(image => image.id));
  const observations = [];
  for (const image of images) {
    const page = pages.get(image.id);
    const start = performance.now();
    const before = await app.evaluate('window.pinTask.readPinState()', page);
    await app.evaluate("window.pinTask.controlPin('toggle-topmost')", page);
    const after = await app.evaluate('window.pinTask.readPinState()', page);
    assert.equal(after.alwaysOnTop, !before.alwaysOnTop, `${image.id} did not respond to its own pin command`);
    const native = validateMetrics(await app.getMetrics()).pins.find(pin => pin.id === image.id);
    assert.equal(native.alwaysOnTop, after.alwaysOnTop, 'Native window did not apply renderer command');
    await app.evaluate("window.pinTask.controlPin('toggle-topmost')", page);
    assert.deepEqual(await app.evaluate('window.pinTask.readPinState()', page), before, 'Pin state must restore after the response probe');
    observations.push({ id: image.id, roundTripMilliseconds: performance.now() - start, passed: true });
  }
  await decodedImages(app, images, pages);
  app.assertRendererHealthy();
  evidence.responsiveness = { method: 'Per-pin real restricted IPC/topmost round trip; not a physical mouse/drag test', count: observations.length, observations };
  assert.equal(observations.length, 20);
}

async function pt002() {
  const images = seedResources();
  await withApp('resources', async (_, getState, app) => {
    const state = await getState();
    assert.equal(state.warning, false, 'PT-002 requires actual capture shortcut registration');
    const prototype = await app.evaluate('window.pinTask.readState()');
    assert.equal(prototype.pinsShortcutRegistered, true, 'PT-002 pin toggle global shortcut must register');
    assert.equal(prototype.captures.length, 20);
    await lifecycle(app, images);
    await sampleResources(app, [images[0]], 'single-visible-pin');
    await app.evaluate(`Promise.all(${JSON.stringify(images.slice(1).map(image => image.id))}.map(id => window.pinTask.openPin(id)))`);
    await sampleResources(app, images, 'twenty-visible-pins');
    await responsiveness(app, images);
    await withExternalFocusProbe(async () => {
      for (const [action, visible] of [['hide', false], ['show', true], ['toggle', false], ['toggle', true]]) {
        await batchVisibility(app, images, action, visible);
      }
    });
    app.assertRendererHealthy();
    evidence.checks.push({ check: 'Twenty-pin hide/show/toggle preserves actual window count and never focuses a pin', passed: true });
  });
  const store = new Store(join(temp, 'resources', 'captures.sqlite'));
  try {
    assert.equal(store.recent().length, 20);
    for (const image of images) {
      const saved = store.get(image.id);
      assert.ok(saved, `Original task/attachment missing after pin lifecycle: ${image.id}`);
      assert.equal(saved.createdAt, image.createdAt);
      assert.equal(saved.width, image.width);
      assert.equal(saved.height, image.height);
      assert.deepEqual(Buffer.from(saved.png), image.png);
    }
  } finally { store.close(); }
  await withApp('resources', async (_, getState, app) => {
    await getState();
    const state = await app.evaluate('window.pinTask.readState()');
    assert.equal(state.captures.length, 20);
    assert.deepEqual(state.pins, [], 'No pin windows should be automatically restored after restart');
    assert.deepEqual(validateMetrics(await app.getMetrics()).pins, []);
    await pinPages(app, []);
    await app.evaluate(`window.pinTask.openPin(${JSON.stringify(images[0].id)})`);
    await decodedImages(app, [images[0]], await pinPages(app, [images[0].id]));
    app.assertRendererHealthy();
  });
  evidence.checks.push({ check: 'Packaged restart restores no pin windows; all twenty stored originals survive and reopen works', passed: true });
  console.log('PT-002 lifecycle/security/decoded images/twenty-pin responsiveness: OK; manual hardware/input checks remain unverified.');
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// Compare pixels as well as the exact stored clipboard PNG: Electron may re-encode RGB as RGBA.
function pngPixels(png) {
  assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const chunks = [];
  let width;
  let height;
  let channels;
  let ended = false;
  for (let offset = 8; offset < png.length;) {
    assert.ok(offset + 12 <= png.length, 'Truncated PNG chunk');
    const length = png.readUInt32BE(offset);
    assert.ok(offset + 12 + length <= png.length, 'Truncated PNG data');
    const type = png.toString('ascii', offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    assert.equal(png.readUInt32BE(offset + 8 + length), crc32(png.subarray(offset + 4, offset + 8 + length)), 'PNG CRC mismatch');
    if (type === 'IHDR') {
      assert.equal(length, 13);
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.equal(data[8], 8, 'Synthetic/clipboard PNG must be 8-bit');
      assert.ok([2, 6].includes(data[9]), 'Expected RGB/RGBA PNG');
      channels = data[9] === 2 ? 3 : 4;
      assert.deepEqual([...data.subarray(10)], [0, 0, 0], 'Expected non-interlaced PNG');
    } else if (type === 'IDAT') chunks.push(data);
    else if (type === 'IEND') {
      assert.equal(offset + 12 + length, png.length, 'Unexpected bytes after PNG end');
      ended = true;
    }
    offset += 12 + length;
  }
  assert.ok(width > 0 && height > 0 && channels && ended && chunks.length);
  const stride = width * channels;
  const encoded = inflateSync(Buffer.concat(chunks));
  assert.equal(encoded.length, (stride + 1) * height);
  const decoded = Buffer.alloc(stride * height);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const da = Math.abs(p - a), db = Math.abs(p - b), dc = Math.abs(p - c);
    return da <= db && da <= dc ? a : db <= dc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = encoded[y * (stride + 1)];
    assert.ok(filter <= 4, 'Invalid PNG filter');
    for (let x = 0; x < stride; x++) {
      const index = y * stride + x;
      const left = x >= channels ? decoded[index - channels] : 0;
      const up = y ? decoded[index - stride] : 0;
      const diagonal = y && x >= channels ? decoded[index - stride - channels] : 0;
      const prediction = [0, left, up, Math.floor((left + up) / 2), paeth(left, up, diagonal)][filter];
      decoded[index] = (encoded[y * (stride + 1) + x + 1] + prediction) & 255;
    }
  }
  const rgb = Buffer.alloc(width * height * 3);
  for (let pixel = 0; pixel < width * height; pixel++) {
    decoded.copy(rgb, pixel * 3, pixel * channels, pixel * channels + 3);
    if (channels === 4) assert.equal(decoded[pixel * channels + 3], 255, 'Synthetic clipboard image must remain opaque');
  }
  return { width, height, rgb, rgbSha256: sha256(rgb) };
}

function ownedDatabase(profile) {
  const filename = join(profile, 'captures.sqlite');
  assert.equal(dirname(profile), temp, 'Only a direct child of this harness profile root may be accessed');
  assert.ok(existsSync(filename), 'Isolated database must already exist');
  return new DatabaseSync(filename);
}

function databaseCounts(profile) {
  const db = ownedDatabase(profile);
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3, 'Fresh package profiles use approved schema v3; legacy migration is checked separately');
    const tasks = db.prepare('SELECT COUNT(*) AS count FROM tasks').get().count;
    const attachments = db.prepare('SELECT COUNT(*) AS count FROM attachments').get().count;
    const empty = db.prepare(`
      SELECT COUNT(*) AS count FROM tasks LEFT JOIN attachments ON attachments.task_id = tasks.id
      WHERE attachments.task_id IS NULL OR length(attachments.png) = 0
         OR attachments.width <= 0 OR attachments.height <= 0
    `).get().count;
    const orphaned = db.prepare(`
      SELECT COUNT(*) AS count FROM attachments LEFT JOIN tasks ON tasks.id = attachments.task_id WHERE tasks.id IS NULL
    `).get().count;
    assert.equal(tasks, attachments, 'Every synthetic task must have exactly one attachment');
    assert.equal(empty, 0, 'Capture failures must never leave empty task rows');
    assert.equal(orphaned, 0, 'No orphaned attachments');
    return { tasks, attachments, empty, orphaned, schemaVersion: 3 };
  } finally { db.close(); }
}

function seedInbox() {
  const profile = join(temp, 'pt003-inbox');
  mkdirSync(profile, { recursive: true });
  const store = new Store(join(profile, 'captures.sqlite'));
  const images = [];
  const sizes = [[1280, 720], [1600, 900], [900, 1200], [1920, 1080]];
  const originals = sizes.map(([width, height], index) => syntheticPng(width, height, 30 + index));
  try {
    for (let index = 0; index < 65; index++) {
      const [width, height] = sizes[index % sizes.length];
      const record = {
        id: `pt003-inbox-${String(65 - index).padStart(3, '0')}`,
        // Deliberately oppose insertion order, so timestamp/ID sorting cannot accidentally pass.
        createdAt: new Date(Date.UTC(2026, 0, 2, 0, 0, 65 - index)).toISOString(),
        title: index % 3 === 0 ? `Synthetic inbox ${index + 1}` : null,
        width, height, png: originals[index % sizes.length],
      };
      store.save(record);
      images.push({ ...record, sha256: sha256(record.png) });
    }
  } finally { store.close(); }
  const db = ownedDatabase(profile);
  try {
    const update = db.prepare('UPDATE tasks SET title = ? WHERE id = ?');
    for (const image of images) update.run(image.title, image.id);
  } finally { db.close(); }
  assert.equal(databaseCounts(profile).tasks, 65);
  evidence.pt003.images = images.map(({ png, ...image }) => ({ ...image, pngBytes: png.length }));
  return images;
}

async function inboxSnapshot(app) {
  return app.evaluate(`(async () => {
    const state = await window.pinTask.readState();
    const inbox = await window.pinTask.readInbox(null);
    const status = document.getElementById('status');
    return {
      state: {
        status: state.status, captureSequence: state.captureSequence,
        shortcutRegistered: state.shortcutRegistered,
        captures: state.captures, pins: state.pins,
        latest: state.latest && { id: state.latest.id, createdAt: state.latest.createdAt, width: state.latest.width, height: state.latest.height }
      },
      inbox,
      ui: {
        status: status?.dataset.status, sequence: status?.dataset.sequence,
        message: status?.textContent, listTag: document.getElementById('captures')?.tagName,
        ids: Array.from(document.querySelectorAll('#captures [data-capture-id]')).map(row => row.dataset.captureId),
        count: document.getElementById('inbox-count')?.textContent,
        selectedId: document.getElementById('image')?.dataset.captureId ?? null,
        hasImage: !!document.getElementById('image')?.getAttribute('src')
      }
    };
  })()`);
}

function assertInboxFeedback(snapshot, sequence, status, total) {
  assert.equal(snapshot.state.captureSequence, sequence, 'Raw state must uniquely identify this capture attempt');
  assert.equal(snapshot.state.status, status);
  assert.equal(snapshot.ui.status, status, 'Feedback must correspond to resolved state+inbox');
  assert.equal(snapshot.ui.sequence, String(sequence), 'Feedback sequence must identify the same attempt');
  assert.equal(snapshot.inbox.total, total);
  assert.equal(snapshot.ui.listTag, 'UL');
  assert.ok(new RegExp(`(?:^|\\D)${total}(?:\\D|$)`).test(snapshot.ui.count ?? ''), 'Visible inbox count must match the committed records');
  assert.deepEqual(snapshot.ui.ids, snapshot.inbox.items.map(item => item.id), 'First-page UI must match committed inbox order');
  if (status === 'saved') assert.match(snapshot.ui.message, /已收录/);
  if (['no-image', 'save-error', 'clipboard-error'].includes(status)) {
    assert.match(snapshot.ui.message, /未创建任务/);
    assert.doesNotMatch(snapshot.ui.message, /已收录/, 'Failure must not show success feedback');
  }
}

async function readyInbox(app, total) {
  const snapshot = await eventually(async () => {
    const current = await inboxSnapshot(app);
    assert.equal(current.state.shortcutRegistered, true, 'Capture shortcut must actually register');
    assert.ok(Number.isSafeInteger(current.state.captureSequence) && current.state.captureSequence >= 0);
    assertInboxFeedback(current, current.state.captureSequence, current.state.status, total);
    return current;
  }, 'Wait for React state and inbox first-page feedback');
  const resources = await app.evaluate(`({
    urls: performance.getEntriesByType('resource').map(entry => entry.name),
    node: typeof require, ipc: typeof window.ipcRenderer,
    csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content
  })`);
  assert.equal(resources.node, 'undefined');
  assert.equal(resources.ipc, 'undefined');
  assert.ok(resources.csp, 'Local React UI must retain its CSP');
  assert.doesNotMatch(resources.csp, /https?:|wss?:|(?:^|\s)\*(?:\s|;|$)/i, 'CSP must not allow remote resources');
  assert.deepEqual(resources.urls.filter(url => !/^(?:file|data|blob):/i.test(url)), []);
  app.assertPt003Healthy();
  return snapshot;
}

async function previewOriginal(app, image, click = true) {
  if (click) {
    assert.equal(await app.evaluate(`(() => {
      const row = Array.from(document.querySelectorAll('#captures [data-capture-id]')).find(row => row.dataset.captureId === ${JSON.stringify(image.id)});
      const button = row?.querySelector('button');
      if (!button) return false;
      button.click();
      return true;
    })()`), true, 'A real inbox row button must select the original');
  }
  const observation = await eventually(async () => {
    const result = await app.evaluate(`(async () => {
      const img = document.getElementById('image');
      if (!img || img.dataset.captureId !== ${JSON.stringify(image.id)} || !img.getAttribute('src')) return { ready: false };
      await img.decode();
      const original = await window.pinTask.readCaptureImage(${JSON.stringify(image.id)});
      const prefix = 'data:image/png;base64,';
      if (!original.dataUrl.startsWith(prefix)) throw new Error('Invalid original PNG data URL');
      const bytes = Uint8Array.from(atob(original.dataUrl.slice(prefix.length)), char => char.charCodeAt(0));
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      return {
        ready: true, id: original.id, createdAt: original.createdAt,
        width: original.width, height: original.height,
        naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight,
        selectedId: img.dataset.captureId, domMatchesApi: img.getAttribute('src') === original.dataUrl,
        pngBytes: bytes.length, sha256: Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
      };
    })()`);
    assert.equal(result.ready, true, 'Selected original has not resolved yet');
    assert.equal(result.id, image.id);
    assert.equal(result.selectedId, image.id);
    assert.equal(result.createdAt, image.createdAt);
    assert.equal(result.width, image.width);
    assert.equal(result.height, image.height);
    assert.equal(result.naturalWidth, image.width, 'Preview must decode the unresized original');
    assert.equal(result.naturalHeight, image.height);
    assert.equal(result.pngBytes, image.png.length);
    assert.equal(result.sha256, image.sha256, 'Original API must preserve exact stored PNG bytes');
    assert.equal(result.domMatchesApi, true, 'DOM preview must use the exact raw API data URL');
    return result;
  }, `Open original inbox image ${image.id}`);
  app.assertPt003Healthy();
  return observation;
}

async function inboxRegressions(images) {
  const newest = [...images].reverse();
  await withApp('pt003-empty', async (_, getState, app) => {
    await getState();
    const empty = await readyInbox(app, 0);
    const metrics = validateMetrics(await app.getMetrics());
    evidence.pt003.runtime = {
      electron: metrics.electron, platform: metrics.platform, arch: metrics.arch,
      logicalProcessors: metrics.logicalProcessors, displays: metrics.displays,
      note: 'One environment observation, not an idle resource benchmark; full scope retains both original 30-sample scenarios.',
    };
    assert.equal(empty.state.status, 'ready');
    assert.deepEqual(empty.inbox, { items: [], total: 0, nextCursor: null });
    assert.equal(empty.ui.hasImage, false);
    assert.deepEqual(empty.state.captures, []);
    app.assertPt003Healthy();
  });
  await withApp('pt003-inbox', async (_, getState, app) => {
    await getState();
    const first = await readyInbox(app, images.length);
    assert.equal(first.inbox.items.length, 50, 'Inbox must not be limited to legacy recent20');
    assert.deepEqual(first.state.captures.map(item => item.id), newest.slice(0, 20).map(item => item.id), 'Legacy recent20 API must survive');
    assert.equal(first.inbox.nextCursor, newest[49].id);
    assert.deepEqual(first.inbox.items, newest.slice(0, 50).map(({ id, title, createdAt, width, height }) => ({ id, title, createdAt, width, height })));
    const second = await app.evaluate(`window.pinTask.readInbox(${JSON.stringify(first.inbox.nextCursor)})`);
    assert.equal(second.total, images.length);
    assert.equal(second.nextCursor, null);
    assert.deepEqual(second.items, newest.slice(50).map(({ id, title, createdAt, width, height }) => ({ id, title, createdAt, width, height })));
    assert.equal(new Set([...first.inbox.items, ...second.items].map(item => item.id)).size, images.length, 'Keyset pages must not skip or duplicate rows');
    const tail = await app.evaluate(`window.pinTask.readInbox(${JSON.stringify(newest.at(-1).id)})`);
    assert.deepEqual(tail, { items: [], total: images.length, nextCursor: null });
    evidence.checks.push({ task: 'PT-003', check: 'Fresh v3 captures retain unorganized defaults; insertion-order keyset pagination 50+15, null titles and legacy recent20 preserved', passed: true });
    await previewOriginal(app, newest[0]);
    evidence.pt003.layouts = [];
    for (const [width, height] of [[1060, 760], [560, 900]]) {
      evidence.pt003.layouts.push(await app.observeInboxLayout(width, height));
    }
    assert.equal(await app.evaluate(`(() => {
      const button = document.getElementById('load-more');
      if (!button || button.disabled || button.hidden) return false;
      button.click();
      return true;
    })()`), true, 'Real Load more button must be usable');
    await eventually(async () => {
      const result = await app.evaluate(`({
        ids: Array.from(document.querySelectorAll('#captures [data-capture-id]')).map(row => row.dataset.captureId),
        done: !document.getElementById('load-more') || document.getElementById('load-more').disabled || document.getElementById('load-more').hidden
      })`);
      assert.deepEqual(result.ids, newest.map(image => image.id), 'Load more must append all older inbox rows');
      assert.equal(result.done, true, 'Load more must stop at the final page');
    }, 'Load older inbox page through React UI');
    evidence.pt003.olderOriginal = await previewOriginal(app, newest.at(-1));
    for (const expression of ['window.pinTask.readCaptureImage()', 'window.pinTask.readCaptureImage(null)', "window.pinTask.readCaptureImage('')",
      'window.pinTask.readCaptureImage(42)', "window.pinTask.readCaptureImage('x'.repeat(129))"]) {
      await expectRejected(app, expression, /Invalid capture (?:ID|image request)/i);
    }
    await expectRejected(app, "window.pinTask.readCaptureImage('pt003-missing')", /Saved screenshot not found/i);
    for (const value of ['undefined', "''", '42', '{}', "'x'.repeat(129)"]) {
      await expectRejected(app, `window.pinTask.readInbox(${value})`, /Invalid (?:inbox |capture )?(?:cursor|ID|request)/i);
    }
    await expectRejected(app, "window.pinTask.readInbox('pt003-missing')", /Invalid.*cursor|cursor.*not found|Saved screenshot not found/i);
    await app.evaluate(`window.pinTask.openPin(${JSON.stringify(newest[0].id)})`);
    const pages = await pinPages(app, [newest[0].id]);
    const page = pages.get(newest[0].id);
    await decodedImages(app, [newest[0]], pages);
    await expectRejected(app, 'window.pinTask.readInbox(null)', /Invalid prototype request source/i, page);
    await expectRejected(app, `window.pinTask.readCaptureImage(${JSON.stringify(newest[0].id)})`, /Invalid prototype request source/i, page);
    evidence.checks.push({ task: 'PT-003', check: 'New original/inbox APIs reject missing/invalid IDs and cursors and pin-window sources; raw originals survive UI paging', passed: true });
    app.assertPt003Healthy();
  });
  await withApp('pt003-inbox', async (_, getState, app) => {
    await getState();
    await readyInbox(app, images.length);
    assert.deepEqual((await app.evaluate('window.pinTask.readState()')).pins, [], 'Restart must not reopen pin windows');
    const reopened = await previewOriginal(app, newest[0]);
    // Re-read the oldest original independently of whether it is on the UI's first page.
    const old = await app.evaluate(`(async () => {
      const record = await window.pinTask.readCaptureImage(${JSON.stringify(newest.at(-1).id)});
      return { id: record.id, dataUrl: record.dataUrl };
    })()`);
    assert.equal(old.id, newest.at(-1).id);
    assert.equal(old.dataUrl, `data:image/png;base64,${newest.at(-1).png.toString('base64')}`);
    evidence.pt003.inboxRestart = { passed: true, total: images.length, reopened };
    app.assertPt003Healthy();
  });
  const profile = join(temp, 'pt003-inbox');
  assert.equal(databaseCounts(profile).tasks, images.length);
  const store = new Store(join(profile, 'captures.sqlite'));
  try {
    for (const image of images) assert.deepEqual(Buffer.from(store.get(image.id).png), image.png, 'Inbox navigation/restart must not mutate originals');
  } finally { store.close(); }
}

async function withCaptureInput(run) {
  assert.ok(clipboardOptIn, 'Synthetic global input requires PINTASK_TEST_CLIPBOARD=1');
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class PinTaskCaptureInput {
  [StructLayout(LayoutKind.Sequential)] public struct MouseInput {
    public int dx, dy;
    public uint mouseData, flags, time;
    public UIntPtr extraInfo;
  }
  [StructLayout(LayoutKind.Sequential)] public struct KeyboardInput {
    public ushort vk, scan;
    public uint flags, time;
    public UIntPtr extraInfo;
  }
  [StructLayout(LayoutKind.Explicit)] public struct InputUnion {
    [FieldOffset(0)] public MouseInput mouse;
    [FieldOffset(0)] public KeyboardInput keyboard;
  }
  [StructLayout(LayoutKind.Sequential)] public struct Input {
    public uint type;
    public InputUnion data;
  }
  [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint count, Input[] inputs, int size);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
  static Input Key(ushort vk, bool up) {
    return new Input { type = 1, data = new InputUnion { keyboard = new KeyboardInput { vk = vk, flags = up ? 2u : 0u } } };
  }
  public static double Press() {
    ushort[] keys = { 0x11, 0x12, 0x10, 0x50 };
    ushort[] guardedKeys = { 0x11, 0x12, 0x10, 0x50, 0x5b, 0x5c };
    foreach (ushort key in guardedKeys) {
      if ((GetAsyncKeyState(key) & 0x8000) != 0) throw new InvalidOperationException("Refusing synthetic shortcut while a capture/Windows key is physically held");
    }
    var inputs = new Input[8];
    for (int index = 0; index < 4; index++) {
      inputs[index] = Key(keys[index], false);
      inputs[4 + index] = Key(keys[3 - index], true);
    }
    bool releaseRequired = true;
    var timer = Stopwatch.StartNew();
    try {
      uint sent = SendInput(8, inputs, Marshal.SizeOf(typeof(Input)));
      if (sent != 8) throw new Win32Exception(Marshal.GetLastWin32Error(), "SendInput accepted " + sent + "/8 capture events");
      releaseRequired = false;
      timer.Stop();
      return timer.Elapsed.TotalMilliseconds;
    } finally {
      if (releaseRequired) {
        var release = new Input[4];
        for (int index = 0; index < 4; index++) release[index] = Key(keys[3 - index], true);
        uint sent = SendInput(4, release, Marshal.SizeOf(typeof(Input)));
        if (sent != 4) throw new Win32Exception(Marshal.GetLastWin32Error(), "Emergency key-up accepted " + sent + "/4 events; verify capture keys are released");
      }
    }
  }
}
'@
    [Console]::WriteLine('{"ready":true}')
    while ($null -ne ($line = [Console]::ReadLine())) {
      if ($line -eq 'quit') { break }
      if ($line -ne 'capture') { throw 'Refusing unapproved synthetic input command' }
      try {
        $elapsed = [PinTaskCaptureInput]::Press()
        [Console]::WriteLine((@{ sent = 8; nativeDispatchMilliseconds = $elapsed; keysReleased = $true } | ConvertTo-Json -Compress))
      } catch {
        [Console]::WriteLine((@{ error = $_.Exception.ToString() } | ConvertTo-Json -Compress))
      }
    }
  `], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    env: { ...process.env, TEMP: temp, TMP: temp },
  });
  let ready = false;
  let buffer = '';
  let stderr = '';
  let spawnError;
  let pending;
  child.on('error', error => { spawnError = error; pending?.reject(error); });
  child.stdin.on('error', error => { spawnError = error; pending?.reject(error); });
  child.on('exit', (code, signal) => pending?.reject(new Error(`Capture input helper exited (${code}/${signal}): ${stderr}`)));
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  child.stdout.setEncoding('utf8').on('data', data => {
    buffer += data;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      try {
        const response = JSON.parse(line);
        if (response.ready) ready = true;
        else if (pending) {
          const request = pending;
          pending = undefined;
          clearTimeout(request.timer);
          if (response.error) request.reject(new Error(response.error));
          else request.resolve(response);
        } else spawnError = new Error(`Unexpected input-helper response: ${line}`);
      } catch (error) { spawnError = error; pending?.reject(error); }
    }
  });
  try {
    await eventually(() => {
      if (spawnError) throw spawnError;
      assert.equal(child.exitCode, null, `Input helper startup failed: ${stderr}`);
      assert.equal(ready, true);
    }, 'Initialize checked SendInput helper (no keys sent)');
    await run({
      press() {
        assert.ok(!pending, 'Only one approved shortcut may be dispatched at a time');
        assert.equal(child.exitCode, null);
        if (spawnError) throw spawnError;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`Capture input helper timeout: ${stderr}`)), 10000);
          pending = { resolve, reject, timer };
          child.stdin.write('capture\n');
        });
      },
    });
    assert.equal(stderr.trim(), '', 'Input helper must not silently report errors');
  } finally {
    // Let any checked native dispatch finish its key-up finally block before terminating our helper.
    child.stdin.end('quit\n');
    try {
      if (child.pid && !spawnError) await eventually(() => assert.notEqual(child.exitCode, null), 'Exit owned capture input helper', 10000);
    } finally {
      if (pending) clearTimeout(pending.timer);
      stopOwnedProcess(child);
    }
  }
}

async function writeSyntheticClipboard(app, png) {
  assert.ok(clipboardOptIn);
  const result = await app.evaluateMain(`(() => {
    const { clipboard, nativeImage } = require('electron');
    const image = nativeImage.createFromBuffer(Buffer.from(${JSON.stringify(png.toString('base64'))}, 'base64'));
    if (image.isEmpty()) throw new Error('Synthetic PNG could not decode');
    const size = image.getSize();
    clipboard.writeImage(image);
    // This is the first clipboard read, and follows our authorized overwrite; never read the original.
    const readback = clipboard.readImage();
    if (readback.isEmpty()) throw new Error('Synthetic clipboard write produced no image');
    return { size, clipboardSize: readback.getSize(), pngBase64: readback.toPNG().toString('base64') };
  })()`);
  const expected = Buffer.from(result.pngBase64, 'base64');
  assert.deepEqual(result.size, result.clipboardSize);
  const sourcePixels = pngPixels(png);
  const readbackPixels = pngPixels(expected);
  assert.equal(readbackPixels.width, sourcePixels.width);
  assert.equal(readbackPixels.height, sourcePixels.height);
  assert.deepEqual(readbackPixels.rgb, sourcePixels.rgb, 'Electron clipboard round trip must preserve synthetic pixels');
  assert.deepEqual(result.size, { width: sourcePixels.width, height: sourcePixels.height });
  return { png: expected, sha256: sha256(expected), width: sourcePixels.width, height: sourcePixels.height, rgbSha256: sourcePixels.rgbSha256, sourcePngSha256: sha256(png) };
}

async function observeAttempt(app, sequence, status, total, latestId) {
  const end = performance.now() + 15000;
  let last;
  while (performance.now() < end) {
    last = await inboxSnapshot(app);
    assert.ok(last.state.captureSequence <= sequence, 'One keypress must not cause multiple capture attempts');
    assert.ok(Number(last.ui.sequence ?? 0) <= sequence, 'Renderer sequence advanced beyond this attempt');
    if (last.state.captureSequence === sequence && last.ui.sequence === String(sequence)) {
      // A failed result is never retried away until a later saved status; fail this actual attempt.
      assert.equal(last.state.status, status, `Unexpected capture outcome for sequence ${sequence}`);
      if (last.ui.status === status && last.inbox.total === total &&
          JSON.stringify(last.ui.ids) === JSON.stringify(last.inbox.items.map(item => item.id))) {
        assertInboxFeedback(last, sequence, status, total);
        if (latestId !== undefined) assert.equal(last.state.latest?.id ?? null, latestId);
        return last;
      }
    }
    await delay(25);
  }
  throw new Error(`No matching ${status} transaction+React feedback for sequence ${sequence}: ${JSON.stringify(last)}`);
}

async function measuredAttempt(app, input, before, status, total, latestId) {
  const sequence = before.state.captureSequence + 1;
  await app.evaluate(`(() => {
    window.__pt003Feedback?.observer.disconnect();
    const samples = [];
    const record = () => {
      const element = document.getElementById('status');
      samples.push({ sequence: element?.dataset.sequence, status: element?.dataset.status, message: element?.textContent });
    };
    const observer = new MutationObserver(record);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    window.__pt003Feedback = { observer, samples };
    record();
    return true;
  })()`);
  const started = performance.now();
  const dispatch = await input.press();
  const dispatchObserved = performance.now();
  assert.equal(dispatch.sent, 8, 'All Ctrl+Alt+Shift+P down/up events must be sent');
  assert.equal(dispatch.keysReleased, true);
  assert.ok(Number.isFinite(dispatch.nativeDispatchMilliseconds) && dispatch.nativeDispatchMilliseconds >= 0);
  const snapshot = await observeAttempt(app, sequence, status, total, latestId);
  const observed = performance.now();
  const feedback = await app.evaluate(`(() => {
    window.__pt003Feedback.observer.disconnect();
    const samples = window.__pt003Feedback.samples;
    delete window.__pt003Feedback;
    return samples;
  })()`);
  const currentFeedback = feedback.filter(item => item.sequence === String(sequence));
  assert.ok(currentFeedback.length > 0, 'DOM observer must see feedback for the actual attempt');
  if (status !== 'saved') {
    for (const item of currentFeedback) {
      assert.notEqual(item.status, 'saved', 'Failure must never emit saved feedback for this attempt');
      assert.doesNotMatch(item.message ?? '', /已收录/, 'Failure must never transiently emit success text');
    }
  }
  return {
    snapshot,
    timing: {
      sequence, totalMilliseconds: observed - started,
      helperDispatchObservedMilliseconds: dispatchObserved - started,
      nativeDispatchMilliseconds: dispatch.nativeDispatchMilliseconds,
      feedbackObservationMilliseconds: observed - dispatchObserved,
      inputEvents: dispatch.sent, keysReleased: dispatch.keysReleased,
      feedback: currentFeedback,
    },
  };
}

async function captureRegressions() {
  if (!clipboardOptIn) {
    const reason = 'PT-003 real keypress/clipboard/save-failure/P95 UNVERIFIED: PINTASK_TEST_CLIPBOARD=1 not provided. No system clipboard access or injected input; synthetic seeded inbox checks are not keypress performance evidence.';
    evidence.pt003.performance = { status: 'unverified', reason };
    evidence.unverified.push(reason);
    console.log(reason);
    return;
  }
  const originals = [];
  const profile = join(temp, 'pt003-capture');
  await withApp('pt003-capture', async (_, getState, app) => {
    await getState();
    let before = await readyInbox(app, 0);
    assert.equal(before.state.status, 'ready');
    assert.equal(before.state.captureSequence, 0);
    const beforeForeground = foregroundSnapshot();
    await withCaptureInput(async input => {
      const sizes = [[1280, 720], [1600, 900], [900, 1200], [1920, 1080]];
      for (let index = 0; index < 20; index++) {
        const [width, height] = sizes[index % sizes.length];
        const sample = await writeSyntheticClipboard(app, syntheticPng(width, height, 100 + index));
        // Clipboard setup and expected-byte readback precede the measured actual keypress.
        before = await inboxSnapshot(app);
        assert.equal(before.inbox.total, index);
        const attempt = await measuredAttempt(app, input, before, 'saved', index + 1);
        const record = attempt.snapshot.state.latest;
        assert.ok(record && !originals.some(image => image.id === record.id), 'Every real keypress must commit a unique task');
        assert.equal(attempt.snapshot.inbox.items[0].id, record.id, 'Success feedback must identify the newest committed inbox record');
        assert.equal(attempt.snapshot.state.captures[0].id, record.id);
        assert.equal(record.width, width);
        assert.equal(record.height, height);
        assert.equal(attempt.snapshot.inbox.items[0].title, null, 'Capture must not force a title');
        const original = { ...record, ...sample };
        originals.push(original);
        evidence.pt003.keypresses.push({
          index: index + 1, ...attempt.timing, id: record.id, width, height,
          pngBytes: sample.png.length, clipboardPngSha256: sample.sha256,
          sourcePngSha256: sample.sourcePngSha256, rgbSha256: sample.rgbSha256,
          status: 'saved', message: attempt.snapshot.ui.message, inboxTotal: attempt.snapshot.inbox.total,
        });
        await previewOriginal(app, original);
        app.assertPt003Healthy();
      }
      assert.equal(originals.length, 20);
      assert.equal(new Set(originals.map(image => image.rgbSha256)).size, 20, 'Twenty representative clipboard images must be distinct');
      const timings = evidence.pt003.keypresses.map(sample => sample.totalMilliseconds);
      const rankIndex = Math.ceil(0.95 * timings.length) - 1;
      const sorted = [...timings].sort((a, b) => a - b);
      evidence.pt003.performance = {
        status: 'measured-pending-independent-original-verification',
        method: 'Harness performance.now BEFORE dispatch to AFTER observing raw readState sequence/status + committed newest inbox record + React data-status/data-sequence/list/count. Includes helper command, native dispatch, IPC/CDP and 25ms polling overhead. Clipboard setup and later preview decode excluded; NOT capture-service-only timing.',
        sampleCount: timings.length, timingsMilliseconds: timings, sortedMilliseconds: sorted,
        nearestRankIndex: rankIndex, p95Milliseconds: sorted[rankIndex], targetMilliseconds: 3000,
        helper: 'One persistent PowerShell process; checked SendInput for exactly eight down/up events per capture; no foreground activation or arbitrary text.',
      };
      before = await inboxSnapshot(app);
      await app.evaluateMain(`(() => {
        const { clipboard } = require('electron');
        clipboard.clear();
        clipboard.writeText('PinTask synthetic no-image test');
        if (!clipboard.readImage().isEmpty()) throw new Error('Synthetic text clipboard unexpectedly contains an image');
        return true;
      })()`);
      const noImage = await measuredAttempt(app, input, before, 'no-image', 20, originals.at(-1).id);
      assert.deepEqual(noImage.snapshot.state.captures, before.state.captures);
      assert.deepEqual(noImage.snapshot.inbox, before.inbox);
      assert.deepEqual(databaseCounts(profile), { tasks: 20, attachments: 20, empty: 0, orphaned: 0, schemaVersion: 3 });
      evidence.pt003.failures.push({ kind: 'no-image', passed: true, ...noImage.timing, message: noImage.snapshot.ui.message, counts: databaseCounts(profile) });
      const db = ownedDatabase(profile);
      try {
        db.exec(`CREATE TRIGGER pt003_forced_failure BEFORE INSERT ON attachments BEGIN SELECT RAISE(ABORT, 'pt003-forced-attachment-failure'); END;`);
      } finally { db.close(); }
      try {
        await writeSyntheticClipboard(app, syntheticPng(1280, 720, 200));
        before = await inboxSnapshot(app);
        app.expectMainDiagnostic('PinTask capture: save-error', 'pt003-forced-attachment-failure');
        const failure = await measuredAttempt(app, input, before, 'save-error', 20, originals.at(-1).id);
        assert.deepEqual(failure.snapshot.state.captures, before.state.captures);
        assert.deepEqual(failure.snapshot.inbox, before.inbox);
        assert.deepEqual(databaseCounts(profile), { tasks: 20, attachments: 20, empty: 0, orphaned: 0, schemaVersion: 3 });
        evidence.pt003.failures.push({ kind: 'save-error', passed: true, ...failure.timing, message: failure.snapshot.ui.message, counts: databaseCounts(profile) });
        await eventually(() => app.assertExpectedMainDiagnostics(), 'Observe intentional save-error production diagnostic');
        // Repeat the same failing status: sequence, not changed status text, must identify completion.
        before = failure.snapshot;
        const repeated = await measuredAttempt(app, input, before, 'save-error', 20, originals.at(-1).id);
        assert.deepEqual(repeated.snapshot.inbox, before.inbox);
        evidence.pt003.failures.push({ kind: 'repeated-save-error', passed: true, ...repeated.timing, message: repeated.snapshot.ui.message, counts: databaseCounts(profile) });
        await eventually(() => {
          app.assertExpectedMainDiagnostics();
          assert.equal(evidence.pt003.expectedMainDiagnostics.find(item => item.profile === 'pt003-capture').occurrences, 2);
        }, 'Observe both intentional attachment-failure diagnostics without ignoring other errors');
      } finally {
        const cleanup = ownedDatabase(profile);
        try { cleanup.exec('DROP TRIGGER pt003_forced_failure'); } finally { cleanup.close(); }
      }
    });
    assertForegroundPreserved(app, beforeForeground, 'twenty-capture-shortcuts-and-failure-shortcuts');
    app.assertPt003Healthy();
  }, { inspectMain: true });
  // App is closed before verifying bytes and transaction counts independently with SQLite.
  const counts = databaseCounts(profile);
  assert.equal(counts.tasks, 20);
  const store = new Store(join(profile, 'captures.sqlite'));
  try {
    for (const image of originals) {
      const saved = store.get(image.id);
      assert.ok(saved, 'Every timed keypress must have an independently persisted task/attachment');
      assert.equal(saved.createdAt, image.createdAt);
      assert.equal(saved.width, image.width);
      assert.equal(saved.height, image.height);
      assert.deepEqual(Buffer.from(saved.png), image.png, 'SQLite must store exact child clipboard.readImage().toPNG() bytes');
      assert.equal(sha256(saved.png), image.sha256);
      assert.equal(pngPixels(Buffer.from(saved.png)).rgbSha256, image.rgbSha256, 'Persisted pixels must match synthetic source content');
    }
  } finally { store.close(); }
  await withApp('pt003-capture', async (_, getState, app) => {
    await getState();
    const restarted = await readyInbox(app, 20);
    assert.equal(restarted.state.status, 'ready', 'Restart must not replay a saved/failure feedback');
    assert.equal(restarted.state.captureSequence, 0, 'Capture sequence is per app session, not a schema migration');
    assert.deepEqual(restarted.inbox.items.map(image => image.id), originals.map(image => image.id).reverse());
    assert.deepEqual(restarted.state.pins, []);
    evidence.pt003.captureRestart = {
      passed: true, counts,
      newest: await previewOriginal(app, originals.at(-1)),
      oldest: await previewOriginal(app, originals[0]),
    };
    app.assertPt003Healthy();
  });
  assert.equal(evidence.pt003.keypresses.length, 20);
  const p95 = evidence.pt003.performance.p95Milliseconds;
  evidence.pt003.performance.originalBytesIndependentlyVerified = true;
  evidence.pt003.performance.status = p95 <= 3000 ? 'passed' : 'failed';
  assert.ok(p95 <= 3000, `Actual global-keypress-to-success-feedback P95 ${p95.toFixed(2)}ms exceeds 3000ms`);
  evidence.checks.push({ task: 'PT-003', acceptance: 'AC-01', check: 'Twenty real clipboard/global shortcut transactions, no-image and attachment rollback failures, raw original bytes/pixels and restart', passed: true, counts, p95Milliseconds: p95 });
  console.log(`PT-003 twenty actual keypresses: P95 ${p95.toFixed(2)}ms <= 3000ms; raw originals/counts/failures/restart verified.`);
}

function taskDatabaseCounts(profile) {
  const db = ownedDatabase(profile);
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);
    assert.deepEqual(db.prepare('PRAGMA quick_check').all().map(row => row.quick_check), ['ok']);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    const tasks = db.prepare('SELECT count(*) AS n FROM tasks').get().n;
    const attachments = db.prepare('SELECT count(*) AS n FROM attachments').get().n;
    const text = db.prepare(`
      SELECT count(*) AS n FROM tasks LEFT JOIN attachments ON attachments.task_id = tasks.id
      WHERE attachments.task_id IS NULL
    `).get().n;
    const invalidAttachments = db.prepare(`
      SELECT count(*) AS n FROM attachments LEFT JOIN tasks ON tasks.id = attachments.task_id
      WHERE tasks.id IS NULL OR length(png) = 0 OR width <= 0 OR height <= 0
    `).get().n;
    assert.equal(invalidAttachments, 0, 'No orphaned or invalid attachments; pure text needs no attachment');
    assert.equal(tasks, attachments + text);
    return { schemaVersion: 3, tasks, attachments, text, invalidAttachments };
  } finally { db.close(); }
}

async function clickUi(app, selector, target) {
  assert.equal(await app.evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element || element.disabled || element.hidden || element.getClientRects().length === 0) return false;
    element.click();
    return true;
  })()`, target), true, `Real visible, enabled UI control must exist: ${selector}`);
}

async function fillTask(app, draft) {
  for (const [field, value] of Object.entries(draft)) {
    const id = { title: 'task-title', notes: 'task-notes', sourceUrl: 'task-source-url' }[field];
    assert.ok(id, `Unknown draft field ${field}`);
    assert.equal(await app.evaluate(`(() => {
      const input = document.getElementById(${JSON.stringify(id)});
      if (!input || input.disabled) return false;
      const prototype = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return input.value === ${JSON.stringify(value)};
    })()`), true, `React native input setter must retain ${field}`);
  }
}

async function taskUi(app) {
  return app.evaluate(`(() => {
    const visible = node => !!node && !node.hidden && node.getClientRects().length > 0;
    const detail = document.getElementById('task-detail');
    const error = document.getElementById('task-error');
    const feedback = document.getElementById('task-feedback');
    return {
      id: detail?.dataset.taskId ?? null, isNew: detail?.dataset.newTask === 'true',
      draft: detail ? {
        title: document.getElementById('task-title')?.value,
        notes: document.getElementById('task-notes')?.value,
        sourceUrl: document.getElementById('task-source-url')?.value
      } : null,
      view: document.getElementById('view-all')?.getAttribute('aria-pressed') === 'true' ? 'all' : 'inbox',
      ids: Array.from(document.querySelectorAll('#captures li[data-capture-id]')).map(row => row.dataset.captureId),
      listTag: document.getElementById('captures')?.tagName,
      warning: visible(document.getElementById('draft-warning')),
      feedback: feedback?.textContent ?? '', feedbackRole: feedback?.getAttribute('role'),
      error: visible(error) ? error.textContent : '', errorRole: error?.getAttribute('role'),
      saveDisabled: document.getElementById('save-task')?.disabled,
      pinDisabled: document.getElementById('open-selected-pin')?.disabled,
      sourceDisabled: document.getElementById('open-source')?.disabled ?? true,
      moveVisible: visible(document.getElementById('move-out')),
      imageId: document.getElementById('image')?.dataset.captureId ?? null,
      imageSrc: document.getElementById('image')?.getAttribute('src') ?? null,
      injectedScript: !!document.querySelector('#task-detail script') || window.__pt004Executed === true,
      status: document.getElementById('status')?.dataset.status,
      sequence: document.getElementById('status')?.dataset.sequence
    };
  })()`);
}

function assertTaskDetail(task, expected) {
  assert.deepEqual(Object.keys(task).sort(),
    ['id', 'title', 'createdAt', 'width', 'height', 'notes', 'sourceUrl', 'inInbox', 'status'].sort(),
    'Task detail must be a narrow record, without project or attachment bytes');
  assert.ok(typeof task.id === 'string' && task.id.length > 0);
  assert.ok(Number.isFinite(Date.parse(task.createdAt)));
  assert.ok((task.width === null && task.height === null) ||
    (Number.isInteger(task.width) && task.width > 0 && Number.isInteger(task.height) && task.height > 0));
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(task[key], value, `Task ${task.id}: ${key}`);
}

function assertTaskPage(page) {
  assert.deepEqual(Object.keys(page).sort(), ['items', 'nextCursor', 'total']);
  assert.ok(Number.isSafeInteger(page.total) && page.total >= 0);
  assert.ok(page.nextCursor === null || typeof page.nextCursor === 'string');
  assert.ok(Array.isArray(page.items) && page.items.length <= 50);
  for (const item of page.items) {
    assert.deepEqual(Object.keys(item).sort(), ['createdAt', 'height', 'id', 'title', 'width'],
      'Image/text list records keep the legacy metadata-only property set');
    assert.ok(typeof item.id === 'string' && item.id.length > 0);
    assert.ok(item.title === null || typeof item.title === 'string');
    assert.ok(Number.isFinite(Date.parse(item.createdAt)));
    assert.ok((item.width === null && item.height === null) ||
      (Number.isInteger(item.width) && item.width > 0 && Number.isInteger(item.height) && item.height > 0));
  }
}

async function waitTask(app, id, draft) {
  return eventually(async () => {
    const ui = await taskUi(app);
    assert.equal(ui.id, id);
    assert.equal(ui.isNew, id === null);
    if (draft) assert.deepEqual(ui.draft, draft);
    assert.equal(ui.feedbackRole, 'status');
    assert.equal(ui.errorRole, 'alert');
    assert.equal(ui.injectedScript, false, 'Literal notes must never become executable HTML');
    return ui;
  }, `Wait for ${id ?? 'new text'} task editor`);
}

async function selectTask(app, id) {
  assert.equal(await app.evaluate(`(() => {
    const row = Array.from(document.querySelectorAll('#captures li[data-capture-id]'))
      .find(row => row.dataset.captureId === ${JSON.stringify(id)});
    const button = row?.querySelector('button');
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`), true, 'Select an actual task list button');
}

async function taskView(app, view, expectedIds) {
  await clickUi(app, `#view-${view}`);
  return eventually(async () => {
    const ui = await taskUi(app);
    const page = await app.evaluate(`window.pinTask.readTasks(${JSON.stringify(view)}, null)`);
    assertTaskPage(page);
    if (view === 'inbox') assert.deepEqual(page, await app.evaluate('window.pinTask.readInbox(null)'),
      'Legacy readInbox remains inbox-only, even after text creation and organization');
    assert.equal(ui.view, view);
    assert.equal(ui.warning, false);
    assert.equal(ui.listTag, 'UL');
    assert.deepEqual(ui.ids, page.items.map(item => item.id));
    if (expectedIds) assert.deepEqual(ui.ids, expectedIds);
    return ui;
  }, `Switch to ${view} using the task UI`);
}

async function saveTaskUi(app, expected) {
  const before = await app.evaluate('window.pinTask.readState()');
  await clickUi(app, '#save-task');
  const result = await eventually(async () => {
    const ui = await taskUi(app);
    assert.ok(ui.id && !ui.isNew, 'Save must resolve to a stored task, not just a success message');
    const task = await app.evaluate(`window.pinTask.readTask(${JSON.stringify(ui.id)})`);
    const state = await app.evaluate('window.pinTask.readState()');
    assertTaskDetail(task, expected);
    assert.deepEqual(ui.draft, { title: task.title ?? '', notes: task.notes, sourceUrl: task.sourceUrl });
    assert.equal(ui.error, '');
    assert.equal(ui.warning, false);
    assert.ok(ui.feedback.trim(), 'Explicit save must have separate visible task feedback');
    assert.equal(state.taskRevision, before.taskRevision + 1, 'Exactly one revision per committed UI save');
    assert.equal(state.captureSequence, before.captureSequence, 'Task saves must not masquerade as captures');
    assert.equal(state.status, before.status);
    assert.equal(ui.status, before.status);
    assert.equal(ui.sequence, String(before.captureSequence), 'Capture feedback remains independently scoped');
    assert.equal(ui.saveDisabled, true, 'Successful save clears the dirty state');
    assert.equal(ui.injectedScript, false);
    return task;
  }, 'Commit and render explicit task UI save');
  app.assertPt003Healthy();
  return result;
}

async function newTextUi(app, draft) {
  await clickUi(app, '#new-text-task');
  await waitTask(app, null, { title: '', notes: '', sourceUrl: '' });
  const before = await app.evaluate('window.pinTask.readTasks("all", null)');
  await fillTask(app, draft);
  assert.equal((await app.evaluate('window.pinTask.readTasks("all", null)')).total, before.total,
    'Typing must never create a task before explicit Save');
  return saveTaskUi(app, {
    title: draft.title.trim(), notes: draft.notes, sourceUrl: draft.sourceUrl.trim(),
    width: null, height: null, inInbox: true, status: 'todo',
  });
}

async function assertTextSelection(app, task) {
  const ui = await waitTask(app, task.id, { title: task.title ?? '', notes: task.notes, sourceUrl: task.sourceUrl });
  assert.equal(ui.imageId, null);
  assert.equal(ui.imageSrc, null, 'Pure text must not retain an old preview or demand an attachment');
  assert.equal(ui.pinDisabled, true, 'No pin can be opened for pure text');
  assert.equal(ui.sourceDisabled, task.sourceUrl === '');
  assert.equal(ui.error, '');
  assert.equal(ui.injectedScript, false);
  assert.deepEqual((await app.evaluate('window.pinTask.readState()')).pins, []);
  app.assertPt003Healthy();
}

async function moveTaskUi(app, task) {
  const before = await app.evaluate('window.pinTask.readState()');
  const inboxBefore = await app.evaluate('window.pinTask.readInbox(null)');
  await clickUi(app, '#move-out');
  const moved = await eventually(async () => {
    const current = await app.evaluate(`window.pinTask.readTask(${JSON.stringify(task.id)})`);
    assert.deepEqual(current, { ...task, inInbox: false }, 'Move out changes only organization, never completion');
    const inbox = await app.evaluate('window.pinTask.readInbox(null)');
    const all = await app.evaluate('window.pinTask.readTasks("all", null)');
    const ui = await taskUi(app);
    const state = await app.evaluate('window.pinTask.readState()');
    assert.equal(inbox.total, inboxBefore.total - 1);
    assert.equal(inbox.items.some(item => item.id === task.id), false);
    assert.ok(all.items.some(item => item.id === task.id), 'Unassigned moved task remains in all todo tasks');
    if (ui.view === 'inbox') assert.equal(ui.ids.includes(task.id), false);
    assert.equal(state.taskRevision, before.taskRevision + 1);
    assert.equal(state.captureSequence, before.captureSequence);
    assert.equal(ui.error, '');
    return current;
  }, 'Move task out through the real UI without completing it');
  app.assertPt003Healthy();
  return moved;
}

async function dirtyNavigation(app, first, second) {
  await selectTask(app, second.id);
  await waitTask(app, second.id);
  const revision = (await app.evaluate('window.pinTask.readState()')).taskRevision;
  const assertGuard = async (before, action) => {
    await action();
    await eventually(async () => {
      const ui = await taskUi(app);
      assert.equal(ui.warning, true, 'Dirty navigation must ask before changing anything');
      assert.equal(ui.id, before.id);
      assert.equal(ui.isNew, before.isNew);
      assert.equal(ui.view, before.view);
      assert.deepEqual(ui.ids, before.ids);
      assert.deepEqual(ui.draft, before.draft);
      assert.equal(ui.imageId, before.imageId);
    }, 'Dirty editor remains selected until explicit Keep or Discard');
  };
  const keep = async before => {
    await clickUi(app, '#keep-editing');
    const ui = await taskUi(app);
    assert.equal(ui.warning, false);
    assert.equal(ui.id, before.id);
    assert.equal(ui.view, before.view);
    assert.deepEqual(ui.draft, before.draft);
  };
  await fillTask(app, { notes: 'unsaved selection draft' });
  let before = await taskUi(app);
  await assertGuard(before, () => selectTask(app, first.id));
  await keep(before);
  await assertGuard(before, () => selectTask(app, first.id));
  await clickUi(app, '#discard-and-switch');
  await waitTask(app, first.id, { title: first.title, notes: first.notes, sourceUrl: first.sourceUrl });
  await fillTask(app, { notes: 'unsaved tab draft' });
  before = await taskUi(app);
  await assertGuard(before, () => clickUi(app, '#view-all'));
  await keep(before);
  await assertGuard(before, () => clickUi(app, '#view-all'));
  await clickUi(app, '#discard-and-switch');
  await eventually(async () => {
    const ui = await taskUi(app);
    assert.equal(ui.view, 'all');
    assert.equal(ui.warning, false);
    assert.ok(ui.id && ui.draft);
    assert.notEqual(ui.draft.notes, 'unsaved tab draft');
  }, 'Discard permits switching the task view');
  await fillTask(app, { notes: 'unsaved new-task navigation draft' });
  before = await taskUi(app);
  await assertGuard(before, () => clickUi(app, '#new-text-task'));
  await keep(before);
  await assertGuard(before, () => clickUi(app, '#new-text-task'));
  await clickUi(app, '#discard-and-switch');
  await waitTask(app, null, { title: '', notes: '', sourceUrl: '' });
  await clickUi(app, '#cancel-new');
  await eventually(async () => assert.ok((await taskUi(app)).id), 'Cancel clean new form');
  assert.equal((await app.evaluate('window.pinTask.readState()')).taskRevision, revision,
    'Keep, Discard, navigation and cancel never persist drafts');
  for (const task of [first, second]) {
    assert.deepEqual(await app.evaluate(`window.pinTask.readTask(${JSON.stringify(task.id)})`), task);
  }
  evidence.checks.push({ task: 'PT-004', check: 'Dirty selection, tab and New all defer navigation; Keep preserves and Discard switches without saving', passed: true });
}

async function failedTaskSave(app, profile, command, draft, existing) {
  const operation = existing ? 'update' : 'create';
  const diagnostic = `pt004-forced-${operation}-failure`;
  const counts = taskDatabaseCounts(profile);
  const state = await app.evaluate('window.pinTask.readState()');
  const beforeUi = await taskUi(app);
  assert.deepEqual(beforeUi.draft, draft);
  assert.equal(beforeUi.feedback, '', 'Failure scenario starts without stale success feedback');
  const db = ownedDatabase(profile);
  try {
    db.exec(`CREATE TRIGGER pt004_forced_${operation} BEFORE ${existing ? 'UPDATE' : 'INSERT'} ON tasks
      BEGIN SELECT RAISE(ABORT, '${diagnostic}'); END;`);
  } finally { db.close(); }
  await app.evaluate(`(() => {
    const samples = [];
    const record = () => samples.push(document.getElementById('task-feedback')?.textContent ?? '');
    const observer = new MutationObserver(record);
    observer.observe(document.getElementById('task-detail'), { subtree: true, childList: true, characterData: true, attributes: true });
    record();
    window.__pt004SaveFeedback = { observer, samples };
  })()`);
  try {
    await app.withExpectedTaskError(command, diagnostic, async () => {
      await clickUi(app, '#save-task');
      await eventually(async () => {
        const ui = await taskUi(app);
        assert.ok(ui.error.trim(), 'Storage failure must be visibly reported in role=alert');
        assert.equal(ui.errorRole, 'alert');
        assert.equal(ui.id, beforeUi.id);
        assert.equal(ui.isNew, beforeUi.isNew);
        assert.equal(ui.view, beforeUi.view);
        assert.deepEqual(ui.draft, draft, 'Failed save must retain every input for recovery');
        assert.equal(ui.saveDisabled, false, 'Failure must leave Save usable for retry');
        assert.doesNotMatch(ui.feedback, /已保存|已创建|已移出|成功/);
      }, `Visible ${operation} failure with retained inputs`);
    });
    const after = await app.evaluate('window.pinTask.readState()');
    assert.equal(after.taskRevision, state.taskRevision, 'Failed command must not emit a successful revision');
    assert.equal(after.captureSequence, state.captureSequence);
    assert.deepEqual(taskDatabaseCounts(profile), counts, 'Failed transaction leaves all tasks and attachments intact');
    if (existing) assert.deepEqual(await app.evaluate(`window.pinTask.readTask(${JSON.stringify(existing.id)})`), existing);
    const samples = await app.evaluate(`(() => {
      window.__pt004SaveFeedback.observer.disconnect();
      const samples = window.__pt004SaveFeedback.samples;
      delete window.__pt004SaveFeedback;
      return samples;
    })()`);
    assert.ok(samples.length > 0);
    for (const text of samples) assert.doesNotMatch(text, /已保存|已创建|已移出|成功/, 'No transient fake task success during failure');
    evidence.pt004.failures.push({ operation, diagnostic, counts, retainedDraft: true, feedbackSamples: samples, passed: true });
  } finally {
    await app.evaluate(`(() => { window.__pt004SaveFeedback?.observer.disconnect(); delete window.__pt004SaveFeedback; })()`);
    const cleanup = ownedDatabase(profile);
    try { cleanup.exec(`DROP TRIGGER pt004_forced_${operation}`); } finally { cleanup.close(); }
  }
}

async function textTaskRegressions() {
  const profileName = 'pt004-text';
  let first;
  let second;
  let third;
  const notes = '  Literal plain notes\n<script>window.__pt004Executed = true</script>\n& <b>not HTML</b>  ';
  await withApp(profileName, async (profile, getState, app) => {
    await getState();
    await readyInbox(app, 0);
    assert.deepEqual(taskDatabaseCounts(profile), {
      schemaVersion: 3, tasks: 0, attachments: 0, text: 0, invalidAttachments: 0,
    });
    assert.deepEqual(readdirSync(profile).filter(file => file.includes('.pre-v3-')), [],
      'Fresh v3 initialization must not invent an upgrade backup');
    await expectRejected(app, `window.pinTask.createTextTask({title: '   ', notes: '\\n\\t ', sourceUrl: ''})`, /Invalid empty text task/i);
    assert.equal(taskDatabaseCounts(profile).tasks, 0);
    first = await newTextUi(app, { title: '   ', notes, sourceUrl: '  https://source.invalid/pt004  ' });
    await assertTextSelection(app, first);
    assert.equal(first.title, '', 'Notes-only text task is allowed');
    await fillTask(app, { title: '  Synthetic text action  ', sourceUrl: '  http://source.invalid/pt004-edited  ' });
    assert.equal((await taskUi(app)).sourceDisabled, true, 'Dirty editor cannot open even a valid stored source');
    first = await saveTaskUi(app, { ...first, title: 'Synthetic text action', sourceUrl: 'http://source.invalid/pt004-edited' });
    second = await newTextUi(app, { title: 'Second title-only task', notes: '', sourceUrl: '' });
    await assertTextSelection(app, second);
    await dirtyNavigation(app, first, second);
    await taskView(app, 'inbox', [second.id, first.id]);
    await selectTask(app, first.id);
    await assertTextSelection(app, first);
    first = await moveTaskUi(app, first);
    await taskView(app, 'all', [second.id, first.id]);
    await selectTask(app, first.id);
    await assertTextSelection(app, first);
    assert.equal((await taskUi(app)).moveVisible, false);
    await selectTask(app, second.id);
    await waitTask(app, second.id, { title: second.title, notes: second.notes, sourceUrl: second.sourceUrl });
    const failedUpdateDraft = { title: 'Retained failed update', notes: '  unchanged until Save\n<script>literal</script>  ', sourceUrl: '' };
    await fillTask(app, failedUpdateDraft);
    await failedTaskSave(app, profile, 'update-task', failedUpdateDraft, second);
    second = await saveTaskUi(app, { ...second, ...failedUpdateDraft });
    await taskView(app, 'inbox', [second.id]);
    assert.equal((await taskUi(app)).warning, false, 'Successful retry clears the dirty navigation guard');
    await clickUi(app, '#new-text-task');
    await waitTask(app, null);
    const failedCreateDraft = { title: 'Retained failed create', notes: '  recover my input\n<script>literal</script>  ', sourceUrl: '' };
    await fillTask(app, failedCreateDraft);
    await failedTaskSave(app, profile, 'create-text-task', failedCreateDraft);
    third = await saveTaskUi(app, { ...failedCreateDraft, width: null, height: null, inInbox: true, status: 'todo' });
    await assertTextSelection(app, third);
    const counts = taskDatabaseCounts(profile);
    assert.equal(counts.tasks, 3);
    assert.equal(counts.text, 3);
    assert.equal(counts.attachments, 0, 'Pure text never manufactures empty attachment rows');
    evidence.pt004.text = { ids: [first.id, second.id, third.id], counts, notesPreservedAsPlainText: true };
    app.assertPt003Healthy();
  });
  await withApp(profileName, async (profile, getState, app) => {
    await getState();
    await readyInbox(app, 2);
    await taskView(app, 'all', [third.id, second.id, first.id]);
    for (const task of [first, second, third]) {
      assert.deepEqual(await app.evaluate(`window.pinTask.readTask(${JSON.stringify(task.id)})`), task);
      await selectTask(app, task.id);
      await assertTextSelection(app, task);
    }
    assert.equal(taskDatabaseCounts(profile).attachments, 0);
    evidence.pt004.text.restart = true;
    app.assertPt003Healthy();
  });
  evidence.checks.push({ task: 'PT-004', acceptance: 'R02', check: 'Fresh v3 notes-only/title-only UI creation, literal script notes, explicit edit/save, move-out todo semantics, retained failures/retry and restart without any attachments', passed: true });
}

function legacySnapshots(profile) {
  return readdirSync(profile).filter(file => /^captures\.sqlite\.pre-v3-.+\.sqlite$/.test(file)).sort();
}

function verifyLegacySnapshot(profile, images) {
  const snapshots = legacySnapshots(profile);
  assert.equal(snapshots.length, 1, 'Exactly one same-directory pre-v3 snapshot');
  const filename = join(profile, snapshots[0]);
  const backup = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 1, 'Snapshot must precede ALTER TABLE/user_version update');
    assert.deepEqual(backup.prepare('PRAGMA quick_check').all().map(row => row.quick_check), ['ok']);
    assert.deepEqual(backup.prepare('PRAGMA foreign_key_check').all(), []);
    assert.deepEqual(backup.prepare('PRAGMA table_info(tasks)').all().map(row => row.name), ['id', 'title', 'created_at']);
    assert.equal(backup.prepare('SELECT count(*) AS n FROM tasks').get().n, images.length);
    assert.equal(backup.prepare('SELECT count(*) AS n FROM attachments').get().n, images.length);
    for (const image of images) {
      const row = backup.prepare(`SELECT t.id, t.title, t.created_at, a.png, a.width, a.height
        FROM tasks t JOIN attachments a ON a.task_id = t.id WHERE t.id = ?`).get(image.id);
      assert.deepEqual({ ...row, png: Buffer.from(row.png) }, {
        id: image.id, title: image.title, created_at: image.createdAt, width: image.width, height: image.height, png: image.png,
      }, 'Consistent v1 snapshot must contain every committed legacy field and exact PNG');
    }
  } finally { backup.close(); }
  return { filename: snapshots[0], sha256: sha256(readFileSync(filename)), schemaVersion: 1, quickCheck: 'ok', records: images.length };
}

async function packagedLegacyMigration() {
  const profileName = 'pt004-legacy';
  const profile = join(temp, profileName);
  mkdirSync(profile, { recursive: true });
  const legacy = new DatabaseSync(join(profile, 'captures.sqlite'));
  const images = [[1280, 720], [900, 1200]].map(([width, height], index) => {
    const png = syntheticPng(width, height, 70 + index);
    return {
      id: `pt004-v1-${index + 1}`, title: index === 0 ? null : 'Legacy synthetic title',
      createdAt: new Date(Date.UTC(2026, 0, 4, 0, 0, 2 - index)).toISOString(),
      width, height, png, sha256: sha256(png),
    };
  });
  try {
    // Handcraft the actual old schema, never use the upgraded Store to seed v1.
    legacy.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE tasks (id TEXT PRIMARY KEY NOT NULL, title TEXT, created_at TEXT NOT NULL) STRICT;
      CREATE TABLE attachments (
        task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id),
        png BLOB NOT NULL CHECK (length(png) > 0),
        width INTEGER NOT NULL CHECK (width > 0),
        height INTEGER NOT NULL CHECK (height > 0)
      ) STRICT;
      PRAGMA user_version = 1;
      BEGIN IMMEDIATE;
    `);
    for (const image of images) {
      legacy.prepare('INSERT INTO tasks (id, title, created_at) VALUES (?, ?, ?)').run(image.id, image.title, image.createdAt);
      legacy.prepare('INSERT INTO attachments (task_id, png, width, height) VALUES (?, ?, ?, ?)').run(image.id, image.png, image.width, image.height);
    }
    legacy.exec('COMMIT');
    assert.ok(existsSync(join(profile, 'captures.sqlite-wal')));
    assert.ok(statSync(join(profile, 'captures.sqlite-wal')).size > 0, 'Committed WAL must be part of the consistent snapshot');
    await withApp(profileName, async (_, getState, app) => {
      await getState();
      await readyInbox(app, images.length);
      const snapshot = verifyLegacySnapshot(profile, images);
      const counts = taskDatabaseCounts(profile);
      for (const image of images) {
        const task = await app.evaluate(`window.pinTask.readTask(${JSON.stringify(image.id)})`);
        assertTaskDetail(task, {
          id: image.id, title: image.title, createdAt: image.createdAt, width: image.width, height: image.height,
          notes: '', sourceUrl: '', inInbox: true, status: 'todo',
        });
        await previewOriginal(app, image);
      }
      assert.deepEqual(await app.evaluate('window.pinTask.readTasks("all", null)'), await app.evaluate('window.pinTask.readInbox(null)'));
      evidence.pt004.migration = {
        handcraftedV1: true, committedWalPresentAtLaunch: true, snapshot, counts,
        images: images.map(({ png, ...image }) => ({ ...image, pngBytes: png.length })),
      };
      app.assertPt003Healthy();
    });
  } finally { legacy.close(); }
  return images;
}

async function taskSecurity(app, profile, image, pinPage) {
  const id = JSON.stringify(image.id);
  const validDraft = `{title: 'synthetic', notes: '', sourceUrl: ''}`;
  const before = await app.evaluate('window.pinTask.readState()');
  const counts = taskDatabaseCounts(profile);
  const original = await app.evaluate(`window.pinTask.readTask(${id})`);
  for (const invalid of ['undefined', 'null', "''", '42', '{}', '[]', "'x'.repeat(129)"]) {
    for (const method of ['readTask', 'moveTaskOut', 'openTaskSource']) {
      await expectRejected(app, `window.pinTask.${method}(${invalid})`, /Invalid task (?:id|ID)/i);
    }
    await expectRejected(app, `window.pinTask.updateTask(${invalid}, ${validDraft})`, /Invalid task (?:id|ID)/i);
    if (invalid !== 'null') {
      await expectRejected(app, `window.pinTask.readTasks('all', ${invalid})`, /Invalid task (?:id|ID)/i);
    }
  }
  for (const invalid of ['undefined', 'null', "'done'", "'INBOX'", '42', '{}', '[]']) {
    await expectRejected(app, `window.pinTask.readTasks(${invalid}, null)`, /Invalid task view/i);
  }
  for (const method of ['readTask', 'moveTaskOut', 'openTaskSource']) {
    await expectRejected(app, `window.pinTask.${method}('pt004-missing')`, /Task not found/i);
  }
  await expectRejected(app, `window.pinTask.updateTask('pt004-missing', ${validDraft})`, /Task not found/i);
  await expectRejected(app, "window.pinTask.readTasks('all', 'pt004-missing')", /cursor.*not found/i);
  const badDrafts = [
    'undefined', 'null', "''", '42', '[]', '{}',
    `{title: null, notes: '', sourceUrl: ''}`, `{title: 42, notes: '', sourceUrl: ''}`,
    `{title: '', notes: null, sourceUrl: ''}`, `{title: '', notes: [], sourceUrl: ''}`,
    `{title: '', notes: '', sourceUrl: null}`, `{title: '', notes: '', sourceUrl: {}}`,
    `{title: 'x'.repeat(501), notes: '', sourceUrl: ''}`,
    `{title: '', notes: 'x'.repeat(50001), sourceUrl: ''}`,
    `{title: '', notes: '', sourceUrl: 'https://source.invalid/' + 'x'.repeat(4096)}`,
    `{title: 'bad\\0title', notes: '', sourceUrl: ''}`, `{title: '', notes: 'bad\\0notes', sourceUrl: ''}`,
    `{title: 'extra', notes: '', sourceUrl: '', id: 'forged'}`,
    `{title: 'extra', notes: '', sourceUrl: '', status: 'done'}`,
    `{title: 'extra', notes: '', sourceUrl: '', inInbox: false}`,
    ...['__proto__', 'constructor', 'prototype'].map(key =>
      `JSON.parse(${JSON.stringify(JSON.stringify({ title: 'extra', notes: '', sourceUrl: '', [key]: {} }))})`),
    ...['javascript:alert(1)', 'file:///C:/synthetic.png', 'data:text/plain,synthetic', 'ftp://source.invalid/',
      'https://user:password@source.invalid/', 'https://source.invalid/\nnext'].map(sourceUrl =>
      JSON.stringify({ title: 'bad URL', notes: '', sourceUrl })),
  ];
  for (const draft of badDrafts) {
    for (const expression of [`window.pinTask.createTextTask(${draft})`, `window.pinTask.updateTask(${id}, ${draft})`]) {
      await expectRejected(app, expression, /Invalid (?:task (?:draft|title|notes)|source URL)/i);
    }
  }
  for (const invalid of ['undefined', 'null', '0', "'true'", '{}']) {
    await expectRejected(app, `window.pinTask.setTaskDraftDirty(${invalid})`, /Invalid task draft state/i);
  }
  await expectRejected(app, `window.pinTask.openTaskSource(${id})`, /no source URL/i);
  // Corrupt only the synthetic row to prove opening revalidates stored URLs, not merely drafts.
  const unsafeStoredUrls = ['javascript:alert(1)', 'file:///C:/synthetic.png', 'data:text/plain,synthetic',
    'https://user:password@source.invalid/', 'https://source.invalid/\nnext'];
  try {
    for (const url of unsafeStoredUrls) {
      const db = ownedDatabase(profile);
      try { db.prepare('UPDATE tasks SET source_url = ? WHERE id = ?').run(url, image.id); } finally { db.close(); }
      await expectRejected(app, `window.pinTask.openTaskSource(${id})`, /Invalid source URL/i);
    }
  } finally {
    const db = ownedDatabase(profile);
    try { db.prepare('UPDATE tasks SET source_url = ? WHERE id = ?').run(original.sourceUrl, image.id); } finally { db.close(); }
  }
  for (const expression of [
    `window.pinTask.readTasks('inbox', null)`, `window.pinTask.readTask(${id})`,
    `window.pinTask.createTextTask(${validDraft})`, `window.pinTask.updateTask(${id}, ${validDraft})`,
    `window.pinTask.moveTaskOut(${id})`, `window.pinTask.openTaskSource(${id})`,
    'window.pinTask.setTaskDraftDirty(true)',
  ]) await expectRejected(app, expression, /Invalid prototype request source/i, pinPage);
  assert.deepEqual(await app.evaluate(`({
    invoke: typeof window.pinTask.invoke, send: typeof window.pinTask.send,
    ipc: typeof window.ipcRenderer, require: typeof require
  })`), { invoke: 'undefined', send: 'undefined', ipc: 'undefined', require: 'undefined' });
  assert.deepEqual(await app.evaluate(`window.pinTask.readTask(${id})`), original);
  assert.deepEqual(taskDatabaseCounts(profile), counts);
  const after = await app.evaluate('window.pinTask.readState()');
  assert.equal(after.taskRevision, before.taskRevision, 'Rejected requests must not increment revisions');
  assert.equal(after.captureSequence, before.captureSequence);
  app.assertPt003Healthy();
  evidence.checks.push({ task: 'PT-004', check: 'All new task APIs enforce pin/main boundary; invalid IDs/views/cursors/drafts/extra and prototype keys/URLs rejected; unsafe stored URLs rejected before any browser prompt', passed: true });
}

async function imageTaskRegressions(images) {
  const [older, newer] = images;
  let edited;
  const snapshot = evidence.pt004.migration.snapshot;
  await withApp('pt004-legacy', async (profile, getState, app) => {
    await getState();
    await readyInbox(app, images.length);
    assert.deepEqual(verifyLegacySnapshot(profile, images), snapshot, 'Restart neither remigrates nor changes the pre-upgrade snapshot');
    evidence.pt004.migration.restartCreatedNoSecondSnapshot = true;
    await previewOriginal(app, newer);
    for (const [width, height] of [[1060, 760], [560, 900]]) {
      evidence.pt004.layouts.push(await app.observeInboxLayout(width, height));
    }
    const draft = { title: '  Edited legacy action  ', notes: '  Plain image note\n<script>window.__pt004Executed = true</script>  ', sourceUrl: '' };
    await fillTask(app, draft);
    assert.equal((await app.evaluate(`window.pinTask.readTask(${JSON.stringify(newer.id)})`)).title, newer.title,
      'Editing image metadata is not autosaved');
    edited = await saveTaskUi(app, {
      id: newer.id, title: draft.title.trim(), notes: draft.notes, sourceUrl: '',
      createdAt: newer.createdAt, width: newer.width, height: newer.height, inInbox: true, status: 'todo',
    });
    await previewOriginal(app, newer, false);
    // Captures may have a blank action title; text-task nonempty creation rules do not apply here.
    await fillTask(app, { title: '' });
    edited = await saveTaskUi(app, { ...edited, title: '' });
    edited = await moveTaskUi(app, edited);
    await taskView(app, 'all', [newer.id, older.id]);
    await selectTask(app, newer.id);
    await waitTask(app, newer.id, { title: '', notes: edited.notes, sourceUrl: '' });
    const original = await previewOriginal(app, newer, false);
    assert.equal((await taskUi(app)).moveVisible, false);
    const detailAboveOriginal = await app.evaluate(`(() => {
      const detail = document.getElementById('task-detail');
      const image = document.getElementById('image');
      return !!(detail.compareDocumentPosition(image) & Node.DOCUMENT_POSITION_FOLLOWING);
    })()`);
    assert.equal(detailAboveOriginal, true, 'Editable details precede the original');
    await clickUi(app, '#open-selected-pin');
    let pages = await pinPages(app, [newer.id]);
    await decodedImages(app, [newer], pages);
    await taskSecurity(app, profile, newer, pages.get(newer.id));
    const beforeClose = await app.evaluate(`window.pinTask.readTask(${JSON.stringify(newer.id)})`);
    const beforeState = await app.evaluate('window.pinTask.readState()');
    await clickUi(app, '#close', pages.get(newer.id));
    await pinPages(app, []);
    assert.deepEqual(await app.evaluate(`window.pinTask.readTask(${JSON.stringify(newer.id)})`), beforeClose);
    await clickUi(app, '#open-selected-pin');
    pages = await pinPages(app, [newer.id]);
    await decodedImages(app, [newer], pages);
    assert.deepEqual(await app.evaluate(`window.pinTask.readTask(${JSON.stringify(newer.id)})`), beforeClose);
    const afterState = await app.evaluate('window.pinTask.readState()');
    assert.equal(afterState.taskRevision, beforeState.taskRevision);
    assert.equal(afterState.captureSequence, beforeState.captureSequence);
    assert.equal((await app.evaluate('window.pinTask.readInbox(null)')).items.some(item => item.id === newer.id), false);
    await clickUi(app, '#close', pages.get(newer.id));
    await pinPages(app, []);
    evidence.pt004.image = { id: newer.id, original, edited, detailAboveOriginal, pinCloseReopenPreservedTask: true };
    app.assertPt003Healthy();
  });
  await withApp('pt004-legacy', async (profile, getState, app) => {
    await getState();
    await readyInbox(app, 1);
    assert.deepEqual((await app.evaluate('window.pinTask.readState()')).pins, []);
    assert.deepEqual(await app.evaluate(`window.pinTask.readTask(${JSON.stringify(newer.id)})`), edited);
    await taskView(app, 'all', [newer.id, older.id]);
    await previewOriginal(app, newer);
    assert.deepEqual(verifyLegacySnapshot(profile, images), snapshot);
    const store = new Store(join(profile, 'captures.sqlite'));
    try {
      for (const image of images) assert.deepEqual(Buffer.from(store.get(image.id).png), image.png,
        'Metadata edits, organization, pins and restarts must never rewrite PNG bytes');
    } finally { store.close(); }
    evidence.pt004.image.restart = true;
    app.assertPt003Healthy();
  });
  evidence.checks.push({ task: 'PT-004', acceptance: 'AC-02/R02', check: 'Handcrafted WAL-backed v1 upgrades with consistent raw-PNG snapshot; image UI edits/move, all-view original and pin close/reopen preserve todo/IDs/PNG; restart creates no second snapshot', passed: true });
}

async function incomingCaptureDraftRegression() {
  if (!clipboardOptIn) {
    evidence.unverified.push('PT-004 capture-during-editing requires authorized PINTASK_TEST_CLIPBOARD=1; not simulated through production IPC.');
    return;
  }
  const originals = [];
  await withApp('pt004-incoming', async (profile, getState, app) => {
    await getState();
    const saved = await newTextUi(app, { title: 'Existing task', notes: 'Saved note', sourceUrl: '' });
    const retained = { title: saved.title, notes: 'Unsaved note during capture', sourceUrl: '' };
    await fillTask(app, retained);
    await withCaptureInput(async input => {
      for (let index = 0; index < 2; index++) {
        const sample = await writeSyntheticClipboard(app, syntheticPng(1280, 720, 210 + index));
        const before = await inboxSnapshot(app);
        const attempt = await measuredAttempt(app, input, before, 'saved', index + 2);
        const capture = { ...attempt.snapshot.state.latest, ...sample };
        originals.push(capture);
        const ui = await taskUi(app);
        if (index === 0) {
          assert.equal(ui.id, saved.id);
          assert.deepEqual(ui.draft, retained, 'Incoming capture must not overwrite an existing task draft');
          assert.deepEqual(await app.evaluate(`window.pinTask.readTask(${JSON.stringify(saved.id)})`), saved,
            'Unsaved edits must not be silently committed by capture');
          // A stale discard button clicked synchronously after Save must not escape the pending save lock.
          await clickUi(app, '#new-text-task');
          await eventually(async () => assert.equal((await taskUi(app)).warning, true), 'Show dirty navigation guard before Save');
          const revision = (await app.evaluate('window.pinTask.readState()')).taskRevision;
          assert.equal(await app.evaluate(`(() => {
            const staleDiscard = document.getElementById('discard-and-switch');
            document.getElementById('save-task').click();
            staleDiscard.click();
            return true;
          })()`), true);
          await eventually(async () => {
            const after = await taskUi(app);
            assert.equal(after.id, saved.id);
            assert.equal(after.isNew, false, 'Pending Save must block stale discard navigation');
            assert.equal(after.warning, false);
            assert.equal(after.saveDisabled, true);
            assert.deepEqual(after.draft, retained);
            const state = await app.evaluate('window.pinTask.readState()');
            assert.equal(state.taskRevision, revision + 1);
          }, 'Save completes in its original editor session');
          await clickUi(app, '#new-text-task');
          await waitTask(app, null, { title: '', notes: '', sourceUrl: '' });
          await fillTask(app, { title: 'Discarded draft' });
          await clickUi(app, '#new-text-task');
          await eventually(async () => assert.equal((await taskUi(app)).warning, true), 'Guard repeated new-task navigation');
          await clickUi(app, '#discard-and-switch');
          await waitTask(app, null, { title: '', notes: '', sourceUrl: '' });
          await fillTask(app, { title: 'New task draft kept during capture' });
        } else {
          assert.equal(ui.isNew, true);
          assert.deepEqual(ui.draft, { title: 'New task draft kept during capture', notes: '', sourceUrl: '' });
          assert.equal(taskDatabaseCounts(profile).tasks, 3, 'Typing a new draft must not create another task');
          await clickUi(app, '#cancel-new');
          await eventually(async () => assert.equal((await taskUi(app)).warning, true), 'Cancel respects dirty new-task guard');
          await clickUi(app, '#discard-and-switch');
          await eventually(async () => assert.equal((await taskUi(app)).isNew, false), 'Explicit discard exits new task');
        }
      }
    });
    evidence.pt004.incomingCapture = {
      passed: true, count: originals.length,
      existingDraftPreserved: true, newDraftPreserved: true,
      staleDiscardDuringSaveBlocked: true, repeatedNewDiscardResetsDraft: true,
    };
    app.assertPt003Healthy();
  }, { inspectMain: true });
  const store = new Store(join(temp, 'pt004-incoming', 'captures.sqlite'));
  try {
    for (const original of originals) assert.deepEqual(Buffer.from(store.get(original.id).png), original.png);
  } finally { store.close(); }
  evidence.checks.push({ task: 'PT-004', check: 'Real incoming captures preserve existing/new unsaved drafts; stale discard cannot bypass pending Save; saved captures retain exact PNG bytes', passed: true });
}

async function pt004() {
  await textTaskRegressions();
  const images = await packagedLegacyMigration();
  await imageTaskRegressions(images);
  await incomingCaptureDraftRegression();
  evidence.unverified.push('Valid source-link confirmation/browser launch intentionally not exercised; only empty and unsafe source opening rejections are automated.');
  console.log('PT-004 packaged migration, text/details UI, dirty guards, failed-save recovery, pin preservation and task security checks: OK.');
}

async function pt003() {
  const images = seedInbox();
  await inboxRegressions(images);
  await captureRegressions();
  console.log('PT-003 isolated inbox/pagination/original API/security/restart checks: OK.');
}

async function main() {
  if (scope === 'pt004') {
    await pt004();
    return;
  }
  if (scope === 'pt003') {
    await pt003();
    return;
  }
  await withApp('primary', async (profile, getState) => {
    const state = await getState();
    assert.equal(state.warning, false);
    assert.equal(state.imageSrc, null);
    assert.ok(existsSync(join(profile, 'captures.sqlite')));
    console.log('Packaged desktop launch, empty SQLite profile and real global registration: OK');
    await withApp('conflict', async (_, getConflictState) => {
      const conflict = await getConflictState();
      assert.equal(conflict.warning, true);
      console.log('Actual Windows hotkey collision and renderer warning: OK');
    });
  });
  const store = new Store(join(temp, 'primary', 'captures.sqlite'));
  try {
    store.save({ id: 'synthetic-sample', createdAt: new Date().toISOString(), width: 1, height: 1, png });
  } finally {
    store.close();
  }
  await withApp('primary', async (_, getState) => {
    await eventually(async () => {
      const state = await getState();
      assert.equal(state.imageSrc, `data:image/png;base64,${png.toString('base64')}`);
      assert.equal(state.width, 1);
    }, 'Render exact PNG bytes after restart', 4000);
    console.log('Packaged restart and decoded PNG readback: OK');
  });
  mkdirSync(join(temp, 'storage-failure', 'captures.sqlite'), { recursive: true });
  await withApp('storage-failure', async (_, getState) => {
    const state = await getState();
    assert.match(state.status, /\u65e0\u6cd5\u6253\u5f00\u672c\u5730\u6570\u636e\u5e93/);
    assert.equal(state.imageSrc, null);
    console.log('Packaged storage-open failure shown without a success state: OK');
  });
  await pt002();
  await pt003();
  await pt004();
}

main().then(() => {
  evidence.status = scope === 'pt004' || clipboardOptIn
    ? 'executable-checks-passed-owner-review-and-manual-checks-pending'
    : 'executable-checks-passed-PT003-keypress-performance-unverified-owner-review-and-manual-checks-pending';
}).catch(error => {
  evidence.status = 'failed';
  evidence.failure = { message: error.message, stack: error.stack, cause: error.cause?.stack ?? String(error.cause ?? '') };
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  evidence.finishedAt = new Date().toISOString();
  try {
    if (process.env.PINTASK_EVIDENCE_DIR) {
      const directory = resolve(process.env.PINTASK_EVIDENCE_DIR);
      mkdirSync(directory, { recursive: true });
      const filename = join(directory, `${evidenceTask.toLowerCase()}-windows-${evidence.startedAt.replace(/[:.]/g, '-')}.json`);
      writeFileSync(filename, JSON.stringify(evidence, null, 2), { flag: 'wx' });
      console.log(`${evidenceTask} JSON evidence (${scope} scope): ${filename}`);
    } else {
      console.log(`${evidenceTask} JSON evidence (stdout only): ${JSON.stringify(evidence)}`);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}).catch(error => {
  console.error('Evidence write/profile cleanup failed:', error);
  process.exitCode = 1;
});
