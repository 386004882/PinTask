import type { PinCrop } from './protocol';
import { thumbnailViewportDip } from './pin-preferences';

export interface Size {
  width: number;
  height: number;
}

export interface Point { x: number; y: number }
export interface Bounds extends Point, Size {}
export interface ResizeGrip { x: -1 | 0 | 1; y: -1 | 0 | 1 }
export const pinToolbarHeight = (mode: 'none' | 'compact'): number => mode === 'compact' ? 32 : 0;
export const pinMinimumWidth = 200;
export const pinMinimumHeight = 140;
export const pinShadowInset = 10;
export const fullPinCrop: Readonly<PinCrop> = Object.freeze({ x: 0, y: 0, width: 1, height: 1 });

export function containsPoint(bounds: Bounds, point: Point): boolean {
  return point.x >= bounds.x && point.y >= bounds.y &&
    point.x < bounds.x + bounds.width && point.y < bounds.y + bounds.height;
}

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);
const thumbnailDIPSize = (span: number) => Math.max(1, Math.ceil(span - 1e-9));

export function pinInnerBounds(bounds: Bounds, inset: number): Bounds {
  return { x: bounds.x + inset, y: bounds.y + inset, width: Math.max(1, bounds.width - 2 * inset),
    height: Math.max(1, bounds.height - 2 * inset) };
}

export function pinCropCenter(crop: PinCrop): Point {
  return { x: crop.x + crop.width / 2, y: crop.y + crop.height / 2 };
}

export function centerPinCrop(crop: PinCrop, center: Point = { x: .5, y: .5 }): PinCrop {
  return { ...crop, x: clamp(center.x - crop.width / 2, 0, 1 - crop.width),
    y: clamp(center.y - crop.height / 2, 0, 1 - crop.height) };
}

export function pinImagePoint(image: Bounds, cursor: Point): Point | undefined {
  if (!containsPoint(image, cursor)) return undefined;
  return { x: (cursor.x - image.x) / image.width, y: (cursor.y - image.y) / image.height };
}

export function thumbnailViewport(width: number, height: number, scale: number, requestedWidth: number,
  requestedHeight: number, area: Bounds, chrome: number, inset: number, center?: Point) {
  const inner = pinInnerBounds(area, inset);
  const w = Math.min(width * scale, requestedWidth, inner.width);
  const h = Math.min(height * scale, requestedHeight, Math.max(1, inner.height - chrome));
  // Round the native window outward: a fractional source edge is letterboxed,
  // not scaled down or clipped, while the crop represents the precise DIP span.
  return { width: Math.min(area.width, thumbnailDIPSize(w) + inset * 2),
    height: Math.min(area.height, thumbnailDIPSize(h) + inset * 2 + chrome),
    crop: centerPinCrop({ x: 0, y: 0, width: w / (width * scale), height: h / (height * scale) }, center) };
}

export function initialPinCrop(width: number, height: number): PinCrop {
  return centerPinCrop({ x: 0, y: 0, width: Math.min(1, 280 / width), height: Math.min(1, 200 / height) });
}

export function selectPinCrop(visible: PinCrop, selected: PinCrop, imageWidth: number, imageHeight: number): PinCrop | null {
  const { x, y, width, height } = selected;
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  const left = clamp(x, 0, 1), top = clamp(y, 0, 1);
  const right = clamp(x + width, 0, 1), bottom = clamp(y + height, 0, 1);
  const w = (right - left) * visible.width, h = (bottom - top) * visible.height;
  // Tolerate floating point error on selections exactly one source pixel wide/high.
  if (w * imageWidth < 1 - 1e-9 || h * imageHeight < 1 - 1e-9) return null;
  return {
    x: visible.x + left * visible.width, y: visible.y + top * visible.height,
    width: w, height: h,
  };
}

export function panPinCrop(crop: PinCrop, dx: number, dy: number): PinCrop {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return crop;
  return { ...crop, x: clamp(crop.x - dx * crop.width, 0, 1 - crop.width),
    y: clamp(crop.y - dy * crop.height, 0, 1 - crop.height) };
}

export function actualZoom(bounds: Bounds, width: number, height: number, chrome: number, inset = 0): number {
  const inner = pinInnerBounds(bounds, inset);
  return Math.min(inner.width / width, Math.max(1, inner.height - chrome) / height);
}

export function fullPinMinimum(width: number, height: number, area: Bounds, chrome: number, inset: number) {
  // The normal native minimum must not magnify a tiny source on open.
  return { width: Math.min(area.width, pinMinimumWidth + inset * 2, width + inset * 2),
    height: Math.min(area.height, pinMinimumHeight + inset * 2, height + chrome + inset * 2) };
}

export function constrainedZoom(width: number, height: number, scale: number, area: Bounds, chrome: number, inset = 0): number {
  const maximum = actualZoom(area, width, height, chrome, inset);
  const minimum = actualZoom({ ...area, ...fullPinMinimum(width, height, area, chrome, inset) }, width, height, chrome, inset);
  return clamp(scale, Math.min(maximum, Math.max(0.1, minimum)), Math.min(maximum, Math.max(4, minimum)));
}

export function recoverBounds(bounds: Bounds, workAreas: readonly Bounds[]): Bounds {
  if (workAreas.length === 0) throw new Error('No display work area available');
  let area = workAreas[0];
  let largestIntersection = 0;
  for (const candidate of workAreas) {
    const width = Math.max(0, Math.min(bounds.x + bounds.width, candidate.x + candidate.width) - Math.max(bounds.x, candidate.x));
    const height = Math.max(0, Math.min(bounds.y + bounds.height, candidate.y + candidate.height) - Math.max(bounds.y, candidate.y));
    if (width * height > largestIntersection) {
      largestIntersection = width * height;
      area = candidate;
    }
  }
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  return {
    x: Math.round(Math.min(Math.max(bounds.x, area.x), area.x + area.width - width)),
    y: Math.round(Math.min(Math.max(bounds.y, area.y), area.y + area.height - height)),
    width: Math.round(width),
    height: Math.round(height),
  };
}

export function imageBounds(width: number, height: number, scale: number, area: Bounds, offset = 0, chrome = 0, inset = 0): Bounds {
  if (![width, height, scale].every(value => Number.isFinite(value) && value > 0)) {
    throw new Error('Invalid pin image size or scale');
  }
  const fitted = constrainedZoom(width, height, scale, area, chrome, inset);
  const minimum = fullPinMinimum(width, height, area, chrome, inset);
  const size = {
    width: Math.max(minimum.width, Math.round(width * fitted) + inset * 2),
    height: Math.max(minimum.height, Math.round(height * fitted) + chrome + inset * 2),
  };
  return recoverBounds({
    ...size,
    x: Math.round(area.x + (area.width - size.width) / 2 + offset),
    y: Math.round(area.y + (area.height - size.height) / 2 + offset),
  }, [area]);
}

function imageOrigin(bounds: Bounds, width: number, height: number, toolbar: number, caption: number, zoom: number): Point {
  return { x: bounds.x + (bounds.width - width * zoom) / 2,
    y: bounds.y + toolbar + (Math.max(1, bounds.height - toolbar - caption) - height * zoom) / 2 };
}

export function displayedImageBounds(bounds: Bounds, width: number, height: number, toolbar: number, caption = 0,
  inset = 0, zoomLimit = Infinity): Bounds {
  const scale = Math.min(zoomLimit, actualZoom(bounds, width, height, toolbar + caption, inset));
  return { ...imageOrigin(pinInnerBounds(bounds, inset), width, height, toolbar, caption, scale),
    width: width * scale, height: height * scale };
}

export function zoomBounds(previous: Bounds, width: number, height: number, scale: number,
  area: Bounds, toolbar: number, anchor: Point, caption = 0, inset = 0): Bounds {
  const chrome = toolbar + caption;
  const size = imageBounds(width, height, scale, area, 0, chrome, inset);
  const oldZoom = actualZoom(previous, width, height, chrome, inset);
  const newZoom = actualZoom(size, width, height, chrome, inset);
  const oldOrigin = imageOrigin(pinInnerBounds(previous, inset), width, height, toolbar, caption, oldZoom);
  const newOrigin = imageOrigin(pinInnerBounds({ ...size, x: 0, y: 0 }, inset), width, height, toolbar, caption, newZoom);
  // In letterbox space use the closest image point, not an imaginary pixel outside the image.
  const x = clamp(anchor.x - oldOrigin.x, 0, width * oldZoom);
  const y = clamp(anchor.y - oldOrigin.y, 0, height * oldZoom);
  return recoverBounds({ ...size,
    x: oldOrigin.x + x - x / oldZoom * newZoom - newOrigin.x,
    y: oldOrigin.y + y - y / oldZoom * newZoom - newOrigin.y,
  }, [area]);
}

function edgeGrip(offset: number, size: number, limit: number): -1 | 0 | 1 {
  const band = Math.min(limit, size / 4);
  return offset < band ? -1 : size - offset <= band ? 1 : 0;
}

function imageResizeGrip(image: Bounds, cursor: Point, limit: number): ResizeGrip | null {
  if (!containsPoint(image, cursor)) return null;
  const x = edgeGrip(cursor.x - image.x, image.width, limit);
  const y = edgeGrip(cursor.y - image.y, image.height, limit);
  return x || y ? { x, y } : null;
}

export function pinResizeGrip(image: Bounds, cursor: Point): ResizeGrip | null {
  return imageResizeGrip(image, cursor, 6);
}

export function thumbnailResizeGrip(image: Bounds, cursor: Point): ResizeGrip | null {
  return imageResizeGrip(image, cursor, 12);
}

function resizeThumbnailAxis(imageStart: number, imageSize: number, cropStart: number, cropSize: number,
  sourceSize: number, delta: number, direction: ResizeGrip['x'], areaStart: number, areaSize: number,
  leading: number, trailing: number) {
  if (!direction) {
    const windowSize = thumbnailDIPSize(imageSize);
    return { start: imageStart - leading - (windowSize - imageSize) / 2,
      windowSize: windowSize + leading + trailing, size: imageSize, span: cropSize, cropStart };
  }
  const anchor = direction < 0 ? imageStart + imageSize : imageStart;
  const cropAnchor = direction < 0 ? cropStart + cropSize : cropStart;
  const availableSource = (direction < 0 ? cropAnchor : 1 - cropAnchor) * sourceSize;
  const availableArea = Math.max(1, areaSize - leading - trailing);
  // Keep the opposite edge fixed where possible, to the nearest native window position.
  // A small source or work area can make the configured minimum unreachable.
  const room = direction < 0 ? anchor - areaStart - leading : areaStart + areaSize - anchor - trailing;
  const minimum = Math.min(thumbnailViewportDip.min, imageSize, availableSource, availableArea);
  const maximum = Math.min(availableSource, availableArea, Math.max(minimum, Math.floor(room + .5)));
  const target = clamp(imageSize + direction * delta, minimum, maximum);
  const unchanged = Math.abs(target - imageSize) < 1e-9;
  const size = unchanged ? imageSize : target;
  const span = unchanged ? cropSize : size / sourceSize;
  const windowSize = thumbnailDIPSize(size);
  const start = anchor - (direction < 0 ? size : 0) - leading - (windowSize - size) / 2;
  return { start, windowSize: windowSize + leading + trailing, size, span,
    cropStart: unchanged || direction > 0 ? cropStart : Math.max(0, cropAnchor - span) };
}

export function resizeThumbnailViewport(image: Bounds, crop: PinCrop, source: Size, delta: Point, grip: ResizeGrip,
  area: Bounds, toolbar: number, caption: number, inset: number) {
  const x = resizeThumbnailAxis(image.x, image.width, crop.x, crop.width, source.width,
    delta.x, grip.x, area.x, area.width, inset, inset);
  const y = resizeThumbnailAxis(image.y, image.height, crop.y, crop.height, source.height,
    delta.y, grip.y, area.y, area.height, inset + toolbar, inset + caption);
  return {
    bounds: recoverBounds({ x: x.start, y: y.start, width: x.windowSize, height: y.windowSize }, [area]),
    size: { width: x.size, height: y.size },
    crop: { x: x.cropStart, y: y.cropStart, width: x.span, height: y.span },
  };
}

export function resizePinBounds(previous: Bounds, width: number, height: number, delta: Point,
  grip: ResizeGrip, area: Bounds, chrome: number, inset = 0): Bounds {
  const w = grip.x ? width : 0, h = grip.y ? height : 0;
  // Project corner motion onto the image diagonal; side grips only use their own axis.
  const change = (grip.x * delta.x * w + grip.y * delta.y * h) / (w * w + h * h);
  const target = actualZoom(previous, width, height, chrome, inset) + change;
  const size = imageBounds(width, height, constrainedZoom(width, height, target, area, chrome, inset), area, 0, chrome, inset);
  const before = displayedImageBounds(previous, width, height, 0, chrome, inset);
  const after = displayedImageBounds({ ...size, x: 0, y: 0 }, width, height, 0, chrome, inset);
  return recoverBounds({ ...size,
    x: before.x - after.x + (before.width - after.width) * (1 - grip.x) / 2,
    y: before.y - after.y + (before.height - after.height) * (1 - grip.y) / 2,
  }, [area]);
}
