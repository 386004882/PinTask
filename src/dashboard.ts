import type { DashboardSummary } from './protocol';
import { localCalendarDate } from './tasks';

export function validateDashboardYear(year: unknown): number {
  if (typeof year !== 'number' || !Number.isInteger(year) || year < 1 || year > 9999) {
    throw new Error('Invalid dashboard year: expected an integer from 1 to 9999');
  }
  return year;
}

class Durations {
  private count = 0;
  private sum = 0;
  longestDurationMs: number | null = null;

  add(duration: number): void {
    if (!Number.isFinite(duration) || duration < 0) return;
    this.count++;
    this.sum += duration;
    this.longestDurationMs = Math.max(this.longestDurationMs ?? 0, duration);
  }

  get averageDurationMs(): number | null {
    return this.count === 0 ? null : this.sum / this.count;
  }
}

function timestampMillis(value: unknown): number {
  // Persisted timestamps are canonical UTC; reject ones Date.parse would silently normalize.
  if (typeof value !== 'string' || value.length !== 24) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : NaN;
}

function localCompletion(value: unknown): Date | null {
  const ms = timestampMillis(value);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  const year = date.getFullYear();
  return year >= 1 && year <= 9999 ? date : null;
}

export function dashboardCompletionDate(value: unknown): string | null {
  const date = localCompletion(value);
  return date ? localCalendarDate(date) : null;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function summarizeDashboard(year: number, rows: Iterable<Record<string, unknown>>): DashboardSummary {
  const days = new Map<string, number>();
  const years = new Map<number, number>();
  const projects = new Map<string | null, { name: string; count: number; durations: Durations }>();
  const totals = new Durations();
  let total = 0;
  for (const row of rows) {
    const completed = localCompletion(row.occurred_at);
    if (!completed) continue;
    const localYear = completed.getFullYear();
    years.set(localYear, (years.get(localYear) ?? 0) + 1);
    if (localYear !== year) continue;

    const date = localCalendarDate(completed);
    days.set(date, (days.get(date) ?? 0) + 1);
    const id = row.project_id;
    const name = id === null ? '未归类' : row.project_name;
    if ((id !== null && typeof id !== 'string') || typeof name !== 'string') {
      throw new Error('Invalid dashboard project row');
    }
    let project = projects.get(id);
    if (!project) {
      project = { name, count: 0, durations: new Durations() };
      projects.set(id, project);
    }
    project.count++;
    total++;
    const duration = completed.getTime() - timestampMillis(row.created_at);
    project.durations.add(duration);
    totals.add(duration);
  }

  return {
    year,
    days: [...days].sort(([a], [b]) => compareText(a, b)).map(([date, count]) => ({ date, count })),
    years: [...years].sort(([a], [b]) => a - b).map(([year, count]) => ({ year, count })),
    projects: [...projects].map(([id, { name, count, durations }]) => ({
      id, name, count, averageDurationMs: durations.averageDurationMs, longestDurationMs: durations.longestDurationMs,
    })).sort((a, b) => b.count - a.count || compareText(a.name, b.name) || compareText(a.id ?? '', b.id ?? '')),
    total,
    averageDurationMs: totals.averageDurationMs,
    longestDurationMs: totals.longestDurationMs,
  };
}
