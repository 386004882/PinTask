import { useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import type { Project } from '../src/protocol';

const dragType = 'application/x-pintask-project-order';

export function reorderProjectIds(ids: readonly string[], from: string, to: string): string[] | null {
  const source = ids.indexOf(from), destination = ids.indexOf(to);
  if (source < 0 || destination < 0 || source === destination) return null;
  const next = [...ids];
  next.splice(source, 1);
  next.splice(destination, 0, from);
  return next;
}

export function useProjectOrder(projects: Project[], disabled: boolean, save: (ids: string[]) => Promise<boolean>) {
  const drag = useRef<{ id: string; token: string } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const ids = projects.map(project => project.id);

  function clear() { drag.current = null; setOver(null); }
  function isProjectDrop(transfer: Pick<DataTransfer, 'types' | 'getData'>) {
    return !!drag.current && transfer.types.includes(dragType) && transfer.getData(dragType) === drag.current.token;
  }
  function move(from: string, to: string) {
    const next = reorderProjectIds(ids, from, to);
    if (!disabled && next) void save(next);
  }
  return {
    isProjectDrop,
    handle(id: string) {
      return {
        'aria-disabled': disabled,
        draggable: !disabled,
        onDragStart(event: DragEvent<HTMLButtonElement>) {
          if (disabled) { event.preventDefault(); return; }
          const token = crypto.randomUUID();
          event.dataTransfer.clearData();
          event.dataTransfer.setData(dragType, token);
          event.dataTransfer.effectAllowed = 'move';
          drag.current = { id, token };
        },
        onDragEnd: clear,
        onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          const to = ids[ids.indexOf(id) + (event.key === 'ArrowUp' ? -1 : 1)];
          if (to) move(id, to);
        },
      };
    },
    row(id: string) {
      const hover = (event: DragEvent<HTMLElement>) => {
        if (disabled || !drag.current || !event.dataTransfer.types.includes(dragType)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = drag.current.id === id ? 'none' : 'move';
        setOver(drag.current.id === id ? null : id);
      };
      return {
        'data-order-target': !disabled && over === id || undefined,
        onDragEnter: hover,
        onDragOver: hover,
        onDragLeave(event: DragEvent<HTMLElement>) {
          if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
            setOver(current => current === id ? null : current);
          }
        },
        onDrop(event: DragEvent<HTMLElement>) {
          if (!drag.current || !isProjectDrop(event.dataTransfer)) return;
          event.preventDefault();
          event.stopPropagation();
          const from = drag.current.id;
          clear();
          move(from, id);
        },
      };
    },
  };
}

export type ProjectOrderControls = ReturnType<typeof useProjectOrder>;
