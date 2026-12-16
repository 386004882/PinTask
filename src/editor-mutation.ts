import { createHash } from 'node:crypto';
import { editorGroups, type EditorCommand, type EditorPatch, type EditorRevision, type LifecycleTarget,
  type TaskParentCommand, type TaskPlan } from './protocol';
import { exactObject, parseTaskDraft, parseTaskPlan, validateTaskId } from './tasks';
import { parseAttachmentEdits } from './task-attachments';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function editorToken(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value)) throw new Error('Invalid editor token');
  return value;
}

export const defaultEditorPlan: TaskPlan = {
  projectId: null, priority: 'normal', dueAt: null, dueReminder: false,
  followUpAt: null, followUpReminder: false, focusDate: null,
};

export function editorRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid editor revision');
  return value;
}

function parseParentTarget(input: unknown): LifecycleTarget {
  const { taskId, epoch, lifecycle } = exactObject(input, ['taskId', 'epoch', 'lifecycle'], 'parent target');
  return { taskId: validateTaskId(taskId), epoch: editorToken(epoch), lifecycle: editorRevision(lifecycle) };
}

export class InvalidEditorParent extends Error {}

export function parseTaskParentCommand(input: unknown): TaskParentCommand {
  const { epoch, taskId, expected, parent } = exactObject(input, ['epoch', 'taskId', 'expected', 'parent'], 'parent command');
  const { lifecycle, relation } = exactObject(expected, ['lifecycle', 'relation'], 'parent revisions');
  return { epoch: editorToken(epoch), taskId: validateTaskId(taskId),
    expected: { lifecycle: editorRevision(lifecycle), relation: editorRevision(relation) },
    parent: parent === null ? null : parseParentTarget(parent) };
}

export function parseEditorCommand(input: unknown): EditorCommand {
  const fields = ['epoch', 'taskId', 'mutationId', 'version', 'operation', 'patch', 'expected'];
  const hasParent = input !== null && typeof input === 'object' && Object.hasOwn(input, 'parent');
  const value = exactObject(input, hasParent ? [...fields, 'parent'] : fields, 'editor command');
  const { operation } = value;
  if (operation !== 'create' && operation !== 'patch' && operation !== 'complete' &&
      operation !== 'reopen' && operation !== 'wait' && operation !== 'todo') throw new Error('Invalid editor operation');
  let parent: LifecycleTarget | undefined;
  if (hasParent) {
    if (operation !== 'create') throw new Error('Only task creation accepts a parent');
    try { parent = parseParentTarget(value.parent); }
    catch { throw new InvalidEditorParent('Invalid creation parent'); }
  }
  if (!value.patch || typeof value.patch !== 'object') throw new Error('Invalid editor patch');
  const groups = editorGroups.filter(group => Object.hasOwn(value.patch as object, group));
  const raw = exactObject(value.patch, groups, 'editor patch');
  if ((operation === 'create' && !groups.includes('content') && !groups.includes('attachments')) ||
      (operation === 'patch' && !groups.length) ||
      (operation !== 'create' && operation !== 'patch' && groups.length)) throw new Error('Invalid editor patch for operation');

  const patch: Partial<EditorPatch> = {};
  for (const group of groups) {
    if (group === 'content') { patch.content = parseTaskDraft(raw.content); continue; }
    if (group === 'attachments') { patch.attachments = parseAttachmentEdits(raw.attachments); continue; }
    const keys = group === 'classification' ? ['projectId'] : group === 'priority' ? ['priority'] :
      group === 'due' ? ['dueAt', 'dueReminder'] : group === 'follow_up' ? ['followUpAt', 'followUpReminder'] : ['focusDate'];
    const plan = parseTaskPlan({ ...defaultEditorPlan, ...exactObject(raw[group], keys, group) });
    switch (group) {
      case 'classification': patch.classification = { projectId: plan.projectId }; break;
      case 'priority': patch.priority = { priority: plan.priority }; break;
      case 'due': patch.due = { dueAt: plan.dueAt, dueReminder: plan.dueReminder }; break;
      case 'follow_up': patch.follow_up = { followUpAt: plan.followUpAt, followUpReminder: plan.followUpReminder }; break;
      case 'focus': patch.focus = { focusDate: plan.focusDate }; break;
    }
  }
  const checks: EditorRevision[] = operation === 'create' ? [] : ['lifecycle_revision',
    ...groups.map(group => `${group}_revision` as const)];
  const rawExpected = exactObject(value.expected, checks, 'expected revisions');
  const expected: EditorCommand['expected'] = {};
  for (const key of checks) expected[key] = editorRevision(rawExpected[key]);
  return { epoch: editorToken(value.epoch), taskId: operation === 'create' ? editorToken(value.taskId) : validateTaskId(value.taskId),
    mutationId: editorToken(value.mutationId), version: editorRevision(value.version), operation, patch, expected,
    ...(parent ? { parent } : {}) };
}

// Parsing fixes the key order and normalizes values. The epoch is checked separately;
// it is a live dataset fence, not part of the durable command identity.
export function editorCommandDigest({ taskId, version, operation, patch, expected, parent }: EditorCommand): string {
  const { attachments, ...fields } = patch;
  const images = attachments?.map(edit => 'png' in edit
    ? [edit.id, createHash('sha256').update(edit.png).digest('hex')]
    : [edit.id]);
  return createHash('sha256').update(JSON.stringify(['editor-v2', operation, taskId, version, fields, images, expected,
    ...(parent ? [[parent.taskId, parent.lifecycle]] : [])])).digest('hex');
}
