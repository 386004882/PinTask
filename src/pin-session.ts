import { randomUUID } from 'node:crypto';
import {
  closeSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Point, Size } from './pin-geometry';
import type { PinCrop, PinEdge, PinState } from './protocol';
import { validateAttachmentId } from './task-attachments';
import { validateTaskId } from './tasks';

export interface PinLayout {
  attachmentId?: string;
  position?: Point;
  mode?: PinState['mode'];
  zoom?: number;
  thumbnail?: { zoom?: number; crop?: PinCrop; size?: Partial<Size>; fullOffset?: Point };
  dock?: { displayId: number; edge: PinEdge; collapsed: boolean };
}

export type OpenPin = { id: string; visibleRequested: boolean; layout?: PinLayout };
const maxPins = 128;
const maxBytes = 128 * 1024;
const maxDip = 1_000_000;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function number(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && value >= min && value <= max ? value : undefined;
}

function point(value: unknown): Point | undefined {
  const p = object(value);
  const x = number(p?.x, -maxDip, maxDip), y = number(p?.y, -maxDip, maxDip);
  if (x !== undefined && y !== undefined && Number.isInteger(x) && Number.isInteger(y)) return { x, y };
}

function crop(value: unknown): PinCrop | undefined {
  const c = object(value);
  const width = number(c?.width, 1e-8, 1), height = number(c?.height, 1e-8, 1);
  const x = number(c?.x, 0, 1), y = number(c?.y, 0, 1);
  if (width === undefined || height === undefined || x === undefined || y === undefined ||
      x + width > 1 + 1e-9 || y + height > 1 + 1e-9) return;
  return { x: Math.min(x, 1 - width), y: Math.min(y, 1 - height), width, height };
}

function decodeLayout(value: unknown): PinLayout | undefined {
  const raw = object(value);
  if (!raw) return;
  const layout: PinLayout = {};
  if (raw.attachmentId !== undefined) {
    try { layout.attachmentId = validateAttachmentId(raw.attachmentId); }
    catch { /* A stale or invalid selection does not invalidate the open pin. */ }
  }
  const position = point(raw.position);
  if (position) layout.position = position;
  if (raw.mode === 'full' || raw.mode === 'thumbnail') layout.mode = raw.mode;
  const zoom = number(raw.zoom, 1e-8, 4);
  if (zoom !== undefined) layout.zoom = zoom;
  const thumbnail = object(raw.thumbnail);
  if (thumbnail) {
    const thumb: NonNullable<PinLayout['thumbnail']> = {};
    const thumbZoom = number(thumbnail.zoom, 1e-8, 4);
    if (thumbZoom !== undefined) thumb.zoom = thumbZoom;
    const savedCrop = crop(thumbnail.crop);
    if (savedCrop) thumb.crop = savedCrop;
    const rawSize = object(thumbnail.size);
    const width = number(rawSize?.width, 1e-8, maxDip), height = number(rawSize?.height, 1e-8, maxDip);
    if (width !== undefined || height !== undefined) thumb.size = {
      ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}),
    };
    const offset = point(thumbnail.fullOffset);
    if (offset) thumb.fullOffset = offset;
    if (Object.keys(thumb).length) layout.thumbnail = thumb;
  }
  const dock = object(raw.dock);
  const displayId = number(dock?.displayId, -0x8000_0000, 0xffff_ffff);
  if (displayId !== undefined && Number.isInteger(displayId) &&
      (dock?.edge === 'left' || dock?.edge === 'right' || dock?.edge === 'top' || dock?.edge === 'bottom') &&
      typeof dock.collapsed === 'boolean') layout.dock = { displayId, edge: dock.edge, collapsed: dock.collapsed };
  return Object.keys(layout).length ? layout : undefined;
}

function decode(text: string, binding: string): OpenPin[] {
  const value = JSON.parse(text);
  if (value?.version !== 1 || value.binding !== binding ||
      !Array.isArray(value.pins) || value.pins.length > maxPins) {
    throw new Error('Invalid open-pin session');
  }
  const ids = new Set<string>();
  return value.pins.map((pin: unknown) => {
    if (!pin || typeof pin !== 'object' || !('id' in pin) || !('visibleRequested' in pin) ||
        typeof pin.visibleRequested !== 'boolean') throw new Error('Invalid open-pin entry');
    const id = validateTaskId(pin.id);
    if (ids.has(id)) throw new Error('Duplicate open-pin entry');
    ids.add(id);
    const layout = decodeLayout('layout' in pin ? pin.layout : undefined);
    return { id, visibleRequested: pin.visibleRequested, ...(layout ? { layout } : {}) };
  });
}

function unlinkIfPresent(path: string): void {
  try { unlinkSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

export class PinSession {
  private readonly path: string;
  private saved = '';

  constructor(profile: string, private readonly binding: string) {
    if (!/^[0-9a-f]{64}$/.test(binding)) throw new Error('Invalid open-pin binding');
    this.path = join(profile, `pin-session-v01-${binding}.json`);
  }

  load(): OpenPin[] {
    return this.loadWithLayout().map(({ id, visibleRequested }) => ({ id, visibleRequested }));
  }

  loadWithLayout(): OpenPin[] {
    const entry = lstatSync(this.path, { bigint: true, throwIfNoEntry: false });
    if (!entry) return [];
    if (!entry.isFile() || entry.nlink !== 1n || entry.size > maxBytes) throw new Error('Unsafe open-pin session file');
    const fd = openSync(this.path, 'r');
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (stat.dev !== entry.dev || stat.ino !== entry.ino || stat.nlink !== 1n || stat.size !== entry.size) {
        throw new Error('Open-pin session file changed while opening');
      }
      const bytes = Buffer.alloc(Number(stat.size) + 1);
      let size = 0;
      while (size < bytes.length) {
        const read = readSync(fd, bytes, size, bytes.length - size, null);
        if (!read) break;
        size += read;
      }
      if (size !== Number(stat.size)) throw new Error('Open-pin session file changed while reading');
      const pins = decode(bytes.toString('utf8', 0, size), this.binding);
      this.saved = this.encode(pins);
      return pins;
    } finally { closeSync(fd); }
  }

  private encode(pins: readonly OpenPin[]): string {
    if (!pins.length) return '';
    const prefix = `{"version":1,"binding":"${this.binding}","pins":[`, suffix = ']}\n';
    const members = pins.map(({ id, visibleRequested }) => ({ id: validateTaskId(id), visibleRequested }));
    const entries = members.map(member => JSON.stringify(member));
    let remaining = maxBytes - Buffer.byteLength(prefix + entries.join(',') + suffix);
    for (let i = 0; i < pins.length; i++) {
      const layout = decodeLayout(pins[i].layout);
      if (!layout) continue;
      const expanded = JSON.stringify({ ...members[i], layout });
      const extra = Buffer.byteLength(expanded) - Buffer.byteLength(entries[i]);
      // Unusually long/escaped IDs must not let optional layout crowd out open membership.
      if (extra <= remaining) { entries[i] = expanded; remaining -= extra; }
    }
    return prefix + entries.join(',') + suffix;
  }

  save(pins: readonly OpenPin[]): void {
    const next = this.encode(pins.slice(0, maxPins));
    if (next === this.saved) return;
    if (!next) { this.clear(); return; }
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    const fd = openSync(temporary, 'wx', 0o600);
    let published = false;
    try {
      try {
        writeFileSync(fd, next, 'utf8');
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(temporary, this.path);
      published = true;
      this.saved = next;
    } finally { if (!published) unlinkIfPresent(temporary); }
  }

  // Restore-in-place keeps the file identity. Invalidate before touching SQLite,
  // so even a process crash just after its commit cannot replay the old task IDs.
  clear(): void {
    unlinkIfPresent(this.path);
    this.saved = '';
  }
}
