import { containsPoint, type Bounds, type Point } from './pin-geometry';
import { pinCaptionLayout, pinTitleHeight } from './pin-caption';
import type { PinEdge } from './protocol';
export { pinTitleHeight } from './pin-caption';

export interface DockDisplay { id: number; bounds: Bounds; workArea: Bounds }
export interface PinDock {
  displayId: number;
  edge: PinEdge;
  expanded: Bounds;
  strip: Bounds;
  footprint?: Bounds;
}

const edges: readonly PinEdge[] = ['left', 'right', 'top', 'bottom'];
const dockDistance = 24;
const stripGap = 6;
type Interval = [start: number, end: number];

const vertical = (edge: PinEdge) => edge === 'left' || edge === 'right';
const leading = (edge: PinEdge) => edge === 'left' || edge === 'top';
const normal = (rect: Bounds, edge: PinEdge): Interval => vertical(edge)
  ? [rect.x, rect.x + rect.width] : [rect.y, rect.y + rect.height];
const tangent = (rect: Bounds, edge: PinEdge): Interval => vertical(edge)
  ? [rect.y, rect.y + rect.height] : [rect.x, rect.x + rect.width];
const boundary = (rect: Bounds, edge: PinEdge) => normal(rect, edge)[leading(edge) ? 0 : 1];
const intersects = (a: Interval, b: Interval) => a[0] < b[1] && a[1] > b[0];

function rect(edge: PinEdge, cross: Interval, along: Interval): Bounds {
  return vertical(edge)
    ? { x: cross[0], y: along[0], width: cross[1] - cross[0], height: along[1] - along[0] }
    : { x: along[0], y: cross[0], width: along[1] - along[0], height: cross[1] - cross[0] };
}

export function placePinDock(display: DockDisplay, displays: readonly DockDisplay[], bounds: Bounds,
  edge: PinEdge, titled: boolean, reserved: readonly PinDock[], captionWidth = 0): PinDock | null {
  const { workArea, id } = display;
  const side = boundary(workArea, edge);
  if (side !== boundary(display.bounds, edge) || bounds.width > workArea.width || bounds.height > workArea.height) {
    return null; // This side is occupied by OS chrome, or the pin does not fit.
  }
  const crossSize = vertical(edge) ? bounds.width : bounds.height;
  // Every titled tab is horizontal, including when its short end touches a side edge.
  const width = Math.min(workArea.width, captionWidth);
  const thickness = Math.max(vertical(edge) && titled ? width : 0,
    Math.min(crossSize, titled ? (vertical(edge) ? 150 : pinTitleHeight) : 8));
  const [lo, hi] = tangent(workArea, edge);
  const [start, end] = tangent(bounds, edge);
  const span = end - start;
  const length = Math.max(!vertical(edge) && titled ? width : 0,
    Math.min(span, titled ? (vertical(edge) ? pinTitleHeight : 150) : 96));
  if ((crossSize === thickness && span === length) ||
      (vertical(edge) && titled ? thickness < 40 || length < pinTitleHeight : length < 32 || thickness < 8)) return null;
  const offset = Math.floor((span - length) / 2);
  const expandedCross: Interval = leading(edge) ? [side, side + crossSize] : [side - crossSize, side];
  const stripCross: Interval = leading(edge) ? [side, side + thickness] : [side - thickness, side];
  const outside: Interval = leading(edge) ? [side - 1, side] : [side, side + 1];
  const footprintSpan = vertical(edge) ? span : Math.max(span, width);
  const footprintOffset = Math.floor((span - footprintSpan) / 2);
  const footprintCross = normal(pinCaptionLayout(rect(edge, expandedCross, [lo, lo + span]), workArea, width).bounds, edge);
  const blocked: Interval[] = [], previews: Interval[] = [];
  function forbid([from, to]: Interval, shift: number, size: number, list = blocked) {
    // The moving interval starts at clamp(pinStart + shift, lo, hi - size).
    // Solve the overlap in pin coordinates, including when a wider caption reaches a corner first.
    const first = from - size + 1, last = to - 1;
    if (first > hi - size || last < lo) return;
    list.push([first <= lo ? -Infinity : first - shift, last >= hi - size ? Infinity : last - shift]);
  }
  const padded = (bounds: Bounds): Interval => {
    const [from, to] = tangent(bounds, edge);
    return [from - stripGap, to + stripGap];
  };
  for (const other of displays) {
    if (other.id !== id && intersects(normal(other.bounds, edge), outside)) {
      forbid(tangent(other.bounds, edge), offset, length);
    }
  }
  for (const other of reserved) {
    const preview = other.footprint ?? other.expanded;
    const previewCross = normal(preview, edge), otherStripCross = normal(other.strip, edge);
    if (intersects(stripCross, otherStripCross)) forbid(padded(other.strip), offset, length);
    if (intersects(footprintCross, otherStripCross)) forbid(padded(other.strip), footprintOffset, footprintSpan);
    if (intersects(stripCross, previewCross)) forbid(padded(preview), offset, length);
    if (intersects(footprintCross, previewCross)) forbid(tangent(preview, edge), footprintOffset, footprintSpan, previews);
  }
  const limit = hi - span;
  const target = Math.min(Math.max(start, lo), limit);
  function nearest(conflicts: Interval[]) {
    return [target, lo, limit, ...conflicts.flatMap(([from, to]) => [from - 1, to + 1])]
      .filter(value => value >= lo && value <= limit && !conflicts.some(([from, to]) => value >= from && value <= to))
      .sort((a, b) => Math.abs(a - target) - Math.abs(b - target) || a - b)[0];
  }
  const next = nearest([...blocked, ...previews]) ?? nearest(blocked);
  if (next === undefined) return null;
  const stripStart = Math.min(Math.max(next + offset, lo), hi - length);
  const expanded = rect(edge, expandedCross, [next, next + span]);
  return { displayId: id, edge, expanded, strip: rect(edge, stripCross, [stripStart, stripStart + length]),
    footprint: pinCaptionLayout(expanded, workArea, width).bounds };
}

export function dockAfterDrag(display: DockDisplay, displays: readonly DockDisplay[], dropped: Bounds,
  fitted: Bounds, cursor: Point, titled: boolean, reserved: readonly PinDock[], captionWidth = 0): PinDock | null {
  if (!containsPoint(display.workArea, cursor)) return null;
  const nearby = edges.map(edge => ({ edge,
    distance: Math.abs(boundary(dropped, edge) - boundary(display.workArea, edge)),
  })).filter(({ distance }) => distance <= dockDistance).sort((a, b) => a.distance - b.distance);
  for (const { edge } of nearby) {
    // Do not snap from the middle of a monitor seam to a distant exposed segment.
    const [start, end] = tangent(dropped, edge);
    const side = boundary(display.workArea, edge);
    const outside: Interval = leading(edge) ? [side - 1, side] : [side, side + 1];
    const alongCursor = vertical(edge) ? cursor.y : cursor.x;
    if (displays.some(other => {
      const [lo, hi] = tangent(other.bounds, edge);
      return other.id !== display.id && intersects(normal(other.bounds, edge), outside) &&
        alongCursor >= lo && alongCursor < hi && intersects([start, end], [lo, hi]);
    })) continue;
    const dock = placePinDock(display, displays, fitted, edge, titled, reserved, captionWidth);
    if (dock) return dock;
  }
  return null;
}
