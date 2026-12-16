import { crc32, inflateSync } from 'node:zlib';

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const maxDecodedBytes = 512 * 1024 * 1024;
const captureByteBudget = 256 * 1024 * 1024;

// v1 compares straight RGBA samples (not display/color-profile transforms), scaling to
// the nearest 8-bit value and zeroing RGB wherever the resulting alpha is zero.
export const PIXEL_ALGORITHM_VERSION = 1;

export function validatePng(bytes: Uint8Array, width: number, height: number, options?: { still?: boolean }): void {
  readPng(bytes, width, height, false, options?.still);
}

export function decodePngRgba8(bytes: Uint8Array, width: number, height: number): Buffer {
  return readPng(bytes, width, height, true);
}

function readPng(bytes: Uint8Array, width: number, height: number, canonical: true): Buffer;
function readPng(bytes: Uint8Array, width: number, height: number, canonical: false, still?: boolean): void;
function readPng(bytes: Uint8Array, width: number, height: number, canonical: boolean, still = false): Buffer | undefined {
  const label = canonical ? 'Invalid capture PNG' : 'Invalid backup PNG';
  function invalid(message: string): never { throw new Error(`${label}: ${message}`); }

  const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (canonical && png.length > captureByteBudget) invalid('encoded image exceeds 256 MiB safety limit');
  if (png.length < 45 || !png.subarray(0, 8).equals(signature)) invalid('signature or truncated image');
  let depth = 0;
  let color = 0;
  let interlace = 0;
  let palette: Buffer | undefined;
  let transparency: Buffer | undefined;
  let header = false;
  let ended = false;
  let idatEnded = false;
  let idatStarted = false;
  let firstIdat = 0;
  let endIdat = 0;
  let compressedBytes = 0;
  for (let offset = 8; offset < png.length;) {
    if (offset + 12 > png.length) invalid('truncated chunk');
    const length = png.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (length > 0x7fffffff || end > png.length) invalid('truncated chunk data');
    const name = png.toString('latin1', offset + 4, offset + 8);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(name)) invalid('chunk type');
    if (still && (name === 'acTL' || name === 'fcTL' || name === 'fdAT')) invalid('animated PNG is not a still image');
    if (crc32(png.subarray(offset + 4, end - 4)) !== png.readUInt32BE(end - 4)) invalid('chunk checksum');
    const data = png.subarray(offset + 8, end - 4);
    if (!header && name !== 'IHDR') invalid('missing first header');
    if (name === 'IHDR') {
      if (header || length !== 13) invalid('header');
      const w = data.readUInt32BE(0);
      const h = data.readUInt32BE(4);
      depth = data[8]; color = data[9]; interlace = data[12];
      const depths: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
      if (!w || !h || w > 0x7fffffff || h > 0x7fffffff || w !== width || h !== height ||
          !depths[color]?.includes(depth) || data[10] !== 0 || data[11] !== 0 || interlace > 1) invalid('dimensions or format');
      header = true;
    } else if (name === 'PLTE') {
      if (palette || idatStarted || color === 0 || color === 4 || !length || length % 3 || length > 768 ||
          (color === 3 && length / 3 > 2 ** depth)) invalid('palette');
      palette = data;
    } else if (name === 'tRNS') {
      if (transparency || idatStarted || (color === 3 && (!palette || !length || length > palette.length / 3)) ||
          (color === 0 && length !== 2) || (color === 2 && length !== 6) || color === 4 || color === 6) invalid('transparency');
      if (color !== 3) for (let i = 0; i < length; i += 2) {
        if (data.readUInt16BE(i) >= 2 ** depth) invalid('transparency sample');
      }
      transparency = data;
    } else if (name === 'IDAT') {
      if (idatEnded || (color === 3 && !palette)) invalid('image chunk ordering');
      if (!idatStarted) firstIdat = offset;
      idatStarted = true;
      endIdat = end;
      compressedBytes += length;
    } else if (name === 'IEND') {
      if (length !== 0 || !idatStarted || end !== png.length) invalid('image end');
      ended = true;
    } else if (name[0] === name[0].toUpperCase()) invalid('unknown critical chunk');
    if (idatStarted && name !== 'IDAT') idatEnded = true;
    offset = end;
  }
  if (!ended) invalid('missing image end');
  const channels = color === 2 ? 3 : color === 4 ? 2 : color === 6 ? 4 : 1;
  const passes = interlace
    ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
    : [[0, 0, 1, 1]];
  const rows = passes.map(([x, y, dx, dy]) => ({
    x, y, dx, dy,
    width: Math.max(0, Math.ceil((width - x) / dx)),
    height: Math.max(0, Math.ceil((height - y) / dy)),
  })).filter(pass => pass.width && pass.height);
  const expected = rows.reduce((total, pass) => total + (Math.ceil(pass.width * channels * depth / 8) + 1) * pass.height, 0);
  // Bound untrusted decompression before allocating pixels; never replace current data on this failure.
  if (!Number.isSafeInteger(expected) || expected > maxDecodedBytes) invalid('decoded image exceeds 512 MiB safety limit');
  const rgbaBytes = 4 * width * height;
  if (canonical && expected + rgbaBytes > captureByteBudget) invalid('decoded image exceeds 256 MiB capture safety limit');
  // All IDAT chunks are contiguous. Avoid an array of potentially millions of small
  // chunk views, and use the original bytes directly for a single IDAT.
  let compressed: Buffer;
  if (endIdat - firstIdat === compressedBytes + 12) {
    compressed = png.subarray(firstIdat + 8, endIdat - 4);
  } else {
    compressed = Buffer.alloc(compressedBytes);
    for (let chunk = firstIdat, dest = 0; chunk < endIdat;) {
      const length = png.readUInt32BE(chunk);
      png.copy(compressed, dest, chunk + 8, chunk + 8 + length);
      dest += length;
      chunk += length + 12;
    }
  }
  let result: unknown;
  try { result = inflateSync(compressed, { maxOutputLength: expected, info: true }); }
  catch (error) { throw new Error(`${label}: compressed image data`, { cause: error }); }
  if (!result || typeof result !== 'object' || !('buffer' in result) || !Buffer.isBuffer(result.buffer) ||
      !('engine' in result) || !result.engine || typeof result.engine !== 'object' ||
      !('bytesWritten' in result.engine) || result.engine.bytesWritten !== compressed.length) invalid('compressed stream end');
  const decoded = result.buffer;
  if (decoded.length !== expected) invalid('decoded scanline size');
  const pixels = canonical ? Buffer.alloc(rgbaBytes) : undefined;
  const pixelStride = Math.ceil(channels * depth / 8);
  const maxSample = 2 ** depth - 1;
  const scale = (value: number) => depth === 8 ? value : Math.round(value * 255 / maxSample);
  const transparentR = color !== 3 ? transparency?.readUInt16BE(0) : undefined;
  const transparentG = color === 2 ? transparency?.readUInt16BE(2) : undefined;
  const transparentB = color === 2 ? transparency?.readUInt16BE(4) : undefined;
  const paletteSize = palette ? palette.length / 3 : 0;
  let offset = 0;
  for (const pass of rows) {
    const rowBytes = Math.ceil(pass.width * channels * depth / 8);
    let previous = -1;
    for (let y = 0; y < pass.height; y++) {
      const filter = decoded[offset++];
      if (filter > 4) invalid('scanline filter');
      if (pixels || color === 3) {
        unfilter(decoded, offset, previous, rowBytes, pixelStride, filter);
        const start = 4 * ((pass.y + y * pass.dy) * width + pass.x);
        for (let x = 0, dest = start; x < pass.width; x++, dest += pass.dx * 4) {
          const first = sample(decoded, offset, x * channels, depth);
          let r = first, g = first, b = first, a = 255;
          if (color === 3) {
            if (first >= paletteSize || !palette) invalid('palette index');
            r = palette[first * 3]; g = palette[first * 3 + 1]; b = palette[first * 3 + 2];
            a = transparency?.[first] ?? 255;
          } else if (color === 0 || color === 4) {
            a = color === 4 ? scale(sample(decoded, offset, x * channels + 1, depth)) : first === transparentR ? 0 : 255;
            r = g = b = scale(first);
          } else {
            const green = sample(decoded, offset, x * channels + 1, depth);
            const blue = sample(decoded, offset, x * channels + 2, depth);
            a = color === 6 ? scale(sample(decoded, offset, x * channels + 3, depth)) :
              first === transparentR && green === transparentG && blue === transparentB ? 0 : 255;
            r = scale(first); g = scale(green); b = scale(blue);
          }
          if (pixels && a) {
            pixels[dest] = r; pixels[dest + 1] = g; pixels[dest + 2] = b; pixels[dest + 3] = a;
          }
        }
      }
      previous = offset;
      offset += rowBytes;
    }
  }
  return pixels;
}

function sample(bytes: Buffer, offset: number, index: number, depth: number): number {
  if (depth === 8) return bytes[offset + index];
  if (depth === 16) return bytes.readUInt16BE(offset + index * 2);
  const bit = index * depth;
  return (bytes[offset + Math.floor(bit / 8)] >>> (8 - depth - bit % 8)) & (2 ** depth - 1);
}

function unfilter(bytes: Buffer, row: number, previous: number, length: number, stride: number, filter: number): void {
  if (!filter) return;
  for (let x = 0; x < length; x++) {
    const left = x >= stride ? bytes[row + x - stride] : 0;
    const above = previous >= 0 ? bytes[previous + x] : 0;
    const predictor = filter === 1 ? left : filter === 2 ? above :
      filter === 3 ? (left + above) >>> 1 : paeth(left, above, previous >= 0 && x >= stride ? bytes[previous + x - stride] : 0);
    bytes[row + x] += predictor;
  }
}

function paeth(left: number, above: number, corner: number): number {
  const p = left + above - corner;
  const a = Math.abs(p - left), b = Math.abs(p - above), c = Math.abs(p - corner);
  return a <= b && a <= c ? left : b <= c ? above : corner;
}
