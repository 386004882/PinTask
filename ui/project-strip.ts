import { useEffect, useRef } from 'react';

const dragThreshold = 6;

export function useProjectStrip() {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const strip = ref.current;
    if (!strip) return;
    const listeners = new AbortController();
    const { signal } = listeners;
    let press: { id: number; x: number; y: number; dragging: boolean } | null = null;
    let suppressClick: number | null = null;

    strip.addEventListener('wheel', event => {
      // Don't replace native horizontal gestures, Shift-wheel or browser zoom.
      if (event.defaultPrevented || !event.cancelable || event.deltaX || !event.deltaY ||
          event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
      const before = strip.scrollLeft;
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? strip.clientWidth
        : event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
      strip.scrollLeft += event.deltaY * unit;
      if (strip.scrollLeft !== before) event.preventDefault();
    }, { passive: false, signal });

    function finish() {
      const current = press;
      press = null;
      if (!strip || !current?.dragging) return;
      suppressClick = current.id;
      delete strip.dataset.scrolling;
      if (strip.hasPointerCapture(current.id)) strip.releasePointerCapture(current.id);
    }

    const capture = { capture: true, signal };
    window.addEventListener('pointerdown', event => {
      if (event.pointerId === suppressClick) suppressClick = null;
    }, capture);
    strip.addEventListener('pointerdown', event => {
      if (event.defaultPrevented || !event.isPrimary || event.pointerType !== 'mouse' || event.button !== 0 ||
          press || strip.scrollWidth <= strip.clientWidth) return;
      press = { id: event.pointerId, x: event.clientX, y: event.clientY, dragging: false };
    }, { signal });
    window.addEventListener('pointermove', event => {
      if (event.pointerId !== press?.id) return;
      if (!(event.buttons & 1)) { finish(); return; }
      const dx = event.clientX - press.x;
      if (!press.dragging) {
        const dy = event.clientY - press.y;
        if (Math.abs(dx) < dragThreshold && Math.abs(dy) < dragThreshold) return;
        if (Math.abs(dx) < Math.abs(dy)) { finish(); return; }
        // Capture only after the threshold so ordinary clicks still target the chip.
        try {
          strip.setPointerCapture(event.pointerId);
        } catch {
          finish();
          return;
        }
        press.dragging = true;
        strip.dataset.scrolling = 'true';
      }
      strip.scrollLeft -= dx;
      press.x = event.clientX;
      event.preventDefault();
    }, capture);
    const release = (event: PointerEvent) => {
      if (press?.id === event.pointerId) finish();
    };
    window.addEventListener('pointerup', release, capture);
    window.addEventListener('pointercancel', release, capture);
    strip.addEventListener('lostpointercapture', release, { signal });
    window.addEventListener('blur', finish, { signal });
    strip.addEventListener('click', event => {
      if (suppressClick === null || event.detail === 0 ||
          ('pointerId' in event && event.pointerId !== suppressClick)) return;
      suppressClick = null;
      event.preventDefault();
      event.stopPropagation();
    }, capture);

    return () => {
      listeners.abort();
      finish();
    };
  }, []);

  return ref;
}
