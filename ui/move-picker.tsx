import { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import type { ProjectColor } from '../src/protocol';
import { ProjectDot } from './workbench-icons';

export interface MoveChoice { key: string; label: string; color?: ProjectColor }

export function MovePicker({ origin, label, options, current, onChoose, onClose }: {
  origin: HTMLButtonElement;
  label: string;
  options: readonly MoveChoice[];
  current?: string;
  onChoose(key: string): void;
  onClose(restoreFocus: boolean): void;
}) {
  const popup = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const node = popup.current!;
    const clamp = (value: number, lower: number, upper: number) => Math.max(lower, Math.min(upper, value));
    function place() {
      const rect = origin.getBoundingClientRect();
      const pane = origin.closest('.inbox-pane')?.getBoundingClientRect();
      if (!origin.isConnected || rect.bottom <= Math.max(0, pane?.top ?? 0) ||
          rect.top >= Math.min(innerHeight, pane?.bottom ?? innerHeight) || !rect.width) {
        close.current(false);
        return;
      }
      const below = Math.max(0, innerHeight - rect.bottom - 12);
      const above = Math.max(0, rect.top - 12);
      const natural = node.scrollHeight + 2;
      const upward = below < Math.min(natural, 280) && above > below;
      node.style.maxHeight = `${Math.max(32, Math.min(280, upward ? above : below))}px`;
      node.style.left = `${clamp(rect.right - node.offsetWidth, 8, innerWidth - node.offsetWidth - 8)}px`;
      node.style.top = `${clamp(upward ? rect.top - node.offsetHeight - 4 : rect.bottom + 4, 8, innerHeight - node.offsetHeight - 8)}px`;
    }
    place();
    (node.querySelector<HTMLElement>('[aria-current="true"]') ?? node.querySelector('button'))?.focus();
    const pointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !node.contains(event.target) && !origin.contains(event.target)) {
        close.current(false);
      }
    };
    const focusIn = (event: FocusEvent) => {
      if (event.target instanceof Node && !node.contains(event.target) && !origin.contains(event.target)) close.current(false);
    };
    const scroll = (event: Event) => { if (event.target !== node) place(); };
    document.addEventListener('pointerdown', pointerDown, true);
    document.addEventListener('focusin', focusIn);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', scroll, true);
    return () => {
      document.removeEventListener('pointerdown', pointerDown, true);
      document.removeEventListener('focusin', focusIn);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', scroll, true);
    };
  }, [origin]);
  return createPortal(<div ref={popup} id="task-move-menu" className="task-move-menu" role="group" aria-label={`移动到项目：${label}`}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close.current(true); return; }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const buttons = Array.from(popup.current?.querySelectorAll('button') ?? []);
      if (!buttons.length) return;
      event.preventDefault();
      const index = buttons.findIndex(button => button === document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next].focus();
    }}>
    <h3>移动到项目</h3>
    <ul>{options.map(option => <li key={option.key}>
      <button className="move-option flat" type="button" aria-current={option.key === current ? 'true' : undefined}
        onClick={() => onChoose(option.key)}>
        <ProjectDot color={option.color} /><span>{option.label}</span>
        {option.key === current && <small>当前</small>}
      </button>
    </li>)}</ul>
  </div>, document.body);
}
