import { useLayoutEffect, useRef, useState, type ClipboardEvent, type MutableRefObject, type ReactNode } from 'react';
import type { EditorAction, EditorCommand, EditorRead, EditorSnapshot, Project, TaskPlan } from '../src/protocol';
import { localDate, localTime, statusLabel } from './planning';
import { attachmentLimit, attachmentsChanged, formFor, prepareDraft, reconcileDraft,
  type EditorBase, type FieldErrors, type Form, type Submission } from './editor-draft';
import { SaveQueue, type SaveState } from './save-queue';
import { TaskAttachments, type AttachmentPin } from './task-attachments';
import type { RelatedTask } from './task-relations';

export interface EditorControls {
  flush(): Promise<boolean>;
  save(): Promise<boolean>;
  canDiscard(): boolean;
  draftVersion(): number;
  applyAfterFlush(read: EditorRead): boolean;
  refreshClean(read: EditorRead): boolean;
}

interface EditorProps {
  initial: EditorRead;
  plan: TaskPlan;
  projects: Project[];
  today: string;
  locked: boolean;
  active: boolean;
  pin?: AttachmentPin;
  parent?: RelatedTask;
  intro?: ReactNode;
  children?: ReactNode;
  isLocked(): boolean;
  controls: MutableRefObject<EditorControls | null>;
  onSaved(snapshot: EditorSnapshot, message: string, operation: EditorCommand['operation']): void;
  onDirty(dirty: boolean): void;
  onBusy(busy: boolean): void;
  onCancel(): void;
  onDiscard(): void;
}

const saveLabels: Record<SaveState, string> = {
  clean: '', pending: '等待自动保存…', saving: '正在保存…', saved: '已保存',
  invalid: '草稿有未完成或无效字段；本次修改未提交。', failed: '未确认保存；请按 Ctrl+S 重试，输入已保留。',
  conflict: '保存冲突；输入已保留。',
};
const groupLabels = { content: '标题／备注／来源', classification: '归类', priority: '优先级',
  due: '截止时间', follow_up: '跟进时间', focus: '重点', attachments: '截图附件' };
const actionMessages: Record<EditorAction, string> = {
  complete: '任务已完成，可在“历史”回查；原图、备注和来源仍保留。',
  reopen: '已重新打开为待办，旧完成记录仍保留。',
  wait: '已标为等待；跟进时间与截止时间独立。',
  todo: '已改为待办。',
};

export function TaskEditor(props: EditorProps) {
  const { initial, plan, projects, today, locked, controls, onCancel, onDiscard } = props;
  const latest = useRef(props);
  latest.current = props;
  const [id] = useState(() => initial.snapshot?.task.id ?? crypto.randomUUID());
  const [draft, setDraft] = useState(() => formFor(initial.snapshot, plan));
  const planning = draft;
  const [task, setTask] = useState(initial.snapshot?.task ?? null);
  const [completedAt, setCompletedAt] = useState(initial.snapshot?.completedAt ?? null);
  const taskRef = useRef(task);
  const form = useRef(draft);
  const base = useRef<EditorBase>({ form: draft, plan, revisions: initial.snapshot?.revisions ?? null });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [error, setError] = useState('');
  const [saveState, setSaveState] = useState<SaveState>('clean');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const importingRef = useRef(false);
  const [importError, setImportError] = useState('');
  const busyRef = useRef(false);
  const composing = useRef(false);
  const mounted = useRef(false);
  const dueInput = useRef<HTMLInputElement>(null);
  const followUpInput = useRef<HTMLInputElement>(null);
  const taskOptions = useRef<HTMLDetailsElement>(null);
  const disabled = busy || locked;
  const attachmentDirty = attachmentsChanged(draft.attachments, base.current.form.attachments);
  useLayoutEffect(() => {
    if (taskOptions.current && (errors.sourceUrl || errors.projectId || errors.due || errors.followUp)) {
      taskOptions.current.open = true;
    }
  }, [errors.sourceUrl, errors.projectId, errors.due, errors.followUp]);

  function command(version: number, operation: EditorCommand['operation'], patch: EditorCommand['patch']): Submission {
    const expected: EditorCommand['expected'] = {};
    if (operation !== 'create') {
      const revisions = base.current.revisions!;
      expected.lifecycle_revision = revisions.lifecycle_revision;
      for (const group of Object.keys(patch) as (keyof typeof patch)[]) {
        const key = `${group}_revision` as const;
        expected[key] = revisions[key];
      }
    }
    const parent = operation === 'create' ? latest.current.parent?.target : undefined;
    return { command: { epoch: initial.epoch, taskId: id, mutationId: crypto.randomUUID(), version, operation, patch, expected,
      ...(parent ? { parent } : {}) },
      form: form.current };
  }

  const [queue] = useState(() => new SaveQueue<Submission>({
    requiresExplicitSave: () => !taskRef.current || attachmentsChanged(form.current.attachments, base.current.form.attachments),
    requestRequiresExplicitSave: sent => sent.command.operation === 'create' || sent.command.patch.attachments !== undefined,
    prepare(version) {
      const current = form.current;
      const checked = { ...current, badDue: current.badDue || !!dueInput.current?.validity.badInput,
        badFollowUp: current.badFollowUp || !!followUpInput.current?.validity.badInput };
      const prepared = prepareDraft(checked, base.current, taskRef.current, new Set(latest.current.projects.map(project => project.id)));
      setErrors(prepared.kind === 'invalid' ? prepared.errors : {});
      if (prepared.kind !== 'ready') return prepared;
      return { kind: 'ready', request: () => command(version, taskRef.current ? 'patch' : 'create', prepared.patch) };
    },
    async send(sent, signal) {
      const result = await window.pinTask.writeTaskEditor(sent.command);
      if (!mounted.current || signal.aborted) return 'conflict';
      if (result.kind === 'committed') {
        if (result.version !== sent.command.version || result.head.task.id !== id) throw new Error('Unexpected editor receipt');
        const next = reconcileDraft(base.current, form.current, sent, result.head, result.revisions, composing.current);
        base.current = next.base;
        form.current = next.form;
        setDraft(next.form);
        taskRef.current = result.head.task;
        setTask(result.head.task);
        setCompletedAt(result.head.completedAt);
        setError('');
        const operation = sent.command.operation;
        latest.current.onSaved(result.head, operation === 'patch' ? (sent.command.patch.attachments ? '截图附件已保存。' : '') :
           operation === 'create' ? (sent.command.parent ? '子任务已创建。' : '任务已创建。') : actionMessages[operation], operation);
        return 'committed';
      }
      if (result.kind === 'invalid-fields') {
        setError(result.field === 'parentId' ? '父任务已变化或不可用，未创建子任务；草稿仍保留。' :
          result.field === 'projectId' ? '目标项目已不可用；请重新选择。' :
          result.field === 'attachments' ? '截图附件无效或超过限制；请核对附件后重试。' : '请填写行动标题、备注或添加至少一张图片。');
        return 'invalid';
      }
      setError(result.kind === 'stale-groups' ? `以下字段已被其他操作修改：${result.groups.map(group => groupLabels[group]).join('、')}。请核对已保存版本，当前草稿不会覆盖它。` :
        result.kind === 'stale-lifecycle' ? '任务状态已变化或任务已不可用；请核对已保存版本。' :
        result.kind === 'stale-dataset' ? '数据集已更换；此草稿不会写入新数据集。' :
        result.kind === 'stale-creation' ? '此新建标识已存在；未重复创建任务。' : '命令无效，未确认保存。');
      return 'conflict';
    },
    report(state, pending) {
      setSaveState(state);
      setDirty(pending);
      latest.current.onDirty(pending);
    },
  }));
  useLayoutEffect(() => {
    mounted.current = true;
    const replaceClean = (read: EditorRead) => {
      const head = read.snapshot;
      if (!head || read.epoch !== initial.epoch || head.task.id !== id ||
          composing.current || busyRef.current || importingRef.current || !queue.canDiscard() || !base.current.revisions ||
          head.revisions.revision < base.current.revisions.revision ||
          prepareDraft(form.current, base.current, taskRef.current, new Set()).kind !== 'clean' ||
          dueInput.current?.validity.badInput || followUpInput.current?.validity.badInput) return false;
      const next = formFor(head, head.plan);
      base.current = { form: next, plan: head.plan, revisions: head.revisions };
      form.current = next;
      taskRef.current = head.task;
      setDraft(next);
      setTask(head.task);
      setCompletedAt(head.completedAt);
      setErrors({});
      setError('');
      return true;
    };
    const registration: EditorControls = {
      flush: () => importingRef.current ? Promise.resolve(false) : queue.flush(),
      save: () => importingRef.current || latest.current.isLocked() ? Promise.resolve(false) : queue.flush(true),
      canDiscard: () => queue.canDiscard() && !busyRef.current && !importingRef.current,
      draftVersion: () => queue.draftVersion(),
      applyAfterFlush: read => latest.current.isLocked() && replaceClean(read),
      refreshClean: read => !latest.current.isLocked() && replaceClean(read),
    };
    controls.current = registration;
    return () => {
      mounted.current = false;
      if (controls.current === registration) controls.current = null;
      queue.dispose();
    };
  }, [controls, id, initial.epoch, queue]);

  function changePlan<K extends keyof Form>(field: K, value: Form[K], badInput = false) {
    if (!composing.current && (busyRef.current || latest.current.isLocked())) return;
    if (form.current[field] === value && (field !== 'due' || form.current.badDue === badInput) &&
      (field !== 'followUp' || form.current.badFollowUp === badInput)) return;
    form.current = { ...form.current, [field]: value, ...(field === 'due' ? { badDue: badInput } :
      field === 'followUp' ? { badFollowUp: badInput } : {}) };
    setDraft(form.current);
    setError('');
    queue.changed();
  }

  async function importImages(source: 'picker' | 'clipboard') {
    if (busyRef.current || importingRef.current || latest.current.isLocked() || composing.current) return;
    importingRef.current = true;
    latest.current.onBusy(true);
    setImporting(true);
    setImportError('');
    try {
      const images = source === 'picker' ? await window.pinTask.pickTaskImages() : [await window.pinTask.pasteTaskImage()];
      if (!mounted.current || latest.current.isLocked()) return;
      if (!images.length) return;
      const staged = images.flatMap(png => png ? [{ id: crypto.randomUUID(), bytes: png.byteLength, png }] : []);
      if (!staged.length) { setImportError('剪贴板没有图片。'); return; }
      const next = [...form.current.attachments, ...staged];
      const limit = attachmentLimit(next);
      if (limit) { setImportError(limit); return; }
      changePlan('attachments', next);
    } catch (reason) {
      if (mounted.current) setImportError(reason instanceof Error && reason.message ? reason.message :
        '无法读取图片；请选择有效的 PNG 或 JPEG 图片后重试。');
    } finally {
      importingRef.current = false;
      if (mounted.current) {
        latest.current.onBusy(false);
        setImporting(false);
      }
    }
  }

  function pasteInEditor(event: ClipboardEvent<HTMLElement>) {
    const items = Array.from(event.clipboardData.items);
    if (!items.some(item => item.kind === 'file' && item.type.startsWith('image/'))) return;
    // Mixed clipboards still paste text normally into editable fields; the button explicitly takes the image.
    if (event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable]') &&
        items.some(item => item.kind === 'string' && item.type === 'text/plain')) return;
    event.preventDefault();
    void importImages('clipboard');
  }

  async function run(action: 'save' | 'source' | EditorAction) {
    if (busyRef.current || importingRef.current || latest.current.isLocked() || composing.current) return;
    if (action === 'save') { await queue.flush(true); return; }
    busyRef.current = true;
    latest.current.onBusy(true);
    setBusy(true);
    try {
      if (action === 'source') {
        if (await queue.flush()) await window.pinTask.openTaskSource(id);
      } else {
        await queue.action(version => {
          const current = taskRef.current;
          if (!current ||
            (action === 'complete' && current.status === 'done') || (action === 'reopen' && current.status !== 'done') ||
            (action === 'wait' && current.status === 'waiting') || (action === 'todo' && current.status === 'todo')) return null;
          return command(version, action, {});
        }, sent => sent.command.operation === action);
      }
    } catch (reason) {
      console.error('PinTask task command failed', reason);
      if (mounted.current) setError('无法打开来源链接，请确认已保存有效的 HTTP／HTTPS 地址。');
    } finally {
      busyRef.current = false;
      latest.current.onBusy(false);
      if (mounted.current) setBusy(false);
    }
  }

  const canSaveNew = dirty && (!!draft.title.trim() || !!draft.notes.trim() || !!draft.attachments.length || saveState === 'failed');
  return <>
    <div className="detail-scroll"><div className="detail-inner">
    {props.intro}
    <section id="task-detail" aria-labelledby="editor-heading" data-task-id={task?.id} data-new-task={!task ? 'true' : undefined}
    onPaste={pasteInEditor}>
    <div className="editor-meta">
       <h2 id="editor-heading" tabIndex={-1}>{task ? '任务详情' : props.parent ? '新建子任务' : '新建任务'}</h2>
      <p className={['invalid', 'failed', 'conflict'].includes(saveState) ? 'error' : 'muted'} role="status">
        {saveState === 'pending' ? (!task ? '未保存 · 尚未创建任务' : attachmentDirty ? '附件等待手动保存' : saveLabels.pending) : saveLabels[saveState]}</p>
     </div>
     {!task && props.parent && <p className="new-task-parent muted">父任务：<strong>{props.parent.label}</strong> · 保存后建立关系</p>}
    {task?.status === 'done' && completedAt && <p className="completion-time muted">
      完成于 <time dateTime={completedAt}>{localTime(completedAt)}</time>（本地时间）
    </p>}
    <form id="task-form" className="task-form" noValidate onSubmit={event => { event.preventDefault(); void run('save'); }}
      onKeyDown={event => {
         if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229 &&
            event.target instanceof HTMLInputElement && event.target.type === 'text') event.preventDefault();
      }}
      onCompositionStart={() => { composing.current = true; queue.composition(true); }}
      onCompositionEnd={event => {
        const target = event.target as HTMLInputElement | HTMLTextAreaElement;
        if (target.id === 'task-title') changePlan('title', target.value);
        if (target.id === 'task-notes') changePlan('notes', target.value);
        if (target.id === 'task-source-url') changePlan('sourceUrl', target.value);
        composing.current = false;
        queue.composition(false);
      }}>
      <label className="title-field" htmlFor="task-title"><span>行动标题</span>
        <input id="task-title" value={draft.title} maxLength={500} disabled={(disabled || importing) && !composing.current}
          aria-invalid={!!errors.title} aria-describedby={errors.title ? 'task-title-error' : undefined}
          placeholder="下一步要做什么" onChange={event => changePlan('title', event.target.value)} />
        {errors.title && <span id="task-title-error" className="error">{errors.title}</span>}
      </label>
      <label htmlFor="task-notes">备注
        <textarea id="task-notes" value={draft.notes} maxLength={50000} rows={3} disabled={(disabled || importing) && !composing.current}
          aria-invalid={!!errors.notes} aria-describedby={errors.notes ? 'task-notes-error' : undefined}
          placeholder="纯文本上下文，不执行 HTML 或脚本" onChange={event => changePlan('notes', event.target.value)} />
        {errors.notes && <span id="task-notes-error" className="error">{errors.notes}</span>}
      </label>
      <TaskAttachments items={draft.attachments} taskId={id} active={props.active} disabled={disabled || importing}
        importing={importing} dirty={!!task && attachmentDirty} error={importError || errors.attachments} pin={props.pin}
        add={() => void importImages('picker')} paste={() => void importImages('clipboard')}
        change={items => {
          if (importingRef.current || composing.current || latest.current.isLocked()) return;
          setImportError('');
          changePlan('attachments', items);
        }} />
      <div className="actions task-actions">
        {task && <button className="primary" id={task.status === 'done' ? 'reopen-task' : 'complete-task'} type="button"
            disabled={disabled || importing || attachmentDirty} onClick={() => void run(task.status === 'done' ? 'reopen' : 'complete')}>
          {task.status === 'done' ? '重新打开' : '完成任务'}</button>}
         {task && task.status !== 'done' && <button id="toggle-waiting" type="button" disabled={disabled || importing || attachmentDirty}
          onClick={() => void run(task.status === 'waiting' ? 'todo' : 'wait')}>
          {task.status === 'waiting' ? '改为待办' : '标为等待'}</button>}
       </div>
      <p id="task-error" className="error" role="alert" hidden={!error}>{error}</p>
      <details ref={taskOptions} className="detail-section">
        <summary>归类、时间、提醒与来源</summary>
        <div className="editor-options">
        <p className="muted">{task ? `${statusLabel(task.status)} · 创建于 ${new Date(task.createdAt).toLocaleString()}` :
           '点击「保存任务」或按 Ctrl+S 后才会创建任务。'}</p>
      <label htmlFor="task-source-url">来源链接（可选）
        <input id="task-source-url" value={draft.sourceUrl} maxLength={4096} disabled={disabled && !composing.current}
          aria-invalid={!!errors.sourceUrl} aria-describedby={errors.sourceUrl ? 'task-source-error' : undefined}
          placeholder="https://…" onChange={event => changePlan('sourceUrl', event.target.value)} />
        {errors.sourceUrl && <span id="task-source-error" className="error">{errors.sourceUrl}</span>}
      </label>
      {task && <div className="actions">
         <button id="open-source" type="button" disabled={disabled || importing || attachmentDirty || !draft.sourceUrl.trim()}
          onClick={() => void run('source')}>打开已保存来源</button>
      </div>}
      <div className="plan-grid">
        <label htmlFor="task-project">项目
          <select id="task-project" value={planning.projectId} disabled={disabled}
            aria-invalid={!!errors.projectId} aria-describedby={errors.projectId ? 'task-project-error' : undefined}
            onChange={event => changePlan('projectId', event.target.value)}>
            <option value="">未归类</option>
            {planning.projectId && !projects.some(project => project.id === planning.projectId) &&
              <option value={planning.projectId}>原项目不可用，请重新选择</option>}
            {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
          {errors.projectId && <span id="task-project-error" className="error" role="alert">{errors.projectId}</span>}
        </label>
        <label htmlFor="task-priority">优先级
          <select id="task-priority" value={planning.priority} disabled={disabled}
            onChange={event => changePlan('priority', event.target.value as TaskPlan['priority'])}>
            <option value="normal">普通</option><option value="high">高</option>
          </select>
        </label>
        <div className="time-field">
          <label htmlFor="task-due-at">截止时间 · 本地
            <input ref={dueInput} id="task-due-at" type="datetime-local" step={60} value={planning.due} disabled={disabled}
              aria-invalid={!!errors.due} aria-describedby={errors.due ? 'task-due-error' : undefined}
              onChange={event => changePlan('due', event.currentTarget.value, event.currentTarget.validity.badInput)}
              onInput={event => changePlan('due', event.currentTarget.value, event.currentTarget.validity.badInput)} />
          </label>
          <label className="check-label"><input id="task-due-reminder" type="checkbox" checked={planning.dueReminder}
            disabled={disabled} onChange={event => changePlan('dueReminder', event.target.checked)} />在截止时刻提醒</label>
          {errors.due && <p id="task-due-error" className="error" role="alert">{errors.due}</p>}
        </div>
        <div className="time-field">
          <label htmlFor="task-follow-up-at">跟进时间 · 本地
            <input ref={followUpInput} id="task-follow-up-at" type="datetime-local" step={60} value={planning.followUp} disabled={disabled}
              aria-invalid={!!errors.followUp} aria-describedby={errors.followUp ? 'task-follow-up-error' : undefined}
              onChange={event => changePlan('followUp', event.currentTarget.value, event.currentTarget.validity.badInput)}
              onInput={event => changePlan('followUp', event.currentTarget.value, event.currentTarget.validity.badInput)} />
          </label>
          <label className="check-label"><input id="task-follow-up-reminder" type="checkbox" checked={planning.followUpReminder}
            disabled={disabled} onChange={event => changePlan('followUpReminder', event.target.checked)} />在跟进时刻提醒</label>
          {errors.followUp && <p id="task-follow-up-error" className="error" role="alert">{errors.followUp}</p>}
        </div>
      </div>
      <div className="focus-field">
        <label className="check-label"><input id="task-focus-today" type="checkbox" checked={planning.focusDate === today}
          disabled={disabled} onChange={event => changePlan('focusDate', event.target.checked ? localDate() : null)} />
          今日重点 · {today}</label>
        {planning.focusDate && planning.focusDate !== today && <div className="actions focus-other">
          <span>已选重点日期：{planning.focusDate}（不自动顺延）</span>
          <button id="focus-reschedule" type="button" disabled={disabled}
            onClick={() => changePlan('focusDate', localDate())}>改为今天</button>
          <button id="focus-clear" type="button" disabled={disabled}
            onClick={() => changePlan('focusDate', null)}>清除重点日期</button>
        </div>}
         <p className="muted">重点不要求截止时间，不设数量上限。{task ? '没有待保存的附件修改时，详情与计划会自动保存。' : '详情、计划和截图会在创建时一起保存。'}</p>
      </div>
        </div>
      </details>
    </form>
    </section>
    {props.children}
    </div></div>
    {(!task || dirty || saveState === 'conflict') && <footer className="detail-footer">
      <div className="actions">
        <button form="task-form" type="submit" id="save-task" className={!task || attachmentDirty ? 'primary' : undefined}
          disabled={disabled || importing || saveState === 'saving' || (!task && !canSaveNew)}>
          {!task ? '保存任务' : attachmentDirty ? '保存附件和修改' : '立即保存／重试'}
        </button>
        {task
          ? <button type="button" disabled={disabled || importing || saveState === 'saving'} onClick={onDiscard}>放弃草稿／重新读取</button>
          : <button id="cancel-new" type="button" disabled={disabled || importing || saveState === 'saving'} onClick={() => {
            if (!busyRef.current && !locked && !latest.current.isLocked()) onCancel();
          }}>取消新建</button>}
      </div>
    </footer>}
  </>;
}
