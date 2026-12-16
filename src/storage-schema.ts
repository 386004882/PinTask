import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { maxTaskAttachmentBytes, maxTaskAttachments, projectColors } from './protocol';
import { maxTaskAttachmentPixels } from './task-attachments';

export const APPLICATION_ID = 0x50544B31;
export const SCHEMA_VERSION = 8;
export const MAX_COUNTER = Number.MAX_SAFE_INTEGER;

export const revisionGroups = {
  content_revision: ['title', 'notes', 'source_url'],
  classification_revision: ['project_id'],
  priority_revision: ['priority'],
  due_revision: ['due_at', 'due_reminder'],
  follow_up_revision: ['follow_up_at', 'follow_up_reminder'],
  focus_revision: ['focus_date'],
  lifecycle_revision: ['status', 'deleted_at', 'deleted_project_id'],
  attachments_revision: [],
} as const;
export const revisionGroupColumns = Object.keys(revisionGroups) as (keyof typeof revisionGroups)[];
export const revisionColumns = ['revision', ...revisionGroupColumns] as const;
export const digestCheck = (column: string): string =>
  `length(CAST(${column} AS BLOB)) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*'`;
const revisions = (defaults: boolean): string => revisionColumns.map(column =>
  `${column} INTEGER NOT NULL ${defaults ? 'DEFAULT 0 ' : ''}CHECK (${column} BETWEEN 0 AND ${MAX_COUNTER})`,
).join(',\n');
const revisionRelationship = `CHECK (revision >= max(${revisionGroupColumns.join(', ')})
  AND revision <= ${revisionGroupColumns.join(' + ')})`;

export const eventDeleteTrigger = (when = ''): string => `
  CREATE ${when ? 'TEMP ' : ''}TRIGGER task_events_no_delete BEFORE DELETE ON ${when ? 'main.' : ''}task_events ${when}
  BEGIN SELECT RAISE(ABORT, 'Task events are append-only'); END;
`;
export const eventTriggers = `
  CREATE TRIGGER task_events_no_update BEFORE UPDATE ON task_events
  BEGIN SELECT RAISE(ABORT, 'Task events are append-only'); END;
  ${eventDeleteTrigger()}
`;

const hierarchyTrigger = (name: string, operation: string): string => `
  CREATE TRIGGER ${name} BEFORE ${operation} ON tasks
  WHEN NEW.parent_id IS NOT NULL AND (
    EXISTS (SELECT 1 FROM tasks WHERE id = NEW.parent_id AND parent_id IS NOT NULL)
    OR EXISTS (SELECT 1 FROM tasks WHERE parent_id = NEW.id)
  )
  BEGIN SELECT RAISE(ABORT, 'Invalid task hierarchy'); END;
`;
export const hierarchyTriggers = {
  tasks_hierarchy_insert: hierarchyTrigger('tasks_hierarchy_insert', 'INSERT'),
  tasks_hierarchy_update: hierarchyTrigger('tasks_hierarchy_update', 'UPDATE OF id, parent_id'),
};

export const createSchema = `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
    color TEXT CHECK (color IN (${projectColors.map(color => `'${color}'`).join(', ')}))
  ) STRICT;
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT,
    created_at TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    source_url TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'waiting', 'done')),
    project_id TEXT REFERENCES projects(id),
    priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('high', 'normal')),
    due_at TEXT,
    follow_up_at TEXT,
    due_reminder INTEGER NOT NULL DEFAULT 0 CHECK (due_reminder IN (0, 1)),
    follow_up_reminder INTEGER NOT NULL DEFAULT 0 CHECK (follow_up_reminder IN (0, 1)),
    focus_date TEXT,
    ${revisions(true)},
    deleted_at TEXT CHECK (length(CAST(deleted_at AS BLOB)) = 24),
    deleted_project_id TEXT CHECK (length(CAST(deleted_project_id AS BLOB)) = 36),
    -- Restore preserves rowid order, so a child's parent may be inserted later in the same transaction.
    parent_id TEXT REFERENCES tasks(id) DEFERRABLE INITIALLY DEFERRED,
    -- Relation edits are fenced independently from editor groups and their durable receipts.
    relation_revision INTEGER NOT NULL DEFAULT 0 CHECK (relation_revision BETWEEN 0 AND ${MAX_COUNTER}),
    CHECK (deleted_at IS NOT NULL OR deleted_project_id IS NULL),
    CHECK (parent_id IS NULL OR (parent_id <> id AND length(CAST(parent_id AS BLOB)) BETWEEN 1 AND 384
      AND instr(parent_id, char(0)) = 0)),
    ${revisionRelationship}
  ) STRICT;
  CREATE INDEX tasks_plan_order ON tasks(priority, project_id, status);
  CREATE INDEX tasks_parent ON tasks(parent_id, deleted_at);
  ${Object.values(hierarchyTriggers).join('\n')}
  CREATE TABLE attachments (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(CAST(id AS BLOB)) BETWEEN 1 AND 384),
    task_id TEXT NOT NULL REFERENCES tasks(id),
    -- The upper half is only used inside a transaction to reorder unique slots.
    position INTEGER NOT NULL CHECK (position >= 0 AND position < ${2 * maxTaskAttachments}),
    png BLOB NOT NULL CHECK (length(png) BETWEEN 1 AND ${maxTaskAttachmentBytes}),
    width INTEGER NOT NULL CHECK (width BETWEEN 1 AND ${maxTaskAttachmentPixels}),
    height INTEGER NOT NULL CHECK (height BETWEEN 1 AND ${maxTaskAttachmentPixels}),
    CHECK (width * height <= ${maxTaskAttachmentPixels})
  ) STRICT;
  CREATE UNIQUE INDEX attachments_task_position ON attachments(task_id, position);
  CREATE TABLE task_events (
    id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    kind TEXT NOT NULL CHECK (kind IN ('completed', 'reopened')),
    occurred_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX task_events_kind ON task_events(kind);
  CREATE INDEX task_events_task_kind ON task_events(task_id, kind);
  ${eventTriggers}
  CREATE TABLE reminder_schedules (
    id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    kind TEXT NOT NULL CHECK (kind IN ('due', 'follow-up')),
    at TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'sent', 'failed', 'cancelled'))
  ) STRICT;
  CREATE UNIQUE INDEX reminder_active ON reminder_schedules(task_id, kind)
    WHERE state IN ('pending', 'sending');
  CREATE INDEX reminder_pending ON reminder_schedules(state, at);
  CREATE INDEX reminder_task ON reminder_schedules(task_id);
  CREATE TABLE mutation_receipts (
    mutation_id TEXT PRIMARY KEY NOT NULL CHECK (length(CAST(mutation_id AS BLOB)) BETWEEN 1 AND 384),
    task_id TEXT NOT NULL REFERENCES tasks(id),
    input_digest TEXT NOT NULL CHECK (${digestCheck('input_digest')}),
    ${revisions(false)},
    ${revisionRelationship}
  ) STRICT;
  CREATE INDEX mutation_receipts_task ON mutation_receipts(task_id);
  CREATE TABLE capture_baseline (
    slot TEXT PRIMARY KEY NOT NULL CHECK (slot = 'last'),
    attachment_id TEXT NOT NULL REFERENCES attachments(id),
    width INTEGER NOT NULL CHECK (width BETWEEN 1 AND ${MAX_COUNTER}),
    height INTEGER NOT NULL CHECK (height BETWEEN 1 AND ${MAX_COUNTER}),
    algorithm_version INTEGER NOT NULL CHECK (algorithm_version BETWEEN 1 AND 2147483647),
    pixel_digest TEXT NOT NULL CHECK (${digestCheck('pixel_digest')})
  ) STRICT;
  PRAGMA application_id = ${APPLICATION_ID};
  PRAGMA user_version = ${SCHEMA_VERSION};
`;

// Inspect page one without giving SQLite a chance to recover or create journal/WAL sidecars.
// Fresh PinTask databases commit their marker and version before any WAL is enabled.
export function inspectDatabaseHeader(filename: string, allowFresh: boolean): 'fresh' | 'unversioned' | 'current' {
  if (allowFresh && (filename === ':memory:' || filename === '')) return 'fresh';
  const prefix = allowFresh ? 'Invalid capture database' : 'Invalid backup';
  const fresh = () => {
    if (['-journal', '-wal', '-shm'].some(suffix => existsSync(filename + suffix))) {
      throw new Error(`${prefix}: unsupported unversioned database with sidecars`);
    }
    return 'fresh' as const;
  };
  let fd: number;
  try {
    fd = openSync(filename, 'r');
  } catch (error) {
    if (allowFresh && (error as NodeJS.ErrnoException).code === 'ENOENT') return fresh();
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${prefix}: not a database file`);
    if (stat.size === 0 && allowFresh) return fresh();
    const header = Buffer.alloc(100);
    if (readSync(fd, header, 0, header.length, 0) !== header.length ||
      header.toString('latin1', 0, 16) !== 'SQLite format 3\0') {
      throw new Error(`${prefix}: not a database`);
    }
    const version = header.readUInt32BE(60);
    const marker = header.readUInt32BE(68);
    if (allowFresh && version === 0) {
      if (marker !== 0) throw new Error(`${prefix}: invalid application marker`);
      if (header[18] !== 1 || header[19] !== 1) throw new Error(`${prefix}: unsupported unversioned journal format`);
      fresh();
      return 'unversioned';
    }
    if (version !== SCHEMA_VERSION) throw new Error(`${prefix}: unsupported version ${version}`);
    if (marker !== APPLICATION_ID) throw new Error(`${prefix}: invalid application marker`);
    return 'current';
  } finally { closeSync(fd); }
}
