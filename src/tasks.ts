import { projectColors, type HistoryQuery, type ProjectColor, type TaskDraft, type TaskListQuery, type TaskPlan } from './protocol';

export function validateCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value === '') return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function parseHistoryQuery(input: unknown): HistoryQuery {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('Invalid history query');
  }
  const field = Object.hasOwn(input, 'text') ? 'text' : 'title';
  const value = exactObject(input, [field, 'fromDate', 'toDate'], 'history query');
  const term = searchTerm(value[field], 'history search');
  const { fromDate, toDate } = value;
  if (!validateCalendarDate(fromDate) || !validateCalendarDate(toDate)) {
    throw new Error('Invalid history date');
  }
  if (fromDate !== '' && toDate !== '' && fromDate > toDate) {
    throw new Error('Invalid history date range');
  }
  return field === 'text' ? { text: term, fromDate, toDate } : { title: term, fromDate, toDate };
}

function searchTerm(input: unknown, label: string): string {
  if (typeof input !== 'string' || input.length > 500 || input.includes('\0')) throw new Error(`Invalid ${label}`);
  return input;
}

export function validateSourceUrl(input: string): string {
  if (typeof input !== 'string' || input.length > 4096 || /[\u0000-\u001f\u007f]/.test(input)) {
    throw new Error('Invalid source URL');
  }
  const value = input.trim();
  if (value === '') return '';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid source URL');
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username !== '' || url.password !== '' || url.href.length > 4096
  ) throw new Error('Invalid source URL');
  return url.href;
}

export function parseTaskDraft(input: unknown): TaskDraft {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('Invalid task draft');
  }
  const keys = Reflect.ownKeys(input);
  if (
    keys.length !== 3 ||
    keys.some(key => key !== 'title' && key !== 'notes' && key !== 'sourceUrl')
  ) throw new Error('Invalid task draft fields');
  const { title, notes, sourceUrl } = input as Record<string, unknown>;
  if (typeof title !== 'string' || title.length > 500 || title.includes('\0')) {
    throw new Error('Invalid task title');
  }
  if (typeof notes !== 'string' || notes.length > 50000 || notes.includes('\0')) {
    throw new Error('Invalid task notes');
  }
  if (typeof sourceUrl !== 'string') throw new Error('Invalid source URL');
  return { title: title.trim(), notes, sourceUrl: validateSourceUrl(sourceUrl) };
}

export function validateTaskId(input: unknown): string {
  if (typeof input !== 'string' || input.length === 0 || input.length > 128 || input.includes('\0')) {
    throw new Error('Invalid task id');
  }
  return input;
}

export function validateProjectId(input: unknown): string {
  if (typeof input !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input)) {
    throw new Error('Invalid project id');
  }
  return input;
}

export function validateProjectFilter(input: unknown): string | null {
  if (input === null || input === '') return input;
  return validateProjectId(input);
}

export function validateProjectName(input: unknown): string {
  if (typeof input !== 'string' || input.length > 200 || /[\u0000-\u001f\u007f]/.test(input) || input.trim() === '') {
    throw new Error('Invalid project name');
  }
  return input.trim();
}

export function validateProjectColor(input: unknown): ProjectColor {
  if (input === null) return null;
  const color = projectColors.find(color => color === input);
  if (!color) throw new Error('Invalid project color');
  return color;
}

export function validateTimestamp(input: unknown): string {
  if (
    typeof input !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(input) ||
    !Number.isFinite(Date.parse(input)) || new Date(input).toISOString() !== input
  ) throw new Error('Invalid UTC timestamp');
  return input;
}

export function exactObject(input: unknown, fields: string[], label: string): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new Error(`Invalid ${label}`);
  const keys = Reflect.ownKeys(input);
  if (keys.length !== fields.length || keys.some(key => typeof key !== 'string' || !fields.includes(key))) {
    throw new Error(`Invalid ${label} fields`);
  }
  return input as Record<string, unknown>;
}

export function parseTaskPlan(input: unknown): TaskPlan {
  const value = exactObject(input, ['projectId', 'priority', 'dueAt', 'followUpAt', 'dueReminder', 'followUpReminder', 'focusDate'], 'task plan');
  const projectId = value.projectId === null ? null : validateProjectId(value.projectId);
  const { priority, dueReminder, followUpReminder, focusDate } = value;
  if (priority !== 'high' && priority !== 'normal') throw new Error('Invalid priority');
  if (typeof dueReminder !== 'boolean' || typeof followUpReminder !== 'boolean') throw new Error('Invalid reminder flags');
  const dueAt = value.dueAt === null ? null : validateTimestamp(value.dueAt);
  const followUpAt = value.followUpAt === null ? null : validateTimestamp(value.followUpAt);
  if ((dueReminder && dueAt === null) || (followUpReminder && followUpAt === null)) throw new Error('Invalid reminder time');
  if (focusDate !== null && (focusDate === '' || !validateCalendarDate(focusDate))) throw new Error('Invalid focus date');
  return { projectId, priority, dueAt, followUpAt, dueReminder, followUpReminder, focusDate };
}

export function parseTaskListQuery(input: unknown): TaskListQuery {
  const hasFilters = !!input && typeof input === 'object' && Object.hasOwn(input, 'filters');
  const { view, projectId, filters } = exactObject(input, hasFilters ? ['view', 'projectId', 'filters'] : ['view', 'projectId'], 'task list query');
  if (view !== 'all') throw new Error('Invalid task view');
  const project = validateProjectFilter(projectId);
  if (!hasFilters) return { view, projectId: project };
  const { text, highOnly, waitingOnly } = exactObject(filters, ['text', 'highOnly', 'waitingOnly'], 'task filters');
  if (typeof highOnly !== 'boolean' || typeof waitingOnly !== 'boolean') throw new Error('Invalid task filters');
  return { view, projectId: project, filters: { text: searchTerm(text, 'task search'), highOnly, waitingOnly } };
}

export function localCalendarDate(date: Date): string {
  if (!Number.isFinite(date.getTime())) throw new Error('Invalid time value');
  const result = `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  if (!validateCalendarDate(result)) throw new Error('Invalid local date');
  return result;
}

export function localDateBoundary(value: string, nextDay: boolean): number | null {
  if (value === '') return null;
  if (!validateCalendarDate(value)) throw new Error('Invalid calendar date');
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(0);
  date.setHours(0, 0, 0, 0);
  date.setFullYear(year, month - 1, day);
  // Reject a skipped local calendar day instead of silently rolling into another day.
  if (localCalendarDate(date) !== value) throw new Error('Invalid local calendar boundary');
  if (nextDay) date.setDate(date.getDate() + 1);
  return date.getTime() / 86400000 + 2440587.5;
}
