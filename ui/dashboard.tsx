import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { CompletionRecord, DashboardSummary, HistoryCategory, PinTaskApi, Project } from '../src/protocol';
import {
  DashboardResults, DashboardSearchDetail, useDashboardRead, type DashboardCriteria, type DashboardResultSelection,
} from './dashboard-results';
import { BackButton } from './back-button';

declare global {
  interface Window { pinTask: PinTaskApi }
}

type Period = { year: number; month: number };
type TrendScale = 'day' | 'month' | 'year';
type TrendPoint = { label: number; count: number };
type DashboardModal = { type: 'date'; criteria: DashboardCriteria; opener: HTMLButtonElement }
  | ({ type: 'search-detail' } & DashboardResultSelection);
const scales: Record<TrendScale, string> = { day: '日', month: '月', year: '年' };
const weekDays = ['一', '二', '三', '四', '五', '六', '日'];
const initialSearch = { text: '', fromDate: '', toDate: '', project: 'all', category: 'tasks' as HistoryCategory };
const number = new Intl.NumberFormat('zh-CN');
const two = (value: number) => String(value).padStart(2, '0');
const yearText = (year: number) => String(year).padStart(4, '0');
const monthKey = ({ year, month }: Period) => `${yearText(year)}-${two(month)}`;
const dayKey = (period: Period, day: number) => `${monthKey(period)}-${two(day)}`;
const displayMonth = ({ year, month }: Period) => `${year} 年 ${month} 月`;

function yearRange(years: number[]) {
  const observed = [...new Set(years)].sort((a, b) => a - b);
  const first = observed[0], span = observed[observed.length - 1] - first;
  const sparse = span >= 120;
  return { labels: sparse ? observed : Array.from({ length: span + 1 }, (_, index) => first + index), sparse };
}

// Gregorian calendar arithmetic uses UTC as a neutral grid. Keys themselves are local dates,
// supplied by IPC or chosen by the user, and are never parsed as UTC instants.
function gregorian(year: number, month: number, day: number) {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date;
}

function daysOf(period: Period) {
  const length = gregorian(period.year, period.month + 1, 0).getUTCDate();
  return Array.from({ length }, (_, index) => index + 1);
}

function formatDuration(ms: number | null) {
  if (ms === null) return '—';
  if (ms > 0 && ms < 60_000) return '少于 1 分钟';
  const minutes = Math.floor(ms / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  const rest = minutes % 60;
  return [
    days ? `${number.format(days)} 天` : '',
    hours ? `${hours} 小时` : '',
    rest || (!days && !hours) ? `${rest} 分钟` : '',
  ].filter(Boolean).join(' ');
}

function heat(count: number, max: number) {
  return count === 0 ? 0 : Math.max(1, Math.ceil(4 * count / max));
}

function Calendar({ period, days, today, onSelect }: {
  period: Period; days: ReadonlyMap<string, number> | null; today: string;
  onSelect: (date: string, opener: HTMLButtonElement) => void;
}) {
  const id = useId();
  const first = (gregorian(period.year, period.month, 1).getUTCDay() + 6) % 7;
  const monthDays = daysOf(period).map(day => {
    const key = dayKey(period, day);
    return { day, key, count: days ? days.get(key) ?? 0 : null };
  });
  const max = Math.max(1, ...monthDays.map(({ count }) => count ?? 0));
  return <section className="ptdash-panel ptdash-calendar" aria-labelledby={id}>
    <header className="ptdash-section-head">
      <h2 id={id}>完成日历</h2>
      <p className="ptdash-subtle">{displayMonth(period)} · 本机日期</p>
    </header>
    <div className="ptdash-calendar-grid" role="group" aria-label={`${displayMonth(period)}完成日历`}>
      {weekDays.map(day => <span className="ptdash-weekday" key={day} aria-hidden="true">{day}</span>)}
      {Array.from({ length: first }, (_, index) => <span key={`leading-${index}`} aria-hidden="true" />)}
      {monthDays.map(({ day, key, count }) => <button key={key} type="button" className="ptdash-day"
        data-heat={heat(count ?? 0, max)} aria-current={key === today ? 'date' : undefined}
        aria-label={`${key} · ${count === null ? '统计未载入' : `完成 ${number.format(count)} 项任务`}`}
        aria-haspopup="dialog" onClick={event => onSelect(key, event.currentTarget)}>
        <span className="ptdash-day-number">{day}</span>
        <span className="ptdash-day-count">{count === null ? '—' : number.format(count)}</span>
      </button>)}
    </div>
    <div className="ptdash-cal-legend ptdash-subtle">
      <span>点击日期查看任务</span>
      <span className="ptdash-swatches">0
        {[0, 1, 2, 3, 4].map(level => <i key={level} data-heat={level} aria-hidden="true" />)}
        较多
      </span>
    </div>
  </section>;
}

function Trend({ scale, setScale, period, points, sparseYears }: {
  scale: TrendScale; setScale: (scale: TrendScale) => void; period: Period; points: TrendPoint[] | null; sparseYears: boolean;
}) {
  const id = useId();
  const max = points?.reduce((largest, { count }) => Math.max(largest, count), 1) ?? 1;
  const range = scale === 'day' ? displayMonth(period) : scale === 'month' ? `${period.year} 年`
    : points && points.length > 1 ? `${points[0].label}–${points[points.length - 1].label} 年` : `${period.year} 年`;
  return <section className="ptdash-panel ptdash-trend" aria-labelledby={id}>
    <header className="ptdash-section-head">
      <div><h2 id={id}>完成趋势</h2><p className="ptdash-subtle">{range} · 完成任务数</p></div>
      <div className="ptdash-actions" role="group" aria-label="趋势粒度">
        {(Object.keys(scales) as TrendScale[]).map(key => <button type="button" key={key}
          aria-pressed={scale === key} onClick={() => setScale(key)}>{scales[key]}</button>)}
      </div>
    </header>
    {points ? <>
      <div className="ptdash-trend-scroll" role="region" aria-label={`${range}按${scales[scale]}统计`} tabIndex={0}>
        <ul className="ptdash-trend-chart" data-scale={scale}>
          {points.map(({ label, count }) => <li key={label}>
            <svg viewBox="0 0 16 100" preserveAspectRatio="none" aria-hidden="true" focusable="false">
              <rect x="0" y={100 - 100 * count / max} width="16" height={100 * count / max} />
            </svg>
            <span className="ptdash-trend-label">{label}<span className="ptdash-unit">{scales[scale]}</span></span>
            <strong><span className="ptdash-sr">完成 </span>{number.format(count)}</strong>
          </li>)}
        </ul>
      </div>
      {sparseYears && <p className="ptdash-subtle">跨度较长，仅列出有记录的年份及所选年份，间隔不等。</p>}
    </> : <p className="ptdash-subtle">暂无可显示的统计。</p>}
  </section>;
}

function Projects({ rows }: { rows: DashboardSummary['projects'] }) {
  const id = useId();
  const max = rows.reduce((largest, { count }) => Math.max(largest, count), 1);
  return <section className="ptdash-panel" aria-labelledby={id}>
    <header className="ptdash-section-head"><h2 id={id}>项目对比</h2><p className="ptdash-subtle">所选年份</p></header>
    {rows.length ? <table className="ptdash-projects" aria-labelledby={id}>
      <thead><tr><th scope="col">项目</th><th scope="col">完成量</th><th scope="col">平均耗时</th><th scope="col">最长耗时</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.id ?? ''}>
        <th scope="row">{row.id === null ? '未归类' : row.name}</th>
        <td><span className="ptdash-project-count"><svg viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true" focusable="false">
          <rect className="ptdash-bar-track" width="100" height="8" /><rect width={100 * row.count / max} height="8" />
        </svg><strong>{number.format(row.count)}</strong></span></td>
        <td>{formatDuration(row.averageDurationMs)}</td><td>{formatDuration(row.longestDurationMs)}</td>
      </tr>)}</tbody>
    </table> : <p className="ptdash-subtle">该年份没有项目完成记录。</p>}
  </section>;
}

function HistorySearch({ projects, onSelect }: {
  projects: readonly Project[]; onSelect: (selection: DashboardResultSelection) => void;
}) {
  const id = useId();
  const errorId = useId();
  const [values, setValues] = useState(initialSearch);
  const [error, setError] = useState('');
  const [search, setSearch] = useState<{ key: number; criteria: DashboardCriteria }>();
  const endDate = useRef<HTMLInputElement>(null);
  const categoryName = values.category === 'tasks' ? '任务' : '子任务';
  const chosenProject = projects.find(project => project.id === values.project);
  const projectValue = values.project === '' || chosenProject ? values.project : 'all';
  function update<K extends keyof typeof initialSearch>(key: K, value: (typeof initialSearch)[K]) {
    setValues(current => ({ ...current, [key]: value }));
    setError('');
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const { text, fromDate, toDate, category } = values;
    if (fromDate && toDate && fromDate > toDate) {
      setError('开始日期不能晚于结束日期。');
      endDate.current?.focus();
      return;
    }
    const term = text.trim();
    const criteria: DashboardCriteria = {
      title: '历史搜索结果',
      description: [
        categoryName,
        projectValue === '' ? '未归类' : chosenProject?.name ?? '全部项目',
        fromDate && toDate ? `${fromDate} 至 ${toDate}` : fromDate ? `${fromDate} 起` : toDate ? `截至 ${toDate}` : '不限日期',
        term ? `关键词：${term}` : '',
      ].filter(Boolean).join(' · '),
      query: { text: term, fromDate, toDate }, category, projectId: projectValue === 'all' ? null : projectValue,
    };
    setSearch(current => ({ key: (current?.key ?? 0) + 1, criteria }));
  }
  return <section className="ptdash-panel" aria-labelledby={id}>
    <header className="ptdash-section-head"><h2 id={id}>搜索历史</h2></header>
    <form className="ptdash-search" onSubmit={submit}>
      <label className="ptdash-keyword">关键词<input type="search" maxLength={500} placeholder="匹配标题或备注"
        value={values.text} onChange={event => update('text', event.target.value)} /></label>
      <label>项目<select value={projectValue} onChange={event => update('project', event.target.value)}>
        <option value="all">全部项目</option><option value="">未归类</option>
        {projects.map(project => <option value={project.id} key={project.id}>{project.name}</option>)}
      </select></label>
      <label>类型<select value={values.category} onChange={event => update('category', event.target.value as HistoryCategory)}>
        <option value="tasks">任务</option><option value="subtasks">子任务</option>
      </select></label>
      <label>开始日期<input type="date" min="0001-01-01" max="9999-12-31"
        value={values.fromDate} onChange={event => update('fromDate', event.target.value)} /></label>
      <label>结束日期<input ref={endDate} type="date" min="0001-01-01" max="9999-12-31"
        aria-invalid={!!error} aria-describedby={error ? errorId : undefined}
        value={values.toDate} onChange={event => update('toDate', event.target.value)} /></label>
      <div className="ptdash-actions">
        <button className="ptdash-submit" type="submit">搜索</button>
        <button type="button" onClick={event => {
          event.currentTarget.focus();
          setValues(initialSearch);
          setError('');
          setSearch(undefined);
        }}>清除筛选</button>
      </div>
      {error && <p className="ptdash-error ptdash-search-wide" id={errorId} role="alert">{error}</p>}
    </form>
    <p className="ptdash-subtle">{values.category === 'subtasks'
      ? '日期按子任务的完成或随父任务归档日期筛选；子任务不计入统计。'
      : '按本机完成日期筛选，包含起止当日；搜索不受上方月份限制。'}</p>
    {search && <DashboardResults key={search.key} criteria={search.criteria} projects={projects} onSelect={onSelect} />}
  </section>;
}

export function Dashboard({ projects, backSlot, onBack, onOpenTask }: {
  projects: readonly Project[]; onBack: () => void; onOpenTask?: (record: CompletionRecord) => void;
  backSlot?: HTMLElement | null;
}) {
  const [today] = useState(() => {
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
  });
  const [period, setPeriod] = useState<Period>(today);
  const [scale, setScale] = useState<TrendScale>('month');
  const [knownYears, setKnownYears] = useState<readonly number[]>([]);
  const [modal, setModal] = useState<DashboardModal>();
  const back = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const headingId = useId();
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);

  const year = period.year;
  const load = useCallback(async () => {
    const summary = await window.pinTask.readDashboard(year);
    if (summary.year !== year) throw new Error('Dashboard year mismatch');
    return summary;
  }, [year]);
  const { result, retry } = useDashboardRead(load);
  const summary = result.state === 'ready' ? result.value : null;
  useEffect(() => { if (summary) setKnownYears(summary.years.map(entry => entry.year)); }, [summary]);
  const yearChoices = yearRange([year, today.year, ...knownYears]).labels.reverse();
  const counts = useMemo(() => summary && new Map(summary.days.map(day => [day.date, day.count])), [summary]);
  const trend = useMemo(() => {
    if (!summary || !counts) return { points: null, sparse: false };
    if (scale === 'day') return {
      points: daysOf(period).map(day => ({ label: day, count: counts.get(dayKey(period, day)) ?? 0 })), sparse: false,
    };
    if (scale === 'month') {
      const byMonth = Array.from({ length: 12 }, () => 0);
      for (const { date, count } of summary.days) byMonth[Number(date.slice(5, 7)) - 1] += count;
      return { points: byMonth.map((count, index) => ({ label: index + 1, count })), sparse: false };
    }
    const byYear = new Map(summary.years.map(item => [item.year, item.count]));
    byYear.set(year, summary.total);
    const { labels, sparse } = yearRange([...byYear.keys()]);
    return { points: labels.map(label => ({ label, count: byYear.get(label) ?? 0 })), sparse };
  }, [counts, period, scale, summary, year]);

  function shiftMonth(delta: -1 | 1) {
    const next = gregorian(year, period.month + delta, 1);
    const nextYear = next.getUTCFullYear();
    if (nextYear >= 1 && nextYear <= 9999) setPeriod({ year: nextYear, month: next.getUTCMonth() + 1 });
  }
  return <main className="ptdash" aria-labelledby={headingId}>
    <h1 className="ptdash-sr" id={headingId} ref={heading} tabIndex={-1} onKeyDown={event => {
      // The visible first control now lives in chrome, before the semantic heading in DOM order.
      if (backSlot && event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
        event.preventDefault();
        back.current?.focus();
      }
    }}>任务仪表盘</h1>
    <BackButton pane="dashboard" slot={backSlot} ref={back} onClick={onBack} />
    <div className="ptdash-scroll">
      <div className="ptdash-width ptdash-content">
        <section className="ptdash-overview" aria-label="统计概览">
          <div className="ptdash-period">
            <label>年份<select value={year} onChange={event => setPeriod({ year: Number(event.target.value), month: period.month })}>
              {yearChoices.map(choice => <option key={choice} value={choice}>{choice} 年</option>)}
            </select></label>
            <label>月份<select value={period.month} onChange={event => setPeriod({ year, month: Number(event.target.value) })}>
              {Array.from({ length: 12 }, (_, index) => <option key={index + 1} value={index + 1}>{index + 1} 月</option>)}
            </select></label>
            <div className="ptdash-actions" role="group" aria-label="切换月份">
              <button type="button" disabled={year === 1 && period.month === 1} onClick={() => shiftMonth(-1)}>上个月</button>
              <button type="button" onClick={() => setPeriod({ year: today.year, month: today.month })}>本月</button>
              <button type="button" disabled={year === 9999 && period.month === 12} onClick={() => shiftMonth(1)}>下个月</button>
            </div>
          </div>
          <dl className="ptdash-metrics" aria-label={`${year} 年指标`}>
            <div><dt>已完成任务</dt><dd>{summary ? number.format(summary.total) : '—'}</dd></div>
            <div><dt>平均耗时</dt><dd>{formatDuration(summary?.averageDurationMs ?? null)}</dd></div>
            <div><dt>最长耗时</dt><dd>{formatDuration(summary?.longestDurationMs ?? null)}</dd></div>
          </dl>
          <p className="ptdash-subtle">全年指标，仅计入当前已完成且未回收的顶级任务（含独立任务），按最近一次完成计数。
            耗时为从创建到完成的日历经过时间，不等于工时。</p>
          {result.state === 'loading' && <p role="status" className="ptdash-subtle">正在读取 {year} 年统计…</p>}
          {result.state === 'error' && <div className="ptdash-message">
            <p role="alert" className="ptdash-error">无法读取 {year} 年统计。</p>
            <button type="button" onClick={retry}>重试统计</button>
          </div>}
        </section>
        <div className="ptdash-analysis">
          <Calendar period={period} days={counts} today={dayKey(today, today.day)} onSelect={(date, opener) => setModal(current => current ?? { type: 'date', opener, criteria: {
            title: `${date} 完成的任务`, description: '顶级任务 · 全部项目 · 本机日期',
            query: { text: '', fromDate: date, toDate: date }, category: 'tasks', projectId: null,
          } })} />
          <Trend scale={scale} setScale={setScale} period={period} points={trend.points} sparseYears={trend.sparse} />
        </div>
        {summary && <Projects rows={summary.projects} />}
        <HistorySearch projects={projects} onSelect={selection => setModal(current => current ?? { type: 'search-detail', ...selection })} />
      </div>
    </div>
    {modal?.type === 'date' && <DashboardResults criteria={modal.criteria} projects={projects} onOpenTask={onOpenTask}
      dateDialog={{ opener: modal.opener, onClose: () => setModal(undefined) }} />}
    {modal?.type === 'search-detail' && <DashboardSearchDetail record={modal.record} projects={projects} onOpenTask={onOpenTask}
      opener={modal.opener} onClose={() => setModal(undefined)} />}
  </main>;
}
