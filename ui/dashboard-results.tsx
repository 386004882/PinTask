import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type {
  CompletionRecord, EditorSnapshot, HistoryCategory, HistoryQuery, Project, TaskAttachment, TaskDetail,
} from '../src/protocol';

type Read<T> = { state: 'loading' } | { state: 'error' } | { state: 'ready'; value: T };

export function useDashboardRead<T>(load: () => Promise<T>) {
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState<{ load: typeof load; attempt: number; read: Read<T> }>();
  useEffect(() => {
    let active = true;
    async function read() {
      try {
        const value = await load();
        if (active) setSettled({ load, attempt, read: { state: 'ready', value } });
      } catch {
        if (active) setSettled({ load, attempt, read: { state: 'error' } });
      }
    }
    void read();
    return () => { active = false; };
  }, [load, attempt]);
  // Even before effect cleanup, a response for a different request cannot render.
  const result: Read<T> = settled?.load === load && settled.attempt === attempt
    ? settled.read : { state: 'loading' };
  return { result, retry: () => setAttempt(value => value + 1) };
}

export interface DashboardCriteria {
  title: string;
  description: string;
  query: Extract<HistoryQuery, { text: string }>;
  projectId: string | null;
  category: HistoryCategory;
}

const taskStatus: Record<TaskDetail['status'], string> = { todo: '待办', waiting: '等待', done: '已完成' };
const timestamp = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const displayTitle = (title: string | null) => title || '（无标题）';

function TaskTime({ value }: { value: string }) {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? <>—</> : <time dateTime={value}>{timestamp.format(parsed)}</time>;
}

function ReadFailure({ children, retry }: { children: string; retry: () => void }) {
  return <div className="ptdash-message">
    <p className="ptdash-error" role="alert">{children}</p>
    <button type="button" onClick={retry}>重试</button>
  </div>;
}

function AttachmentPreview({ taskId, item, index }: { taskId: string; item: TaskAttachment; index: number }) {
  const load = useCallback(() => window.pinTask.readTaskAttachment(taskId, item.id), [taskId, item.id]);
  const { result, retry } = useDashboardRead(load);
  const [broken, setBroken] = useState(false);
  const retryImage = () => { setBroken(false); retry(); };
  return <figure className="ptdash-attachment">
    {result.state === 'loading' ? <p role="status">正在读取图片…</p>
      : result.state === 'error' || broken
        ? <ReadFailure retry={retryImage}>无法显示已保存的图片。</ReadFailure>
        : <img alt={`已保存的截图 ${index + 1}`} src={result.value.dataUrl} onError={() => setBroken(true)} />}
    <figcaption className="ptdash-subtle">{item.width} × {item.height} px</figcaption>
  </figure>;
}

function ReadOnlyTask({ record, projects, onOpenTask }: {
  record: CompletionRecord; projects: readonly Project[]; onOpenTask?: (record: CompletionRecord) => void;
}) {
  const load = useCallback(() => window.pinTask.readTaskEditor(record.id), [record.id]);
  const { result, retry } = useDashboardRead(load);
  if (result.state === 'loading') return <p role="status" className="ptdash-subtle">正在读取任务详情…</p>;
  if (result.state === 'error') return <ReadFailure retry={retry}>无法读取任务详情。</ReadFailure>;
  if (!result.value.snapshot) return <p role="status" className="ptdash-subtle">该任务已不可用。</p>;
  return <TaskSnapshot record={record} snapshot={result.value.snapshot} projects={projects} onOpenTask={onOpenTask} />;
}

function TaskSnapshot({ record, snapshot, projects, onOpenTask }: {
  record: CompletionRecord; snapshot: EditorSnapshot; projects: readonly Project[];
  onOpenTask?: (record: CompletionRecord) => void;
}) {
  const { task, plan, attachments, completedAt } = snapshot;
  const [index, setIndex] = useState(0);
  const item = attachments[index];
  const projectName = plan.projectId === null ? '未归类'
    : projects.find(project => project.id === plan.projectId)?.name ?? '项目不可用';
  return <div className="ptdash-task-detail">
    <h3>{displayTitle(task.title)}</h3>
    {onOpenTask && <div className="ptdash-actions">
      <button type="button" onClick={() => onOpenTask(record)}>在工作台编辑</button>
    </div>}
    <dl className="ptdash-task-fields">
      <div><dt>状态</dt><dd>{taskStatus[task.status]}</dd></div>
      <div><dt>项目</dt><dd>{projectName}</dd></div>
      <div><dt>创建时间</dt><dd><TaskTime value={task.createdAt} /></dd></div>
      <div><dt>完成时间</dt><dd>{completedAt ? <TaskTime value={completedAt} /> : '未完成'}</dd></div>
      {record.archivedWithParent && <div><dt>随父任务归档</dt><dd><TaskTime value={record.completedAt} /></dd></div>}
    </dl>
    <div><h4>备注</h4><p className="ptdash-notes">{task.notes || '无备注'}</p></div>
    <div>
      <h4>截图附件（{attachments.length}）</h4>
      {!item ? <p className="ptdash-subtle">无截图附件</p> : <>
        {attachments.length > 1 && <div className="ptdash-actions" role="group" aria-label="选择截图">
          {attachments.map((entry, pos) => <button key={entry.id} type="button" aria-pressed={index === pos}
            onClick={() => setIndex(pos)}>截图 {pos + 1}</button>)}
        </div>}
        <AttachmentPreview key={item.id} taskId={task.id} item={item} index={index} />
      </>}
    </div>
  </div>;
}

export type DashboardResultSelection = { record: CompletionRecord; opener: HTMLButtonElement };
type DialogOrigin = { opener: HTMLButtonElement; onClose: () => void };

function DashboardDialog({ opener, onClose, onReturn, headingId, descriptionId, children }: DialogOrigin & {
  onReturn?: () => void; headingId: string; descriptionId: string; children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current;
    if (node && !node.open) node.showModal();
  }, []);

  return <dialog className="ptdash-dialog" ref={dialog} aria-labelledby={headingId} aria-describedby={descriptionId}
    onCancel={event => {
      if (onReturn) {
        event.preventDefault();
        onReturn();
      }
    }}
    onClose={event => {
      if (event.currentTarget.open) return;
      onClose();
      if (opener.isConnected) opener.focus({ preventScroll: true });
    }}>
    {children}
  </dialog>;
}

function CloseDialogButton() {
  return <button type="button" onClick={event => event.currentTarget.closest('dialog')?.close()}>关闭</button>;
}

export function DashboardSearchDetail({ record, projects, onOpenTask, ...origin }: DialogOrigin & {
  record: CompletionRecord; projects: readonly Project[]; onOpenTask?: (record: CompletionRecord) => void;
}) {
  const headingId = useId();
  const descriptionId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  return <DashboardDialog {...origin} headingId={headingId} descriptionId={descriptionId}>
    <header className="ptdash-dialog-head">
      <div>
        <h2 id={headingId} ref={heading} tabIndex={-1}>任务详情</h2>
        <p id={descriptionId} className="ptdash-subtle">历史任务 · 只读</p>
      </div>
      <CloseDialogButton />
    </header>
    <div className="ptdash-dialog-body">
      <ReadOnlyTask record={record} projects={projects} onOpenTask={onOpenTask} />
    </div>
  </DashboardDialog>;
}

export function DashboardResults({ criteria, projects, dateDialog, onSelect, onOpenTask }: {
  criteria: DashboardCriteria; projects: readonly Project[];
} & (
  { dateDialog: DialogOrigin; onOpenTask?: (record: CompletionRecord) => void; onSelect?: never }
  | { onSelect: (selection: DashboardResultSelection) => void; dateDialog?: never; onOpenTask?: never }
)) {
  const [location, setLocation] = useState<{ index: number; cursors: (string | null)[] }>({ index: 0, cursors: [null] });
  const [detail, setDetail] = useState<CompletionRecord | null>(null);
  const before = location.cursors[location.index];
  const load = useCallback(() => window.pinTask.readProjectHistory(criteria.query, criteria.projectId, before, criteria.category),
    [criteria, before]);
  const { result, retry } = useDashboardRead(load);
  const page = result.state === 'ready' ? result.value : null;
  const headingId = useId();
  const descriptionId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const returnTo = useRef<{ index: number; scroll: number } | null>(null);
  const isModal = !!dateDialog;

  useLayoutEffect(() => {
    if (detail || !returnTo.current) {
      if (isModal && body.current) body.current.scrollTop = 0;
      heading.current?.focus({ preventScroll: isModal });
    } else {
      const { index, scroll } = returnTo.current;
      returnTo.current = null;
      if (isModal && body.current) body.current.scrollTop = scroll;
      (body.current?.querySelector<HTMLButtonElement>(`[data-result-index="${index}"]`)
        ?? heading.current)?.focus({ preventScroll: isModal });
    }
  }, [detail, isModal]);
  useLayoutEffect(() => { if (isModal && body.current) body.current.scrollTop = 0; }, [location.index, isModal]);

  function pageFocus() {
    if (!isModal) heading.current?.focus();
  }
  function next() {
    const cursor = page?.nextCursor;
    if (cursor === null || cursor === undefined) return;
    pageFocus();
    setLocation(current => current.index !== location.index ? current : {
      index: current.index + 1, cursors: [...current.cursors.slice(0, current.index + 1), cursor],
    });
  }
  function previous() {
    if (location.index === 0) return;
    pageFocus();
    setLocation(current => current.index === 0 ? current : { ...current, index: current.index - 1 });
  }

  const returnButton = <button type="button" onClick={() => setDetail(null)}>返回结果</button>;
  const results = <>
    <header className={isModal ? 'ptdash-dialog-head' : 'ptdash-inline-head'}>
      <div>
        <h2 id={headingId} ref={heading} tabIndex={-1}>{detail ? '任务详情' : criteria.title}</h2>
        <p id={descriptionId} className="ptdash-subtle">{detail ? '历史任务 · 只读' : criteria.description}</p>
      </div>
      {isModal && <CloseDialogButton />}
    </header>
    <div className={isModal ? 'ptdash-dialog-body' : undefined} ref={body}>
      {detail ? <ReadOnlyTask key={detail.id} record={detail} projects={projects} onOpenTask={onOpenTask} /> : <>
        {result.state === 'loading' && <p role="status" className="ptdash-subtle">正在读取历史记录…</p>}
        {result.state === 'error' && <ReadFailure retry={() => {
          heading.current?.focus({ preventScroll: isModal });
          retry();
        }}>无法读取历史记录。</ReadFailure>}
        {page && (page.items.length ? <ul className="ptdash-result-list">
          {page.items.map((item, index) => <li key={item.id}>
            <button type="button" data-result-index={index} aria-haspopup={isModal ? undefined : 'dialog'}
              onClick={event => {
                if (isModal) {
                  returnTo.current = { index, scroll: body.current?.scrollTop ?? 0 };
                  setDetail(item);
                } else onSelect?.({ record: item, opener: event.currentTarget });
              }}>
              <strong>{displayTitle(item.title)}</strong>
              <span className="ptdash-result-meta">
                <span>{taskStatus[item.status]}</span>
                <span>{item.archivedWithParent ? '随父任务归档：' : '完成：'}<TaskTime value={item.completedAt} /></span>
              </span>
            </button>
          </li>)}
        </ul> : <p role="status" className="ptdash-subtle">
          {location.index === 0 ? '没有符合条件的记录。' : '此页已没有记录，可返回上一页。'}
        </p>)}
      </>}
    </div>
    <footer className={isModal ? 'ptdash-dialog-foot' : 'ptdash-inline-foot'}>
      {detail ? returnButton : <>
        <p role="status" className="ptdash-subtle">第 {location.index + 1} 页{page && ` · 共 ${page.total} 条`}</p>
        <div className="ptdash-actions" aria-label="结果翻页" role="group">
          <button type="button" aria-disabled={location.index === 0} onClick={previous}>上一页</button>
          <button type="button" aria-disabled={page?.nextCursor == null} onClick={next}>下一页</button>
        </div>
      </>}
    </footer>
  </>;

  return dateDialog ? <DashboardDialog {...dateDialog} headingId={headingId} descriptionId={descriptionId}
    onReturn={detail ? () => setDetail(null) : undefined}>
    {results}
  </DashboardDialog> : <section className="ptdash-inline-results" aria-labelledby={headingId} aria-describedby={descriptionId}>
    {results}
  </section>;
}
