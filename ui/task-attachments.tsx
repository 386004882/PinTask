import { useEffect, useLayoutEffect, useRef, useState, type MouseEventHandler } from 'react';
import type { DraftAttachment } from './editor-draft';
import { maxTaskAttachments } from '../src/protocol';

interface PinControl {
  label: string;
  action: string;
  toggle(): void;
}

export interface AttachmentPin {
  lifetime: PinControl;
  visibility?: PinControl;
  openOrShow(): void;
}

function Preview({ item, taskId, pin, disabled, onContextMenu }: {
  item: DraftAttachment; taskId: string; pin?: AttachmentPin; disabled: boolean;
  onContextMenu?: MouseEventHandler<HTMLImageElement>;
}) {
  const [source, setSource] = useState('');
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    let objectUrl: string | undefined;
    let reader: FileReader | undefined;
    setError('');
    setSource('');
    if ('png' in item) {
      const blob = new Blob([new Uint8Array(item.png)], { type: 'image/png' });
      // The packaged HTML currently allows data: but not blob: for images.
      const policy = document.querySelector<HTMLMetaElement>('meta[http-equiv="Content-Security-Policy"]')?.content;
      const imgSources = policy?.split(';').find(rule => /^\s*img-src\s/.test(rule));
      if (!policy || imgSources?.trim().split(/\s+/).includes('blob:')) {
        objectUrl = URL.createObjectURL(blob);
        setSource(objectUrl);
      } else {
        reader = new FileReader();
        reader.onload = () => { if (active && typeof reader?.result === 'string') setSource(reader.result); };
        reader.onerror = () => { if (active) setError('无法显示待保存的图片。'); };
        reader.readAsDataURL(blob);
      }
    } else {
      void window.pinTask.readTaskAttachment(taskId, item.id).then(image => {
        if (active) setSource(image.dataUrl);
      }).catch(() => { if (active) setError('无法读取已存原图，请重试或检查本地数据库。'); });
    }
    return () => {
      active = false;
      if (reader?.readyState === FileReader.LOADING) reader.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [taskId, item.id, 'png' in item ? item.png : null, attempt]);
  return <>
    <div id="latest" className="image-stage" aria-busy={!source && !error}>
      {source && !error ? <img id="image" src={source} alt={'png' in item ? '待保存的截图' : '选中的已存截图'}
        draggable={false} data-pin-available={!!pin && !disabled}
        title={pin ? '双击打开或显示默认贴图（已保存的第一张）' : undefined}
        onDoubleClick={pin && !disabled ? pin.openOrShow : undefined}
        onContextMenu={onContextMenu}
        onError={() => setError('原图无法解码，请检查附件数据。')} />
        : <p className={error ? 'error' : 'muted'} role={error ? 'alert' : 'status'}>{error || '正在读取图片…'}</p>}
    </div>
    {error && <button type="button" disabled={disabled} onClick={() => setAttempt(value => value + 1)}>重试预览</button>}
  </>;
}

export function TaskAttachments({ items, taskId, active, disabled, importing, dirty, error, pin, add, paste, change }: {
  items: readonly DraftAttachment[]; taskId: string; active: boolean; disabled: boolean; importing: boolean;
  dirty: boolean; error?: string; pin?: AttachmentPin;
  add(): void; paste(): void; change(items: readonly DraftAttachment[]): void;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = Math.max(0, items.findIndex(item => item.id === selectedId));
  const item = items[selected];
  const [copy, setCopy] = useState<{ taskId: string; attachmentId: string; status: 'pending' | 'copied' | 'failed' }>();
  const [menuTarget, setMenuTarget] = useState<{ taskId: string; attachmentId: string; point?: { x: number; y: number } }>();
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const menuPanel = useRef<HTMLDivElement>(null);
  const persisted = active && item && !('png' in item);
  const menuOpen = persisted && !disabled && menuTarget?.taskId === taskId && menuTarget.attachmentId === item.id
    ? menuTarget : undefined;
  const copying = copy?.status === 'pending';
  const copyStatus = persisted && copy?.taskId === taskId && copy.attachmentId === item.id ? copy.status : null;
  useLayoutEffect(() => { setMenuTarget(undefined); }, [taskId, item?.id, persisted, disabled]);
  useLayoutEffect(() => {
    const panel = menuPanel.current, trigger = menuTrigger.current;
    if (!menuOpen || !panel || !trigger) return;
    const rect = trigger.getBoundingClientRect();
    const below = rect.bottom + 4;
    const { x, y } = menuOpen.point ?? {
      x: rect.left,
      y: below + panel.offsetHeight > innerHeight - 8 ? rect.top - panel.offsetHeight - 4 : below,
    };
    const clamp = (value: number, limit: number) => Math.max(8, Math.min(value, limit - 8));
    panel.style.left = `${clamp(x, innerWidth - panel.offsetWidth)}px`;
    panel.style.top = `${clamp(y, innerHeight - panel.offsetHeight)}px`;
    panel.querySelector('button')?.focus({ preventScroll: true });

    const dismiss = () => setMenuTarget(undefined);
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !panel.contains(event.target) && !trigger.contains(event.target)) dismiss();
    };
    const doc = panel.ownerDocument;
    doc?.addEventListener('pointerdown', outside, true);
    doc?.addEventListener('scroll', dismiss, true);
    doc?.defaultView?.addEventListener('resize', dismiss);
    return () => {
      doc?.removeEventListener('pointerdown', outside, true);
      doc?.removeEventListener('scroll', dismiss, true);
      doc?.defaultView?.removeEventListener('resize', dismiss);
    };
  }, [menuOpen]);
  function openMenu(point?: { x: number; y: number }) {
    if (persisted && !disabled) setMenuTarget({ taskId, attachmentId: item.id, point });
  }
  function closeMenu() {
    setMenuTarget(undefined);
    menuTrigger.current?.focus({ preventScroll: true });
  }
  async function copySelected() {
    if (!persisted || disabled || copying) return;
    const target = { taskId, attachmentId: item.id };
    setCopy({ ...target, status: 'pending' });
    try {
      const copied = await window.pinTask.copyTaskAttachment(target.taskId, target.attachmentId);
      setCopy({ ...target, status: copied ? 'copied' : 'failed' });
    } catch { setCopy({ ...target, status: 'failed' }); }
  }
  function move(step: -1 | 1) {
    if (!item || selected + step < 0 || selected + step >= items.length) return;
    const next = [...items];
    next.splice(selected, 1);
    next.splice(selected + step, 0, item);
    setSelectedId(item.id);
    change(next);
  }
  return <section className="task-attachments" aria-labelledby="screenshot-heading">
    <div className="pane-heading">
      <h3 id="screenshot-heading">截图附件 <small>{items.length} / {maxTaskAttachments}</small></h3>
      {pin && <span className="pin-status" role="status">
        <span>贴图：{pin.lifetime.label}</span>
        {pin.visibility && <span>可见性：{pin.visibility.label}</span>}
      </span>}
    </div>
    <div className="actions attachment-actions">
      <button type="button" disabled={disabled || items.length >= maxTaskAttachments} onClick={add}>添加图片…</button>
      <button type="button" disabled={disabled || items.length >= maxTaskAttachments} onClick={paste}>粘贴图片</button>
      {pin && <button id="open-selected-pin" title={`${pin.lifetime.action} · 始终使用已保存的第一张图片`}
        type="button" disabled={disabled} onClick={pin.lifetime.toggle}>{pin.lifetime.action}</button>}
      {pin?.visibility && <button id="toggle-selected-pin-visibility" title={`${pin.visibility.action} · 不关闭贴图`}
        type="button" disabled={disabled} onClick={pin.visibility.toggle}>{pin.visibility.action}</button>}
      {importing && <span className="muted" role="status">正在读取图片…</span>}
    </div>
    {!!items.length && <div className="attachment-slots" role="group" aria-label="附件预览">
      {items.map((entry, index) => <button type="button" key={entry.id} disabled={disabled}
          aria-pressed={index === selected} onClick={() => {
            setSelectedId(entry.id);
            if (copy?.status !== 'pending') setCopy(undefined);
          }}>
        {index === 0 ? '截图 1 · 默认' : `截图 ${index + 1}`}
      </button>)}
    </div>}
    {active && item && <Preview key={`${item.id}:${'png' in item ? 'draft' : 'saved'}`} item={item}
      taskId={taskId} pin={pin} disabled={disabled}
      onContextMenu={persisted ? event => {
        event.preventDefault();
        event.stopPropagation();
        openMenu({ x: event.clientX, y: event.clientY });
      } : undefined} />}
    {item && <div className="actions attachment-actions">
      {'width' in item && <span className="muted">{item.width} × {item.height} px</span>}
      {persisted && <div onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setMenuTarget(undefined);
      }} onKeyDown={event => {
        if (menuOpen && event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          closeMenu();
        }
      }}>
        <button type="button" ref={menuTrigger} disabled={disabled} aria-haspopup="menu" aria-expanded={!!menuOpen}
          aria-controls={menuOpen ? 'selected-image-menu' : undefined}
          onKeyDown={event => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              openMenu();
            }
          }} onClick={() => { if (menuOpen) closeMenu(); else openMenu(); }}>图片菜单</button>
        {menuOpen && <div id="selected-image-menu" ref={menuPanel} className="task-move-menu" style={{ width: 'max-content' }}
          role="menu" aria-label="图片菜单" onKeyDown={event => {
            if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) event.preventDefault();
          }}>
          <button type="button" role="menuitem" className="move-option flat" tabIndex={-1} aria-disabled={copying}
            onClick={() => {
              if (!copying) {
                closeMenu();
                void copySelected();
              }
            }}>复制图片</button>
        </div>}
      </div>}
      {items.length > 1 && <>
        <button type="button" aria-label="将当前图片前移" disabled={disabled || selected === 0} onClick={() => move(-1)}>左移</button>
        <button type="button" aria-label="将当前图片后移" disabled={disabled || selected === items.length - 1} onClick={() => move(1)}>右移</button>
      </>}
      <button type="button" disabled={disabled} onClick={() => {
        setSelectedId(items[selected + 1]?.id ?? items[selected - 1]?.id ?? null);
        change(items.filter(entry => entry.id !== item.id));
      }}>移除当前图片</button>
    </div>}
    {copyStatus === 'copied' && <p className="muted" role="status">已复制图片。</p>}
    {copyStatus === 'failed' && <p className="error" role="alert">无法复制已保存的图片。</p>}
    {dirty && <p className="muted">附件修改需手动保存。新开的贴图从已保存的第一张开始。</p>}
    {error && <p className="error" role="alert">{error}</p>}
  </section>;
}
