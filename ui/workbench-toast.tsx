import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from './workbench-icons';

export type Message = { id: number; text: string };
export const ToastVisibility = createContext(true);
const duration = 5000;

export function useMessage() {
  const [message, setMessage] = useState<Message | null>(null);
  const sequence = useRef(0);
  const publish = useCallback((text: string) => {
    setMessage(text ? { id: ++sequence.current, text } : null);
  }, []);
  const dismiss = useCallback((id: number) => setMessage(current => current?.id === id ? null : current), []);
  return [message, publish, dismiss] as const;
}

export function Toast({ text, error = false, children, onDismiss }: {
  text: string; error?: boolean; children?: ReactNode; onDismiss(): void;
}) {
  const node = useRef<HTMLElement>(null);
  const progress = useRef<HTMLSpanElement>(null);
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  const windowVisible = useContext(ToastVisibility);
  const remaining = useRef(duration);
  useEffect(() => {
    const element = node.current!;
    const bar = progress.current!;
    let deadline = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let animation: Animation | null = null;
    let disposed = false;
    function pause() {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
      remaining.current = Math.max(0, deadline - performance.now());
      bar.style.transform = `scaleX(${remaining.current / duration})`;
      animation?.cancel();
      animation = null;
    }
    function resume() {
      if (disposed || !windowVisible || timer !== null || document.hidden || !element.getClientRects().length ||
          element.matches(':hover, :focus-within')) return;
      deadline = performance.now() + remaining.current;
      timer = setTimeout(() => dismiss.current(), remaining.current);
      animation = bar.animate([{ transform: `scaleX(${remaining.current / duration})` }, { transform: 'scaleX(0)' }],
        { duration: remaining.current, fill: 'forwards' });
    }
    function visibility() { if (document.hidden) pause(); else resume(); }
    function focusOut() { queueMicrotask(() => { if (element.isConnected) resume(); }); }
    element.addEventListener('pointerenter', pause);
    element.addEventListener('pointerleave', resume);
    element.addEventListener('focusin', pause);
    element.addEventListener('focusout', focusOut);
    document.addEventListener('visibilitychange', visibility);
    resume();
    return () => {
      disposed = true;
      pause();
      element.removeEventListener('pointerenter', pause);
      element.removeEventListener('pointerleave', resume);
      element.removeEventListener('focusin', pause);
      element.removeEventListener('focusout', focusOut);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [windowVisible]);
  function close() {
    if (node.current?.contains(document.activeElement)) {
      const candidates = document.querySelectorAll<HTMLElement>('.workspace:not([hidden]) .capture-row[aria-pressed="true"], .settings-scroll [data-settings-back], #open-settings, #inbox-heading');
      Array.from(candidates).find(candidate => !candidate.matches(':disabled') && candidate.getClientRects().length)?.focus();
    }
    dismiss.current();
  }
  return <section ref={node} className={`workbench-toast${error ? ' toast-error' : ''}`}>
    <p role={error ? 'alert' : 'status'}>{text}</p>
    <button className="icon-button flat toast-close" type="button" aria-label="关闭提示" title="关闭提示" onClick={close}>
      <Icon name="close" />
    </button>
    {children && <div className="actions toast-actions">{children}</div>}
    <span ref={progress} className="toast-progress" aria-hidden="true" />
  </section>;
}
