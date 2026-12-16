import { useEffect, useRef, useState } from 'react';
import type { DataLocationResult, DataLocationStatus, DataStats, EmptyRecycleResult, LifecycleTarget, RecycleItem, RecyclePage, RecycledTask } from '../src/protocol';
import { localTime, statusLabel } from './planning';

const bytes = (value: number) => `${value.toLocaleString()} 字节`;
const label = (item: RecycleItem) => item.title || (item.width === null ? '文字任务' : '无标题截图');
const project = (item: RecycleItem) => item.formerProjectMissing ? '原项目已删除 · 恢复为未归类' : item.projectName ?? '未归类';

export function DataPanel({ locked, version, locate, location, onRestore, onEmpty }: {
  locked: boolean; version: string; locate: string | null;
  location: DataLocationStatus | undefined;
  onRestore(target: LifecycleTarget): Promise<boolean>;
  onEmpty(): Promise<EmptyRecycleResult>;
}) {
  const [stats, setStats] = useState<DataStats | null>(null);
  const [statsError, setStatsError] = useState(false);
  const [pathBusy, setPathBusy] = useState(false);
  const [pathResult, setPathResult] = useState<DataLocationResult | null>(null);
  const [emptyBusy, setEmptyBusy] = useState(false);
  const [emptyResult, setEmptyResult] = useState<EmptyRecycleResult | null>(null);
  const [retry, setRetry] = useState(0);
  const [open, setOpen] = useState(!!locate);
  const [selected, setSelected] = useState(locate);
  const [cursors, setCursors] = useState<(number | null)[]>([null]);
  const before = cursors.at(-1) ?? null;
  const [page, setPage] = useState<RecyclePage | null>(null);
  const [pageError, setPageError] = useState(false);
  const [detail, setDetail] = useState<RecycledTask | null>(null);
  const [detailState, setDetailState] = useState<'loading' | 'ready' | 'missing' | 'error'>('loading');
  const [withImage, setWithImage] = useState(false);
  const [imageError, setImageError] = useState(false);
  const jumpFocus = useRef(!!locate);
  const emptyPending = useRef(false);
  const restoreEmptyFocus = useRef(false);
  const refreshCollapsedPage = useRef(false);
  const dataHeading = useRef<HTMLHeadingElement>(null);
  const emptyButton = useRef<HTMLButtonElement>(null);
  const browseButton = useRef<HTMLButtonElement>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const browseHeading = useRef<HTMLHeadingElement>(null);
  const available = location?.phase === 'available';
  const pathsLocked = locked || pathBusy || emptyBusy || location?.phase === 'working';
  const canEmpty = available && (stats?.recycledTasks ?? 0) > 0;
  const confirmedEmpty = emptyResult?.kind === 'emptied' || emptyResult?.kind === 'empty';

  useEffect(() => {
    let active = true;
    setStatsError(false);
    void window.pinTask.readDataStats().then(next => { if (active) setStats(next); })
      .catch(() => { if (active) { setStats(null); setStatsError(true); } });
    return () => { active = false; };
  }, [version, retry, location?.phase]);

  useEffect(() => {
    if (!available || (!open && !refreshCollapsedPage.current)) return;
    let active = true;
    setPage(null); setPageError(false);
    void window.pinTask.readRecyclePage(before).then(next => { if (active) setPage(next); })
      .catch(() => { if (active) setPageError(true); })
      .finally(() => { if (active) refreshCollapsedPage.current = false; });
    return () => { active = false; };
  }, [available, open, before, version, retry]);

  useEffect(() => {
    if (!open || !selected) return;
    let active = true;
    setDetailState('loading'); setImageError(false);
    void window.pinTask.readRecycledTask(selected, withImage).then(next => {
      if (!active) return;
      setDetail(next);
      setDetailState(next ? 'ready' : 'missing');
    }).catch(() => { if (active) { setDetail(null); setDetailState('error'); } });
    return () => { active = false; };
  }, [open, selected, withImage, version, retry]);

  useEffect(() => {
    if (!jumpFocus.current || !open || !selected || detailState === 'loading') return;
    jumpFocus.current = false;
    (detailHeading.current ?? browseHeading.current)?.focus();
  }, [open, selected, detailState]);

  useEffect(() => {
    if (!restoreEmptyFocus.current || !emptyResult || pathsLocked) return;
    restoreEmptyFocus.current = false;
    if (document.activeElement !== document.body && document.activeElement !== emptyButton.current) return;
    const trigger = !confirmedEmpty && emptyButton.current;
    (trigger || browseHeading.current || (available ? browseButton.current : dataHeading.current))?.focus();
  }, [available, canEmpty, confirmedEmpty, emptyResult, open, pathsLocked]);

  // The parent keys this panel on backup replacement, so cursors and focused records never cross datasets.
  function choose(id: string) {
    jumpFocus.current = true;
    setSelected(id); setDetail(null); setWithImage(false); setDetailState('loading');
    if (id === selected) setRetry(value => value + 1);
  }

  async function pathAction(action: () => Promise<DataLocationResult | void>) {
    if (pathsLocked || emptyPending.current) return;
    setPathBusy(true);
    setPathResult(null);
    try { setPathResult(await action() ?? null); }
    catch (error) {
      setPathResult({ kind: 'failed', message: error instanceof Error ? error.message : '数据目录操作未完成，请重试。' });
    } finally { setPathBusy(false); }
  }

  async function emptyRecycle() {
    if (!canEmpty || pathsLocked || emptyPending.current) return;
    emptyPending.current = true;
    setEmptyBusy(true);
    setEmptyResult(null);
    let result: EmptyRecycleResult;
    try { result = await onEmpty(); }
    catch {
      result = { kind: 'failed', count: 0, message: '无法确认清空结果，请刷新后核对回收站。' };
    }
    if (result.kind === 'emptied' || result.kind === 'empty') {
      jumpFocus.current = false;
      refreshCollapsedPage.current = true;
      setSelected(null); setDetail(null); setDetailState('loading');
      setWithImage(false); setImageError(false);
      setPage(null); setPageError(false); setCursors([null]);
      setStats(null); setStatsError(false);
      setRetry(value => value + 1);
    }
    restoreEmptyFocus.current = true;
    setEmptyResult(result);
    emptyPending.current = false;
    setEmptyBusy(false);
  }
  const pathMessage = pathResult?.message || location?.message;

  return <section aria-labelledby="data-heading">
    <h2 id="data-heading" ref={dataHeading} tabIndex={-1}>数据与回收</h2>
    <p className="muted">数据仅保存在本机。移入回收站不会完成任务，也不会释放磁盘空间。</p>
    <dl className="data-stats">
      <dt>当前数据库目录</dt><dd className="data-directory">{location?.effective ?? '未打开'}</dd>
      {location?.selected && location.selected !== location.effective && <>
        <dt>所选目录</dt><dd className="data-directory">{location.selected}</dd>
      </>}
      {location?.previous && <><dt>以前的目录</dt><dd className="data-directory">{location.previous}</dd></>}
    </dl>
    {pathMessage && <p className={pathResult?.kind === 'failed' || location?.phase === 'unavailable' ? 'error' : 'muted'}
      role={pathResult?.kind === 'failed' || location?.phase === 'unavailable' ? 'alert' : 'status'}>{pathMessage}</p>}
    <div className="actions">
      {available && <>
        <button disabled={pathsLocked} onClick={() => void pathAction(window.pinTask.openDataDirectory)}>打开目录</button>
        <button disabled={pathsLocked} onClick={() => void pathAction(window.pinTask.moveDataDirectory)}>选择新目录…</button>
      </>}
      {location?.phase === 'unavailable' && <>
        <button disabled={pathsLocked} onClick={() => void pathAction(window.pinTask.retryDataDirectory)}>重试打开所选数据库</button>
        {location.previous && <button disabled={pathsLocked}
          onClick={() => void pathAction(window.pinTask.usePreviousDataDirectory)}>使用以前的数据库…</button>}
      </>}
      {location?.phase === 'restart-required' && <button disabled={pathsLocked} className="primary"
        onClick={() => void pathAction(window.pinTask.restartDataDirectory)}>重启 PinTask</button>}
    </div>
    {stats && <dl className="data-stats">
      <dt>任务</dt><dd>未回收 {stats.activeTasks} 项（含已完成） · 回收站 {stats.recycledTasks} 项</dd>
      <dt>SQLite 文件</dt><dd>{bytes(stats.databaseBytes)} · 辅助文件 {bytes(stats.sidecarBytes)}</dd>
      <dt>原图附件</dt><dd>{stats.attachments} 张／{bytes(stats.attachmentBytes)}，
        其中回收站 {stats.recycledAttachments} 张／{bytes(stats.recycledAttachmentBytes)}。已包含在 SQLite 中，请勿重复相加。</dd>
      <dt>最近成功导出</dt><dd>{stats.lastBackupAt ? localTime(stats.lastBackupAt) : '本次运行尚未导出'}（仅本次运行）</dd>
    </dl>}
    {available && !stats && <p role={statsError ? 'alert' : 'status'} className={statsError ? 'error' : 'muted'}>
      {statsError ? '无法读取数据统计。' : '正在读取数据统计…'}</p>}
    <p className="muted">没有 PinTask 管理的预览缓存，不提供缓存清除；回收站不会自动清空。</p>
    <div className="actions">
      <button disabled={pathsLocked || !available} onClick={() => setRetry(value => value + 1)}>刷新统计与回收站</button>
      <button ref={browseButton} disabled={pathsLocked || !available} aria-expanded={open && available} aria-controls="recycle-browser"
        onClick={() => setOpen(value => !value)}>{open ? '收起回收站' : '浏览回收站'}</button>
      {canEmpty && <button ref={emptyButton} type="button" className="error" disabled={pathsLocked} aria-describedby="recycle-empty-help"
        onClick={() => void emptyRecycle()}>清空回收站…</button>}
    </div>
    {canEmpty && <p id="recycle-empty-help" className="muted">
      清空会永久删除当前库中已回收的任务、截图和历史记录。删除前会创建并校验本地整库备份；
      应用内不能撤销，只能在「本地备份」中手动恢复该整库备份。
    </p>}
    {emptyBusy && <p className="muted" role="status">正在处理清空回收站请求…</p>}
    {emptyResult && <p className={emptyResult.kind === 'failed' ? 'error' : 'muted'}
      role={emptyResult.kind === 'failed' ? 'alert' : 'status'}>
      {emptyResult.message || {
        emptied: `已清空 ${emptyResult.count} 项回收任务。`, cancelled: '已取消清空回收站。',
        empty: '回收站已经为空。', failed: '未清空回收站。',
      }[emptyResult.kind]}
      {emptyResult.backupPath && <><br /><span className="data-directory">本地保护备份：{emptyResult.backupPath}</span></>}
    </p>}
    {open && available && <div id="recycle-browser" className="recycle-browser">
      <h3 ref={browseHeading} tabIndex={-1}>回收站</h3>
      <p className="muted">恢复原状态、附件和历史；保留时间，提醒需在任务详情中重新启用。</p>
      {pageError && <p className="error" role="alert">无法读取回收站，请刷新重试。</p>}
      {!page && !pageError && <p role="status">正在读取回收站…</p>}
      {page?.items.length === 0 && <p className="empty-state">{before === null ? '回收站为空。' : '此页已没有回收任务。'}</p>}
      {!!page?.items.length && <ul className="capture-list" aria-label="回收任务">
        {page.items.map(item => <li key={item.id}>
          <button className="capture-row" aria-pressed={selected === item.id} disabled={pathsLocked} onClick={() => choose(item.id)}>
            <strong>{label(item)}</strong>
            <span className="row-summary">{statusLabel(item.status)} · {project(item)} · 回收 {localTime(item.deletedAt)}</span>
          </button>
        </li>)}
      </ul>}
      <div className="actions">
        {cursors.length > 1 && <button disabled={pathsLocked} onClick={() => setCursors(current => current.slice(0, -1))}>上一页</button>}
        {page?.nextCursor != null && <button disabled={pathsLocked} onClick={() => setCursors([...cursors, page.nextCursor])}>下一页</button>}
      </div>
      {selected && detailState === 'loading' && <p role="status">正在读取回收任务…</p>}
      {selected && detailState === 'missing' && <p role="status">该任务已不在回收站。</p>}
      {selected && detailState === 'error' && <p role="alert" className="error">无法读取回收任务，请刷新重试。</p>}
      {detail?.item.id === selected && detailState === 'ready' && <article className="recycled-detail" aria-labelledby="recycled-title">
        <h3 id="recycled-title" ref={detailHeading} tabIndex={-1}>{label(detail.item)}</h3>
        <p>{statusLabel(detail.item.status)} · {project(detail.item)}</p>
        <p className="muted">回收于 {localTime(detail.item.deletedAt)}</p>
        {detail.notes && <p className="recycle-notes">{detail.notes}</p>}
        {detail.dueAt && <p>截止：{localTime(detail.dueAt)}</p>}
        {detail.followUpAt && <p>跟进：{localTime(detail.followUpAt)}</p>}
        <button disabled={pathsLocked} onClick={() => void onRestore(detail.item.target).then(ok => {
          if (!ok) { setRetry(value => value + 1); return; }
          setSelected(null); setDetail(null); setWithImage(false); browseHeading.current?.focus();
        })}>恢复此任务</button>
        {detail.item.width !== null && <button disabled={pathsLocked} aria-expanded={withImage} onClick={() => setWithImage(value => !value)}>
          {withImage ? '隐藏截图' : '查看原图'}
        </button>}
        {withImage && detail.image && !imageError && <div className="image-stage">
          <img alt="回收任务的原图" src={detail.image.dataUrl} onError={() => setImageError(true)} />
        </div>}
        {withImage && (!detail.image || imageError) && <p role="alert" className="error">无法显示原图。</p>}
        {!!detail.events.length && <details>
          <summary>任务历史（{detail.events.length} 条）</summary>
          <ul>{detail.events.map(event => <li key={event.id}>
            {event.kind === 'completed' ? '完成' : '重开'} · <time dateTime={event.occurredAt}>{localTime(event.occurredAt)}</time>
          </li>)}</ul>
        </details>}
      </article>}
    </div>}
  </section>;
}
