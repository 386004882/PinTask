import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, realpathSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { parseTaskDraft, parseTaskPlan, validateProjectColor, validateProjectId, validateProjectName, validateTaskId, validateTimestamp } from './tasks';
import { decodePngRgba8, PIXEL_ALGORITHM_VERSION } from './png';
import { APPLICATION_ID, createSchema, MAX_COUNTER, SCHEMA_VERSION, eventTriggers, hierarchyTriggers,
  inspectDatabaseHeader, revisionColumns } from './storage-schema';
import { decodeRevisions, validateDigest } from './mutation-receipts';
import { maxTaskAttachmentBytes, maxTaskAttachments, maxTaskAttachmentTotalBytes } from './protocol';
import { validateAttachmentId, validateAttachmentPng } from './task-attachments';

export { APPLICATION_ID, SCHEMA_VERSION } from './storage-schema';

const tables = {
  projects: ['id', 'name', 'color'],
  tasks: ['id', 'title', 'created_at', 'notes', 'source_url', 'status', 'project_id', 'priority', 'due_at', 'follow_up_at', 'due_reminder', 'follow_up_reminder', 'focus_date',
    ...revisionColumns, 'deleted_at', 'deleted_project_id', 'parent_id', 'relation_revision'],
  attachments: ['id', 'task_id', 'position', 'png', 'width', 'height'],
  task_events: ['id', 'task_id', 'kind', 'occurred_at'],
  reminder_schedules: ['id', 'task_id', 'kind', 'at', 'state'],
  mutation_receipts: ['mutation_id', 'task_id', 'input_digest', ...revisionColumns],
  capture_baseline: ['slot', 'attachment_id', 'width', 'height', 'algorithm_version', 'pixel_digest'],
} as const;
const integers = new Set(['due_reminder', 'follow_up_reminder', 'width', 'height', 'position', 'algorithm_version',
  'relation_revision', ...revisionColumns]);
const nullable = new Set(['color', 'title', 'project_id', 'due_at', 'follow_up_at', 'focus_date', 'deleted_at',
  'deleted_project_id', 'parent_id']);
type Table = keyof typeof tables;
type Row = Record<string, SQLInputValue>;
type BackupData = Record<Table, Row[]>;
const tableOrder = Object.keys(tables) as Table[];

function invalid(message: string): never {
  throw new Error(`Invalid backup: ${message}`);
}

function assertIntegrity(db: DatabaseSync): void {
  const result = db.prepare('PRAGMA integrity_check').all();
  if (result.length !== 1 || result[0].integrity_check !== 'ok') invalid('integrity check failed');
  if (db.prepare('PRAGMA foreign_key_check').all().length !== 0) invalid('foreign key check failed');
}

export function validateSchema(db: DatabaseSync, prefix = 'Invalid backup'): void {
  const invalid = (message: string): never => { throw new Error(`${prefix}: ${message}`); };
  if (db.prepare('PRAGMA application_id').get()?.application_id !== APPLICATION_ID) invalid('application marker');
  if (db.prepare('PRAGMA user_version').get()?.user_version !== SCHEMA_VERSION) invalid('unsupported version');
  const tableList = db.prepare('PRAGMA table_list').all();
  for (const table of tableOrder) {
    const metadata = tableList.find(row => row.schema === 'main' && row.name === table);
    if (!metadata || metadata.type !== 'table' || metadata.strict !== 1 || metadata.wr !== 0) invalid(`schema ${table}`);
    const columns = db.prepare(`PRAGMA table_xinfo(${table})`).all();
    if (columns.length !== tables[table].length) invalid(`columns ${table}`);
    for (const name of tables[table]) {
      const column = columns.find(row => row.name === name);
      if (!column || column.hidden !== 0 || column.type !== (name === 'png' ? 'BLOB' : integers.has(name) ? 'INTEGER' : 'TEXT') ||
        column.notnull !== (nullable.has(name) ? 0 : 1) || column.pk !== (name === tables[table][0] ? 1 : 0)) invalid(`column ${table}.${name}`);
    }
    const relations = db.prepare(`PRAGMA foreign_key_list(${table})`).all();
    const expected = table === 'tasks' ? [['project_id', 'projects', 'id'], ['parent_id', 'tasks', 'id']] :
      table === 'projects' ? [] : table === 'capture_baseline' ? [['attachment_id', 'attachments', 'id']] : [['task_id', 'tasks', 'id']];
    if (relations.length !== expected.length || expected.some(([from, target, to]) =>
      !relations.some(row => row.from === from && row.table === target && row.to === to &&
        row.on_delete === 'NO ACTION' && row.on_update === 'NO ACTION'))) invalid(`relations ${table}`);
  }
  const normalize = (sql: string) => sql.replace(/\s+/g, ' ').replace(/ *([(),;]) */g, '$1').trim();
  for (const name of ['task_events_no_update', 'task_events_no_delete']) {
    const trigger = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'task_events' AND name = ?").get(name);
    const action = name.endsWith('update') ? 'UPDATE' : 'DELETE';
    const expected = `CREATE TRIGGER ${name} BEFORE ${action} ON task_events BEGIN SELECT RAISE(ABORT, 'Task events are append-only'); END`;
    if (typeof trigger?.sql !== 'string' || normalize(trigger.sql) !== normalize(expected)) {
      invalid('append-only event schema');
    }
  }
  for (const [name, expected] of Object.entries(hierarchyTriggers)) {
    const trigger = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'tasks' AND name = ?").get(name);
    if (typeof trigger?.sql !== 'string' || normalize(trigger.sql) !== normalize(expected).replace(/;$/, '')) {
      invalid('task hierarchy schema');
    }
  }
  for (const [table, name, columns, unique, partial] of [
    ['tasks', 'tasks_plan_order', ['priority', 'project_id', 'status'], 0, 0],
    ['tasks', 'tasks_parent', ['parent_id', 'deleted_at'], 0, 0],
    ['attachments', 'attachments_task_position', ['task_id', 'position'], 1, 0],
    ['task_events', 'task_events_kind', ['kind'], 0, 0],
    ['task_events', 'task_events_task_kind', ['task_id', 'kind'], 0, 0],
    ['reminder_schedules', 'reminder_pending', ['state', 'at'], 0, 0],
    ['reminder_schedules', 'reminder_active', ['task_id', 'kind'], 1, 1],
    ['reminder_schedules', 'reminder_task', ['task_id'], 0, 0],
    ['mutation_receipts', 'mutation_receipts_task', ['task_id'], 0, 0],
  ] as const) {
    const index = db.prepare(`PRAGMA index_list(${table})`).all().find(row => row.name === name);
    const fields = db.prepare(`PRAGMA index_info(${name})`).all().map(row => row.name);
    if (!index || index.unique !== unique || index.partial !== partial ||
      !isDeepStrictEqual(fields, [...columns])) invalid(`index ${name}`);
  }
}

export function validateHierarchy(db: DatabaseSync, prefix = 'Invalid backup'): void {
  if (db.prepare(`SELECT 1 FROM tasks AS child LEFT JOIN tasks AS parent ON parent.id = child.parent_id
    WHERE child.parent_id IS NOT NULL AND
      (parent.id IS NULL OR parent.parent_id IS NOT NULL OR child.parent_id = child.id
        OR length(CAST(child.parent_id AS BLOB)) NOT BETWEEN 1 AND 384 OR instr(child.parent_id, char(0)) > 0)
    LIMIT 1`).get() ||
    db.prepare(`SELECT 1 FROM tasks WHERE relation_revision NOT BETWEEN 0 AND ${MAX_COUNTER} LIMIT 1`).get()) {
    throw new Error(`${prefix}: invalid task hierarchy`);
  }
}

function readAndValidate(db: DatabaseSync): BackupData {
  validateSchema(db);
  validateHierarchy(db);
  assertIntegrity(db);
  // Reject oversized BLOBs and invalid membership before materializing any image.
  if (db.prepare(`SELECT 1 FROM attachments WHERE length(png) NOT BETWEEN 1 AND ${maxTaskAttachmentBytes} LIMIT 1`).get() ||
      db.prepare(`SELECT 1 FROM attachments GROUP BY task_id
        HAVING count(*) > ${maxTaskAttachments} OR sum(length(png)) > ${maxTaskAttachmentTotalBytes}
          OR min(position) <> 0 OR max(position) <> count(*) - 1 LIMIT 1`).get()) invalid('attachment limits or order');
  const data = {} as BackupData;
  for (const table of tableOrder) {
    // The driver can truncate TEXT at NUL; reject it in SQL before decoding records.
    const textColumns = tables[table].filter(name => name !== 'png' && !integers.has(name));
    if (db.prepare(`SELECT 1 FROM ${table} WHERE ${textColumns.map(name => `instr(${name}, char(0)) > 0`).join(' OR ')} LIMIT 1`).get()) {
      invalid(`NUL in ${table}`);
    }
    // Bound the bytes before reading metadata into JS, even if an input schema omitted its CHECKs.
    const limits = table === 'tasks' ? [['deleted_at', 24], ['deleted_project_id', 36]] :
      table === 'mutation_receipts' ? [['mutation_id', 384], ['task_id', 384], ['input_digest', 64]] :
      table === 'attachments' ? [['id', 384], ['task_id', 384]] :
      table === 'capture_baseline' ? [['slot', 4], ['attachment_id', 384], ['pixel_digest', 64]] : [];
    if (limits.length && db.prepare(`SELECT 1 FROM ${table} WHERE ${limits.map(([name, max]) =>
      `length(CAST(${name} AS BLOB)) > ${max}`).join(' OR ')} LIMIT 1`).get()) invalid(`oversized ${table} metadata`);
    const integerBounds = tables[table].filter(name => integers.has(name)).map(name =>
      `${name} NOT BETWEEN -${MAX_COUNTER} AND ${MAX_COUNTER}`);
    if (db.prepare(`SELECT 1 FROM ${table} WHERE ${[`rowid NOT BETWEEN 1 AND ${MAX_COUNTER}`, ...integerBounds].join(' OR ')} LIMIT 1`).get()) {
      invalid(`integer bounds ${table}`);
    }
    data[table] = db.prepare(`SELECT rowid AS _rowid, ${tables[table].join(', ')} FROM ${table} ORDER BY rowid`).all() as Row[];
    const ids = new Set<SQLInputValue>();
    for (const row of data[table]) {
      if (typeof row._rowid !== 'number' || !Number.isSafeInteger(row._rowid) || row._rowid <= 0) invalid(`rowid ${table}`);
      validateTaskId(row[tables[table][0]]);
      if (ids.has(row[tables[table][0]])) invalid(`duplicate id ${table}`);
      ids.add(row[tables[table][0]]);
    }
  }
  const projects = new Set(data.projects.map(row => row.id));
  for (const row of data.projects) {
    validateProjectId(row.id);
    if (validateProjectName(row.name) !== row.name) invalid('project name');
    validateProjectColor(row.color);
  }
  const tasks = new Map(data.tasks.map(row => [row.id, row]));
  for (const row of data.tasks) {
    decodeRevisions(row);
    if (row.deleted_at === null) {
      if (row.deleted_project_id !== null) invalid('task tombstone');
    } else {
      validateTimestamp(row.deleted_at);
      // The former project ID may outlive that project.
      if (row.deleted_project_id !== null) validateProjectId(row.deleted_project_id);
    }
    validateTimestamp(row.created_at);
    parseTaskDraft({ title: row.title === null ? '' : row.title, notes: row.notes, sourceUrl: row.source_url });
    if (!['todo', 'waiting', 'done'].includes(String(row.status))) invalid('task status');
    if ((row.due_reminder !== 0 && row.due_reminder !== 1) || (row.follow_up_reminder !== 0 && row.follow_up_reminder !== 1)) invalid('reminder flags');
    parseTaskPlan({
      projectId: row.project_id, priority: row.priority, dueAt: row.due_at, followUpAt: row.follow_up_at,
      dueReminder: row.due_reminder === 1, followUpReminder: row.follow_up_reminder === 1, focusDate: row.focus_date,
    });
    if (row.project_id !== null && !projects.has(row.project_id)) invalid('task project');
  }
  const attachments = new Map(data.attachments.map(row => [row.id, row]));
  const tasksWithImages = new Set<SQLInputValue>();
  for (const row of data.attachments) {
    validateAttachmentId(row.id);
    if (!tasks.has(row.task_id) || !(row.png instanceof Uint8Array) ||
      typeof row.width !== 'number' || typeof row.height !== 'number') invalid('attachment');
    validateAttachmentPng(row.png, { width: row.width, height: row.height });
    tasksWithImages.add(row.task_id);
  }
  for (const task of data.tasks) {
    if (!tasksWithImages.has(task.id) && !(task.title as string | null)?.trim() && !(task.notes as string).trim()) {
      invalid('empty task');
    }
  }
  for (const row of data.mutation_receipts) {
    validateDigest(row.input_digest);
    const task = tasks.get(row.task_id);
    const receipt = decodeRevisions(row);
    if (!task) invalid('receipt task');
    const current = decodeRevisions(task);
    if ((Object.keys(receipt) as (keyof typeof receipt)[]).some(column => receipt[column] > current[column])) {
      invalid('receipt revision ahead of task');
    }
  }
  if (data.capture_baseline.length > 1) invalid('multiple capture baselines');
  for (const row of data.capture_baseline) {
    validateDigest(row.pixel_digest);
    const attachment = attachments.get(row.attachment_id);
    if (row.slot !== 'last' || !attachment || attachment.width !== row.width || attachment.height !== row.height ||
      typeof row.algorithm_version !== 'number' || !Number.isInteger(row.algorithm_version) ||
      row.algorithm_version < 1 || row.algorithm_version > 2147483647) invalid('capture baseline');
    if (row.algorithm_version === PIXEL_ALGORITHM_VERSION &&
        createHash('sha256').update(decodePngRgba8(attachment.png as Uint8Array, Number(row.width), Number(row.height)))
          .digest('hex') !== row.pixel_digest) invalid('capture baseline pixel digest');
  }
  // Scan in rowid (append) order. Tasks start open, and recycling does not change completion state.
  const completedTasks = new Set<SQLInputValue>();
  for (const row of data.task_events) {
    if (!tasks.has(row.task_id) || (row.kind !== 'completed' && row.kind !== 'reopened')) invalid('event relationship');
    validateTimestamp(row.occurred_at);
    const completes = row.kind === 'completed';
    if (completedTasks.has(row.task_id) === completes) invalid('event sequence');
    if (completes) completedTasks.add(row.task_id);
    else completedTasks.delete(row.task_id);
  }
  for (const task of data.tasks) {
    if (completedTasks.has(task.id) !== (task.status === 'done')) invalid('event status relationship');
  }
  const active = new Set<string>();
  for (const row of data.reminder_schedules) {
    const task = tasks.get(row.task_id);
    if (!task || (row.kind !== 'due' && row.kind !== 'follow-up') ||
      !['pending', 'sending', 'sent', 'failed', 'cancelled'].includes(String(row.state))) invalid('reminder relationship');
    validateTimestamp(row.at);
    if (row.state === 'pending' || row.state === 'sending') {
      const key = `${row.task_id}\0${row.kind}`;
      if (active.has(key)) invalid('duplicate active reminder');
      active.add(key);
      if (task.deleted_at !== null || task.status === 'done' || row.at !== (row.kind === 'due' ? task.due_at : task.follow_up_at) ||
        (row.kind === 'due' ? task.due_reminder : task.follow_up_reminder) !== 1) invalid('ineligible active reminder');
    }
  }
  for (const task of data.tasks) {
    if (task.deleted_at !== null || task.status === 'done') continue;
    for (const kind of ['due', 'follow-up']) {
      const at = kind === 'due' ? task.due_at : task.follow_up_at;
      const enabled = kind === 'due' ? task.due_reminder : task.follow_up_reminder;
      if (enabled === 1 && !data.reminder_schedules.some(row =>
        row.task_id === task.id && row.kind === kind && row.at === at && row.state !== 'cancelled')) {
        invalid('missing enabled reminder identity');
      }
    }
  }
  return data;
}

export function validateSnapshotFile(filename: string): void {
  inspectDatabaseHeader(filename, false);
  const reader = new DatabaseSync(filename, { readOnly: true });
  try {
    reader.exec('PRAGMA trusted_schema = OFF; BEGIN');
    // Migration opens the copied schema read/write later, unlike restore, which imports only values.
    const schema = (db: DatabaseSync) => db.prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT IN ('sqlite_stat1', 'sqlite_stat4') ORDER BY type, name").all();
    const reference = new DatabaseSync(':memory:');
    try {
      reference.exec(createSchema);
      if (!isDeepStrictEqual(schema(reader), schema(reference))) invalid(`unexpected v${SCHEMA_VERSION} schema objects or definitions`);
    } finally { reference.close(); }
    readAndValidate(reader);
  } finally { reader.close(); }
}

function safePath(source: string, target: string): string {
  if (typeof target !== 'string' || target === '' || target.includes('\0') || target === ':memory:') throw new Error('Invalid backup filename');
  const path = resolve(target);
  if (source !== ':memory:' && source !== '') {
    const origin = resolve(source);
    const key = process.platform === 'win32' ? path.toLowerCase() : path;
    const originKey = process.platform === 'win32' ? origin.toLowerCase() : origin;
    if ([originKey, `${originKey}-wal`, `${originKey}-shm`, `${originKey}-journal`].includes(key)) throw new Error('Backup cannot use source database path');
    if (existsSync(path) && existsSync(origin)) {
      const a = statSync(origin);
      const b = statSync(path);
      if (realpathSync(origin) === realpathSync(path) || (a.ino === b.ino && a.dev === b.dev)) {
        throw new Error('Backup cannot use source database file');
      }
    }
  }
  return path;
}

function consistentSnapshot(db: DatabaseSync, destination: string, validateRecords = true): void {
  closeSync(openSync(destination, 'wx'));
  try {
    db.prepare('VACUUM INTO ?').run(destination);
    const reader = new DatabaseSync(destination, { readOnly: true });
    try {
      reader.exec('PRAGMA trusted_schema = OFF; BEGIN');
      if (validateRecords) readAndValidate(reader);
      else {
        validateSchema(reader);
        assertIntegrity(reader);
      }
    } finally { reader.close(); }
  } catch (error) {
    unlinkSync(destination);
    throw error;
  }
}

export function exportSnapshot(db: DatabaseSync, source: string, filename: string): void {
  const target = safePath(source, filename);
  let owned = false;
  if (!existsSync(target)) {
    closeSync(openSync(target, 'wx'));
    owned = true;
  }
  const reserved = lstatSync(target);
  if (!reserved.isFile() || reserved.size !== 0 || reserved.nlink !== 1) throw new Error('Backup destination already exists or is unsafe');
  const staging = `${target}.export-${randomUUID()}.sqlite`;
  try {
    consistentSnapshot(db, staging);
    const current = lstatSync(target);
    if (!current.isFile() || current.size !== 0 || current.ino !== reserved.ino || current.dev !== reserved.dev) {
      throw new Error('Backup destination changed');
    }
    renameSync(staging, target);
  } catch (error) {
    if (existsSync(staging)) unlinkSync(staging);
    if (owned && existsSync(target)) {
      const current = lstatSync(target);
      if (current.ino === reserved.ino && current.dev === reserved.dev && current.size === 0) unlinkSync(target);
    }
    throw error;
  }
}

export function restoreSnapshot(db: DatabaseSync, source: string, filename: string): void {
  const target = safePath(source, filename);
  if (!lstatSync(target).isFile()) throw new Error('Invalid backup file');
  inspectDatabaseHeader(target, false);
  const reader = new DatabaseSync(target, { readOnly: true });
  let data: BackupData;
  try {
    reader.exec('PRAGMA trusted_schema = OFF; BEGIN');
    data = readAndValidate(reader);
  } finally { reader.close(); }
  if (source === ':memory:' || source === '') throw new Error('Cannot snapshot in-memory database before restore');
  // Preserve the exact prior state even when an image is already damaged; a healthy backup must still be recoverable.
  consistentSnapshot(db, `${source}.pre-restore-${randomUUID()}.sqlite`, false);
  // Read values only. No selected-file SQL, trigger or schema is executed in the live DB.
  for (const row of data.reminder_schedules) if (row.state === 'sending') row.state = 'pending';
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('DROP TRIGGER task_events_no_update; DROP TRIGGER task_events_no_delete;');
    for (const table of [...tableOrder].reverse()) {
      db.exec(`DELETE FROM ${table}`);
      if (db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n !== 0) throw new Error('Backup replacement deletion failed');
    }
    for (const table of tableOrder) {
      const columns = ['rowid', ...tables[table]];
      const insert = db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
      for (const row of data[table]) {
        if (insert.run(row._rowid, ...tables[table].map(name => row[name])).changes !== 1) throw new Error('Backup replacement insertion failed');
      }
    }
    db.exec(eventTriggers);
    if (!isDeepStrictEqual(readAndValidate(db), data)) throw new Error('Backup replacement verification failed');
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
