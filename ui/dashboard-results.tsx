import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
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

export function DashboardResults({ criteria, projects, opener, onClose, onOpenTask }: {
  criteria: DashboardCriteria; projects: readonly Project[]; opener: HTMLElement; onClose: () => void;
  onOpenTask?: (record: CompletionRecord) => void;
}) {
  const [location, setLocation] = useState<{ index: number; cursors: (string | null)[] }>({ index: 0, cursors: [null] });
  const [detail, setDetail] = useState<CompletionRecord | null>(null);
  const before = location.cursors[location.index];
  const load = useCallback(() => window.pinTask.readProjectHistory(criteria.query, criteria.projectId, before, criteria.category),
    [criteria, before]);
  const { result, retry } = useDashboardRead(load);
  const page = result.state === 'ready' ? result.value : null;
  const headingId = useId();
  const descriptionId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const returnTo = useRef<{ index: number; scroll: number } | null>(null);

  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => { if (node?.open) node.close(); };
  }, []);

  useLayoutEffect(() => {
    if (detail || !returnTo.current) {
      if (body.current) body.current.scrollTop = 0;
      heading.current?.focus({ preventScroll: true });
    } else {
      const { index, scroll } = returnTo.current;
      returnTo.current = null;
      if (body.current) body.current.scrollTop = scroll;
      (body.current?.querySelector<HTMLButtonElement>(`[data-result-index="${index}"]`)
        ?? heading.current)?.focus({ preventScroll: true });
    }
  }, [detail]);
  useLayoutEffect(() => { if (body.current) body.current.scrollTop = 0; }, [location.index]);

  function close() {
    dialog.current?.close();
    if (opener.isConnected) opener.focus({ preventScroll: true });
    onClose();
  }
  function next() {
    const cursor = page?.nextCursor;
    if (cursor === null || cursor === undefined) return;
    setLocation(({ index, cursors }) => ({ index: index + 1, cursors: [...cursors.slice(0, index + 1), cursor] }));
  }
  function previous() {
    setLocation(current => current.index === 0 ? current : { ...current, index: current.index - 1 });
  }

  return <dialog className="ptdash-dialog" ref={dialog} aria-labelledby={headingId} aria-describedby={descriptionId}
    onCancel={event => {
      event.preventDefault();
      if (detail) setDetail(null);
      else close();
    }}>
    <header className="ptdash-dialog-head">
      <div>
        <h2 id={headingId} ref={heading} tabIndex={-1}>{detail ? '任务详情' : criteria.title}</h2>
        <p id={descriptionId} className="ptdash-subtle">{detail ? '历史任务 · 只读' : criteria.description}</p>
      </div>
      <button type="button" onClick={close}>关闭</button>
    </header>
    <div className="ptdash-dialog-body" ref={body}>
      {detail ? <ReadOnlyTask key={detail.id} record={detail} projects={projects} onOpenTask={onOpenTask} /> : <>
        {result.state === 'loading' && <p role="status" className="ptdash-subtle">正在读取历史记录…</p>}
        {result.state === 'error' && <ReadFailure retry={retry}>无法读取历史记录。</ReadFailure>}
        {page && (page.items.length ? <ul className="ptdash-result-list">
          {page.items.map((item, index) => <li key={item.id}>
            <button type="button" data-result-index={index} onClick={() => {
              returnTo.current = { index, scroll: body.current?.scrollTop ?? 0 };
              setDetail(item);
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
    <footer className="ptdash-dialog-foot">
      {detail ? <button type="button" onClick={() => setDetail(null)}>返回结果</button> : <>
        <p role="status" className="ptdash-subtle">第 {location.index + 1} 页{page && ` · 共 ${page.total} 条`}</p>
        <div className="ptdash-actions" aria-label="结果翻页" role="group">
          <button type="button" aria-disabled={location.index === 0} onClick={previous}>上一页</button>
          <button type="button" aria-disabled={page?.nextCursor == null} onClick={next}>下一页</button>
        </div>
      </>}
    </footer>
  </dialog>;
}
