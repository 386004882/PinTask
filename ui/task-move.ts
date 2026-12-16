import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { EditorRead, MoveCommand, MoveTarget } from '../src/protocol';

const dragThreshold = 6;
const rowControls = 'button:not(.capture-row), a, input, select, textarea, [contenteditable]';

type Point = { x: number; y: number };
type ParentDropTarget = { kind: 'parent'; taskId: string | null };
export type TaskDropTarget = MoveTarget | ParentDropTarget;
type Destination = { key: string; target: TaskDropTarget };
type Hover<Item> = Point & { item: Item; label: string; destination: Destination | null };
type Gesture<Item, Intent> = {
  pointerId: number;
  pointerType: string;
  source: HTMLLIElement;
  start: Point;
  item: Item;
  label: string;
  active?: { intent: Intent; firstPoint?: Point; parentHover?: Point & { key: string; target: ParentDropTarget } };
};

const samePoint = (a: Point, b: Point) => a.x === b.x && a.y === b.y;

function destinationAt({ x, y }: Point): Destination | null {
  // Pointer capture keeps events on the source row. Hit-test the actual
  // point instead; the floating preview opts out of hit-testing in CSS.
  const region = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-task-drop-key]');
  const key = region?.dataset.taskDropKey;
  if (!key || !region) return null;
  const { taskDropProject, taskDropParent } = region.dataset;
  if (taskDropProject !== undefined) return { key, target: { kind: 'project', projectId: taskDropProject || null } };
  if (taskDropParent !== undefined) return { key, target: { kind: 'parent', taskId: taskDropParent || null } };
  return null;
}

export function useTaskDrag<Item, Intent>({ disabled, activate, accepts, drop, parentInvalidated }: {
  disabled: boolean;
  activate(item: Item): Intent | null;
  accepts(item: Item, target: TaskDropTarget): boolean;
  drop(intent: Intent, target: TaskDropTarget): void;
  parentInvalidated(): void;
}) {
  const gesture = useRef<Gesture<Item, Intent> | null>(null);
  const suppressClick = useRef<number | null>(null);
  const [hover, setHover] = useState<Hover<Item> | null>(null);
  const preview = hover && { ...hover, destination: !disabled && hover.destination &&
    accepts(hover.item, hover.destination.target) ? hover.destination : null };

  const clear = useCallback((blockClick: boolean) => {
    const current = gesture.current;
    if (!current) return;
    gesture.current = null;
    if (blockClick) suppressClick.current = current.pointerId;
    const { source, pointerId } = current;
    if (source.hasPointerCapture(pointerId)) source.releasePointerCapture(pointerId);
    if (current.active) setHover(null);
  }, []);
  const cancel = useCallback(() => clear(true), [clear]);

  function updateHover(current: Gesture<Item, Intent>, point: Point) {
    const active = current.active!;
    const destination = destinationAt(point);
    const { parentHover } = active;
    if (destination?.target.kind === 'parent' &&
        (destination.key === parentHover?.key || accepts(current.item, destination.target))) {
      active.parentHover = { ...point, key: destination.key, target: destination.target };
    } else if (parentHover && (destination ? destination.key !== parentHover.key : !samePoint(point, parentHover))) {
      active.parentHover = undefined;
    }
    setHover({ ...point, item: current.item, label: current.label, destination });
  }

  useLayoutEffect(() => {
    const current = gesture.current;
    if (!current) return;
    if (disabled || !current.source.isConnected) { cancel(); return; }
    if (current.active?.firstPoint) {
      // Activation mounts drag-only destinations. Hit-test only after that DOM commit.
      const { firstPoint } = current.active;
      current.active.firstPoint = undefined;
      updateHover(current, firstPoint);
    }
  });

  const move = useEffectEvent((event: PointerEvent) => {
    const current = gesture.current;
    if (!current || event.pointerId !== current.pointerId) return;
    if (disabled || !(event.buttons & 1) || !current.source.isConnected) { cancel(); return; }
    const point = { x: event.clientX, y: event.clientY };
    if (!current.active) {
      const dx = Math.abs(point.x - current.start.x), dy = Math.abs(point.y - current.start.y);
      if (Math.hypot(dx, dy) < dragThreshold) return;
      // A horizontal start takes the drag; leave vertical/diagonal swipes to native scrolling.
      if (current.pointerType === 'touch' && (dx < dragThreshold || dx < dy * 1.25)) { cancel(); return; }
      try {
        current.source.setPointerCapture(current.pointerId);
      } catch {
        cancel();
        return;
      }
      const intent = activate(current.item);
      if (intent === null) { cancel(); return; }
      current.active = { intent, firstPoint: point };
      setHover({ ...point, item: current.item, label: current.label, destination: null });
    } else if (current.active.firstPoint) {
      current.active.firstPoint = point;
    } else {
      updateHover(current, point);
    }
    event.preventDefault();
  });

  const finish = useEffectEvent((event: PointerEvent) => {
    const current = gesture.current;
    if (!current || event.pointerId !== current.pointerId) return;
    const { active, item, source } = current;
    const point = { x: event.clientX, y: event.clientY };
    const canDrop = !!active && !disabled && source.isConnected;
    const destination = canDrop ? destinationAt(point) : null;
    clear(!!active || disabled || !source.contains(event.target as Node));
    if (!active || !canDrop) return;
    const { parentHover } = active;
    // A refresh can remove or move the hovered row without a pointer event.
    // Do not silently retarget that hierarchy drop, or affect project drops.
    if (parentHover && destination?.target.kind !== 'project' &&
        (destination?.key === parentHover.key || samePoint(point, parentHover)) && !accepts(item, parentHover.target)) {
      parentInvalidated();
    } else if (destination && accepts(item, destination.target)) drop(active.intent, destination.target);
  });

  useEffect(() => {
    const newPress = (event: PointerEvent) => {
      // The next physical press with this pointer is independent; clicks
      // synthesized from the old release (even after cancellation) are not.
      if (event.pointerId === suppressClick.current) suppressClick.current = null;
    };
    const blockClick = (event: MouseEvent) => {
      if (suppressClick.current === null || event.detail === 0 ||
          ('pointerId' in event && event.pointerId !== suppressClick.current)) return;
      suppressClick.current = null;
      event.preventDefault();
      event.stopPropagation();
    };
    const interrupt = (event: PointerEvent) => {
      if (event.pointerId === gesture.current?.pointerId &&
          (event.type === 'pointercancel' || event.target === gesture.current.source)) cancel();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !gesture.current) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    window.addEventListener('pointerdown', newPress, true);
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', finish, true);
    window.addEventListener('pointercancel', interrupt, true);
    window.addEventListener('lostpointercapture', interrupt, true);
    window.addEventListener('click', blockClick, true);
    window.addEventListener('keydown', escape, true);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('pointerdown', newPress, true);
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', finish, true);
      window.removeEventListener('pointercancel', interrupt, true);
      window.removeEventListener('lostpointercapture', interrupt, true);
      window.removeEventListener('click', blockClick, true);
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', cancel);
      clear(false);
    };
  }, [cancel, clear]);

  function start(event: ReactPointerEvent<HTMLLIElement>, item: Item, label: string) {
    if (disabled || !event.isPrimary || event.button !== 0 || !(event.target instanceof Element) ||
        !event.target.closest('.capture-row') || event.target.closest(rowControls)) return;
    // A sub-threshold mouse press must keep the row's regular button click.
    // Don't capture until the gesture crosses the threshold.
    cancel();
    suppressClick.current = null;
    gesture.current = { pointerId: event.pointerId, pointerType: event.pointerType, source: event.currentTarget,
      start: { x: event.clientX, y: event.clientY }, item, label };
  }

  function region(target: TaskDropTarget, key: string) {
    const available = !!preview && !disabled && accepts(preview.item, target);
    return {
      'data-task-drop-key': key,
      'data-task-drop-project': target.kind === 'project' ? target.projectId ?? '' : undefined,
      'data-task-drop-parent': target.kind === 'parent' ? target.taskId ?? '' : undefined,
      'data-drop-available': available || undefined,
      'data-drop-active': (available && preview?.destination?.key === key) || undefined,
    };
  }

  return { start, cancel, preview, region };
}

export function moveCommand(read: EditorRead | null, taskId: string, mutationId: string, target: MoveTarget): MoveCommand | null {
  const snapshot = read?.snapshot;
  if (!read || !snapshot || snapshot.task.id !== taskId) return null;
  const { classification_revision, lifecycle_revision } = snapshot.revisions;
  const previous: MoveTarget = { kind: 'project', projectId: snapshot.plan.projectId };
  return { operation: 'move', epoch: read.epoch, taskId, mutationId, expected: { classification_revision, lifecycle_revision },
    target, previous };
}
