import { maxTaskAttachmentBytes, maxTaskAttachments, maxTaskAttachmentTotalBytes, type AttachmentEdit } from './protocol';
import { validatePng } from './png';
import { exactObject, validateTaskId } from './tasks';

export const maxTaskAttachmentPixels = 32 * 1024 * 1024;

export class InvalidAttachments extends Error {
  constructor() { super('Invalid task attachments'); }
}

export function validateAttachmentId(value: unknown): string {
  const id = validateTaskId(value);
  if (Buffer.from(id).toString('utf8') !== id) throw new InvalidAttachments();
  return id;
}

export function checkAttachmentSize(png: Uint8Array): void {
  if (!(png instanceof Uint8Array) || !(png.buffer instanceof ArrayBuffer) ||
      png.byteLength === 0 || png.byteLength > maxTaskAttachmentBytes) throw new InvalidAttachments();
}

export function checkAttachmentDimensions(width: number, height: number): void {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width < 1 || height < 1 || width * height > maxTaskAttachmentPixels) throw new InvalidAttachments();
}

export function validateAttachmentPng(png: Uint8Array, dimensions?: { width: number; height: number }): {
  width: number; height: number;
} {
  checkAttachmentSize(png);
  if (!dimensions) {
    if (png.byteLength < 24) throw new InvalidAttachments();
    const header = Buffer.from(png.buffer, png.byteOffset, 24);
    dimensions = { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
  }
  const { width, height } = dimensions;
  checkAttachmentDimensions(width, height);
  validatePng(png, width, height, { still: true });
  return { width, height };
}

export function parseAttachmentEdits(value: unknown): AttachmentEdit[] {
  try {
    if (!Array.isArray(value) || value.length > maxTaskAttachments ||
        Reflect.ownKeys(value).length !== value.length + 1) throw new InvalidAttachments();
    const edits: AttachmentEdit[] = [];
    const ids = new Set<string>();
    let bytes = 0;
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i)) throw new InvalidAttachments();
      const item: unknown = value[i];
      const hasPng = !!item && typeof item === 'object' && Object.hasOwn(item, 'png');
      const entry = exactObject(item, hasPng ? ['id', 'png'] : ['id'], 'attachment edit');
      const id = validateAttachmentId(entry.id);
      if (ids.has(id)) throw new InvalidAttachments();
      ids.add(id);
      if (hasPng) {
        if (!(entry.png instanceof Uint8Array)) throw new InvalidAttachments();
        checkAttachmentSize(entry.png);
        bytes += entry.png.byteLength;
        if (bytes > maxTaskAttachmentTotalBytes) throw new InvalidAttachments();
        edits.push({ id, png: entry.png });
      } else {
        edits.push({ id });
      }
    }
    return edits;
  } catch {
    throw new InvalidAttachments();
  }
}
