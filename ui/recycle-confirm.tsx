import { useLayoutEffect, useRef } from 'react';

export function RecycleConfirm({ title, onCancel, onConfirm }: {
  title: string; onCancel(): void; onConfirm(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    cancel.current?.focus();
    return () => { if (node.open) node.close(); };
  }, []);
  return <dialog className="recycle-confirm" ref={dialog} aria-labelledby="recycle-confirm-heading"
    onCancel={event => { event.preventDefault(); onCancel(); }}>
    <h2 id="recycle-confirm-heading">移入回收站？</h2>
    <p>{title}</p>
    <p className="muted">保留原状态、历史和附件。只关闭此任务的贴图与通知；可在设置中恢复。</p>
    <div className="actions">
      <button ref={cancel} type="button" onClick={onCancel}>取消</button>
      <button className="primary" type="button" onClick={onConfirm}>移入回收站</button>
    </div>
  </dialog>;
}
