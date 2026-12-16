import type { DatabaseSync } from 'node:sqlite';
import { revisionColumns, revisionGroupColumns } from './storage-schema';
import { validateTaskId } from './tasks';
import type { TaskRevisions } from './protocol';

export type { TaskRevisions } from './protocol';
export type MutationReceipt = { taskId: string; inputDigest: string; revisions: TaskRevisions };

export function validateDigest(value: unknown): string {
  if (typeof value !== 'string' || value.length !== 64 || !/^[0-9a-f]+$/.test(value)) {
    throw new Error('Invalid SHA-256 digest');
  }
  return value;
}

export function decodeRevisions(row: Record<string, unknown>): TaskRevisions {
  const result = {} as TaskRevisions;
  for (const column of revisionColumns) {
    const value = row[column];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid task revision');
    result[column] = value;
  }
  const groups = revisionGroupColumns.map(key => result[key]);
  if (result.revision < Math.max(...groups) || result.revision > groups.reduce((sum, n) => sum + n, 0)) {
    throw new Error('Invalid task revision relationship');
  }
  return result;
}

export function readMutationReceipt(db: DatabaseSync, mutationId: string, inputDigest: string): MutationReceipt | null {
  validateTaskId(mutationId);
  validateDigest(inputDigest);
  const row = db.prepare(`SELECT task_id, input_digest, ${revisionColumns.join(', ')}
    FROM mutation_receipts WHERE mutation_id = ?`).get(mutationId);
  if (!row) return null;
  if (row.input_digest !== inputDigest) throw new MutationIdMismatch();
  return { taskId: validateTaskId(row.task_id), inputDigest, revisions: decodeRevisions(row) };
}

export class MutationIdMismatch extends Error {
  constructor() { super('Mutation ID reused with different input'); }
}

// Call after a successful task write in the same transaction. The caller hashes the
// canonical command (including its operation and target/creation token) before lookup.
export function recordMutationReceipt(db: DatabaseSync, mutationId: string, inputDigest: string, taskId: string): MutationReceipt {
  if (!db.isTransaction) throw new Error('Mutation receipt requires a write transaction');
  validateTaskId(mutationId);
  validateDigest(inputDigest);
  validateTaskId(taskId);
  const columns = revisionColumns.join(', ');
  const result = db.prepare(`INSERT INTO mutation_receipts (mutation_id, task_id, input_digest, ${columns})
    SELECT ?, id, ?, ${columns} FROM tasks WHERE id = ?`).run(mutationId, inputDigest, taskId);
  const receipt = readMutationReceipt(db, mutationId, inputDigest);
  if (result.changes !== 1 || receipt?.taskId !== taskId) throw new Error('Mutation receipt was not saved');
  return receipt;
}
