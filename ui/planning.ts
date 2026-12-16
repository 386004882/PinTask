import type { TaskPlan } from '../src/protocol';

const pad = (value: number) => String(value).padStart(2, '0');

export function localDate(value = new Date()): string {
  return `${String(value.getFullYear()).padStart(4, '0')}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

export function validCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const check = new Date(0);
  check.setUTCFullYear(year, month - 1, day);
  check.setUTCHours(0, 0, 0, 0);
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

function canonicalInstant(value: string): Date {
  const parsed = new Date(value);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
      !Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new Error('已保存的时间不是有效的标准 UTC 时间。');
  }
  return parsed;
}

export function localDateTime(value: string | null): string {
  if (value === null) return '';
  const date = canonicalInstant(value);
  return `${localDate(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function utcFromLocal(value: string, original: string | null): string | null {
  if (value === '') return null;
  // Unchanged minute inputs retain the exact saved instant, including DST fold and sub-minute precision.
  if (original !== null && value === localDateTime(original)) return original;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) || !validCalendarDate(value.slice(0, 10))) {
    throw new Error('请输入实际存在的本地日期和时间（精确到分钟）。');
  }
  const [year, month, day, hour, minute] = value.split(/[-T:]/).map(Number);
  if (hour > 23 || minute > 59) throw new Error('小时必须为 00–23，分钟必须为 00–59。');
  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(hour, minute, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day ||
      date.getHours() !== hour || date.getMinutes() !== minute) {
    throw new Error('此本地时间不存在（可能处于夏令时跳转），请选择其他时间。');
  }
  const utc = date.toISOString();
  if (!/^\d{4}-/.test(utc)) throw new Error('时间超出可保存的年份范围。');
  return utc;
}

export function emptyPlan(projectId: string | null = null): TaskPlan {
  return { projectId, priority: 'normal', dueAt: null, followUpAt: null,
    dueReminder: false, followUpReminder: false, focusDate: null };
}

export interface PlanInputs {
  projectId: string;
  priority: TaskPlan['priority'];
  due: string;
  followUp: string;
  dueReminder: boolean;
  followUpReminder: boolean;
  focusDate: string | null;
}

export function inputsFor(plan: TaskPlan): PlanInputs {
  if (plan.focusDate !== null && !validCalendarDate(plan.focusDate)) {
    throw new Error('已保存的重点日期无效，请重新读取任务核对。');
  }
  return { projectId: plan.projectId ?? '', priority: plan.priority,
    due: localDateTime(plan.dueAt), followUp: localDateTime(plan.followUpAt),
    dueReminder: plan.dueReminder, followUpReminder: plan.followUpReminder, focusDate: plan.focusDate };
}

export function localTime(value: string): string {
  return new Date(value).toLocaleString();
}

export function statusLabel(status: 'todo' | 'waiting' | 'done'): string {
  return status === 'done' ? '已完成' : status === 'waiting' ? '等待' : '待办';
}
