import { isAbsolute, join } from 'node:path';
import { maxTaskAttachmentBytes } from './protocol';
import { checkTaskImageDimensions } from './task-image-input';

const CF_BITMAP = 2, CF_DIB = 8, CF_DIBV5 = 17;
type Handle = bigint;
export type ClipboardRaster = { png: Buffer } | { pixels: Buffer; width: number; height: number };

function loadClipboardApi() {
  const root = process.env.SystemRoot;
  if (!root || !isAbsolute(root)) throw new Error('无法访问 Windows 剪贴板。');
  const { load } = require('koffi') as typeof import('koffi', { with: { 'resolution-mode': 'import' } });
  const user = load(join(root, 'System32', 'user32.dll'));
  const kernel = load(join(root, 'System32', 'kernel32.dll'));
  const gdi = load(join(root, 'System32', 'gdi32.dll'));
  const crt = load(join(root, 'System32', 'msvcrt.dll'));
  return {
    open: user.func('int __stdcall OpenClipboard(void *window)'),
    close: user.func('int __stdcall CloseClipboard()'),
    register: user.func('uint32_t __stdcall RegisterClipboardFormatW(str16 name)'),
    next: user.func('uint32_t __stdcall EnumClipboardFormats(uint32_t format)'),
    get: user.func('void * __stdcall GetClipboardData(uint32_t format)'),
    size: kernel.func('size_t __stdcall GlobalSize(void *handle)'),
    lock: kernel.func('void * __stdcall GlobalLock(void *handle)'),
    unlock: kernel.func('int __stdcall GlobalUnlock(void *handle)'),
    copy: crt.func('void *memcpy(void *dest, const void *src, size_t size)'),
    dc: user.func('void * __stdcall GetDC(void *window)'),
    release: user.func('int __stdcall ReleaseDC(void *window, void *dc)'),
    object: gdi.func('int __stdcall GetObjectW(void *object, int size, void *data)'),
    create: gdi.func('void * __stdcall CreateCompatibleBitmap(void *dc, int width, int height)'),
    set: gdi.func('int __stdcall SetDIBits(void *dc, void *bitmap, uint32_t start, uint32_t lines, const void *pixels, const void *info, uint32_t colors)'),
    read: gdi.func('int __stdcall GetDIBits(void *dc, void *bitmap, uint32_t start, uint32_t lines, void *pixels, void *info, uint32_t colors)'),
    delete: gdi.func('int __stdcall DeleteObject(void *object)'),
  };
}

type Api = ReturnType<typeof loadClipboardApi>;
let cached: Api | undefined;

function invalid(): never { throw new Error('无法读取此剪贴板图片；请重新复制截图或选择本机 PNG / JPEG。'); }

function bitmapInfo(width: number, height: number, depth: number, fields = 0, colors = 0): Buffer {
  const info = Buffer.alloc(40 + (fields ? 12 : 0) + 4 * colors);
  info.writeUInt32LE(40);
  info.writeInt32LE(width, 4); info.writeInt32LE(height, 8);
  info.writeUInt16LE(1, 12); info.writeUInt16LE(depth, 14);
  info.writeUInt32LE(fields, 16); info.writeUInt32LE(colors, 32);
  return info;
}

function withDc<T>(api: Api, operation: (dc: Handle) => T): T {
  const dc = api.dc(null);
  if (!dc) invalid();
  try { return operation(dc); }
  finally { api.release(null, dc); }
}

function readBitmap(api: Api, dc: Handle, bitmap: Handle, width: number, height: number): ClipboardRaster {
  const pixels = Buffer.alloc(4 * width * height);
  const info = bitmapInfo(width, -height, 32);
  if (api.read(dc, bitmap, 0, height, pixels, info, 0) !== height) invalid();
  // GDI's 32-bit BI_RGB uses BGRX. Screenshots are opaque.
  const words = new Uint32Array(pixels.buffer, pixels.byteOffset, width * height);
  for (let i = 0; i < words.length; i++) words[i] |= 0xff000000;
  return { pixels, width, height };
}

function readDib(api: Api, data: Handle, size: number): ClipboardRaster {
  if (size < 40) invalid();
  // Bound dimensions and prove the entire packed pixel span before GDI sees it.
  const header = Buffer.alloc(40);
  api.copy(header, data, header.length);
  const headerSize = header.readUInt32LE(0), width = header.readInt32LE(4), rows = header.readInt32LE(8);
  const depth = header.readUInt16LE(14), fields = header.readUInt32LE(16), height = Math.abs(rows);
  checkTaskImageDimensions(width, height);
  if (![40, 108, 124].includes(headerSize) || header.readUInt16LE(12) !== 1 ||
      ![1, 4, 8, 16, 24, 32].includes(depth) ||
      (fields !== 0 && (fields !== 3 || (depth !== 16 && depth !== 32)))) invalid();
  const storedColors = header.readUInt32LE(32);
  if (storedColors > (depth <= 8 ? 2 ** depth : 256)) invalid();
  const colors = storedColors || (depth <= 8 ? 2 ** depth : 0);
  const paletteOffset = headerSize + (fields && headerSize === 40 ? 12 : 0);
  const pixelOffset = paletteOffset + 4 * colors;
  const stride = Math.ceil(width * depth / 32) * 4;
  if (pixelOffset + stride * height > size) invalid();
  // Use a plain BITMAPINFO: no V4/V5 color profile or linked profile path is passed to GDI.
  const info = bitmapInfo(width, rows, depth, fields, colors);
  if (fields) api.copy(info.subarray(40, 52), data + 40n, 12);
  if (colors) api.copy(info.subarray(fields ? 52 : 40), data + BigInt(paletteOffset), 4 * colors);
  return withDc(api, dc => {
    const bitmap = api.create(dc, width, height);
    if (!bitmap) invalid();
    try {
      if (api.set(dc, bitmap, 0, height, data + BigInt(pixelOffset), info, 0) !== height) invalid();
      return readBitmap(api, dc, bitmap, width, height);
    } finally { api.delete(bitmap); }
  });
}

function copyPng(api: Api, data: Handle, size: number): ClipboardRaster {
  const bytes = Buffer.alloc(size);
  api.copy(bytes, data, size);
  // GlobalSize can include allocator padding; the PNG ends at the IEND chunk.
  for (let offset = 8; offset + 12 <= size;) {
    const end = offset + 12 + bytes.readUInt32BE(offset);
    if (end > size) break;
    if (bytes.toString('ascii', offset + 4, offset + 8) === 'IEND') return { png: bytes.subarray(0, end) };
    offset = end;
  }
  return { png: bytes };
}

export function readWindowsTaskClipboard(): ClipboardRaster | null {
  if (process.platform !== 'win32') throw new Error('仅支持从 Windows 剪贴板粘贴图片。');
  const api = cached ??= loadClipboardApi();
  const pngFormat = api.register('PNG');
  if (!api.open(null)) throw new Error('剪贴板暂时不可用，请重试。');
  try {
    let firstBitmap = 0, png = false;
    for (let format = api.next(0); format; format = api.next(format)) {
      if (format === pngFormat) png = true;
      // Windows lists a real bitmap format before its synthesized equivalents.
      // Do not request a synthesized bitmap that could allocate before our checks.
      if (!firstBitmap && (format === CF_BITMAP || format === CF_DIB || format === CF_DIBV5)) firstBitmap = format;
    }
    const format = png ? pngFormat : firstBitmap;
    if (!format) return null;
    const handle: Handle | null = api.get(format);
    if (!handle) invalid();
    if (format === CF_BITMAP) {
      const bitmap = Buffer.alloc(32); // BITMAP: 24 bytes on x86, 32 bytes on x64.
      if (![24, 32].includes(api.object(handle, bitmap.length, bitmap))) invalid();
      const width = bitmap.readInt32LE(4), height = bitmap.readInt32LE(8);
      checkTaskImageDimensions(width, height);
      return withDc(api, dc => readBitmap(api, dc, handle, width, height));
    }
    const size = Number(api.size(handle));
    if (!Number.isSafeInteger(size) || size < 1) invalid();
    if (png && size > maxTaskAttachmentBytes) throw new Error('单张图片不能超过 16 MiB。');
    const data: Handle | null = api.lock(handle);
    if (!data) invalid();
    try { return png ? copyPng(api, data, size) : readDib(api, data, size); }
    finally { api.unlock(handle); }
  } finally { api.close(); }
}
