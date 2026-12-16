import { createHash } from 'node:crypto';
import { editorRevision, editorToken } from './editor-mutation';
import type { ClassificationCommand, MoveCommand, MoveTarget } from './protocol';
import { exactObject, validateProjectId, validateTaskId } from './tasks';

function target(input: unknown): MoveTarget {
  const { kind, projectId } = exactObject(input, ['kind', 'projectId'], 'move target');
  if (kind !== 'project') throw new Error('Invalid move target');
  return { kind, projectId: projectId === null ? null : validateProjectId(projectId) };
}

function move(input: unknown): MoveCommand {
  const value = exactObject(input, ['operation', 'epoch', 'taskId', 'mutationId', 'expected', 'target', 'previous'], 'move command');
  if (value.operation !== 'move') throw new Error('Invalid move operation');
  const expected = exactObject(value.expected, ['classification_revision', 'lifecycle_revision'], 'move revisions');
  return {
    operation: 'move', epoch: editorToken(value.epoch), taskId: validateTaskId(value.taskId),
    mutationId: editorToken(value.mutationId),
    expected: { classification_revision: editorRevision(expected.classification_revision),
      lifecycle_revision: editorRevision(expected.lifecycle_revision) },
    target: target(value.target), previous: target(value.previous),
  };
}

export function parseClassification(input: unknown): ClassificationCommand {
  if ((input as Partial<ClassificationCommand> | null)?.operation !== 'undo') return move(input);
  const value = exactObject(input, ['operation', 'mutationId', 'move'], 'undo command');
  const original = move(value.move);
  const mutationId = editorToken(value.mutationId);
  if (mutationId === original.mutationId) throw new Error('Undo requires a separate mutation ID');
  return { operation: 'undo', mutationId, move: original };
}

// Unlike editor autosave retries, undo proof must be bound to the live epoch,
// even if a restored backup contains the original receipt.
export function classificationDigest(command: ClassificationCommand): string {
  return createHash('sha256').update(JSON.stringify(['classification-v1', command])).digest('hex');
}
