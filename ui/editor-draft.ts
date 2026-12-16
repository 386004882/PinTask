import { editorGroups, maxTaskAttachments, maxTaskAttachmentBytes, maxTaskAttachmentTotalBytes,
  type EditorCommand, type EditorGroup, type EditorPatch, type EditorSnapshot, type TaskAttachment, type TaskDraft, type TaskPlan, type TaskRevisions } from '../src/protocol';
import { parseTaskDraft, validateSourceUrl } from '../src/tasks';
import { inputsFor, utcFromLocal, type PlanInputs } from './planning';

export type DraftAttachment = TaskAttachment | { id: string; bytes: number; png: Uint8Array };
export type Form = TaskDraft & PlanInputs & { badDue: boolean; badFollowUp: boolean; attachments: readonly DraftAttachment[] };
export type FieldErrors = Partial<Record<'title' | 'notes' | 'sourceUrl' | 'due' | 'followUp' | 'projectId' | 'attachments', string>>;
const groupFields = {
  content: ['title', 'notes', 'sourceUrl'],
  classification: ['projectId'],
  priority: ['priority'],
  due: ['due', 'dueReminder', 'badDue'],
  follow_up: ['followUp', 'followUpReminder', 'badFollowUp'],
  focus: ['focusDate'],
  attachments: ['attachments'],
} as const satisfies Record<EditorGroup, readonly (keyof Form)[]>;

export function formFor(snapshot: EditorSnapshot | null, plan: TaskPlan): Form {
  return { title: snapshot?.task.title ?? '', notes: snapshot?.task.notes ?? '', sourceUrl: snapshot?.task.sourceUrl ?? '',
    ...inputsFor(plan), badDue: false, badFollowUp: false, attachments: snapshot?.attachments ?? [] };
}

export function attachmentsChanged(a: readonly DraftAttachment[], b: readonly DraftAttachment[]) {
  return a.length !== b.length || a.some((entry, index) => entry.id !== b[index].id);
}

export function attachmentLimit(attachments: readonly Pick<DraftAttachment, 'bytes'>[]): string | undefined {
  if (attachments.length > maxTaskAttachments) return `每项任务最多可添加 ${maxTaskAttachments} 张图片。`;
  if (attachments.some(item => item.bytes <= 0 || item.bytes > maxTaskAttachmentBytes)) return '每张图片须有效且不超过 16 MiB。';
  if (attachments.reduce((sum, item) => sum + item.bytes, 0) > maxTaskAttachmentTotalBytes) return '每项任务的图片总大小不能超过 48 MiB。';
}

function differs(group: EditorGroup, a: Form, b: Form) {
  if (group === 'attachments') return attachmentsChanged(a.attachments, b.attachments);
  return groupFields[group].some(field => a[field] !== b[field]);
}

export interface EditorBase { form: Form; plan: TaskPlan; revisions: TaskRevisions | null }
export interface Submission { command: EditorCommand; form: Form }

export function prepareDraft(form: Form, base: EditorBase, task: EditorSnapshot['task'] | null, projectIds: ReadonlySet<string>) {
  const groups = editorGroups.filter(group => differs(group, form, base.form));
  if (!groups.length) return { kind: 'clean' } as const;
  const errors: FieldErrors = {};
  const patch: Partial<EditorPatch> = {};
  const { title, notes, sourceUrl, attachments } = form;
  if (title.length > 500 || title.includes('\0')) errors.title = '行动标题无效或超过 500 字符。';
  if (notes.length > 50000 || notes.includes('\0')) errors.notes = '备注无效或超过 50000 字符。';
  try { validateSourceUrl(sourceUrl); }
  catch { errors.sourceUrl = '请输入完整且不含登录凭据的 HTTP／HTTPS 链接，或将此字段清空。'; }
  if (!attachments.length && !title.trim() && !notes.trim()) errors.title ??= '请填写行动标题、备注或添加至少一张图片。';
  if (groups.includes('attachments')) {
    const limit = attachmentLimit(attachments);
    if (limit) errors.attachments = limit;
    patch.attachments = attachments.map(item => 'png' in item ? { id: item.id, png: item.png } : { id: item.id });
  }
  if ((!task || groups.includes('classification')) && form.projectId && !projectIds.has(form.projectId)) {
    errors.projectId = '此项目已不可用，请明确选择其他项目或未归类。';
  }
  for (const field of ['due', 'followUp'] as const) {
    try {
      if (field === 'due' ? form.badDue : form.badFollowUp) throw new Error('请输入完整且实际存在的本地时间。');
      const reminder = form[`${field}Reminder`];
      const at = utcFromLocal(form[field], base.plan[`${field}At`]);
      if (!at && reminder) throw new Error('启用提醒必须设置时间；清除时间后，请明确取消此提醒。');
      if (field === 'due' && groups.includes('due')) patch.due = { dueAt: at, dueReminder: reminder };
      if (field === 'followUp' && groups.includes('follow_up')) patch.follow_up = { followUpAt: at, followUpReminder: reminder };
    } catch (reason) { errors[field] = reason instanceof Error ? reason.message : '时间无效，请重新输入。'; }
  }
  if (Object.keys(errors).length) return { kind: 'invalid', errors } as const;
  if (!task || groups.includes('content')) patch.content = parseTaskDraft({ title, notes, sourceUrl });
  if (groups.includes('classification') || (!task && form.projectId)) patch.classification = { projectId: form.projectId || null };
  if (groups.includes('priority')) patch.priority = { priority: form.priority };
  if (groups.includes('focus')) patch.focus = { focusDate: form.focusDate };
  return { kind: 'ready', patch } as const;
}

function copyFields<K extends keyof Form>(to: Form, from: Form, fields: readonly K[]) {
  for (const field of fields) to[field] = from[field];
}

export function reconcileDraft(base: EditorBase, live: Form, sent: Submission, head: EditorSnapshot, receipt: TaskRevisions, composing = false) {
  const headForm = formFor(head, head.plan);
  const next = { ...live };
  const nextBase = { form: { ...headForm }, plan: { ...head.plan }, revisions: { ...head.revisions } };
  const { patch } = sent.command;
  const stored = new Map(headForm.attachments.map(item => [item.id, item]));
  const acknowledged = (items: readonly DraftAttachment[]) => items.map(item => stored.get(item.id) ?? item);
  for (const group of editorGroups) {
    if (!(composing && group === 'content') && !differs(group, live, sent.form)) {
      copyFields(next, headForm, groupFields[group]);
      continue;
    }
    // Keep newer input. Only advance its expected revision to one this editor
    // actually authored; a later writer's head is not a license to overwrite it.
    const key = `${group}_revision` as const;
    const ownRevision = patch[group] || !base.revisions ? receipt[key] : base.revisions[key];
    nextBase.revisions[key] = ownRevision;
    if (group === 'attachments') next.attachments = acknowledged(live.attachments);
    if (ownRevision !== head.revisions[key]) {
      copyFields(nextBase.form, patch[group] ? sent.form : base.form, groupFields[group]);
      if (group === 'attachments') nextBase.form.attachments = acknowledged(nextBase.form.attachments);
      if (group === 'due') nextBase.plan.dueAt = patch.due ? patch.due.dueAt : base.plan.dueAt;
      if (group === 'follow_up') nextBase.plan.followUpAt = patch.follow_up ? patch.follow_up.followUpAt : base.plan.followUpAt;
    }
  }
  if (editorGroups.some(group => differs(group, next, nextBase.form))) {
    nextBase.revisions.lifecycle_revision = receipt.lifecycle_revision;
  }
  return { base: nextBase, form: next };
}
