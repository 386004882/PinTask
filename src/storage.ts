import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { dirname } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { CaptureRecord, CaptureStore } from './capture';
import type { CaptureSummary, CompletionRecord, HistoryCategory, HistoryPage, HistoryQuery, TaskItem, TaskPage, PlannedTask, Project, ProjectColor, ReminderItem, TaskDetail, TaskDraft, TaskListPage, TaskListQuery, TaskPlan, TaskView, TodayBoard } from './protocol';
import { exactObject, localCalendarDate, localDateBoundary, parseHistoryQuery, parseTaskDraft, parseTaskListQuery, parseTaskPlan, validateProjectColor, validateProjectFilter, validateProjectId, validateProjectName, validateTaskId, validateTimestamp } from './tasks';
import { exportSnapshot, restoreSnapshot, validateHierarchy, validateSchema } from './backup';
import { createSchema, eventDeleteTrigger, inspectDatabaseHeader, revisionColumns, revisionGroups } from './storage-schema';
import { decodeRevisions, MutationIdMismatch, readMutationReceipt, recordMutationReceipt, validateDigest } from './mutation-receipts';
import type { TaskRevisions } from './mutation-receipts';
import { defaultEditorPlan, editorCommandDigest, editorRevision, editorToken, InvalidEditorParent,
  parseEditorCommand, parseTaskParentCommand } from './editor-mutation';
import { editorGroups, maxTaskAttachments, maxTaskAttachmentTotalBytes, type AttachmentEdit, type ClassificationResult,
  type EditorRead, type EditorSnapshot, type EditorWriteResult, type LifecycleTarget, type RecycleItem,
  type RecyclePage, type RecycledTask, type RecycleResult, type DataStats, type TaskAttachment,
   type TaskParentResult, type TaskRelation, type DashboardSummary } from './protocol';
import { classificationDigest, parseClassification } from './classification';
import { decodePngRgba8, PIXEL_ALGORITHM_VERSION } from './png';
import { existingSqliteFile } from './sqlite-file';
import { checkAttachmentDimensions, checkAttachmentSize, InvalidAttachments, validateAttachmentId, validateAttachmentPng } from './task-attachments';
import { dashboardCompletionDate, summarizeDashboard, validateDashboardYear } from './dashboard';
import type { ScopeCounts } from './pin-scope';

function literalPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, '\\$&')}%`;
}

type TaskField = (typeof revisionGroups)[keyof typeof revisionGroups][number];
type DesiredAttachment = TaskAttachment & { png?: Uint8Array };
const firstAttachment = 'attachments.task_id = tasks.id AND attachments.position = 0';
// Append order determines the latest completion even if the device clock moved backwards.
const latestLiveCompletions = `
  FROM (
    SELECT max(events.rowid) AS event_rowid, events.task_id
    FROM task_events AS events JOIN tasks AS current ON current.id = events.task_id
    WHERE events.kind = 'completed' AND current.status = 'done' AND current.deleted_at IS NULL
    GROUP BY events.task_id
  ) AS latest
  JOIN task_events ON task_events.rowid = latest.event_rowid
  JOIN tasks ON tasks.id = latest.task_id
`;
const relationColumns = `tasks.parent_id, tasks.relation_revision,
  (SELECT count(*) FROM tasks AS child WHERE child.parent_id = tasks.id AND child.deleted_at IS NULL) AS child_count`;
const pendingTaskVisibility = `
  tasks.deleted_at IS NULL AND tasks.status != 'done'
  AND NOT EXISTS (
    SELECT 1 FROM tasks AS parent
    WHERE parent.id = tasks.parent_id AND parent.deleted_at IS NULL AND parent.status = 'done'
  )`;

const todayDue = 'julianday(tasks.due_at) < ?';
const todayFollowUp = 'julianday(tasks.follow_up_at) <= julianday(?)';
const todayFocus = 'tasks.focus_date = ?';

function assertFreshDatabase(db: DatabaseSync): void {
  const pages = db.prepare('PRAGMA page_count').get()?.page_count;
  if (db.prepare('PRAGMA user_version').get()?.user_version !== 0 ||
    db.prepare('PRAGMA application_id').get()?.application_id !== 0 ||
    (pages !== 0 && pages !== 1) || db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
    throw new Error('Invalid capture database: unsupported unversioned database is not fresh and empty');
  }
}

export class SqliteCaptureStore implements CaptureStore {
  private readonly db: DatabaseSync;
  private editorEpoch = randomUUID();
  private purgeFenceEpoch: string | null = null;

  constructor(private readonly filename: string, private readonly clock: () => Date = () => new Date(),
    mode: 'default' | 'existing' | 'reserved' = 'default') {
    const format = inspectDatabaseHeader(filename, mode !== 'existing');
    if (mode === 'reserved' && format !== 'fresh') throw new Error('Fresh database reservation changed');
    if (format === 'unversioned') {
      const reader = new DatabaseSync(filename, { readOnly: true });
      try {
        reader.exec('PRAGMA trusted_schema = OFF; BEGIN');
        assertFreshDatabase(reader);
      } finally { reader.close(); }
    }
    this.db = new DatabaseSync(mode === 'default' ? filename : existingSqliteFile(filename));
    try {
      this.db.exec('PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON');
      this.db.function('dashboard_completion_date', { directOnly: true }, dashboardCompletionDate);
      if (format !== 'current') assertFreshDatabase(this.db);
      else validateSchema(this.db, 'Invalid capture database');
      this.transaction(() => {
        if (format !== 'current') {
          assertFreshDatabase(this.db);
          this.db.exec(createSchema);
          return;
        }
        validateHierarchy(this.db, 'Invalid capture database');
        // A crash after OS display but before the durable sent commit can replay once.
        // Only in-flight attempts recover; failed/sent attempts never retry on polling.
        this.db.exec("UPDATE reminder_schedules SET state = 'pending' WHERE state = 'sending'");
        this.cancelIneligibleReminders();
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  save(record: CaptureRecord): void {
    validateAttachmentPng(record.png, record);
    this.transaction(() => this.insertCapture(record, randomUUID()));
  }

  saveCapture(record: CaptureRecord, force = false): string | null {
    const { png, width, height } = record;
    checkAttachmentSize(png);
    checkAttachmentDimensions(width, height);
    const pixels = decodePngRgba8(png, width, height);
    const digest = createHash('sha256').update(pixels).digest('hex');
    return this.transaction(() => {
      if (!force) {
        const candidate = this.db.prepare(`
          SELECT attachments.task_id, attachments.png, attachments.width, attachments.height
          FROM capture_baseline AS baseline
          JOIN attachments ON attachments.id = baseline.attachment_id
          JOIN tasks ON tasks.id = attachments.task_id
          WHERE baseline.slot = 'last' AND baseline.width = ? AND baseline.height = ?
            AND baseline.algorithm_version = ? AND baseline.pixel_digest = ?
        `).get(width, height, PIXEL_ALGORITHM_VERSION, digest);
        if (candidate) {
          if (typeof candidate.task_id !== 'string' || !(candidate.png instanceof Uint8Array) ||
              candidate.width !== width || candidate.height !== height) throw new Error('Invalid capture baseline');
          if (pixels.equals(decodePngRgba8(candidate.png, width, height))) return candidate.task_id;
        }
      }

      const attachmentId = randomUUID();
      this.insertCapture(record, attachmentId);
      const updated = this.db.prepare(`
        INSERT INTO capture_baseline (slot, attachment_id, width, height, algorithm_version, pixel_digest)
        VALUES ('last', ?, ?, ?, ?, ?)
        ON CONFLICT(slot) DO UPDATE SET attachment_id = excluded.attachment_id, width = excluded.width,
          height = excluded.height, algorithm_version = excluded.algorithm_version, pixel_digest = excluded.pixel_digest
      `).run(attachmentId, width, height, PIXEL_ALGORITHM_VERSION, digest);
      if (updated.changes !== 1) throw new Error('Capture baseline was not saved');
      return null;
    });
  }

  private insertCapture(record: CaptureRecord, attachmentId: string): void {
    const task = this.db.prepare('INSERT INTO tasks (id, created_at) VALUES (?, ?)')
      .run(record.id, record.createdAt);
    const attachment = this.db.prepare('INSERT INTO attachments (id, task_id, position, png, width, height) VALUES (?, ?, 0, ?, ?, ?)')
      .run(attachmentId, record.id, record.png, record.width, record.height);
    if (task.changes !== 1 || attachment.changes !== 1) throw new Error('Capture was not saved');
  }

  latest(): CaptureRecord | null {
    const row = this.db.prepare(`
      SELECT tasks.id, tasks.created_at, attachments.png, attachments.width, attachments.height
      FROM tasks JOIN attachments ON ${firstAttachment}
      WHERE tasks.deleted_at IS NULL
      ORDER BY tasks.rowid DESC LIMIT 1
    `).get();
    return this.decode(row);
  }

  get(id: string): CaptureRecord | null {
    validateTaskId(id);
    return this.decode(this.db.prepare(`
      SELECT tasks.id, tasks.created_at, attachments.png, attachments.width, attachments.height
      FROM tasks JOIN attachments ON ${firstAttachment}
      WHERE tasks.id = ? AND tasks.deleted_at IS NULL
    `).get(id));
  }

  readTaskAttachment(taskId: string, attachmentId: string): CaptureRecord | null {
    return this.decode(this.db.prepare(`
      SELECT tasks.id, tasks.created_at, attachments.png, attachments.width, attachments.height
      FROM tasks JOIN attachments ON attachments.task_id = tasks.id
      WHERE tasks.id = ? AND attachments.id = ? AND tasks.deleted_at IS NULL
    `).get(validateTaskId(taskId), validateAttachmentId(attachmentId)));
  }

  hasCapture(id: string): boolean {
    return !!this.db.prepare(`
      SELECT 1 FROM tasks JOIN attachments ON ${firstAttachment}
      WHERE tasks.id = ? AND tasks.deleted_at IS NULL
    `).get(validateTaskId(id));
  }

  recent(): CaptureSummary[] {
    return this.db.prepare(`
      SELECT tasks.id, tasks.created_at, attachments.width, attachments.height
      FROM tasks JOIN attachments ON ${firstAttachment}
      WHERE tasks.deleted_at IS NULL
      ORDER BY tasks.rowid DESC LIMIT 20
    `).all().map(row => {
      const { id, created_at, width, height } = row;
      if (
        typeof id !== 'string' || typeof created_at !== 'string' ||
        typeof width !== 'number' || typeof height !== 'number'
      ) throw new Error('Invalid capture summary row');
      return { id, createdAt: created_at, width, height };
    });
  }

  tasks(view: TaskView, before: string | null): TaskPage {
    const page = this.taskPage({ view, projectId: null }, before);
    return { ...page, items: page.items.map(({ id, createdAt, title, width, height }) => ({ id, createdAt, title, width, height })) };
  }

  taskPage(input: TaskListQuery, before: string | null): TaskListPage {
    const { projectId, filters: search } = parseTaskListQuery(input);
    // Workbench cursors carry the ordering tuple as originally read, not the current priority.
    const key = search && before !== null ? /^(high|normal):([1-9]\d{0,15})$/.exec(before) : null;
    const cursor = before === null ? null : search ? key && { rowid: Number(key[2]), priority: key[1] }
      : this.db.prepare('SELECT rowid, priority FROM tasks WHERE id = ?').get(validateTaskId(before));
    if (before !== null && (!cursor || !Number.isSafeInteger(cursor.rowid))) {
      throw new Error('Task cursor not found');
    }
    const filters = `
      ${pendingTaskVisibility}
      AND (? IS NULL OR (? = '' AND tasks.project_id IS NULL) OR tasks.project_id = ?)
      AND (? = '' OR tasks.title LIKE ? ESCAPE '\\' OR tasks.notes LIKE ? ESCAPE '\\')
      AND (? = 0 OR tasks.priority = 'high') AND (? = 0 OR tasks.status = 'waiting')
    `;
    const text = search?.text ?? '';
    const pattern = literalPattern(text);
    const params = [projectId, projectId, projectId, text, pattern, pattern,
      search?.highOnly ? 1 : 0, search?.waitingOnly ? 1 : 0];
    const rows = this.db.prepare(`
      SELECT tasks.rowid AS paging_rowid, ${this.plannedColumns}
      FROM tasks LEFT JOIN attachments ON ${firstAttachment}
      LEFT JOIN projects ON projects.id = tasks.project_id
      WHERE ${filters}
        AND (? IS NULL OR tasks.priority > ? OR (tasks.priority = ? AND tasks.rowid < ?))
      ORDER BY tasks.priority ASC, tasks.rowid DESC LIMIT 51
    `).all(...params, cursor?.rowid ?? null,
      cursor?.priority ?? null, cursor?.priority ?? null, cursor?.rowid ?? null);
    const count = this.db.prepare(`SELECT count(*) AS total FROM tasks WHERE ${filters}`).get(...params);
    if (typeof count?.total !== 'number') throw new Error('Invalid task count');
    const items = rows.slice(0, 50).map(row => this.decodePlanned(row));
    const last = items.at(-1);
    return { items, total: count.total, nextCursor: last && rows.length > 50
      ? search ? `${last.plan.priority}:${rows[49].paging_rowid}` : last.id : null };
  }

  history(input: HistoryQuery, before: string | null): HistoryPage {
    return this.projectHistory(input, null, before);
  }

  projectHistory(input: HistoryQuery, project: string | null, before: string | null, category?: HistoryCategory): HistoryPage {
    const projectId = validateProjectFilter(project);
    const { title, text, fromDate, toDate } = parseHistoryQuery(input);
    const term = text ?? title ?? '';
    if (category !== undefined && category !== 'tasks' && category !== 'subtasks') throw new Error('Invalid history category');
    let eventId = before;
    let taskId: string | null = null;
    if (before !== null) {
      if (category === undefined) validateTaskId(before);
      else {
        // IDs cannot contain NUL, so categorized cursors cannot collide with legacy event IDs.
        if (typeof before !== 'string' || before.length > category.length + 2 + 256) throw new Error('Invalid history cursor');
        const [tab, eventKey, taskKey, ...extra] = before.split('\0');
        if (tab !== category || extra.length || !eventKey || !taskKey ||
            eventKey.length > 128 || taskKey.length > 128) throw new Error('Invalid history cursor');
        eventId = eventKey;
        taskId = taskKey;
      }
    }
    const cursor = eventId === null ? null : this.db.prepare(
      "SELECT rowid FROM task_events WHERE id = ? AND kind = 'completed'",
    ).get(eventId);
    if ((before !== null && typeof cursor?.rowid !== 'number') ||
        (taskId !== null && !this.db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(taskId))) {
      throw new Error('History cursor not found');
    }
    // The append order identifies the last transition even if the device clock moved backwards.
    const historyFrom = category === 'subtasks' ? `
      FROM tasks
      LEFT JOIN tasks AS parent
        ON parent.id = tasks.parent_id AND parent.deleted_at IS NULL AND parent.status = 'done'
      JOIN task_events ON task_events.rowid = (
        SELECT max(events.rowid) FROM task_events AS events
        WHERE events.kind = 'completed'
          AND events.task_id = CASE WHEN tasks.status = 'done' THEN tasks.id ELSE parent.id END
      )
    ` : latestLiveCompletions;
    const topLevel = category === 'tasks';
    const filters = `
      ${category === 'subtasks' ? 'tasks.deleted_at IS NULL AND tasks.parent_id IS NOT NULL AND' : ''}
      ${topLevel ? 'tasks.parent_id IS NULL AND' : ''}
      (? = '' OR tasks.title LIKE ? ESCAPE '\\' OR (? = 1 AND tasks.notes LIKE ? ESCAPE '\\'))
      AND ${topLevel ? 'dashboard_completion_date(task_events.occurred_at) BETWEEN ? AND ?' : `
        (? IS NULL OR julianday(task_events.occurred_at) >= ?)
        AND (? IS NULL OR julianday(task_events.occurred_at) < ?)`}
      AND (? IS NULL OR (? = '' AND tasks.project_id IS NULL) OR tasks.project_id = ?)
    `;
    // The dashboard drilldown uses the same local date labels, even if a clock change crosses midnight.
    const start = topLevel ? fromDate : localDateBoundary(fromDate, false);
    const end = topLevel ? toDate || '9999-12-31' : localDateBoundary(toDate, true);
    const dateParams = topLevel ? [start, end] : [start, start, end, end];
    const pattern = literalPattern(term);
    const params = [term, pattern, text === undefined ? 0 : 1, pattern, ...dateParams, projectId, projectId, projectId];
    const cursorFilter = category === undefined ? 'task_events.rowid < ?' : '(task_events.rowid, tasks.id) < (?, ?)';
    const cursorRow = cursor?.rowid ?? null;
    const rows = this.db.prepare(`
      SELECT tasks.id, tasks.title, tasks.created_at, tasks.status, attachments.width, attachments.height,
        task_events.id AS event_id, task_events.occurred_at
      ${historyFrom}
      LEFT JOIN attachments ON ${firstAttachment}
      WHERE ${filters} AND (? IS NULL OR ${cursorFilter})
      ORDER BY task_events.rowid DESC${category === undefined ? '' : ', tasks.id DESC'} LIMIT 51
    `).all(...params, cursorRow, cursorRow, ...(category === undefined ? [] : [taskId]));
    const count = this.db.prepare(`
      SELECT count(*) AS total ${historyFrom}
      WHERE ${filters}
    `).get(...params);
    if (typeof count?.total !== 'number') throw new Error('Invalid history count');
    const items: CompletionRecord[] = rows.slice(0, 50).map(row => {
      const { event_id, occurred_at, status } = row;
      const archivedWithParent = category === 'subtasks' && (status === 'todo' || status === 'waiting');
      if (typeof event_id !== 'string' || typeof occurred_at !== 'string' || (!archivedWithParent && status !== 'done')) {
        throw new Error('Invalid completion history row');
      }
      return { ...this.decodeItem(row), eventId: event_id, completedAt: occurred_at, status,
        ...(archivedWithParent ? { archivedWithParent: true } : {}) };
    });
    const last = items.at(-1);
    return { items, total: count.total, nextCursor: last && rows.length > 50
      ? category === undefined ? last.eventId : `${category}\0${last.eventId}\0${last.id}` : null };
  }

  dashboard(input: number): DashboardSummary {
    const year = validateDashboardYear(input);
    const rows = this.db.prepare(`
      SELECT tasks.created_at, task_events.occurred_at, tasks.project_id, projects.name AS project_name
      ${latestLiveCompletions}
      LEFT JOIN projects ON projects.id = tasks.project_id
      WHERE tasks.parent_id IS NULL
    `).iterate();
    return summarizeDashboard(year, rows);
  }

  projects(order: 'name' | 'creation' = 'name'): Project[] {
    const ordering = order === 'creation' ? 'rowid' : 'name COLLATE NOCASE, rowid';
    return this.db.prepare(`SELECT id, name, color FROM projects ORDER BY ${ordering}`).all().map(row => {
      const id = validateProjectId(row.id);
      if (typeof row.name !== 'string') throw new Error('Invalid project row');
      return { id, name: row.name, color: validateProjectColor(row.color) };
    });
  }

  pinScopeCountsByProject(openIds: readonly string[]): ReadonlyMap<string | null, ScopeCounts> {
    const counts = new Map<string | null, ScopeCounts>();
    // Group by the task's own project (not its parent's) and count each open task once.
    const rows = this.db.prepare(`
      SELECT project_id, count(*) AS total,
        count(*) FILTER (WHERE id IN (SELECT value FROM json_each(?))) AS opened
      FROM tasks WHERE deleted_at IS NULL GROUP BY project_id
    `);
    for (const { project_id, total, opened } of rows.iterate(JSON.stringify(openIds))) {
      if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 1 ||
          typeof opened !== 'number' || !Number.isSafeInteger(opened) || opened < 0 || opened > total) {
        throw new Error('Invalid pin scope counts');
      }
      counts.set(project_id === null ? null : validateProjectId(project_id), { total, opened });
    }
    return counts;
  }

  createProject(input: string, inputColor: ProjectColor = null): Project {
    const name = validateProjectName(input);
    const color = validateProjectColor(inputColor);
    const id = randomUUID();
    this.transaction(() => {
      if (this.db.prepare('INSERT INTO projects (id, name, color) VALUES (?, ?, ?)').run(id, name, color).changes !== 1) {
        throw new Error('Project was not created');
      }
    });
    return { id, name, color };
  }

  renameProject(id: string, input: string, inputColor: ProjectColor): Project {
    validateProjectId(id);
    const name = validateProjectName(input);
    const color = validateProjectColor(inputColor);
    this.transaction(() => {
      if (this.db.prepare('UPDATE projects SET name = ?, color = ? WHERE id = ?').run(name, color, id).changes !== 1) {
        throw new Error('Project not found or not updated');
      }
    });
    return { id, name, color };
  }

  deleteProject(id: string): void {
    validateProjectId(id);
    this.transaction(() => {
      if (!this.db.prepare('SELECT id FROM projects WHERE id = ?').get(id)) throw new Error('Project not found');
      this.updateTaskFields({ project_id: null }, id, 'project_id');
      if (this.db.prepare('DELETE FROM projects WHERE id = ?').run(id).changes !== 1) throw new Error('Project was not deleted');
    });
  }

  getTaskPlan(id: string): TaskPlan {
    validateTaskId(id);
    const row = this.db.prepare('SELECT project_id, priority, due_at, follow_up_at, due_reminder, follow_up_reminder, focus_date FROM tasks WHERE id = ? AND deleted_at IS NULL').get(id);
    if (!row) throw new Error('Task not found');
    return this.decodePlan(row);
  }

  savePlannedTask(id: string | null, input: TaskDraft, planning: TaskPlan): TaskDetail {
    if (id !== null) validateTaskId(id);
    const { title, notes, sourceUrl } = parseTaskDraft(input);
    const plan = parseTaskPlan(planning);
    const taskId = id ?? randomUUID();
    let task!: TaskDetail;
    this.transaction(() => {
      if (plan.projectId !== null && !this.db.prepare('SELECT id FROM projects WHERE id = ?').get(plan.projectId)) {
        throw new Error('Project not found');
      }
      const oldPlan = id === null ? null : this.getTaskPlan(id);
      const current = id === null ? null : this.requireTask(id);
      if ((current === null || current.width === null) && title === '' && notes.trim() === '') {
        throw new Error('Invalid empty text task');
      }
      const fields = {
        title, notes, source_url: sourceUrl, project_id: plan.projectId, priority: plan.priority,
        due_at: plan.dueAt, follow_up_at: plan.followUpAt, due_reminder: Number(plan.dueReminder),
        follow_up_reminder: Number(plan.followUpReminder), focus_date: plan.focusDate,
      };
      if (id === null) {
        const columns = Object.keys(fields);
        if (this.db.prepare(`INSERT INTO tasks (id, created_at, ${columns.join(', ')})
          VALUES (?, ?, ${columns.map(() => '?').join(', ')})`)
          .run(taskId, this.clock().toISOString(), ...Object.values(fields)).changes !== 1) throw new Error('Task was not created');
      } else if (this.updateTaskFields(fields, id) !== 1) {
        throw new Error('Task plan was not updated');
      }
      this.syncReminders(taskId, oldPlan, plan, false);
      task = this.requireTask(taskId);
      if (task.title !== title || task.notes !== notes || task.sourceUrl !== sourceUrl ||
        !isDeepStrictEqual(this.getTaskPlan(taskId), plan) ||
        (current && !isDeepStrictEqual(task, { ...current, title, notes, sourceUrl }))) {
        throw new Error('Task save verification failed');
      }
    });
    return task;
  }

  setWaiting(id: string, waiting: boolean): TaskDetail {
    validateTaskId(id);
    if (typeof waiting !== 'boolean') throw new Error('Invalid waiting flag');
    let task!: TaskDetail;
    this.transaction(() => {
      if (this.requireTask(id).status === 'done') throw new Error('Invalid task transition: done cannot wait');
      if (this.updateTaskFields({ status: waiting ? 'waiting' : 'todo' }, id) !== 1) {
        throw new Error('Task status was not updated');
      }
      task = this.requireTask(id);
    });
    return task;
  }

  today(): TodayBoard {
    const now = this.clock();
    const date = localCalendarDate(now);
    const end = localDateBoundary(date, true);
    const select = `
      SELECT ${this.plannedColumns} FROM tasks
      LEFT JOIN attachments ON ${firstAttachment}
      LEFT JOIN projects ON projects.id = tasks.project_id
      WHERE ${pendingTaskVisibility} AND
    `;
    return {
      date,
      due: this.db.prepare(`${select} ${todayDue} ORDER BY tasks.due_at, tasks.rowid DESC`)
        .all(end).map(row => this.decodePlanned(row)),
      followUp: this.db.prepare(`${select} ${todayFollowUp} ORDER BY tasks.follow_up_at, tasks.rowid DESC`)
        .all(now.toISOString()).map(row => this.decodePlanned(row)),
      focus: this.db.prepare(`${select} ${todayFocus} ORDER BY tasks.priority, tasks.rowid DESC`)
        .all(date).map(row => this.decodePlanned(row)),
    };
  }

  todayScopeTaskIds(): ReadonlySet<string> {
    const now = this.clock();
    const date = localCalendarDate(now);
    const rows = this.db.prepare(`
      SELECT id FROM tasks WHERE ${pendingTaskVisibility} AND (${todayDue} OR ${todayFollowUp} OR ${todayFocus})
    `);
    const ids = new Set<string>();
    for (const { id } of rows.iterate(localDateBoundary(date, true), now.toISOString(), date)) {
      ids.add(validateTaskId(id));
    }
    return ids;
  }

  private readonly plannedColumns = `
    tasks.id, tasks.title, tasks.created_at, tasks.status, attachments.width, attachments.height,
    projects.name AS project_name, tasks.project_id, tasks.priority, tasks.due_at, tasks.follow_up_at,
    tasks.due_reminder, tasks.follow_up_reminder, tasks.focus_date, ${relationColumns}
  `;

  readTaskChildren(parentId: string): PlannedTask[] {
    return this.db.prepare(`
      SELECT ${this.plannedColumns} FROM tasks
      LEFT JOIN attachments ON ${firstAttachment}
      LEFT JOIN projects ON projects.id = tasks.project_id
      WHERE tasks.parent_id = ? AND tasks.deleted_at IS NULL
      ORDER BY tasks.priority, tasks.rowid DESC
    `).all(validateTaskId(parentId)).map(row => this.decodePlanned(row));
  }

  private decodeRelation(row: Record<string, unknown>): TaskRelation {
    return { parentId: row.parent_id === null ? null : validateTaskId(row.parent_id),
      revision: editorRevision(row.relation_revision), childCount: editorRevision(row.child_count) };
  }

  private decodePlan(row: Record<string, unknown>): TaskPlan {
    if ((row.due_reminder !== 0 && row.due_reminder !== 1) || (row.follow_up_reminder !== 0 && row.follow_up_reminder !== 1)) {
      throw new Error('Invalid reminder flags row');
    }
    return parseTaskPlan({
      projectId: row.project_id, priority: row.priority, dueAt: row.due_at, followUpAt: row.follow_up_at,
      dueReminder: row.due_reminder === 1, followUpReminder: row.follow_up_reminder === 1, focusDate: row.focus_date,
    });
  }

  private decodePlanned(row: Record<string, unknown>): PlannedTask {
    const { status, project_name } = row;
    if ((status !== 'todo' && status !== 'waiting' && status !== 'done') ||
      (project_name !== null && typeof project_name !== 'string')) throw new Error('Invalid planned task row');
    return { ...this.decodeItem(row), status, projectName: project_name, plan: this.decodePlan(row),
      relation: this.decodeRelation(row) };
  }

  private readonly reminderEligibility = `
    EXISTS (SELECT 1 FROM tasks WHERE tasks.id = reminder_schedules.task_id AND tasks.deleted_at IS NULL AND tasks.status != 'done'
      AND ((reminder_schedules.kind = 'due' AND tasks.due_reminder = 1 AND tasks.due_at = reminder_schedules.at)
        OR (reminder_schedules.kind = 'follow-up' AND tasks.follow_up_reminder = 1 AND tasks.follow_up_at = reminder_schedules.at)))
  `;

  private cancelIneligibleReminders(): void {
    this.db.exec(`UPDATE reminder_schedules SET state = 'cancelled'
      WHERE state IN ('pending', 'sending') AND NOT ${this.reminderEligibility}`);
    if (this.db.prepare(`SELECT id FROM reminder_schedules
      WHERE state IN ('pending', 'sending') AND NOT ${this.reminderEligibility} LIMIT 1`).get()) {
      throw new Error('Reminder was not cancelled');
    }
  }

  private syncReminders(id: string, old: TaskPlan | null, plan: TaskPlan, reopened: boolean): void {
    this.cancelIneligibleReminders();
    if (this.requireTask(id).status === 'done') return;
    for (const kind of ['due', 'follow-up'] as const) {
      const at = kind === 'due' ? plan.dueAt : plan.followUpAt;
      const enabled = kind === 'due' ? plan.dueReminder : plan.followUpReminder;
      const previousAt = kind === 'due' ? old?.dueAt : old?.followUpAt;
      const previousEnabled = kind === 'due' ? old?.dueReminder : old?.followUpReminder;
      if (enabled && at !== null && (reopened || !previousEnabled || at !== previousAt)) {
        if (this.db.prepare('INSERT INTO reminder_schedules (id, task_id, kind, at, state) VALUES (?, ?, ?, ?, ?)')
          .run(randomUUID(), id, kind, at, 'pending').changes !== 1) throw new Error('Reminder was not scheduled');
      }
    }
  }

  dueReminders(): ReminderItem[] {
    const now = this.clock().toISOString();
    return this.db.prepare(`
      SELECT reminder_schedules.id, reminder_schedules.task_id, reminder_schedules.kind, reminder_schedules.at, tasks.title
      FROM reminder_schedules JOIN tasks ON tasks.id = reminder_schedules.task_id
      WHERE reminder_schedules.state = 'pending' AND ${this.reminderEligibility}
        AND julianday(reminder_schedules.at) <= julianday(?)
      ORDER BY reminder_schedules.at, reminder_schedules.rowid
    `).all(now).map(row => {
      const { id, task_id, kind, at, title } = row;
      if (typeof id !== 'string' || typeof task_id !== 'string' || typeof at !== 'string' ||
        (kind !== 'due' && kind !== 'follow-up') || (title !== null && typeof title !== 'string')) {
        throw new Error('Invalid reminder row');
      }
      return { id, taskId: task_id, kind, at, title };
    });
  }

  claimReminder(id: string): boolean {
    validateTaskId(id);
    const now = this.clock().toISOString();
    let claimed = false;
    this.transaction(() => {
      claimed = this.db.prepare(`UPDATE reminder_schedules SET state = 'sending'
        WHERE id = ? AND state = 'pending' AND ${this.reminderEligibility} AND julianday(at) <= julianday(?)`)
        .run(id, now).changes === 1;
    });
    return claimed;
  }

  canOpenReminder(id: string, taskId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM reminder_schedules
      WHERE id = ? AND task_id = ? AND state IN ('sending', 'sent') AND ${this.reminderEligibility}
        AND NOT EXISTS (SELECT 1 FROM reminder_schedules AS newer
          WHERE newer.task_id = reminder_schedules.task_id AND newer.kind = reminder_schedules.kind
            AND newer.rowid > reminder_schedules.rowid)`).get(id, taskId);
  }

  finishReminder(id: string, delivered: boolean): void {
    validateTaskId(id);
    if (typeof delivered !== 'boolean') throw new Error('Invalid delivery result');
    this.transaction(() => {
      // A cancelled attempt may receive a late OS callback; it must stay cancelled.
      this.cancelIneligibleReminders();
      const current = this.db.prepare('SELECT state FROM reminder_schedules WHERE id = ?').get(id);
      if (current?.state !== 'sending') return;
      const state = delivered ? 'sent' : 'failed';
      const updated = this.db.prepare("UPDATE reminder_schedules SET state = ? WHERE id = ? AND state = 'sending'").run(state, id);
      if (updated.changes !== 1 || this.db.prepare('SELECT state FROM reminder_schedules WHERE id = ?').get(id)?.state !== state) {
        throw new Error('Reminder delivery state was not saved');
      }
    });
  }

  exportBackup(filename: string): void {
    exportSnapshot(this.db, this.filename, filename);
  }

  async snapshotForMove(filename: string): Promise<void> {
    if (this.db.prepare("SELECT 1 FROM reminder_schedules WHERE state = 'sending' LIMIT 1").get()) {
      throw new Error('无法确认在途提醒已写入；请先重启原库以恢复提醒状态。');
    }
    await backup(this.db, filename, { rate: 128 });
  }

  restoreBackup(filename: string): void {
    restoreSnapshot(this.db, this.filename, filename);
    this.editorEpoch = randomUUID();
  }

  readEditor(id: string | null): EditorRead {
    return this.transaction(() => ({
      epoch: this.editorEpoch, snapshot: id === null ? null : this.editorHead(id),
    }), false);
  }

  private editorHead(id: string): EditorSnapshot | null {
    const task = this.getTask(id);
    if (!task) return null;
    const completion = task.status === 'done' ? this.db.prepare(`SELECT occurred_at FROM task_events
      WHERE task_id = ? AND kind = 'completed' ORDER BY rowid DESC LIMIT 1`).get(id) : undefined;
    const relation = this.decodeRelation(this.db.prepare(`SELECT ${relationColumns} FROM tasks WHERE id = ?`).get(id)!);
    return { task, plan: this.getTaskPlan(id), revisions: this.getTaskRevisions(id)!,
      attachments: this.taskAttachments(id), completedAt: completion ? validateTimestamp(completion.occurred_at) : null,
      relation };
  }

  private canSetParent(taskId: string, parent: LifecycleTarget): boolean {
    if (parent.epoch !== this.editorEpoch || parent.taskId === taskId) return false;
    return !!this.db.prepare(`SELECT 1 FROM tasks WHERE id = ? AND lifecycle_revision = ?
      AND deleted_at IS NULL AND parent_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM tasks AS child WHERE child.parent_id = ?)`)
      .get(parent.taskId, parent.lifecycle, taskId);
  }

  setTaskParent(input: unknown): TaskParentResult {
    let command;
    try { command = parseTaskParentCommand(input); }
    catch { return { kind: 'invalid-command' }; }
    const { taskId, epoch, expected, parent } = command;
    return this.transaction(() => {
      if (epoch !== this.editorEpoch) return { kind: 'stale-dataset' };
      const current = this.editorHead(taskId);
      if (!current || current.revisions.lifecycle_revision !== expected.lifecycle) return { kind: 'stale-lifecycle' };
      if (current.relation.revision !== expected.relation) return { kind: 'stale-relation' };
      if (parent && !this.canSetParent(taskId, parent)) return { kind: 'invalid-parent' };
      const parentId = parent?.taskId ?? null;
      if (current.relation.parentId === parentId) return { kind: 'unchanged', head: current };

      const previousId = current.relation.parentId;
      const previous = previousId === null ? null : this.taskTarget(previousId);
      const undo = previousId !== null && !previous ? null : { epoch, taskId,
        expected: { lifecycle: expected.lifecycle, relation: expected.relation + 1 }, parent: previous };
      if (this.db.prepare('UPDATE tasks SET parent_id = ?, relation_revision = relation_revision + 1 WHERE id = ?')
          .run(parentId, taskId).changes !== 1) throw new Error('Task parent was not updated');
      const head = this.editorHead(taskId);
      if (!head || !isDeepStrictEqual(head, { ...current, relation: { ...current.relation, parentId, revision: expected.relation + 1 } })) {
        throw new Error('Task hierarchy write verification failed');
      }
      return { kind: 'committed', head, undo };
    });
  }

  private taskAttachments(id: string): TaskAttachment[] {
    // SQLite obtains the length of a BLOB from its record header without materializing the image.
    return this.db.prepare(`SELECT id, width, height, length(png) AS bytes FROM attachments
      WHERE task_id = ? ORDER BY position`).all(id).map(row => ({
      id: validateAttachmentId(row.id), width: Number(row.width), height: Number(row.height), bytes: Number(row.bytes),
    }));
  }

  private desiredAttachments(previous: TaskAttachment[], edits: AttachmentEdit[]): DesiredAttachment[] | null {
    const byId = new Map(previous.map(item => [item.id, item]));
    const exists = this.db.prepare('SELECT 1 FROM attachments WHERE id = ?');
    let bytes = 0;
    for (const edit of edits) {
      if ('png' in edit) {
        if (exists.get(edit.id)) return null;
        bytes += edit.png.byteLength;
      } else {
        const current = byId.get(edit.id);
        if (!current) return null;
        bytes += current.bytes;
      }
      if (bytes > maxTaskAttachmentTotalBytes) return null;
    }
    try {
      return edits.map(edit => 'png' in edit
        ? { id: edit.id, ...validateAttachmentPng(edit.png), bytes: edit.png.byteLength, png: edit.png }
        : byId.get(edit.id)!);
    } catch { return null; }
  }

  private replaceAttachments(taskId: string, previous: TaskAttachment[], desired: DesiredAttachment[]): void {
    const wanted = new Set(desired.map(item => item.id));
    const remove = this.db.prepare('DELETE FROM attachments WHERE task_id = ? AND id = ?');
    const clearBaseline = this.db.prepare('DELETE FROM capture_baseline WHERE attachment_id = ?');
    for (const item of previous) {
      if (!wanted.has(item.id)) {
        clearBaseline.run(item.id);
        if (remove.run(taskId, item.id).changes !== 1) throw new Error('Attachment was not removed');
      }
    }
    // Move retained rows out of the way before assigning the final, unique zero-based positions.
    this.db.prepare('UPDATE attachments SET position = position + ? WHERE task_id = ?').run(maxTaskAttachments, taskId);
    const move = this.db.prepare('UPDATE attachments SET position = ? WHERE task_id = ? AND id = ?');
    const add = this.db.prepare('INSERT INTO attachments (id, task_id, position, png, width, height) VALUES (?, ?, ?, ?, ?, ?)');
    const readPng = this.db.prepare('SELECT png FROM attachments WHERE id = ?');
    desired.forEach(({ id, png, width, height }, position) => {
      if (png) {
        const inserted = add.run(id, taskId, position, png, width, height);
        const saved = readPng.get(id)?.png;
        if (inserted.changes !== 1 || !(saved instanceof Uint8Array) || Buffer.compare(saved, png) !== 0) {
          throw new Error('Attachment was not saved');
        }
      } else if (move.run(position, taskId, id).changes !== 1) {
        throw new Error('Attachment was not reordered');
      }
    });
    const { n, last } = this.db.prepare('SELECT count(*) AS n, max(position) AS last FROM attachments WHERE task_id = ?').get(taskId)!;
    if (n !== desired.length || last !== (desired.length ? desired.length - 1 : null)) throw new Error('Invalid saved attachment order');
  }

  taskTarget(id: string): LifecycleTarget | null {
    const revisions = this.getTaskRevisions(id);
    return revisions ? { taskId: id, epoch: this.editorEpoch, lifecycle: revisions.lifecycle_revision } : null;
  }

  isRecycled(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM tasks WHERE id = ? AND deleted_at IS NOT NULL').get(validateTaskId(id));
  }

  private readonly recycleColumns = `tasks.id, tasks.title, tasks.created_at, tasks.status, tasks.deleted_at,
    tasks.deleted_project_id, tasks.lifecycle_revision, projects.name AS project_name, attachments.width, attachments.height`;
  private readonly recycleFrom = `
    FROM tasks LEFT JOIN projects ON projects.id = tasks.deleted_project_id
    LEFT JOIN attachments ON ${firstAttachment}
    WHERE tasks.deleted_at IS NOT NULL
  `;

  private recycleItem(row: Record<string, unknown>): RecycleItem {
    const item = this.decodeItem(row);
    const { deleted_at, status, lifecycle_revision, project_name } = row;
    if (typeof deleted_at !== 'string' || typeof lifecycle_revision !== 'number' ||
        (status !== 'todo' && status !== 'waiting' && status !== 'done') ||
        (project_name !== null && typeof project_name !== 'string')) throw new Error('Invalid recycle entry');
    return { ...item, target: { taskId: item.id, epoch: this.editorEpoch, lifecycle: lifecycle_revision },
      deletedAt: deleted_at, status, projectName: project_name, formerProjectMissing: row.deleted_project_id !== null && project_name === null };
  }

  recyclePage(before: number | null): RecyclePage {
    if (before !== null && (!Number.isSafeInteger(before) || before < 1)) throw new Error('Invalid recycle cursor');
    const rows = this.db.prepare(`SELECT tasks.rowid AS paging_rowid, ${this.recycleColumns} ${this.recycleFrom}
      AND (? IS NULL OR tasks.rowid < ?) ORDER BY tasks.rowid DESC LIMIT 51`).all(before, before);
    return { items: rows.slice(0, 50).map(row => this.recycleItem(row)),
      nextCursor: rows.length > 50 ? Number(rows[49].paging_rowid) : null };
  }

  recycledTask(id: string, withImage: boolean): RecycledTask | null {
    validateTaskId(id);
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT ${this.recycleColumns}, tasks.notes, tasks.due_at, tasks.follow_up_at
        ${this.recycleFrom} AND tasks.id = ?`).get(id);
      if (!row) return null;
      const item = this.recycleItem(row);
      const { notes, due_at, follow_up_at } = row;
      if (typeof notes !== 'string' || (due_at !== null && typeof due_at !== 'string') ||
          (follow_up_at !== null && typeof follow_up_at !== 'string')) throw new Error('Invalid recycled task details');
      const events = this.db.prepare('SELECT id, kind, occurred_at FROM task_events WHERE task_id = ? ORDER BY rowid DESC')
        .all(id).map((event): RecycledTask['events'][number] => {
          if (typeof event.id !== 'string' || typeof event.occurred_at !== 'string' ||
              (event.kind !== 'completed' && event.kind !== 'reopened')) throw new Error('Invalid recycled task event');
          return { id: event.id, kind: event.kind, occurredAt: event.occurred_at };
        });
      const attachment = withImage && item.width !== null ? this.decode(this.db.prepare(`
        SELECT tasks.id, tasks.created_at, attachments.png, attachments.width, attachments.height
        FROM tasks JOIN attachments ON ${firstAttachment}
        WHERE tasks.id = ? AND tasks.deleted_at IS NOT NULL`).get(id)) : null;
      const image = attachment && { id, createdAt: attachment.createdAt, width: attachment.width, height: attachment.height,
        dataUrl: `data:image/png;base64,${Buffer.from(attachment.png).toString('base64')}` };
      return { item, notes, dueAt: due_at, followUpAt: follow_up_at, events, image };
    }, false);
  }

  changeRecycle(operation: unknown, input: unknown): RecycleResult {
    if (operation !== 'recycle' && operation !== 'restore') return { kind: 'invalid-command' };
    let taskId: string, epoch: string, lifecycle: number;
    try {
      const target = exactObject(input, ['taskId', 'epoch', 'lifecycle'], 'recycle target');
      taskId = validateTaskId(target.taskId);
      epoch = editorToken(target.epoch);
      if (typeof target.lifecycle !== 'number' || !Number.isSafeInteger(target.lifecycle) || target.lifecycle < 0) {
        return { kind: 'invalid-command' };
      }
      lifecycle = target.lifecycle;
    } catch { return { kind: 'invalid-command' }; }
    return this.transaction(() => {
      if (epoch !== this.editorEpoch) return { kind: 'stale-dataset' };
      const row = this.db.prepare(`SELECT deleted_at, deleted_project_id, lifecycle_revision,
        project_id FROM tasks WHERE id = ?`).get(taskId);
      const recycling = operation === 'recycle';
      if (!row || row.lifecycle_revision !== lifecycle || (row.deleted_at === null) !== recycling) {
        return { kind: 'stale-lifecycle' };
      }
      const restoredProject = !recycling && row.deleted_project_id !== null &&
        this.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(row.deleted_project_id) ? row.deleted_project_id : null;
      const at = recycling ? this.clock().toISOString() : null;
      const fields = recycling
        ? { deleted_at: at, deleted_project_id: row.project_id }
        : { deleted_at: null, deleted_project_id: null,
            project_id: restoredProject, due_reminder: 0, follow_up_reminder: 0 };
      if (this.updateTaskFields(fields, taskId) !== 1) throw new Error('Recycle state was not saved');
      const active = "task_id = ? AND state IN ('pending', 'sending')";
      this.db.prepare(`UPDATE reminder_schedules SET state = 'cancelled' WHERE ${active}`).run(taskId);
      const saved = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
      if (!saved || saved.lifecycle_revision !== lifecycle + 1 ||
          Object.entries(fields).some(([column, expected]) => saved[column] !== expected) ||
          this.db.prepare(`SELECT 1 FROM reminder_schedules WHERE ${active}`).get(taskId)) throw new Error('Recycle write verification failed');
      return { kind: recycling ? 'recycled' : 'restored', target: { taskId, epoch, lifecycle: lifecycle + 1 } };
    });
  }

  recyclePurgeSnapshot(): { stamp: string; tasks: number; attachments: number } {
    const hash = createHash('sha256').update('pintask-v8-recycle\0');
    let tasks = 0, attachments = 0;
    const rows = this.db.prepare(`SELECT id, deleted_at, lifecycle_revision,
      (SELECT count(*) FROM attachments WHERE task_id = tasks.id) AS images
      FROM tasks WHERE deleted_at IS NOT NULL ORDER BY id`);
    for (const { id, deleted_at, lifecycle_revision, images } of rows.iterate()) {
      hash.update(JSON.stringify([id, deleted_at, lifecycle_revision, images]));
      tasks++;
      attachments += Number(images);
    }
    return { stamp: hash.digest('hex'), tasks, attachments };
  }

  purgeRecycle(stamp: string): number {
    validateDigest(stamp);
    const count = this.transaction(() => {
      const current = this.recyclePurgeSnapshot();
      if (current.stamp !== stamp) throw new Error('Recycle purge snapshot changed');
      if (!current.tasks) return 0;
      this.db.exec(`CREATE TEMP TABLE recycle_purge_targets (id TEXT PRIMARY KEY NOT NULL);
        INSERT INTO temp.recycle_purge_targets SELECT id FROM tasks WHERE deleted_at IS NOT NULL`);
      const targets = 'SELECT id FROM temp.recycle_purge_targets';
      // Keep exact IDs in a connection-local B-tree with a bounded page cache, not a growing JS set.
      // After a restore rotates the editor epoch, discard the old fence on the next nonempty purge.
      if (this.purgeFenceEpoch !== this.editorEpoch) {
        this.db.exec(`DROP TABLE IF EXISTS temp.purged_task_ids;
          CREATE TEMP TABLE purged_task_ids (id TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID;
          PRAGMA temp.cache_size = -2048`);
      }
      this.db.exec(`INSERT OR IGNORE INTO temp.purged_task_ids ${targets}`);
      // Only surviving children need a new relation revision. The purge itself is atomic.
      this.db.exec(`UPDATE tasks SET parent_id = NULL, relation_revision = relation_revision + 1
        WHERE deleted_at IS NULL AND parent_id IN (${targets})`);
      if (this.db.prepare(`SELECT 1 FROM tasks WHERE deleted_at IS NULL AND parent_id IN (${targets})`).get()) {
        throw new Error('Recycle purge hierarchy cleanup failed');
      }
      const images = `SELECT id FROM attachments WHERE task_id IN (${targets})`;
      this.db.exec(`DELETE FROM capture_baseline WHERE attachment_id IN (${images})`);
      const removedImages = this.db.prepare(`DELETE FROM attachments WHERE task_id IN (${targets})`).run();
      if (removedImages.changes !== current.attachments) throw new Error('Recycle purge attachment deletion failed');
      this.db.exec(`DELETE FROM reminder_schedules WHERE task_id IN (${targets});
        DELETE FROM mutation_receipts WHERE task_id IN (${targets});`);
      // Exempt only this transaction's frozen, still-recycled targets. UPDATE remains forbidden.
      this.db.exec(`DROP TRIGGER task_events_no_delete;
        ${eventDeleteTrigger(`WHEN NOT EXISTS (
          SELECT 1 FROM tasks JOIN temp.recycle_purge_targets ON recycle_purge_targets.id = tasks.id
          WHERE tasks.id = OLD.task_id AND tasks.deleted_at IS NOT NULL)`)}`);
      this.db.exec(`DELETE FROM task_events WHERE task_id IN (${targets});
        DROP TRIGGER temp.task_events_no_delete;
        ${eventDeleteTrigger()}`);
      const removed = this.db.prepare(`DELETE FROM tasks WHERE deleted_at IS NOT NULL AND id IN (${targets})`).run();
      if (removed.changes !== current.tasks || this.db.prepare(`SELECT 1 FROM tasks WHERE id IN (${targets})`).get()) {
        throw new Error('Recycle purge task deletion failed');
      }
      this.db.exec('DROP TABLE temp.recycle_purge_targets');
      return current.tasks;
    });
    if (count) this.purgeFenceEpoch = this.editorEpoch;
    return count;
  }

  dataStats(): Omit<DataStats, 'lastBackupAt'> {
    const counts = this.db.prepare(`SELECT
      (SELECT count(*) FROM tasks WHERE deleted_at IS NULL) AS activeTasks,
      (SELECT count(*) FROM tasks WHERE deleted_at IS NOT NULL) AS recycledTasks,
      count(attachments.task_id) AS attachments, coalesce(sum(length(png)), 0) AS attachmentBytes,
      count(attachments.task_id) FILTER (WHERE deleted_at IS NOT NULL) AS recycledAttachments,
      coalesce(sum(length(png)) FILTER (WHERE deleted_at IS NOT NULL), 0) AS recycledAttachmentBytes
      FROM attachments JOIN tasks ON tasks.id = attachments.task_id`).get()!;
    const memory = this.filename === ':memory:' || this.filename === '';
    const sidecarBytes = memory ? 0 : ['-wal', '-shm', '-journal'].reduce((sum, suffix) => {
      return sum + (statSync(`${this.filename}${suffix}`, { throwIfNoEntry: false })?.size ?? 0);
    }, 0);
    return { activeTasks: Number(counts.activeTasks), recycledTasks: Number(counts.recycledTasks),
      attachments: Number(counts.attachments), attachmentBytes: Number(counts.attachmentBytes),
      recycledAttachments: Number(counts.recycledAttachments), recycledAttachmentBytes: Number(counts.recycledAttachmentBytes),
      directory: memory ? '' : dirname(this.filename), databaseBytes: memory ? 0 : statSync(this.filename).size, sidecarBytes };
  }

  classify(input: unknown): ClassificationResult {
    let command;
    try { command = parseClassification(input); }
    catch { return { kind: 'invalid-command' }; }
    const move = command.operation === 'undo' ? command.move : command;
    const undoing = command.operation === 'undo';
    const { taskId, epoch } = move;
    const { operation, mutationId } = command;
    const digest = classificationDigest(command);
    return this.transaction(() => {
      if (epoch !== this.editorEpoch) return { kind: 'stale-dataset' };
      const current = this.editorHead(taskId);
      if (!current) return { kind: 'stale-lifecycle' };
      let expected = move.expected;
      const undo = undoing ? null : move;
      try {
        const replay = readMutationReceipt(this.db, mutationId, digest);
        if (replay) {
          if (replay.taskId !== taskId) return { kind: 'invalid-command' };
          if (replay.revisions.lifecycle_revision !== current.revisions.lifecycle_revision) return { kind: 'stale-lifecycle' };
          return { kind: 'committed', operation, mutationId, head: current, replayed: true, undo };
        }
        if (undoing) {
          const original = readMutationReceipt(this.db, move.mutationId, classificationDigest(move));
          if (!original || original.taskId !== taskId) return { kind: 'invalid-command' };
          expected = original.revisions;
        }
      } catch (error) {
        if (error instanceof MutationIdMismatch) return { kind: 'invalid-command' };
        throw error;
      }
      const target = undoing ? move.previous : move.target;
      const previous = undoing ? move.target : move.previous;
      if (current.revisions.lifecycle_revision !== expected.lifecycle_revision) return { kind: 'stale-lifecycle' };
      if (current.revisions.classification_revision !== expected.classification_revision) return { kind: 'stale-classification' };
      if (target.projectId !== null &&
          !this.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(target.projectId)) return { kind: 'missing-project' };
      if (previous.projectId !== current.plan.projectId) return { kind: 'stale-classification' };
      if (target.projectId === current.plan.projectId) return { kind: 'unchanged', head: current };

      if (this.updateTaskFields({ project_id: target.projectId }, taskId) !== 1) throw new Error('Task classification was not updated');
      const head = this.editorHead(taskId);
      if (!head || !isDeepStrictEqual(head.task, current.task) ||
        !isDeepStrictEqual(head.plan, { ...current.plan, projectId: target.projectId }) ||
        !isDeepStrictEqual(head.revisions, { ...current.revisions,
          revision: current.revisions.revision + 1, classification_revision: expected.classification_revision + 1 })) {
        throw new Error('Task classification write verification failed');
      }
      recordMutationReceipt(this.db, mutationId, digest, taskId);
      return { kind: 'committed', operation, mutationId, head, replayed: false, undo };
    });
  }

  writeEditor(input: unknown): EditorWriteResult {
    let command;
    try { command = parseEditorCommand(input); }
    catch (error) {
      if (error instanceof InvalidEditorParent) return { kind: 'invalid-fields', field: 'parentId' };
      return error instanceof InvalidAttachments ? { kind: 'invalid-fields', field: 'attachments' } : { kind: 'invalid-command' };
    }
    const { taskId, epoch, mutationId, version, operation, patch, expected, parent } = command;
    const digest = editorCommandDigest(command);
    return this.transaction(() => {
      if (epoch !== this.editorEpoch) return { kind: 'stale-dataset' };
      if (parent && parent.epoch !== epoch) return { kind: 'invalid-fields', field: 'parentId' };
      if (operation === 'create' && epoch === this.purgeFenceEpoch &&
          this.db.prepare('SELECT 1 FROM temp.purged_task_ids WHERE id = ?').get(taskId)) {
        return { kind: 'stale-creation' };
      }
      let receipt;
      try { receipt = readMutationReceipt(this.db, mutationId, digest); }
      catch (error) {
        if (error instanceof MutationIdMismatch) return { kind: 'invalid-command' };
        throw error;
      }
      const current = this.editorHead(taskId);
      if (receipt) {
        if (!current || receipt.revisions.lifecycle_revision !== current.revisions.lifecycle_revision) return { kind: 'stale-lifecycle' };
        return { kind: 'committed', version, revisions: receipt.revisions, head: current, replayed: true };
      }
      if (operation === 'create') {
        if (this.db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(taskId)) return { kind: 'stale-creation' };
        if (parent && !this.canSetParent(taskId, parent)) return { kind: 'invalid-fields', field: 'parentId' };
      } else {
        if (!current || current.revisions.lifecycle_revision !== expected.lifecycle_revision) return { kind: 'stale-lifecycle' };
        const groups = editorGroups.filter(group => {
          const key = `${group}_revision` as const;
          return expected[key] !== undefined && expected[key] !== current.revisions[key];
        });
        if (groups.length) return { kind: 'stale-groups', groups };
      }

      const plan: TaskPlan = { ...(current?.plan ?? defaultEditorPlan), ...patch.classification, ...patch.priority,
        ...patch.due, ...patch.follow_up, ...patch.focus };
      const previousAttachments = current?.attachments ?? [];
      const desired = patch.attachments ? this.desiredAttachments(previousAttachments, patch.attachments) : previousAttachments;
      if (!desired) return { kind: 'invalid-fields', field: 'attachments' };
      const attachments = desired.map(({ id, width, height, bytes }) => ({ id, width, height, bytes }));
      const attachmentsChanged = !isDeepStrictEqual(attachments, previousAttachments);
      const text = patch.content ?? current?.task;
      if (!attachments.length && !text?.title && !text?.notes.trim()) {
        return { kind: 'invalid-fields', field: patch.attachments !== undefined ? 'attachments' : 'title' };
      }
      const fields: Partial<Record<TaskField, SQLInputValue>> = {};
      if (patch.content) {
        const { title, notes, sourceUrl } = patch.content;
        Object.assign(fields, { title, notes, source_url: sourceUrl });
      }
      if (patch.classification) {
        if (plan.projectId !== null && !this.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(plan.projectId)) {
          return { kind: 'invalid-fields', field: 'projectId' };
        }
        fields.project_id = plan.projectId;
      }
      if (patch.priority) fields.priority = plan.priority;
      if (patch.due) Object.assign(fields, { due_at: plan.dueAt, due_reminder: Number(plan.dueReminder) });
      if (patch.follow_up) Object.assign(fields, { follow_up_at: plan.followUpAt, follow_up_reminder: Number(plan.followUpReminder) });
      if (patch.focus) fields.focus_date = plan.focusDate;
      if (operation === 'create') {
        if (!patch.content) fields.title = '';
        const createFields = parent ? { ...fields, parent_id: parent.taskId } : fields;
        const columns = Object.keys(createFields);
        const inserted = this.db.prepare(`INSERT INTO tasks (id, created_at, ${columns.join(', ')})
          VALUES (?, ?, ${columns.map(() => '?').join(', ')})`)
          .run(taskId, this.clock().toISOString(), ...Object.values(createFields));
        if (inserted.changes !== 1) throw new Error('Editor task was not created');
      } else {
        const status = current!.task.status;
        if (operation === 'reopen' ? status !== 'done' :
          (operation !== 'patch' && status === 'done')) return { kind: 'stale-lifecycle' };
        if (operation === 'complete') fields.status = 'done';
        if (operation === 'reopen' || operation === 'todo') fields.status = 'todo';
        if (operation === 'wait') fields.status = 'waiting';
        if ((Object.keys(fields).length || attachmentsChanged) &&
            this.updateTaskFields(fields, taskId, 'id', attachmentsChanged) !== 1) throw new Error('Editor task was not updated');
        if (operation === 'complete' || operation === 'reopen') {
          this.appendTransition(taskId, operation === 'complete' ? 'completed' : 'reopened');
        }
      }
      if (attachmentsChanged) this.replaceAttachments(taskId, previousAttachments, desired);
      if (operation === 'create' || patch.due || patch.follow_up || operation === 'complete' || operation === 'reopen') {
        this.syncReminders(taskId, current?.plan ?? null, plan, operation === 'reopen');
      }
      const head = this.editorHead(taskId);
      if (!head || !isDeepStrictEqual(head.plan, plan) || !isDeepStrictEqual(head.attachments, attachments) ||
        !isDeepStrictEqual(head.relation, current?.relation ?? { parentId: parent?.taskId ?? null, revision: 0, childCount: 0 }) ||
        head.revisions.attachments_revision !== (current ? current.revisions.attachments_revision + Number(attachmentsChanged) : 0) ||
        (patch.content && (head.task.title !== patch.content.title || head.task.notes !== patch.content.notes ||
          head.task.sourceUrl !== patch.content.sourceUrl)) ||
        (current && !isDeepStrictEqual(head.task, { ...current.task, ...patch.content,
            status: fields.status ?? current.task.status, width: attachments[0]?.width ?? null, height: attachments[0]?.height ?? null }))) {
        throw new Error('Editor write verification failed');
      }
      const { revisions } = recordMutationReceipt(this.db, mutationId, digest, taskId);
      return { kind: 'committed', version, revisions, head, replayed: false };
    });
  }

  getTask(id: string): TaskDetail | null {
    validateTaskId(id);
    const row = this.db.prepare(`
      SELECT tasks.id, tasks.title, tasks.created_at, tasks.notes, tasks.source_url,
        tasks.status, attachments.width, attachments.height
      FROM tasks LEFT JOIN attachments ON ${firstAttachment}
      WHERE tasks.id = ? AND tasks.deleted_at IS NULL
    `).get(id);
    if (!row) return null;
    const { notes, source_url, status } = row;
    if (
      typeof notes !== 'string' || typeof source_url !== 'string' ||
      (status !== 'todo' && status !== 'waiting' && status !== 'done')
    ) throw new Error('Invalid task detail row');
    return { ...this.decodeItem(row), notes, sourceUrl: source_url, status };
  }

  getTaskRevisions(id: string): TaskRevisions | null {
    validateTaskId(id);
    const row = this.db.prepare(`SELECT ${revisionColumns.join(', ')} FROM tasks WHERE id = ? AND deleted_at IS NULL`).get(id);
    return row ? decodeRevisions(row) : null;
  }

  createText(draft: TaskDraft): TaskDetail {
    const { title, notes, sourceUrl } = parseTaskDraft(draft);
    if (title === '' && notes.trim() === '') throw new Error('Invalid empty text task');
    const id = randomUUID();
    this.transaction(() => {
      this.db.prepare('INSERT INTO tasks (id, created_at, title, notes, source_url) VALUES (?, ?, ?, ?, ?)')
        .run(id, this.clock().toISOString(), title, notes, sourceUrl);
    });
    return this.requireTask(id);
  }

  updateTask(id: string, draft: TaskDraft): TaskDetail {
    validateTaskId(id);
    const { title, notes, sourceUrl } = parseTaskDraft(draft);
    this.transaction(() => {
      const current = this.requireTask(id);
      if (current.width === null && title === '' && notes.trim() === '') {
        throw new Error('Invalid empty text task');
      }
      if (this.updateTaskFields({ title, notes, source_url: sourceUrl }, id) !== 1) {
        throw new Error('Task detail was not updated');
      }
    });
    return this.requireTask(id);
  }

  completeTask(id: string): TaskDetail {
    return this.transitionTask(id, 'completed');
  }

  reopenTask(id: string): TaskDetail {
    return this.transitionTask(id, 'reopened');
  }

  private transitionTask(id: string, kind: 'completed' | 'reopened'): TaskDetail {
    validateTaskId(id);
    let task!: TaskDetail;
    this.transaction(() => {
      const current = this.requireTask(id);
      if ((kind === 'completed') === (current.status === 'done')) {
        throw new Error(`Invalid task transition: cannot ${kind === 'completed' ? 'complete' : 'reopen'} ${current.status}`);
      }
      const occurredAt = this.clock().toISOString();
      if (this.updateTaskFields({ status: kind === 'completed' ? 'done' : 'todo' }, id) !== 1) {
        throw new Error('Task status was not updated');
      }
      this.appendTransition(id, kind, occurredAt);
      const plan = this.getTaskPlan(id);
      this.syncReminders(id, plan, plan, kind === 'reopened');
      task = this.requireTask(id);
    });
    return task;
  }

  private appendTransition(id: string, kind: 'completed' | 'reopened', occurredAt = this.clock().toISOString()): void {
    const appended = this.db.prepare('INSERT INTO task_events (id, task_id, kind, occurred_at) VALUES (?, ?, ?, ?)')
      .run(randomUUID(), id, kind, occurredAt);
    if (appended.changes !== 1) throw new Error('Task event was not appended');
  }

  private requireTask(id: string): TaskDetail {
    const task = this.getTask(id);
    if (!task) throw new Error('Task not found');
    return task;
  }

  private decodeItem(row: Record<string, unknown>): TaskItem {
    const { id, title, created_at, width, height } = row;
    if (
      typeof id !== 'string' || (title !== null && typeof title !== 'string') ||
      typeof created_at !== 'string' ||
      !((width === null && height === null) || (typeof width === 'number' && typeof height === 'number'))
    ) throw new Error('Invalid task row');
    return { id, title, createdAt: created_at, width, height };
  }

  private updateTaskFields(fields: Partial<Record<TaskField, SQLInputValue>>, id: string, by: 'id' | 'project_id' = 'id',
    attachmentsChanged = false): number | bigint {
    const keys = new Set(Object.keys(fields));
    const updates: string[] = [];
    const groupChanges: string[] = [];
    const params: Record<string, SQLInputValue> = { $target: id };
    for (const [group, columns] of Object.entries(revisionGroups)) {
      const changes: string[] = [];
      for (const column of columns) {
        if (!keys.delete(column)) continue;
        params[`$${column}`] = fields[column] as SQLInputValue;
        updates.push(`${column} = $${column}`);
        changes.push(`${column} IS NOT $${column}`);
      }
      if (changes.length === 0) continue;
      const changed = `(${changes.join(' OR ')})`;
      groupChanges.push(changed);
      updates.push(`${group} = ${group} + ${changed}`);
    }
    if (attachmentsChanged) {
      updates.push('attachments_revision = attachments_revision + 1');
      groupChanges.push('1');
    }
    if (keys.size || !updates.length) throw new Error('Invalid task update fields');
    // All expressions in SET compare against the pre-write row; one revision per changed group,
    // and one overall revision per task write even when a planned save changes multiple groups.
    updates.push(`revision = revision + (${groupChanges.join(' OR ')})`);
    return this.db.prepare(`UPDATE tasks SET ${updates.join(', ')} WHERE ${by} = $target`).run(params).changes;
  }

  private decode(row: Record<string, unknown> | undefined): CaptureRecord | null {
    if (!row) return null;
    const { id, created_at, png, width, height } = row;
    if (
      typeof id !== 'string' || typeof created_at !== 'string' ||
      !(png instanceof Uint8Array) || typeof width !== 'number' || typeof height !== 'number'
    ) {
      throw new Error('Invalid capture database row');
    }
    return { id, createdAt: created_at, png, width, height };
  }

  close(): void {
    this.db.close();
  }

  private transaction<T>(run: () => T, immediate = true): T {
    this.db.exec(immediate ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
