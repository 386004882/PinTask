import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname, extname, isAbsolute, normalize, parse } from 'node:path';
import type { NativeImage } from 'electron';
import { validatePng } from './png';
import { maxTaskAttachmentBytes, maxTaskAttachments, maxTaskAttachmentTotalBytes } from './protocol';
import { maxTaskAttachmentPixels } from './task-attachments';
import { requireLocalWindowsDrive } from './windows-dataset-files';
import type { ClipboardRaster } from './windows-task-clipboard';

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const maxSide = 8192;

export function checkTaskImageDimensions(width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || width > maxSide || height > maxSide || width * height > maxTaskAttachmentPixels) {
    throw new Error('图片尺寸过大或无效（单边最多 8192 像素，总计最多 32 Mi 像素）。');
  }
}

function pngBytes(png: Buffer): Uint8Array {
  if (png.length > maxTaskAttachmentBytes) throw new Error('单张图片不能超过 16 MiB。');
  if (png.length < 24 || !png.subarray(0, 8).equals(pngSignature)) throw new Error('无效的 PNG 图片。');
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  checkTaskImageDimensions(width, height);
  validatePng(png, width, height, { still: true });
  return Uint8Array.from(png);
}

// Bound the raster before invoking the native codec. Accept ordinary 8-bit
// sequential/progressive JPEG, and require a complete marker/scan stream.
function checkJpeg(jpeg: Buffer): void {
  const invalid = () => { throw new Error('无效或不支持的 JPEG 图片。'); };
  if (jpeg.length < 4 || jpeg.readUInt16BE(0) !== 0xffd8) invalid();
  let offset = 2;
  let frame = false;
  let scan = false;
  let sawScan = false;
  while (offset < jpeg.length) {
    if (scan) {
      offset = jpeg.indexOf(0xff, offset);
      if (offset === -1) break;
    }
    if (jpeg[offset++] !== 0xff) invalid();
    while (jpeg[offset] === 0xff) offset++;
    const marker = jpeg[offset++];
    if (scan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
    scan = false;
    if (marker === 0xd9 && sawScan && offset === jpeg.length) return;
    if (marker < 0xc0 || marker === 0xd8 || marker === 0xd9 || offset + 2 > jpeg.length) invalid();
    const size = jpeg.readUInt16BE(offset);
    if (size < 2 || offset + size > jpeg.length) invalid();
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (frame || size < 11 || jpeg[offset + 2] !== 8) invalid();
      checkTaskImageDimensions(jpeg.readUInt16BE(offset + 5), jpeg.readUInt16BE(offset + 3));
      const components = jpeg[offset + 7];
      if (![1, 3, 4].includes(components) || size !== 8 + 3 * components) invalid();
      frame = true;
    } else if (marker <= 0xcf && marker !== 0xc4) {
      invalid();
    }
    if (marker === 0xda) {
      if (!frame || size < 8 || size !== 6 + 2 * jpeg[offset + 2]) invalid();
      sawScan = scan = true;
    }
    offset += size;
  }
  invalid();
}

function encodeTaskImage(image: NativeImage): Uint8Array | null {
  if (image.isEmpty()) return null;
  const { width, height } = image.getSize(1);
  checkTaskImageDimensions(width, height);
  return pngBytes(image.toPNG({ scaleFactor: 1 }));
}

export function pastedTaskImage(
  raster: ClipboardRaster | null, fromBitmap: (pixels: Buffer, size: { width: number; height: number }) => NativeImage,
): Uint8Array | null {
  if (!raster) return null;
  if ('png' in raster) return pngBytes(raster.png);
  const { pixels, width, height } = raster;
  checkTaskImageDimensions(width, height);
  if (pixels.length !== 4 * width * height) throw new Error('无效的剪贴板图片。');
  const png = encodeTaskImage(fromBitmap(pixels, { width, height }));
  if (!png) throw new Error('无法解码剪贴板图片。');
  return png;
}

async function readLocalImage(filename: string, remaining: number): Promise<Buffer> {
  if (!isAbsolute(filename) || filename.includes('\0') || normalize(filename) !== filename) {
    throw new Error('只可选择本机 PNG 或 JPEG 文件。');
  }
  const { root } = parse(filename);
  if (process.platform === 'win32') {
    const parts = filename.slice(root.length).split('\\');
    if (parts.some(part => /[. ]$|[:*?"<>|]|^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part))) {
      throw new Error('不支持设备别名或数据流。');
    }
    requireLocalWindowsDrive(root);
  }
  const ancestors: string[] = [];
  for (let path = dirname(filename); path !== root; path = dirname(path)) ancestors.push(path);
  for (const path of ancestors.reverse()) {
    if (!(await lstat(path)).isDirectory()) throw new Error('不支持目录链接或非本机目录。');
  }
  const selected = await lstat(filename, { bigint: true });
  if (!selected.isFile()) throw new Error('只可选择普通图片文件，不支持链接。');
  const limit = Math.min(maxTaskAttachmentBytes, remaining);
  if (selected.size === 0n || selected.size > limit) throw new Error('图片为空或超过附件大小限制。');

  const file = await open(filename, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== selected.dev || opened.ino !== selected.ino ||
        opened.size !== selected.size) throw new Error('所选图片已变更，请重新选择。');
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (offset !== Number(opened.size) || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) {
      throw new Error('所选图片已变更，请重新选择。');
    }
    return bytes.subarray(0, offset);
  } finally { await file.close(); }
}

export async function importTaskImages(
  filenames: string[], decodeJpeg: (bytes: Buffer) => NativeImage, checkCurrent: () => void,
): Promise<Uint8Array[]> {
  if (filenames.length > maxTaskAttachments) throw new Error('一次最多选择 12 张图片。');
  const images: Uint8Array[] = [];
  let inputBytes = 0;
  let outputBytes = 0;
  for (const filename of filenames) {
    checkCurrent();
    const extension = extname(filename).toLowerCase();
    if (!['.png', '.jpg', '.jpeg'].includes(extension)) throw new Error('只支持 PNG 或 JPEG 图片。');
    const bytes = await readLocalImage(filename, maxTaskAttachmentTotalBytes - inputBytes);
    inputBytes += bytes.length;
    checkCurrent();
    let png: Uint8Array | null;
    if (extension === '.png') png = pngBytes(bytes);
    else {
      checkJpeg(bytes);
      png = encodeTaskImage(decodeJpeg(bytes));
    }
    if (!png) throw new Error('无法解码所选图片。');
    outputBytes += png.byteLength;
    if (outputBytes > maxTaskAttachmentTotalBytes) throw new Error('附件总大小不能超过 48 MiB。');
    images.push(png);
  }
  return images;
}
