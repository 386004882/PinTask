import { useCallback, useEffect, useRef, useState } from 'react';

const preferenceKey = 'pintask.workbench.project-pane-width';
const step = 8;
const gutter = 8;
const largest = 360;

function loadWidth(): number | null {
  try {
    const saved = Number(window.localStorage.getItem(preferenceKey));
    return Number.isInteger(saved) && saved >= 104 && saved <= largest ? saved : null;
  } catch { return null; }
}

export function useProjectSplitter(disabled: boolean) {
  const [viewport, setViewport] = useState(window.innerWidth);
  const [preferred, setPreferred] = useState(loadWidth);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const gesture = useRef<{ pointer: number; start: number; width: number; handle: HTMLDivElement } | null>(null);
  const narrow = viewport <= 570;
  const compact = viewport <= 850;
  const min = narrow ? 104 : 144;
  // Leave room for the visible task pane, or both task panes in the wide view.
  const max = Math.max(min, Math.min(largest, viewport - (narrow ? 184 : compact ? 320 : 640) - gutter));
  const clamp = (width: number) => Math.max(min, Math.min(max, Math.round(width)));
  const width = clamp(dragWidth ?? preferred ?? (narrow ? 136 : compact ? 160 : 192));

  const cancel = useCallback(() => {
    const current = gesture.current;
    if (!current) return;
    gesture.current = null;
    setDragWidth(null);
    if (current.handle.hasPointerCapture(current.pointer)) current.handle.releasePointerCapture(current.pointer);
  }, []);

  useEffect(() => {
    const resize = () => { cancel(); setViewport(window.innerWidth); };
    window.addEventListener('resize', resize);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('resize', resize);
      window.removeEventListener('blur', cancel);
    };
  }, [cancel]);
  useEffect(() => { if (disabled) cancel(); }, [cancel, disabled]);

  function save(next: number) {
    setPreferred(next);
    try { window.localStorage.setItem(preferenceKey, String(next)); } catch { /* Keep this session's width. */ }
  }

  return {
    // CSS clamps the preference immediately as the window resizes; these bounds drive input and ARIA.
    preferredWidth: dragWidth ?? preferred,
    dragging: dragWidth !== null,
    handle: {
      role: 'separator',
      tabIndex: disabled ? -1 : 0,
      'aria-orientation': 'vertical' as const,
      'aria-label': '项目面板宽度',
      'aria-controls': 'workspace-nav',
      'aria-valuemin': min,
      'aria-valuemax': max,
      'aria-valuenow': width,
      'aria-valuetext': `${width} 像素`,
      'aria-disabled': disabled || undefined,
      title: '拖动或按 ←／→ 调整项目面板宽度',
      onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
        if (disabled) return;
        if (event.key === 'Escape' && gesture.current) {
          event.preventDefault();
          cancel();
          return;
        }
        if (gesture.current || event.altKey || event.ctrlKey || event.metaKey) return;
        const next = event.key === 'ArrowLeft' ? width - step : event.key === 'ArrowRight' ? width + step
          : event.key === 'Home' ? min : event.key === 'End' ? max : undefined;
        if (next === undefined) return;
        event.preventDefault();
        if (clamp(next) !== width) save(clamp(next));
      },
      onPointerDown(event: React.PointerEvent<HTMLDivElement>) {
        if (disabled || !event.isPrimary || event.button !== 0 || gesture.current) return;
        const handle = event.currentTarget;
        handle.focus();
        try { handle.setPointerCapture(event.pointerId); } catch { return; }
        gesture.current = { pointer: event.pointerId, start: event.clientX, width, handle };
        setDragWidth(width);
        event.preventDefault();
      },
      onPointerMove(event: React.PointerEvent<HTMLDivElement>) {
        const current = gesture.current;
        if (!current || current.pointer !== event.pointerId) return;
        if (disabled || !(event.buttons & 1)) { cancel(); return; }
        setDragWidth(clamp(current.width + event.clientX - current.start));
      },
      onPointerUp(event: React.PointerEvent<HTMLDivElement>) {
        const current = gesture.current;
        if (!current || current.pointer !== event.pointerId) return;
        const next = clamp(current.width + event.clientX - current.start);
        cancel();
        if (!disabled && next !== current.width) save(next);
      },
      onLostPointerCapture(event: React.PointerEvent<HTMLDivElement>) {
        if (gesture.current?.pointer === event.pointerId) cancel();
      },
      onPointerCancel(event: React.PointerEvent<HTMLDivElement>) {
        if (gesture.current?.pointer === event.pointerId) cancel();
      },
    },
  };
}
