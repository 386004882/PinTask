'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { crc32, deflateSync } = require('node:zlib');
const { decodePngRgba8, validatePng } = require('../dist/png');

function chunk(name, bytes) {
  const result = Buffer.alloc(bytes.length + 12);
  result.writeUInt32BE(bytes.length);
  result.write(name, 4, 4, 'ascii');
  bytes.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, result.length - 4)), result.length - 4);
  return result;
}

function image({ width = 1, height = 1, color = 6, depth = 8, interlace = 0,
  rows = Buffer.from([0, 1, 2, 3, 255]), compressed, palette, extra = [] } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4);
  header[8] = depth; header[9] = color; header[12] = interlace;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header), ...(palette ? [chunk('PLTE', palette)] : []),
    chunk('IDAT', compressed ?? deflateSync(rows)), ...extra, chunk('IEND', Buffer.alloc(0))]);
}

test('backup PNG validation accepts standard grayscale, truecolor, indexed and Adam7 data', () => {
  validatePng(image(), 1, 1);
  validatePng(image({ color: 0, depth: 1, rows: Buffer.from([0, 128]) }), 1, 1);
  validatePng(image({ color: 2, depth: 16, rows: Buffer.from([0, 0, 1, 0, 2, 0, 3]) }), 1, 1);
  validatePng(image({ color: 4, rows: Buffer.from([0, 128, 255]) }), 1, 1);
  validatePng(image({ color: 3, depth: 1, rows: Buffer.from([0, 0]),
    palette: Buffer.from([255, 255, 255]) }), 1, 1);
  validatePng(image({ interlace: 1 }), 1, 1);
});

test('backup PNG validation rejects corrupt bytes, checksums, incomplete streams, metadata and filters', () => {
  const valid = image();
  const badChecksum = Buffer.from(valid); badChecksum[45] ^= 1;
  for (const png of [Buffer.from([0]), valid.subarray(0, valid.length - 1), badChecksum,
    image({ compressed: Buffer.from([0]) }),
    image({ rows: Buffer.from([0, 1]) }),
    image({ rows: Buffer.from([5, 1, 2, 3, 255]) }),
    image({ compressed: Buffer.concat([deflateSync(Buffer.from([0, 1, 2, 3, 255])), Buffer.from([1])]) }),
    image({ color: 3, depth: 1, rows: Buffer.from([0, 128]), palette: Buffer.from([0, 0, 0]) }),
    image({ extra: [chunk('UNKN', Buffer.alloc(0))] }),
  ]) assert.throws(() => validatePng(png, 1, 1), /Invalid backup PNG/);
  assert.throws(() => validatePng(valid, 2, 1), /dimensions/);
});

test('backup PNG validation bounds decompression before allocating untrusted image dimensions', () => {
  const png = image({ width: 0x7fffffff, height: 0x7fffffff });
  assert.throws(() => validatePng(png, 0x7fffffff, 0x7fffffff), /512 MiB safety limit/);
});

test('still PNG mode rejects every animation chunk without changing capture pixel decoding', () => {
  validatePng(image(), 1, 1, { still: true });
  for (const [name, size] of [['acTL', 8], ['fcTL', 26], ['fdAT', 4]]) {
    const png = image({ extra: [chunk(name, Buffer.alloc(size))] });
    assert.throws(() => validatePng(png, 1, 1, { still: true }), /animated PNG/);
    assert.doesNotThrow(() => validatePng(png, 1, 1));
    assert.deepEqual(decodePngRgba8(png, 1, 1), Buffer.from([1, 2, 3, 255]));
  }
});
