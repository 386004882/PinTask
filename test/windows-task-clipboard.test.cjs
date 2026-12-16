'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { crc32, deflateSync } = require('node:zlib');
const vm = require('node:vm');
const { maxTaskAttachmentBytes } = require('../dist/protocol');

const source = readFileSync(require.resolve('../dist/windows-task-clipboard'), 'utf8');
const PNG = 49152, BITMAP = 2, DIB = 8, DIBV5 = 17;
const pixel = Buffer.from([7, 9, 11, 0]);

function pngFixture() {
  const chunk = (tag, data) => {
    const bytes = Buffer.alloc(12 + data.length);
    bytes.writeUInt32BE(data.length);
    bytes.write(tag, 4); data.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  };
  const header = Buffer.from('00000001000000010802000000', 'hex');
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, 11, 9, 7]))), chunk('IEND', Buffer.alloc(0))]);
}

function dib(headerSize, depth, compression = 0, width = 1) {
  const bytes = Buffer.alloc(headerSize + 4);
  bytes.writeUInt32LE(headerSize);
  bytes.writeInt32LE(width, 4);
  bytes.writeInt32LE(headerSize === 124 ? -1 : 1, 8);
  bytes.writeUInt16LE(1, 12); bytes.writeUInt16LE(depth, 14);
  bytes.writeUInt32LE(compression, 16);
  if (compression === 3) {
    bytes.writeUInt32LE(0xff0000, 40); bytes.writeUInt32LE(0xff00, 44); bytes.writeUInt32LE(0xff, 48);
  }
  pixel.copy(bytes, headerSize);
  return bytes;
}

function mock(formats, bytes, options = {}) {
  const calls = [], origin = 100n;
  let opened = false;
  const ffi = {
    RegisterClipboardFormatW(name) { assert.equal(name, 'PNG'); return PNG; },
    OpenClipboard(hwnd) { assert.equal(hwnd, null); return opened = !options.busy; },
    CloseClipboard() { assert.ok(opened); opened = false; },
    EnumClipboardFormats(prev) { assert.ok(opened); return formats[formats.indexOf(prev) + 1] ?? 0; },
    GetClipboardData(format) { assert.ok(opened); calls.push(['get', format]); return 1n; },
    GlobalSize() { return options.globalSize ?? bytes.length; },
    GlobalLock() { calls.push(['lock']); return origin; },
    GlobalUnlock() { assert.ok(opened); calls.push(['unlock']); },
    memcpy(dest, address, size) { calls.push(['copy', size]); bytes.copy(dest, 0, Number(address - origin), Number(address - origin) + size); },
    GetObjectW(_handle, _size, out) {
      calls.push(['inspect-bitmap']); out.writeInt32LE(options.bitmapWidth ?? 1, 4); out.writeInt32LE(1, 8); return 32;
    },
    GetDC() { calls.push(['dc']); return 3n; },
    ReleaseDC() { calls.push(['release']); },
    CreateCompatibleBitmap() { calls.push(['create']); return 4n; },
    SetDIBits(_dc, _bitmap, start, lines, address, info) {
      calls.push(['convert']);
      assert.equal(start, 0); assert.equal(lines, 1);
      assert.equal(info.readUInt32LE(0), 40);
      assert.deepEqual(bytes.subarray(Number(address - origin)), pixel);
      if (info.readUInt32LE(16) === 3) assert.equal(info.readUInt32LE(40), 0xff0000);
      return options.convertFail ? 0 : lines;
    },
    GetDIBits(_dc, _bitmap, _start, lines, pixels, info) {
      calls.push(['read-bitmap']); assert.equal(info.readInt32LE(8), -1); pixel.copy(pixels); return lines;
    },
    DeleteObject(bitmap) { assert.equal(bitmap, 4n); calls.push(['delete']); },
  };
  const exports = {};
  vm.runInNewContext(source, {
    exports, Buffer, process: { platform: 'win32', env: { SystemRoot: 'C:\\Windows' } },
    require: name => name === 'koffi' ? { load: () => ({ func: declaration => {
      const key = declaration.match(/(\w+)\(/)[1];
      assert.ok(ffi[key], declaration);
      return ffi[key];
    } }) } : require(name.startsWith('./') ? `../dist/${name.slice(2)}` : name),
  });
  return {
    read() {
      try { return exports.readWindowsTaskClipboard(); }
      finally { assert.equal(opened, false, 'close clipboard on every path'); }
    },
    calls,
  };
}

test('Windows task clipboard handles text-only and busy clipboards without reading image data', () => {
  const text = mock([13, 1]);
  assert.equal(text.read(), null);
  assert.deepEqual(text.calls, []);
  const busy = mock([PNG], undefined, { busy: true });
  assert.throws(busy.read, /暂时不可用/);
  assert.deepEqual(busy.calls, []);
});

test('Windows task clipboard prefers registered PNG and checks bytes before locking or copying', () => {
  const png = pngFixture();
  const allocated = Buffer.concat([png, Buffer.alloc(4)]);
  const native = mock([DIB, BITMAP, PNG], allocated);
  assert.deepEqual(native.read().png, png); // Trailing GlobalAlloc padding is not image data.
  assert.deepEqual(native.calls, [['get', PNG], ['lock'], ['copy', allocated.length], ['unlock']]);
  const large = mock([PNG], png, { globalSize: maxTaskAttachmentBytes + 1 });
  assert.throws(large.read, /16 MiB/);
  assert.deepEqual(large.calls, [['get', PNG]]);
});

test('Windows task clipboard reads native DIB, DIBV5 and bitmap before synthesized equivalents', () => {
  for (const [formats, bytes] of [
    [[DIB, BITMAP, DIBV5], dib(40, 24)],
    [[DIBV5, DIB, BITMAP], dib(124, 32, 3)],
    [[BITMAP, DIB, DIBV5], undefined],
  ]) {
    const native = mock(formats, bytes);
    const result = native.read();
    assert.equal(result.width, 1); assert.equal(result.height, 1);
    assert.deepEqual(result.pixels, Buffer.from([7, 9, 11, 255]));
    assert.deepEqual(native.calls.filter(([name]) => name === 'get'), [['get', formats[0]]]);
    assert.deepEqual(native.calls.slice(-2), formats[0] === BITMAP ? [['read-bitmap'], ['release']] : [['release'], ['unlock']]);
  }
});

test('Windows task clipboard checks metadata before GDI and releases native resources on failure', () => {
  const largeDib = mock([DIB], dib(40, 24, 0, 8193));
  assert.throws(largeDib.read, /尺寸过大/);
  assert.deepEqual(largeDib.calls, [['get', DIB], ['lock'], ['copy', 40], ['unlock']]);
  const largeBitmap = mock([BITMAP], undefined, { bitmapWidth: 8193 });
  assert.throws(largeBitmap.read, /尺寸过大/);
  assert.deepEqual(largeBitmap.calls, [['get', BITMAP], ['inspect-bitmap']]);
  const failed = mock([DIB], dib(40, 24), { convertFail: true });
  assert.throws(failed.read, /无法读取/);
  assert.deepEqual(failed.calls.slice(-3), [['delete'], ['release'], ['unlock']]);
});
