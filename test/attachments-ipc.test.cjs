'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { basename, join, resolve } = require('node:path');
const { test } = require('node:test');
const { crc32, deflateSync } = require('node:zlib');
const vm = require('node:vm');
const protocol = require('../dist/protocol');
const platform = process.platform;
const directory = resolve('virtual-profile');

function load(name, mocks) {
  const dist = resolve('dist');
  const exports = {};
  const path = join(dist, `${name}.js`);
  vm.runInNewContext(readFileSync(path, 'utf8'), {
    exports, __dirname: dist, Buffer, Uint8Array, process: { platform },
    console: { error: () => {} },
    require: name => Object.hasOwn(mocks, name) ? mocks[name] : name.startsWith('./')
      ? require(resolve(dist, name)) : require(name),
  }, { filename: path });
  return exports;
}

function chunk(type, bytes) {
  const data = Buffer.concat([Buffer.from(type), bytes]);
  const head = Buffer.alloc(4), checksum = Buffer.alloc(4);
  head.writeUInt32BE(bytes.length); checksum.writeUInt32BE(crc32(data));
  return Buffer.concat([head, data, checksum]);
}

const signature = Buffer.from('89504e470d0a1a0a', 'hex');
function png(value = 1, width = 1, height = 1, padding = 0) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2;
  return Buffer.concat([signature, chunk('IHDR', header), ...(padding ? [chunk('tEXt', Buffer.alloc(padding))] : []),
    chunk('IDAT', deflateSync(Buffer.from([0, value, 0, 0]))), chunk('IEND', Buffer.alloc(0))]);
}

function jpeg(width = 1) {
  // Minimal marker stream; the native codec is mocked.
  const head = Buffer.from('ffd8ffc0000b080001000101011100ffda0008010100003f00aaffd9', 'hex');
  head.writeUInt16BE(width, 9);
  return head;
}

function image(bytes, size = { width: 1, height: 1 }) {
  return { isEmpty: () => !bytes, getSize: () => size, toPNG: () => bytes };
}

function animatedPng() {
  const base = png();
  const animation = Buffer.alloc(8); animation.writeUInt32BE(2);
  function frame(seq) {
    const control = Buffer.alloc(26);
    control.writeUInt32BE(seq); control.writeUInt32BE(1, 4); control.writeUInt32BE(1, 8);
    control.writeUInt16BE(1, 20); control.writeUInt16BE(10, 22);
    return chunk('fcTL', control);
  }
  const seq = Buffer.from([0, 0, 0, 2]);
  return Buffer.concat([base.subarray(0, 33), chunk('acTL', animation), frame(0), base.subarray(33, -12),
    frame(1), chunk('fdAT', Buffer.concat([seq, deflateSync(Buffer.from([0, 0, 1, 0]))])), base.subarray(-12)]);
}

async function mainHarness(options = {}) {
  const calls = [], sent = [];
  const handlers = new Map(), files = new Map(), reserved = new Set(), backups = new Set();
  const existing = new Map([['active', true], ['recycled', false]]);
  let lease = true, epoch = 'a', stamp = 'set-1', content = null, sequenceHandler;
  let dialogChoice = { canceled: true, filePaths: [] }, clipboardRaster = null;
  const snapshot = () => existing.has('recycled')
    ? { stamp, tasks: 1, attachments: 2 } : { stamp: 'empty', tasks: 0, attachments: 0 };
  const data = {
    latest: () => null,
    recent: () => [],
    readEditor: () => ({ epoch }),
    readTaskAttachment(taskId, attachmentId) {
      calls.push(['attachment-read', taskId, attachmentId]);
      return taskId === 'active' && ['first', 'second'].includes(attachmentId)
        ? { id: taskId, width: 1, height: 1, png: png(attachmentId === 'first' ? 1 : 2), createdAt: 'today' } : null;
    },
    recyclePurgeSnapshot: snapshot,
    exportBackup(path) {
      assert.ok(reserved.has(resolve(path, '..')));
      calls.push(['validated-backup', path]);
      if (options.backupError) throw new Error('synthetic snapshot validation failed');
      backups.add(path);
      options.afterBackup?.();
    },
    purgeRecycle(confirmed) {
      assert.equal(confirmed, snapshot().stamp);
      assert.equal(backups.size, 1);
      calls.push(['purge', confirmed]);
      if (options.purgeError) throw new Error('synthetic transaction failed');
      existing.delete('recycled');
      return 1;
    },
    getTask: id => existing.get(id) ? { id } : null,
    isRecycled: id => existing.get(id) === false,
  };
  const stat = (record = {}) => ({
    isDirectory: () => !record.bytes && !record.size && !record.link,
    isFile: () => !record.link && !!(record.bytes || record.size),
    size: BigInt(record.size ?? record.bytes?.length ?? 0),
    ino: 1n, dev: 1n, ctimeNs: 0n, mtimeNs: 0n,
  });
  const imageInput = load('task-image-input', {
    'node:fs/promises': {
      async lstat(path) { calls.push(['stat', path]); return stat(files.get(path)); },
      async open(path) {
        calls.push(['read-file', path]);
        const record = files.get(path);
        return {
          async stat() { return stat(record); },
          async read(bytes, offset, length, position) {
            return { bytesRead: record.bytes.copy(bytes, offset, position, position + length) };
          },
          async close() {},
        };
      },
    },
    './windows-dataset-files': { requireLocalWindowsDrive: root => assert.match(root, /^[a-z]:\\$/i) },
  });
  const app = Object.assign(new EventEmitter(), {
    commandLine: { getSwitchValue: () => '' }, getPath: () => directory, setPath() {},
    setAppUserModelId() {}, requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(), quit() { calls.push(['quit']); },
  });
  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
      content = this;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {}, send: (...args) => sent.push(args), setWindowOpenHandler() {},
      });
    }
    isDestroyed() { return false; }
    isVisible() { return true; }
    isMinimized() { return false; }
    removeMenu() {}
    async loadFile() {}
  }
  const electron = {
    app, BrowserWindow, screen: new EventEmitter(),
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    dialog: {
      showOpenDialog: async (_window, config) => {
        calls.push(['open-dialog', config]);
        return options.pick?.() ?? dialogChoice;
      },
      showMessageBox: async (_window, config) => {
        calls.push(['confirm', config]);
        return { response: await (options.confirm?.() ?? 0) };
      },
    },
    clipboard: {
      readImage() { assert.fail('task paste must not decode the system clipboard through Electron'); },
      writeImage(decoded) { calls.push(['clipboard-write', decoded.toPNG()]); },
    },
    nativeImage: {
      createFromBuffer(bytes) { calls.push(['decode-jpeg', bytes]); return image(options.jpegPng ?? png(4)); },
      createFromBitmap(pixels, size) { calls.push(['encode-bitmap', pixels, size]); return image(png(9)); },
    },
  };
  load('main', {
    electron,
    './image-clipboard': load('image-clipboard', { electron: { ...electron, nativeImage: {
      createFromBuffer: bytes => image(options.copyDecodeFails ? null : bytes),
    } } }),
    'node:fs': {
      mkdirSync(path) {
        calls.push(['mkdir', path]);
        if (options.collision || reserved.has(path)) throw new Error('already exists');
        reserved.add(path);
      },
      rmdirSync(path) { reserved.delete(path); },
      openSync(path) { assert.ok(backups.has(path)); calls.push(['open-backup', path]); return 5; },
      fsyncSync(fd) {
        assert.equal(fd, 5);
        calls.push(['flush']);
        if (options.flushError) throw new Error('synthetic flush failure');
      },
      closeSync(fd) { assert.equal(fd, 5); },
    },
    './data-location': {
      prepareV03R6Profile() {},
      DataLocation: class {
        open() { return data; }
        state() { return { selection: { current: { directory: { path: directory } } }, stage: 'active' }; }
        activeDirectory() { return directory; }
        checkedActiveDirectory() { assert.ok(lease); return directory; }
        checkedActivePinSessionKey() { return 'a'.repeat(64); }
        canResumeSource() { return lease; }
      },
    },
    './desktop': { readClipboardScreenshot() { throw new Error('do not access the OS clipboard'); } },
    './capture': {
      captureScreenshot() {
        calls.push(['capture']);
        return { kind: 'duplicate', id: 'recycled', pending: { id: 'duplicate-token' } };
      },
    },
    './pins': { PinWindows: class { async initialize() {} summary() { return []; } openSnapshot() { return []; } } },
    './pin-session': { PinSession: class { load() { return []; } save() {} } },
    './project-order': { ProjectOrder: class {}, projectOrderFile: 'project-order.json' },
    './resident': { ResidentDesktop: class {
      state = {};
      start() {}
      setPaused(value) { calls.push(['pause', value]); }
      settleDeliveries() { calls.push(['settle']); return options.settle?.() ?? Promise.resolve(); }
    } },
    './settings': {
      SettingsService: class {
        constructor(_disk, _global, callbacks) { sequenceHandler = callbacks.capture; }
        state = { requested: { shortcuts: {} }, active: { capture: null, togglePins: null }, unavailable: [] };
        start() {}
      },
      displayAccelerator: () => '',
      settingsDisk() {},
    },
    './storage-schema': { SCHEMA_VERSION: 8 },
    './task-image-input': imageInput,
    './windows-pin-shortcut': { WindowsPinShortcut: { async create() {} } },
    './windows-task-clipboard': { readWindowsTaskClipboard: () => clipboardRaster },
  });
  await new Promise(resolve => setImmediate(resolve));
  const source = { sender: content.webContents, senderFrame: content.webContents.mainFrame };
  return {
    handlers, source, sent, calls, files, existing, backups, lifecycle: app,
    invoke: (channel, ...args) => handlers.get(channel)(source, ...args),
    addFile(name, record) { const path = join(directory, name); files.set(path, record); return path; },
    choose(...filePaths) { dialogChoice = { canceled: false, filePaths }; },
    clipboard: value => { clipboardRaster = value; },
    capture: () => sequenceHandler(),
    changedSet: () => { stamp = 'set-2'; },
    changedEpoch: () => { epoch = 'b'; },
    lostLease: () => { lease = false; },
    navigate: () => content.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }),
  };
}

test('PT-023 preload only forwards narrow attachment and purge IPC and main rejects foreign or detached frames', async () => {
  let bridge;
  const invoked = [];
  load('preload', { electron: {
    contextBridge: { exposeInMainWorld(name, api) { assert.equal(name, 'pinTask'); bridge = api; } },
    ipcRenderer: { invoke: (...args) => invoked.push(args) },
  } });
  bridge.pickTaskImages('ignored');
  bridge.pasteTaskImage('ignored');
  bridge.readTaskAttachment('active', 'second');
  bridge.copyTaskAttachment('active', 'second');
  bridge.emptyRecycleBin('ignored');
  assert.deepEqual(invoked, [[protocol.pickTaskImages], [protocol.pasteTaskImage],
    [protocol.readTaskAttachment, 'active', 'second'], [protocol.copyTaskAttachment, 'active', 'second'],
    [protocol.emptyRecycleBin]]);
  assert.equal(bridge.invoke, undefined);

  const app = await mainHarness();
  const foreign = { mainFrame: {} };
  for (const [channel, ...args] of invoked) {
    const handler = app.handlers.get(channel);
    for (const event of [{ sender: foreign, senderFrame: foreign.mainFrame }, { ...app.source, senderFrame: {} },
      { ...app.source, senderFrame: null }]) {
      await assert.rejects(async () => handler(event, ...args), /Invalid prototype request source/);
    }
    app.source.senderFrame.detached = true;
    await assert.rejects(async () => handler(app.source, ...args), /Invalid prototype request source/);
    delete app.source.senderFrame.detached;
  }
  for (const channel of [protocol.pickTaskImages, protocol.pasteTaskImage, protocol.emptyRecycleBin]) {
    await assert.rejects(async () => app.invoke(channel, 'arbitrary path'), /Invalid request arguments/);
  }
  assert.throws(() => app.invoke(protocol.readTaskAttachment, 'active'), /Invalid task attachment request/);
  assert.throws(() => app.invoke(protocol.readTaskAttachment, 'active', '\0'), /Invalid task id/);
  assert.deepEqual(app.calls, []);
});

test('AC-26 workbench copies full committed bytes only for the requested task and attachment', async () => {
  const options = {};
  const app = await mainHarness(options);
  const copy = (...args) => app.invoke(protocol.copyTaskAttachment, ...args);
  assert.throws(() => copy('active'), /Invalid task attachment request/);
  assert.throws(() => copy('active', '\0'), /Invalid task id/);
  assert.equal(copy('recycled', 'second'), false);
  assert.equal(copy('active', 'removed'), false);
  assert.equal(copy('active', 'second'), true);
  options.copyDecodeFails = true;
  assert.equal(copy('active', 'first'), false);
  assert.deepEqual(app.calls, [
    ['attachment-read', 'recycled', 'second'], ['attachment-read', 'active', 'removed'],
    ['attachment-read', 'active', 'second'], ['clipboard-write', png(2)], ['attachment-read', 'active', 'first'],
  ]);
});

test('PT-023 native multi-pick preserves PNG bytes, normalizes JPEG and drops stale dialog results', async () => {
  const options = {};
  const app = await mainHarness(options);
  assert.equal((await app.invoke(protocol.pickTaskImages)).length, 0);
  const pngPath = app.addFile('original.PNG', { bytes: png(7) });
  const jpegPath = app.addFile('local.jpeg', { bytes: jpeg() });
  app.choose(pngPath, jpegPath);
  const images = await app.invoke(protocol.pickTaskImages);
  assert.equal(images.length, 2);
  assert.equal(images[0].constructor, Uint8Array);
  assert.deepEqual(Buffer.from(images[0]), png(7));
  assert.deepEqual(Buffer.from(images[1]), png(4));
  assert.deepEqual(Array.from(app.calls[0][1].properties), ['openFile', 'multiSelections', 'noResolveAliases', 'dontAddToRecent']);
  assert.equal(app.calls.filter(([name]) => name === 'decode-jpeg').length, 1);
  let finish;
  options.pick = () => new Promise(resolve => { finish = resolve; });
  const pending = app.invoke(protocol.pickTaskImages);
  await assert.rejects(app.invoke(protocol.pickTaskImages), /已打开/);
  assert.throws(() => app.invoke(protocol.pasteTaskImage), /关闭/);
  app.navigate();
  finish({ canceled: false, filePaths: [pngPath] });
  await assert.rejects(pending, /已变更/);
  assert.equal(app.calls.filter(([name]) => name === 'read-file').length, 2);
});

test('PT-023 image input rejects excessive counts, dimensions, malformed data and non-local or non-regular files', async () => {
  const app = await mainHarness();
  for (const [paths, failure] of [
    [Array(13).fill(join(directory, 'count.png')), /最多选择 12/],
    [['https://example.invalid/remote.png'], /本机/],
    [[join(directory, 'other.gif')], /只支持 PNG 或 JPEG/],
    [[app.addFile('oversize.png', { size: protocol.maxTaskAttachmentBytes + 1 })], /大小限制/],
    [[app.addFile('link.png', { link: true })], /普通图片文件/],
    [[app.addFile('huge.png', { bytes: png(3, 8192, 8192) })], /尺寸过大/],
    [[app.addFile('huge.jpg', { bytes: jpeg(9000) })], /尺寸过大/],
    [[app.addFile('truncated.jpg', { bytes: jpeg().subarray(0, -1) })], /JPEG/],
    [[app.addFile('spoofed.jpg', { bytes: png() })], /JPEG/],
    [[app.addFile('truncated.png', { bytes: png().subarray(0, -1) })], /Invalid backup PNG/],
  ]) {
    app.choose(...paths);
    await assert.rejects(app.invoke(protocol.pickTaskImages), failure);
  }
  assert.equal(app.calls.some(([name]) => name === 'decode-jpeg'), false);
  assert.equal(app.calls.some(([name, path]) => name === 'read-file' && ['link.png', 'oversize.png'].includes(basename(path))), false);
});

test('PT-023 multi-pick enforces aggregate encoded budgets before and after normalization', async () => {
  const large = png(1, 1, 1, 12 * 1024 * 1024);
  const app = await mainHarness({ jpegPng: large });
  const pngPaths = Array.from({ length: 4 }, (_, i) => app.addFile(`large-${i}.png`, { bytes: large }));
  app.choose(...pngPaths);
  await assert.rejects(app.invoke(protocol.pickTaskImages), /大小限制/);
  assert.equal(app.calls.filter(([name]) => name === 'read-file').length, 3);
  const jpegPaths = Array.from({ length: 4 }, (_, i) => app.addFile(`small-${i}.jpg`, { bytes: jpeg() }));
  app.choose(...jpegPaths);
  await assert.rejects(app.invoke(protocol.pickTaskImages), /总大小/);
  assert.equal(app.calls.filter(([name]) => name === 'decode-jpeg').length, 4);
});

test('PT-023 explicit PNG selection and clipboard PNG accept only still images', async () => {
  const app = await mainHarness();
  const animation = animatedPng();
  app.choose(app.addFile('animation.png', { bytes: animation }));
  await assert.rejects(app.invoke(protocol.pickTaskImages), /animated PNG/);
  app.clipboard({ png: animation });
  assert.throws(() => app.invoke(protocol.pasteTaskImage), /animated PNG/);
  assert.equal(app.calls.some(([name]) => name === 'encode-bitmap' || name === 'decode-jpeg'), false);
});

test('PT-023 paste reads only explicit image data, not ordinary text; attachment reads remain task-scoped', async () => {
  const app = await mainHarness();
  assert.equal(app.invoke(protocol.pasteTaskImage), null);
  app.clipboard({ png: png(8) });
  assert.deepEqual(Buffer.from(app.invoke(protocol.pasteTaskImage)), png(8));
  assert.equal(app.calls.length, 0);
  app.clipboard({ pixels: Buffer.from([0, 0, 9, 255]), width: 1, height: 1 });
  assert.deepEqual(Buffer.from(app.invoke(protocol.pasteTaskImage)), png(9));
  app.clipboard({ pixels: Buffer.alloc(4), width: 8193, height: 1 });
  assert.throws(() => app.invoke(protocol.pasteTaskImage), /尺寸过大/);
  assert.equal(app.calls.filter(([name]) => name === 'encode-bitmap').length, 1);
  const result = app.invoke(protocol.readTaskAttachment, 'active', 'second');
  assert.equal(result.id, 'active');
  assert.equal(result.dataUrl, `data:image/png;base64,${png(2).toString('base64')}`);
  assert.throws(() => app.invoke(protocol.readTaskAttachment, 'active', 'unrelated'), /not found/);
  assert.throws(() => app.invoke(protocol.readTaskAttachment, 'recycled', 'second'), /not found/);
});

test('PT-023 purge cancels by default, returns empty quietly and cannot bypass dirty drafts', async () => {
  const app = await mainHarness();
  app.invoke(protocol.setTaskDraftDirty, true);
  assert.equal((await app.invoke(protocol.emptyRecycleBin)).kind, 'failed');
  assert.deepEqual(app.calls, []);
  app.invoke(protocol.setTaskDraftDirty, false);
  assert.equal((await app.invoke(protocol.emptyRecycleBin)).kind, 'cancelled');
  const [name, warning] = app.calls[0];
  assert.equal(name, 'confirm');
  assert.equal(warning.defaultId, 0);
  assert.equal(warning.cancelId, 0);
  assert.match(warning.message, /1 项任务、2 张图片.*事件历史/);
  assert.match(warning.detail, /不能直接撤销/);
  assert.equal(app.calls.length, 1);
  app.existing.delete('recycled');
  assert.equal((await app.invoke(protocol.emptyRecycleBin)).kind, 'empty');
  assert.equal(app.calls.length, 1);
});

test('PT-023 purge checkpoints, preserves active tasks, invalidates a dead duplicate and refreshes only after commit', async () => {
  let confirm;
  const app = await mainHarness({ confirm: () => new Promise(resolve => { confirm = resolve; }) });
  app.capture();
  const state = () => app.invoke(protocol.readPrototypeState);
  assert.equal(state().duplicateCapture.token, 'duplicate-token');
  const pending = app.invoke(protocol.emptyRecycleBin);
  assert.equal(state().dataLocation.phase, 'working');
  assert.equal((await app.invoke(protocol.emptyRecycleBin)).kind, 'failed');
  await assert.rejects(app.invoke('pintask:restore-backup'), /清空回收站期间/);
  assert.throws(() => app.invoke(protocol.forceCapture, 'duplicate-token'), /清空回收站期间/);
  app.capture();
  assert.equal(state().captureSequence, 1);
  assert.throws(() => app.invoke(protocol.pasteTaskImage), /无法访问/);
  let prevented = false;
  app.lifecycle.emit('before-quit', { preventDefault: () => { prevented = true; } });
  assert.ok(prevented);
  confirm(1);
  const result = await pending;
  assert.equal(result.kind, 'emptied');
  assert.equal(result.count, 1);
  assert.ok(app.backups.has(result.backupPath));
  assert.match(basename(result.backupPath), /PinTask-v8-pre-purge\.sqlite/);
  assert.deepEqual([...app.existing], [['active', true]]);
  assert.equal(state().duplicateCapture, null);
  assert.equal(state().taskRevision, 1);
  assert.equal(state().dataLocation.phase, 'available');
  assert.equal(app.sent.at(-1)[0], protocol.prototypeStateChanged);
  assert.deepEqual(app.calls.map(([name]) => name), [
    'capture', 'confirm', 'pause', 'settle', 'mkdir', 'validated-backup', 'open-backup', 'flush', 'purge', 'pause',
  ]);
});

test('PT-023 purge fails closed on stale confirmation, dirty drafts, backup/lease failures and rollback', async () => {
  for (const [label, change, afterBackup] of [
    ['recycled set replaced', app => app.changedSet()],
    ['epoch changed', app => app.changedEpoch()],
    ['lease lost', app => app.lostLease()],
    ['navigation', app => app.navigate()],
    ['dirty draft', app => app.invoke(protocol.setTaskDraftDirty, true)],
    ['case changed after backup', app => app.changedSet(), true],
  ]) {
    let app;
    const options = { confirm: () => { if (!afterBackup) change(app); return 1; },
      afterBackup: () => { if (afterBackup) change(app); } };
    app = await mainHarness(options);
    const result = await app.invoke(protocol.emptyRecycleBin);
    assert.equal(result.kind, 'failed', label);
    assert.equal(app.calls.some(([name]) => name === 'purge'), false, label);
    assert.equal(!!result.backupPath, !!afterBackup, label);
    assert.equal(app.existing.has('recycled'), true, label);
  }
  for (const flag of ['collision', 'backupError', 'flushError', 'purgeError']) {
    const app = await mainHarness({ confirm: () => 1, [flag]: true });
    const result = await app.invoke(protocol.emptyRecycleBin);
    assert.equal(result.kind, 'failed', flag);
    assert.equal(app.calls.some(([name]) => name === 'purge'), flag === 'purgeError', flag);
    assert.equal(!!result.backupPath, flag === 'purgeError', flag);
    assert.equal(app.existing.has('recycled'), true, flag);
    assert.equal(app.invoke(protocol.readPrototypeState).taskRevision, 0, flag);
    assert.deepEqual(app.calls.filter(([name]) => name === 'pause'), [['pause', true], ['pause', false]], flag);
  }
});
