import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type {
  CompletionRecord, EmptyRecycleResult, PinTaskApi, PlannedTask, Project,
  ClassificationCommand, DesktopSettings, EditorCommand, EditorRead, EditorSnapshot, MoveTarget, PrototypeState, TaskItem,
  LifecycleTarget, TaskDetail, TaskFilters, TaskListPage, TaskParentCommand, TodayBoard,
} from '../src/protocol';
import { TaskEditor, type EditorControls } from './task-editor';
import { ProjectManager } from './project-manager';
import { useProjectOrder } from './project-order';
import { useProjectSplitter } from './project-splitter';
import { useProjectStrip } from './project-strip';
import { RecycleConfirm } from './recycle-confirm';
import { ResourceCheck } from './resource-check';
import { SettingsPanel } from './settings-panel';
import { DataPanel } from './data-panel';
import { Dashboard } from './dashboard';
import { emptyPlan, inputsFor, localDate, localTime, statusLabel } from './planning';
import { moveCommand, useTaskDrag, type TaskDropTarget } from './task-move';
import { MovePicker, type MoveChoice } from './move-picker';
import { canSetParent, groupTasks, lifecycleTarget, matchesTarget, taskLabel, TaskRelations,
  type RelatedTask, type RelationLink } from './task-relations';
import { Icon, ProjectDot } from './workbench-icons';
import { Toast, ToastVisibility, useMessage } from './workbench-toast';

declare global {
  interface Window { pinTask: PinTaskApi }
}

const messages = {
  ready: '等待截图。复制图片后按捕获快捷键，无需填写标题或项目。',
  saved: '已收录，任务与原图已一起保存在本机。',
  duplicate: '这张图片已收录，未新增任务。',
  'no-image': '剪贴板没有图片；未创建任务。',
  'clipboard-error': '无法读取剪贴板图片；未创建任务。',
  'save-error': '保存失败；未创建任务。请检查数据库权限或磁盘空间。',
  'storage-error': '所选数据库未打开。请在设置 → 数据与回收中重试或恢复，不会打开空库。',
};

type AppView = 'all' | 'today';
type Route = 'workbench' | 'dashboard' | 'dashboard-editor';
const viewNames: Record<AppView, string> = { today: '今日关注', all: '全部待办' };
const emptyTaskFilters: TaskFilters = { text: '', highOnly: false, waitingOnly: false };
type TaskNavigation = { type: 'select'; id: string; event?: CompletionRecord; target?: LifecycleTarget; link?: RelationLink;
  cancelChildDraft?: boolean; external?: boolean };
type Navigation = TaskNavigation | { type: 'view'; view: AppView } |
  { type: 'project'; projectId: string | null } | { type: 'task-filter'; filters: TaskFilters } |
  { type: 'dashboard' } | { type: 'dashboard-back' } |
  { type: 'settings'; recycleId?: string } | { type: 'back-to-list' } |
  { type: 'new'; parent?: RelatedTask } | { type: 'cancel-new' };

type MovableTask = TaskItem & { status: TaskDetail['status']; relation?: PlannedTask['relation'] };
type MoveIntent = { item: MovableTask; read: Promise<EditorRead | null> };
type MoveMenu = MoveIntent & { origin: HTMLButtonElement; current?: string };
type MoveOption = MoveChoice & { target: MoveTarget };
type ParentUndo = { command: TaskParentCommand; text: string };
type PendingGroup = 'all' | 'due' | 'followUp' | 'focus';
type RowFold = { expanded: boolean; toggle(): void };
type PinStatus = 'visible' | 'hidden' | 'closed';
const pinLifetime = (pin: PinStatus) => pin === 'closed'
  ? { label: '已关闭', action: '打开贴图' } : { label: '已打开', action: '关闭贴图' };
const pinVisibility = (pin: PinStatus) => pin === 'closed' ? undefined : pin === 'visible'
  ? { label: '已显示', action: '隐藏贴图', icon: 'eye' as const }
  : { label: '已隐藏', action: '显示贴图', icon: 'eye-off' as const };
const moveErrors = {
  'stale-classification': '归类已变化，未覆盖现有值。请核对后重新选择目标。',
  'stale-lifecycle': '任务状态已变化或任务已不可用；未执行归类操作。',
  'stale-dataset': '数据集已更换；未执行归类操作。',
  'missing-project': '目标项目已删除或不存在；未执行归类操作。',
  'invalid-command': '归类命令或撤销凭据无效；未执行归类操作。',
};
const parentErrors = {
  'stale-dataset': '数据集已更换，未修改任务关系。',
  'stale-lifecycle': '任务状态已变化或任务已不可用，未修改任务关系。',
  'stale-relation': '任务关系已变化，未覆盖现有关系。请核对后重试。',
  'invalid-parent': '目标不可用或不能作为父任务。任务只支持一级子任务。',
  'invalid-command': '任务关系命令无效，未修改任务关系。',
};
const changedRelation = '任务或关系已变化，未修改任务关系。请刷新后核对。';

interface RowActions {
  disabled: boolean;
  menuOrigin: HTMLButtonElement | undefined;
  pinStatus(id: string): PinStatus;
  togglePin(id: string, name: string): void;
  togglePinVisibility(id: string, name: string): void;
  showMenu(item: MovableTask, origin: HTMLButtonElement): void;
  startDrag(event: PointerEvent<HTMLLIElement>, item: MovableTask): void;
  parentRegion(item: MovableTask): object | undefined;
}

function TaskRow({ item, indented, selected, locked, onSelect, actions, children, fold }: {
  item: MovableTask; selected: boolean; locked: boolean; onSelect(): void;
  actions: RowActions; children: ReactNode; indented?: boolean; fold?: RowFold;
}) {
  const moveButton = useRef<HTMLButtonElement>(null);
  const showMenu = () => { if (!actions.disabled && moveButton.current) actions.showMenu(item, moveButton.current); };
  const pin = actions.pinStatus(item.id);
  const lifetime = pinLifetime(pin), visibility = pinVisibility(pin);
  const foldLabel = fold?.expanded ? '收起子任务' : '展开子任务';
  return <li className="task-row" data-capture-id={item.id}
    data-subtask={indented || undefined} data-group-parent={!!fold || undefined} {...actions.parentRegion(item)}
    data-task-draggable={!actions.disabled || undefined}
    onPointerDown={event => actions.startDrag(event, item)}
    onDragStart={event => event.preventDefault()}
    onContextMenu={event => {
      if (actions.disabled) return;
      event.preventDefault();
      showMenu();
    }}>
     {fold && <button type="button" className="row-fold icon-button flat" disabled={locked}
       aria-expanded={fold.expanded} aria-label={`${foldLabel}：${taskLabel(item)}`} title={foldLabel}
       onClick={fold.toggle}><span className="fold-chevron" aria-hidden="true" /></button>}
    <button className="capture-row" aria-pressed={selected} disabled={locked} onClick={onSelect}>
      <strong title={item.title ?? undefined}>{taskLabel(item)}</strong>
      {children}
    </button>
    <div className="row-actions">
      {item.width !== null && <>
        <button type="button" className="row-pin icon-button flat" disabled={locked}
          data-open={pin !== 'closed'} title={`${lifetime.label} · ${lifetime.action}`}
          aria-label={`${lifetime.action}：${taskLabel(item)}（${lifetime.label}）`}
          onClick={() => actions.togglePin(item.id, lifetime.action)}><Icon name="pin" /></button>
        {visibility && <button type="button" className="row-visibility icon-button flat" disabled={locked}
          title={`${visibility.label} · ${visibility.action}`}
          aria-label={`${visibility.action}：${taskLabel(item)}（${visibility.label}）`}
          onClick={() => actions.togglePinVisibility(item.id, visibility.action)}><Icon name={visibility.icon} /></button>}
      </>}
      <button type="button" ref={moveButton} className="row-move icon-button flat" disabled={actions.disabled}
        title="移动到项目"
        aria-label={`移动到项目：${taskLabel(item)}`} aria-expanded={!!actions.menuOrigin && actions.menuOrigin === moveButton.current}
        aria-controls={actions.menuOrigin && actions.menuOrigin === moveButton.current ? 'task-move-menu' : undefined}
        onClick={showMenu}><Icon name="move" /></button>
    </div>
  </li>;
}

function PlannedRow({ item, ...props }: {
  item: PlannedTask; selected: boolean; locked: boolean; onSelect(): void; actions: RowActions; indented: boolean; fold?: RowFold;
}) {
  return <TaskRow item={item} {...props}>
       <span className="row-summary">{item.projectName ?? '未归类'} · {statusLabel(item.status)}
         {item.plan.priority === 'high' ? ' · 高优先级' : ''}
         {item.relation?.parentId ? ' · 子任务' : !!item.relation?.childCount && ` · ${item.relation.childCount} 项子任务`}</span>
      {(item.plan.dueAt || item.plan.followUpAt || item.plan.focusDate) && <span className="row-summary">
        {item.plan.dueAt && <>截止 {localTime(item.plan.dueAt)} </>}
        {item.plan.followUpAt && <>跟进 {localTime(item.plan.followUpAt)} </>}
        {item.plan.focusDate && <>重点 {item.plan.focusDate}</>}
      </span>}
  </TaskRow>;
}

function Inbox() {
  const [state, setState] = useState<PrototypeState | null>(null);
  const [nativeVisibility, setNativeVisibility] = useState<boolean | null>(null);
  const [inbox, setInbox] = useState<TaskListPage | null>(null);
  const [today, setToday] = useState<TodayBoard | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsReady, setProjectsReady] = useState(false);
  const [projectsError, setProjectsError] = useState('');
  const [managingProjects, setManagingProjects] = useState(false);
  const [view, setView] = useState<AppView>('all');
  const viewRef = useRef<AppView>('all');
  const [route, setRoute] = useState<Route>('workbench');
  const routeRef = useRef<Route>('workbench');
  const homeSelection = useRef<{ id: string | null; detailOpen: boolean } | null>(null);
  const dashboardButton = useRef<HTMLButtonElement>(null);
  const [mainMaximized, setMainMaximized] = useState<boolean | null>(null);
  useEffect(() => {
    let active = true;
    let notified = false;
    const unsubscribe = window.pinTask.onMainWindowMaximizedChanged?.(maximized => {
      notified = true;
      if (active) setMainMaximized(maximized);
    });
    void window.pinTask.readMainWindowMaximized?.().then(maximized => {
      if (active && !notified) setMainMaximized(maximized);
    }).catch(() => {});
    return () => { active = false; unsubscribe?.(); };
  }, []);
  const [projectFilter, setProjectFilter] = useState<string | null>(null);
  const projectRef = useRef<string | null>(null);
  const projectStrip = useProjectStrip();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (searchOpen) searchInput.current?.focus();
  }, [searchOpen]);
  const [taskFilters, setTaskFilters] = useState(emptyTaskFilters);
  const taskFiltersRef = useRef(emptyTaskFilters);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsOpenRef = useRef(false);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const [paneBackSlot, setPaneBackSlot] = useState<HTMLDivElement | null>(null);
  const afterSettings = useRef<TaskNavigation | null>(null);
  const [locateRecycled, setLocateRecycled] = useState<string | null>(null);
  const [locateVersion, setLocateVersion] = useState(0);
  const [dataVersion, setDataVersion] = useState(0);
  const [datasetVersion, setDatasetVersion] = useState(0);
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [density, setDensity] = useState<DesktopSettings['density']>('compact');
  const [navOpen, setNavOpen] = useState(true);
  const [detailOpen, setDetailOpen] = useState(false);
  const detailPane = useRef<HTMLElement>(null);
  const listPane = useRef<HTMLElement>(null);
  const focusDestination = useRef<'list' | 'detail' | 'related' | 'new' | 'settings-button' | 'filters' |
    'dashboard-button' | null>(null);
  const filterToggle = useRef<HTMLButtonElement>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const selectedRef = useRef<string | null>(null);
  const [selectedCompletion, setSelectedCompletion] = useState<CompletionRecord | null>(null);
  const [detail, setDetail] = useState<EditorRead | null>(null);
  const detailRef = useRef<EditorRead | null>(null);
  const editor = useRef<EditorControls | null>(null);
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const [newPlan, setNewPlan] = useState(() => emptyPlan());
  const [newParent, setNewParent] = useState<RelatedTask>();
  const [editorSession, setEditorSession] = useState(0);
  const sessionRef = useRef(0);
  const loadedSession = useRef(-1);
  const [taskRetry, setTaskRetry] = useState(0);
  const [relationRefresh, setRelationRefresh] = useState(0);
  const [taskError, setTaskError] = useState('');
  const [captureNotice, setCaptureNotice] = useState<{ sequence: number; status: PrototypeState['status'];
    text: string; duplicate: PrototypeState['duplicateCapture'] } | null>(null);
  const [forcingCapture, setForcingCapture] = useState(false);
  const forceCaptureInFlight = useRef(false);
  const [pendingNavigation, setPendingNavigation] = useState<Navigation | null>(null);
  const pendingNavigationRef = useRef<Navigation | null>(null);
  const navigating = useRef(false);
  const dirtyRef = useRef(false);
  const [dirty, setDirty] = useState(false);
  const [draftSyncError, setDraftSyncError] = useState('');
  const draftSyncRevision = useRef(0);
  const [editorBusy, setEditorBusy] = useState(false);
  const editorBusyRef = useRef(false);
  const [pendingOperation, setPendingOperation] = useState<string | null>(null);
  const operationRef = useRef<string | null>(null);
  const quitToken = useRef<string | null>(null);
  const [quitPending, setQuitPending] = useState(false);
  const [operationMessage, setOperationMessage, dismissOperation] = useMessage();
  const [operationError, setOperationError, dismissError] = useMessage();
  const [moveMenu, setMoveMenu] = useState<MoveMenu | null>(null);
  const moveFocus = useRef<HTMLElement | null>(null);
  const [undoMove, setUndoMove] = useState<{ command: Extract<ClassificationCommand, { operation: 'undo' }>; text: string } | null>(null);
  const [undoParent, setUndoParent] = useState<ParentUndo | null>(null);
  const [undoRecycle, setUndoRecycle] = useState<LifecycleTarget | null>(null);
  const [confirmRecycle, setConfirmRecycle] = useState<LifecycleTarget | null>(null);
  const [retryMove, setRetryMove] = useState<ClassificationCommand | null>(null);
  const projectDrop = useRef<(transfer: DataTransfer) => boolean>(() => false);
  const [loadError, setLoadError] = useState('');
  const [stateError, setStateError] = useState('');
  const [loadingMore, setLoadingMore] = useState(false);
  const moreRef = useRef(false);
  const moreRevision = useRef(0);
  const loadedTaskCount = useRef(0);
  const [clockDate, setClockDate] = useState(() => localDate());
  const stateRevision = useRef(0);
  const listRevision = useRef(0);
  const projectRevision = useRef(0);
  const detailRevision = useRef(0);
  const lastSequence = useRef<number | null>(null);
  const lastTaskRevision = useRef<number | null>(null);
  const refreshQueued = useRef(false);
  const mounted = useRef(true);
  const editorLocked = editorBusy || !!pendingOperation || quitPending;
  const dataChanging = state?.dataLocation?.phase === 'working' || state?.dataLocation?.phase === 'restart-required';
  const locked = editorLocked || dataChanging;
  const moveDisabled = route !== 'workbench' || locked || !projectsReady || settingsOpen || managingProjects || !!confirmRecycle;
  const projectOrder = useProjectOrder(projects, locked || !projectsReady, saveProjectOrder);
  projectDrop.current = projectOrder.isProjectDrop;
  const pendingGroup = (group: PendingGroup, items: readonly PlannedTask[] = []) =>
    groupTasks(items, id => collapsedGroups.has(`${group}:${id}`));
  const pendingRows = view === 'all' ? pendingGroup('all', inbox?.items) : [];
  const todayRows = {
    due: pendingGroup('due', view === 'today' ? today?.due : undefined),
    followUp: pendingGroup('followUp', view === 'today' ? today?.followUp : undefined),
    focus: pendingGroup('focus', view === 'today' ? today?.focus : undefined),
  };
  const relationRows = (view === 'today' ? [...todayRows.due, ...todayRows.followUp, ...todayRows.focus] : pendingRows)
    .map(row => row.item);
  const relationTargets = new Map(relationRows.filter(item => item.relation).map(item => [item.id, item]));
  const hierarchyEnabled = !!window.pinTask.setTaskParent && relationTargets.size > 0;
  function liveRelationSource(item: MovableTask) {
    const source = hierarchyEnabled ? relationTargets.get(item.id) : undefined;
    return source && source.relation.revision === item.relation?.revision ? source : undefined;
  }
  function acceptsDrop(item: MovableTask, target: TaskDropTarget) {
    if (target.kind === 'project') return true;
    const source = liveRelationSource(item);
    if (!source) return false;
    if (target.taskId === null) return canSetParent(source, null);
    const parent = relationTargets.get(target.taskId);
    return !!parent && canSetParent(source, parent);
  }
  const taskDrag = useTaskDrag({
    disabled: moveDisabled || nativeVisibility === false,
    activate(item: MovableTask) {
      if (operationRef.current || editorBusyRef.current || navigating.current || quitToken.current) return null;
      setMoveMenu(null);
      return moveIntent(item);
    },
    accepts: acceptsDrop,
    parentInvalidated() { setOperationError(changedRelation); },
    drop(intent, target) {
      if (target.kind === 'project') void classify({ intent, target });
      else void changeParent({ intent, parent: target.taskId === null ? null : relationTargets.get(target.taskId)! });
    },
  });
  const clearDrag = taskDrag.cancel;
  const taskDragging = !!taskDrag.preview;
  const splitter = useProjectSplitter(!navOpen || locked || settingsOpen || route !== 'workbench' || taskDragging);

  const clearPendingNavigation = useCallback(() => {
    pendingNavigationRef.current = null;
    setPendingNavigation(null);
  }, []);

  const reportDirty = useCallback((value: boolean) => {
    if (dirtyRef.current === value) return;
    dirtyRef.current = value;
    setDirty(value);
    const revision = ++draftSyncRevision.current;
    void window.pinTask.setTaskDraftDirty(value).then(() => {
      if (mounted.current && revision === draftSyncRevision.current) setDraftSyncError('');
    }).catch(reason => {
      console.error('PinTask task draft guard unavailable', reason);
      if (mounted.current && revision === draftSyncRevision.current) setDraftSyncError('无法同步未保存状态；请保存编辑后再退出。');
    });
  }, []);

  const flushEditor = useCallback(async () => editor.current?.flush() ?? !dirtyRef.current, []);

  const readProjects = useCallback(async (): Promise<Project[] | null> => {
    const revision = ++projectRevision.current;
    try {
      const next = await window.pinTask.readProjects();
      if (!mounted.current || revision !== projectRevision.current) return null;
      setProjects(next);
      setProjectsReady(true);
      setProjectsError('');
      return next;
    } catch (reason) {
      console.error('PinTask projects unavailable', reason);
      if (mounted.current && revision === projectRevision.current) setProjectsError('无法读取项目，请重试；不把原项目自动改为未归类。');
      return null;
    }
  }, []);

  const selectFirst = useCallback((id: string | null) => {
    if (selectedRef.current || dirtyRef.current || creatingRef.current || editorBusyRef.current || operationRef.current) return;
    selectedRef.current = id;
    setSelected(id);
  }, []);

  const reloadList = useCallback(async (): Promise<boolean> => {
    if (routeRef.current !== 'workbench') return true;
    const revision = ++listRevision.current;
    moreRevision.current++;
    moreRef.current = false;
    setLoadingMore(false);
    const currentView = viewRef.current;
    const projectId = projectRef.current;
    try {
      if (currentView === 'today') {
        // Global Today has no project parameter. Duplicate membership is intentionally preserved.
        const board = await window.pinTask.readToday();
        if (!mounted.current || revision !== listRevision.current) return false;
        setToday(board);
        selectFirst(board.due[0]?.id ?? board.followUp[0]?.id ?? board.focus[0]?.id ?? null);
      } else {
        const request = { view: currentView, projectId, filters: taskFiltersRef.current } as const;
        const count = loadedTaskCount.current;
        let page = await window.pinTask.readTaskPage(request, null);
        const items = new Map(page.items.map(item => [item.id, item]));
        const cursors = new Set<string>();
        while (items.size < count && page.nextCursor && mounted.current && revision === listRevision.current) {
          const cursor = page.nextCursor;
          if (cursors.has(cursor)) break;
          cursors.add(cursor);
          page = await window.pinTask.readTaskPage(request, cursor);
          for (const item of page.items) items.set(item.id, item);
        }
        if (!mounted.current || revision !== listRevision.current) return false;
        setInbox({ ...page, items: [...items.values()] });
        loadedTaskCount.current = items.size;
        selectFirst(page.items[0]?.id ?? null);
      }
      setLoadError('');
      return true;
    } catch (reason) {
      console.error('PinTask task list unavailable', reason);
      if (mounted.current && revision === listRevision.current) setLoadError('无法读取任务列表，请重试或检查本地存储。');
      return false;
    }
  }, [selectFirst]);

  const refresh = useCallback(async (force = false) => {
    if (operationRef.current) { refreshQueued.current = true; return; }
    const revision = ++stateRevision.current;
    try {
      const next = await window.pinTask.readState();
      if (!mounted.current || revision !== stateRevision.current || operationRef.current) return;
      const captured = next.captureSequence !== (lastSequence.current ?? 0);
      const changed = lastTaskRevision.current !== next.taskRevision;
      lastSequence.current = next.captureSequence;
      lastTaskRevision.current = next.taskRevision;
      setState(next);
      setStateError('');
      if (next.status === 'ready' || next.status === 'storage-error') setCaptureNotice(null);
      else if (captured) {
        setCaptureNotice({ sequence: next.captureSequence, status: next.status, duplicate: next.duplicateCapture,
          text: next.duplicateCapture?.recycled ? '这张图片对应的任务在回收站，未恢复或新建。' :
            next.status === 'saved' ? '截图已收录到全部待办。当前编辑保持不变。' : messages[next.status] });
      } else {
        setCaptureNotice(current => current?.duplicate && current.duplicate.token !== next.duplicateCapture?.token ? null : current);
      }
      if (next.status === 'storage-error') {
        listRevision.current++;
        setLoadError(messages['storage-error']);
        return;
      }
      if (next.dataLocation?.phase === 'working' || next.dataLocation?.phase === 'restart-required') return;
      if (force || captured || changed) {
        await reloadList();
        if (changed && !operationRef.current) await readProjects();
      }
    } catch (reason) {
      console.error('PinTask state unavailable', reason);
      if (mounted.current && revision === stateRevision.current) setStateError('无法读取应用状态，请重试或重启 PinTask。');
    }
  }, [readProjects, reloadList]);

  const resetDetail = useCallback(() => {
    detailRevision.current++;
    loadedSession.current = -1;
    detailRef.current = null;
    setDetail(null);
    setTaskError('');
  }, []);

  const changeRoute = useCallback((next: Route) => {
    routeRef.current = next;
    setRoute(next);
  }, []);

  const performNavigation = useCallback((action: Navigation, discard = false, verified?: EditorRead) => {
    if (editorBusyRef.current || operationRef.current || quitToken.current) return;
    clearDrag();
    setMoveMenu(null);
    setConfirmRecycle(null);
    clearPendingNavigation();
    reportDirty(false);
    if (action.type === 'settings') {
      if (discard) {
        resetDetail();
        setEditorSession(++sessionRef.current);
        if (creatingRef.current) { creatingRef.current = false; setCreating(false); }
        setNewParent(undefined);
      }
      settingsOpenRef.current = true;
      setLocateRecycled(action.recycleId ?? null);
      setSettingsOpen(true);
      return;
    }
    if (action.type === 'back-to-list') {
      if (discard) {
        resetDetail();
        setEditorSession(++sessionRef.current);
        if (creatingRef.current) { creatingRef.current = false; setCreating(false); }
        setNewParent(undefined);
      }
      focusDestination.current = 'list';
      setDetailOpen(false);
      return;
    }
    if (action.type === 'dashboard' || action.type === 'dashboard-back') {
      const current = routeRef.current;
      if (action.type === 'dashboard' && current === 'workbench') {
        homeSelection.current = { id: selectedRef.current, detailOpen };
        listRevision.current++;
        moreRevision.current++;
        moreRef.current = false;
        setLoadingMore(false);
      }
      const next = action.type === 'dashboard-back' && current === 'dashboard' ? 'workbench' : 'dashboard';
      const home = next === 'workbench' ? homeSelection.current : null;
      if (next === 'workbench') homeSelection.current = null;
      changeRoute(next);
      resetDetail();
      setEditorSession(++sessionRef.current);
      creatingRef.current = false;
      setCreating(false);
      setNewParent(undefined);
      selectedRef.current = home?.id ?? null;
      setSelected(selectedRef.current);
      setSelectedCompletion(null);
      setDetailOpen(!!home?.id && home.detailOpen);
      focusDestination.current = next === 'workbench' ? 'dashboard-button' : null;
      if (next === 'workbench') void reloadList();
      return;
    }
    const previousRoute = routeRef.current;
    if (action.type === 'select' && previousRoute === 'dashboard' && action.event) {
      changeRoute('dashboard-editor');
    } else if (action.type === 'select' && (previousRoute === 'dashboard' ||
               (previousRoute === 'dashboard-editor' && action.external))) {
      homeSelection.current = null;
      changeRoute('workbench');
    }
    setDetailOpen(action.type === 'select' || action.type === 'new');
    const narrow = window.matchMedia('(max-width: 850px)').matches;
    focusDestination.current = action.type === 'new' ? 'new'
      : action.type === 'select' && (action.link || previousRoute !== 'workbench') ? 'related'
      : !narrow ? null : action.type === 'select' ? 'detail' : 'list';
    if (action.type === 'task-filter') {
      focusDestination.current = document.activeElement?.closest('#queue-filter-panel') ? 'filters' : null;
    } else if ((action.type === 'view' || action.type === 'project') && document.activeElement?.closest('.project-chips')) {
      focusDestination.current = null;
    }
    sessionRef.current++;
    setEditorSession(sessionRef.current);
    resetDetail();
    if (verified && action.type === 'select') {
      detailRef.current = verified;
      loadedSession.current = sessionRef.current;
      setDetail(verified);
    }
    creatingRef.current = action.type === 'new';
    setCreating(creatingRef.current);
    setNewParent(action.type === 'new' ? action.parent : undefined);
    selectedRef.current = action.type === 'select' ? action.id : null;
    setSelected(selectedRef.current);
    setSelectedCompletion(action.type === 'select' ? action.event ?? null : null);
    if (previousRoute !== 'workbench' && routeRef.current === 'workbench') void reloadList();
    if (action.type === 'new') {
      setNewPlan(emptyPlan(viewRef.current === 'today' ? null : projectRef.current || null));
    } else if (action.type === 'view' || action.type === 'project' || action.type === 'task-filter') {
      if (action.type === 'view') {
        viewRef.current = action.view; setView(action.view);
        projectRef.current = null; setProjectFilter(null);
      }
      if (action.type === 'project') {
        viewRef.current = 'all'; setView('all');
        projectRef.current = action.projectId; setProjectFilter(action.projectId);
      }
      if (action.type === 'task-filter') {
        taskFiltersRef.current = action.filters;
        setTaskFilters(action.filters);
      }
      setFiltersOpen(false);
      loadedTaskCount.current = 0;
      setInbox(null);
      setToday(null);
      void reloadList();
    }
  }, [changeRoute, clearDrag, clearPendingNavigation, detailOpen, reloadList, reportDirty, resetDetail]);

  const navigate = useCallback((action: Navigation, discard = false) => {
    if (editorBusyRef.current || operationRef.current || quitToken.current) return;
    const captureDraft = () => {
      const currentEditor = editor.current;
      const version = currentEditor?.draftVersion();
      const session = sessionRef.current;
      return () => sessionRef.current === session && editor.current === currentEditor && currentEditor?.draftVersion() === version;
    };
    const actionDraftMatches = captureDraft();
    pendingNavigationRef.current = action;
    if (navigating.current) return;
    if ((!editor.current && !dirtyRef.current) && (action.type !== 'select' || (!action.target && !action.link && !action.event)) &&
        (action.type !== 'new' || !action.parent)) {
      performNavigation(action, discard); return;
    }
    navigating.current = true;
    void (async () => {
      try {
        const ok = discard || await flushEditor();
        while (mounted.current && pendingNavigationRef.current) {
          const latest = pendingNavigationRef.current;
          const confirmedDiscard = discard && latest === action;
          let mayDiscard = confirmedDiscard && actionDraftMatches();
          if (!ok || (dirtyRef.current && !mayDiscard) || editorBusyRef.current || operationRef.current || quitToken.current) {
            setPendingNavigation(latest); return;
          }
          let verified: EditorRead | undefined;
          let next = latest;
          const target = latest.type === 'select' ? latest.target : latest.type === 'new' ? latest.parent?.target : undefined;
          const link = latest.type === 'select' ? latest.link : undefined;
          if (target || link || (latest.type === 'select' && latest.event)) {
            const cancelChildDraft = latest.type === 'select' && latest.cancelChildDraft;
            const lookupDraftMatches = confirmedDiscard || cancelChildDraft
              ? latest === action ? actionDraftMatches : captureDraft() : undefined;
            const session = sessionRef.current;
            const id = latest.type === 'select' ? latest.id : target!.taskId;
            const ownerRead = link ? await window.pinTask.readTaskEditor(link.owner.taskId).catch(() => null) : null;
            const current = await window.pinTask.readTaskEditor(id).catch(() => null);
            if (!mounted.current || quitToken.current) return;
            if (pendingNavigationRef.current !== latest) continue;
            if (sessionRef.current !== session) { clearPendingNavigation(); return; }
            // Both the parent return and the missing-parent fallback leave the draft.
            mayDiscard = confirmedDiscard && actionDraftMatches();
            if ((lookupDraftMatches && !lookupDraftMatches()) || (dirtyRef.current && !mayDiscard) ||
                editorBusyRef.current || operationRef.current) {
              setPendingNavigation(latest); return;
            }
            const head = current?.snapshot;
            const ownerRelation = ownerRead?.snapshot?.relation;
            const validLink = !link || (matchesTarget(ownerRead, link.owner) && current?.epoch === link.owner.epoch &&
              (link.kind === 'parent' ? ownerRelation?.parentId === id && ownerRelation.revision === link.revision &&
                head?.relation?.parentId === null : ownerRelation?.parentId === null &&
                head?.relation?.parentId === link.owner.taskId && head.relation.revision === link.revision));
            if (!head || head.task.id !== id || (target && !matchesTarget(current, target)) || !validLink ||
                (latest.type === 'new' && head.relation?.parentId !== null)) {
              if (cancelChildDraft) {
                performNavigation({ type: 'cancel-new' }, mayDiscard);
                setOperationMessage('父任务已不可用，已返回列表。');
                return;
              }
              clearPendingNavigation();
              setOperationMessage(latest.type === 'new' ? '父任务已变化或不可用，未打开新建子任务。' :
                '任务或关系已变化，未切换。');
              return;
            }
            if (latest.type === 'new') next = { ...latest, parent: { target: target!, label: taskLabel(head.task) } };
            else verified = current!;
          }
          performNavigation(next, mayDiscard, verified);
          return;
        }
      } catch (reason) {
        console.error('PinTask navigation drain failed', reason);
        if (mounted.current) setPendingNavigation(pendingNavigationRef.current);
      } finally { navigating.current = false; }
    })();
  }, [clearPendingNavigation, flushEditor, performNavigation, setOperationMessage]);

  function offerDiscard() {
    if (!editor.current?.canDiscard() || navigating.current || locked) return;
    const action: Navigation = selectedRef.current ? { type: 'select', id: selectedRef.current, event: selectedCompletion ?? undefined }
      : cancelNewAction();
    pendingNavigationRef.current = action;
    setPendingNavigation(action);
  }

  function cancelNewAction(): Navigation {
    return newParent ? { type: 'select', id: newParent.target.taskId, target: newParent.target, cancelChildDraft: true }
      : { type: 'cancel-new' };
  }

  const notificationNavigate = useRef(navigate);
  notificationNavigate.current = navigate;
  const canCreateRef = useRef(false);
  const canCreate = projectsReady && !!state && state.status !== 'storage-error';
  canCreateRef.current = canCreate;

  function closeSettings() {
    settingsOpenRef.current = false;
    setSettingsOpen(false);
    const action = afterSettings.current;
    afterSettings.current = null;
    focusDestination.current = routeRef.current === 'dashboard' ? null
      : routeRef.current === 'dashboard-editor' ? 'related' : 'settings-button';
    if (action) navigate(action);
  }

  useLayoutEffect(() => {
    if (settingsOpen) return;
    if ((focusDestination.current === 'new' || focusDestination.current === 'related') && !detail && !taskError) return;
    if (focusDestination.current === 'detail' && (!detail || !projectsReady) && !taskError) return;
    const targets = {
      list: listPane.current?.querySelector<HTMLElement>('.capture-row[aria-pressed="true"]') ??
        listPane.current?.querySelector<HTMLElement>('#inbox-heading'),
      detail: detailPane.current?.querySelector<HTMLElement>('.back-to-list'),
      related: detailPane.current?.querySelector<HTMLElement>('#editor-heading, #retry-task'),
      new: detailPane.current?.querySelector<HTMLElement>('#task-title, #retry-task'),
      'settings-button': settingsButton.current,
      filters: filterToggle.current,
      'dashboard-button': dashboardButton.current,
    };
    if (focusDestination.current) targets[focusDestination.current]?.focus();
    focusDestination.current = null;
  });

  useLayoutEffect(() => {
    if (moveMenu && (locked || !moveMenu.origin.isConnected)) {
      moveFocus.current = moveMenu.origin;
      setMoveMenu(null);
    }
  });
  useLayoutEffect(() => {
    if (locked || !moveFocus.current) return;
    const origin = moveFocus.current;
    moveFocus.current = null;
    if (origin.isConnected && !origin.matches(':disabled')) origin.focus();
    else listPane.current?.querySelector<HTMLElement>('#inbox-heading')?.focus();
  });

  useEffect(() => {
    const denyOutsideTarget = (event: DragEvent) => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
    };
    const rejectExternalDrop = (event: DragEvent) => {
      event.preventDefault();
      if (!event.dataTransfer || !projectDrop.current(event.dataTransfer)) event.stopPropagation();
    };
    window.addEventListener('dragover', denyOutsideTarget);
    window.addEventListener('drop', rejectExternalDrop, true);
    return () => {
      window.removeEventListener('dragover', denyOutsideTarget);
      window.removeEventListener('drop', rejectExternalDrop, true);
    };
  }, []);

  useEffect(() => {
    let active = true;
    void window.pinTask.readSettings().then(result => {
      if (active && !settingsOpenRef.current) setDensity(result.requested.density);
    }).catch(reason => console.error('PinTask appearance unavailable', reason));
    const unsubscribeState = window.pinTask.onStateChanged(() => void refresh());
    const unsubscribeVisibility = window.pinTask.onMainVisibilityChanged(setNativeVisibility);
    const unsubscribeSettings = window.pinTask.onSettingsRequested(() => {
      if (settingsOpenRef.current) return;
      if (editorBusyRef.current || operationRef.current || quitToken.current || document.querySelector('dialog[open]')) {
        setOperationMessage('当前操作完成后，请再次打开设置。');
        return;
      }
      notificationNavigate.current({ type: 'settings' });
    });
    const unsubscribeTask = window.pinTask.onTaskRequested((id, target) => {
      if (editorBusyRef.current || operationRef.current || quitToken.current || navigating.current ||
           (routeRef.current !== 'dashboard' && document.querySelector('dialog[open]'))) {
        setOperationMessage('收到提醒任务打开请求；当前操作进行中，未切换或丢弃编辑。请完成操作后从今日关注查看。');
        return;
      }
      if (settingsOpenRef.current) {
        afterSettings.current = { type: 'select', id, target, external: true };
        setOperationMessage('有任务打开请求；返回工作台时将定位该任务。');
        return;
      }
      notificationNavigate.current({ type: 'select', id, target, external: true });
    });
    const unsubscribeQuit = window.pinTask.onEditorQuitRequested(token => {
      quitToken.current = token;
      setQuitPending(true);
      void (async () => {
        let drained = false;
        try {
          drained = !editorBusyRef.current && !operationRef.current && await flushEditor();
          if (quitToken.current !== token) return;
          if (drained) await window.pinTask.setTaskDraftDirty(false);
        } catch { drained = false; }
        if (quitToken.current === token) {
          await window.pinTask.acknowledgeEditorQuit(token, drained ? 'drained' : 'blocked');
        }
      })().catch(reason => console.error('PinTask quit acknowledgement failed', reason));
    });
    const unsubscribeQuitCancelled = window.pinTask.onEditorQuitCancelled(token => {
      if (quitToken.current !== token) return;
      quitToken.current = null;
      setQuitPending(false);
    });
    void readProjects();
    void refresh(true);
    const guard = (event: BeforeUnloadEvent) => {
      if (dirtyRef.current || editorBusyRef.current || operationRef.current) { event.preventDefault(); event.returnValue = ''; }
    };
    const workbenchKey = (event: KeyboardEvent) => {
      if (routeRef.current === 'dashboard' || settingsOpenRef.current || document.querySelector('dialog[open]') ||
          event.defaultPrevented || !event.ctrlKey || event.altKey || event.metaKey ||
          event.shiftKey || event.isComposing || event.keyCode === 229) return;
      const key = event.key.toLowerCase();
      if (key !== 's' && key !== 'n') return;
      event.preventDefault();
      if (event.repeat || editorBusyRef.current || operationRef.current || quitToken.current) return;
      if (key === 's') void editor.current?.save().catch(reason => console.error('PinTask keyboard save failed', reason));
      else if (routeRef.current === 'workbench' && canCreateRef.current && !creatingRef.current) notificationNavigate.current({ type: 'new' });
    };
    const tick = () => {
      if (document.visibilityState !== 'visible') return;
      setClockDate(localDate());
      if (routeRef.current === 'workbench' && viewRef.current === 'today') void refresh(true);
    };
    const timer = window.setInterval(tick, 30000);
    window.addEventListener('beforeunload', guard);
    window.addEventListener('keydown', workbenchKey);
    window.addEventListener('focus', tick);
    document.addEventListener('visibilitychange', tick);
    return () => {
      mounted.current = false;
      active = false;
      unsubscribeState(); unsubscribeVisibility(); unsubscribeSettings(); unsubscribeTask(); unsubscribeQuit(); unsubscribeQuitCancelled();
      window.clearInterval(timer);
      window.removeEventListener('beforeunload', guard);
      window.removeEventListener('keydown', workbenchKey);
      window.removeEventListener('focus', tick);
      document.removeEventListener('visibilitychange', tick);
      stateRevision.current++; listRevision.current++; projectRevision.current++;
      detailRevision.current++; moreRevision.current++;
    };
  }, [flushEditor, readProjects, refresh, setOperationMessage]);

  useEffect(() => {
    if ((!selected && !creating) || operationRef.current ||
        (detailRef.current && loadedSession.current === editorSession &&
          (detailRef.current.snapshot?.task.id ?? null) === selected)) return;
    const revision = ++detailRevision.current;
    void window.pinTask.readTaskEditor(selected).then(next => {
      if (selected !== null && !next.snapshot) throw new Error('Task is unavailable');
      if (next.snapshot) inputsFor(next.snapshot.plan);
      if (!mounted.current || revision !== detailRevision.current || selectedRef.current !== selected ||
          sessionRef.current !== editorSession || dirtyRef.current || editorBusyRef.current || operationRef.current) return;
      detailRef.current = next;
      loadedSession.current = editorSession;
      setDetail(next);
      setTaskError('');
    }).catch(reason => {
      console.error('PinTask task detail or plan unavailable', reason);
      if (mounted.current && revision === detailRevision.current) {
        setTaskError('无法完整读取任务及计划，请重试；在两者都读到之前不会打开编辑表单。');
      }
    });
    return () => { detailRevision.current++; };
  }, [selected, creating, editorSession, taskRetry, pendingOperation]);

  useEffect(() => {
    const current = detailRef.current;
    const head = current?.snapshot;
    const controls = editor.current;
    if (!head || !controls || !selected || head.task.id !== selected || dirty || locked) return;
    let active = true;
    void window.pinTask.readTaskEditor(selected).then(next => {
      if (!active || detailRef.current !== current || editor.current !== controls || dirtyRef.current ||
          editorBusyRef.current || operationRef.current || quitToken.current || navigating.current ||
          next.epoch !== current.epoch || !next.snapshot ||
          next.snapshot.revisions.lifecycle_revision !== head.revisions.lifecycle_revision ||
          (next.snapshot.revisions.revision <= head.revisions.revision &&
            next.snapshot.relation?.revision === head.relation?.revision &&
            next.snapshot.relation?.childCount === head.relation?.childCount) || !controls.refreshClean(next)) return;
      detailRef.current = next;
      setDetail(next);
    }).catch(error => console.error('PinTask task detail refresh failed', error));
    return () => { active = false; };
  }, [state?.taskRevision, selected, dirty, locked]);

  const task = detail?.snapshot?.task;
  function editorOperation(busy: boolean) {
    editorBusyRef.current = busy;
    setEditorBusy(busy);
    if (busy) clearPendingNavigation();
  }

  function savedTask(snapshot: EditorSnapshot, message: string, operation: EditorCommand['operation']) {
    const saved = snapshot.task;
    detailRevision.current++;
    creatingRef.current = false;
    setCreating(false);
    setNewParent(undefined);
    selectedRef.current = saved.id;
    setSelected(saved.id);
    const next = { epoch: detailRef.current!.epoch, snapshot };
    detailRef.current = next;
    loadedSession.current = sessionRef.current;
    setDetail(next);
    if (message) setOperationMessage(message);
    setTaskError('');
    if (operation === 'reopen' && saved.status !== 'done') {
      setSelectedCompletion(null);
    }
    void reloadList();
    void refresh();
  }

  async function loadMore() {
    if (routeRef.current !== 'workbench' || moreRef.current || editorBusyRef.current || operationRef.current) return;
    const currentView = viewRef.current;
    const cursor = inbox?.nextCursor;
    if (!cursor || currentView === 'today') return;
    const revision = listRevision.current;
    const moreToken = ++moreRevision.current;
    moreRef.current = true;
    setLoadingMore(true);
    setLoadError('');
    try {
      const page = await window.pinTask.readTaskPage({ view: currentView, projectId: projectRef.current,
        filters: taskFiltersRef.current }, cursor);
      if (!mounted.current || revision !== listRevision.current || moreToken !== moreRevision.current) return;
      if (inbox?.nextCursor === cursor) {
        loadedTaskCount.current = new Set([...inbox.items, ...page.items].map(item => item.id)).size;
      }
      setInbox(current => current?.nextCursor === cursor
        ? { ...page, items: [...current.items, ...page.items.filter(item => !current.items.some(old => old.id === item.id))] } : current);
    } catch (reason) {
      console.error('PinTask page unavailable', reason);
      if (mounted.current && revision === listRevision.current) setLoadError('无法加载更多记录，请重试。');
    } finally {
      if (mounted.current && moreToken === moreRevision.current) { moreRef.current = false; setLoadingMore(false); }
    }
  }

  function beginOperation(name: string): boolean {
    if (operationRef.current || editorBusyRef.current || navigating.current || quitToken.current) return false;
    clearDrag();
    setMoveMenu(null);
    operationRef.current = name;
    setPendingOperation(name);
    clearPendingNavigation();
    stateRevision.current++;
    listRevision.current++;
    projectRevision.current++;
    detailRevision.current++;
    moreRevision.current++;
    moreRef.current = false;
    setLoadingMore(false);
    setOperationMessage('');
    setOperationError('');
    return true;
  }

  function endOperation() {
    operationRef.current = null;
    if (!mounted.current) return;
    setPendingOperation(null);
    if (refreshQueued.current) { refreshQueued.current = false; void refresh(true); }
  }

  async function changeChildStatus(owner: LifecycleTarget, child: PlannedTask) {
    const operation = child.status === 'done' ? 'reopen' : 'complete';
    const name = operation === 'complete' ? '完成子任务' : '重新打开子任务';
    const status = operation === 'complete' ? 'done' : 'todo';
    if (locked || settingsOpen || confirmRecycle || !beginOperation(name)) return;
    let writing = false;
    try {
      if (!await flushEditor() || dirtyRef.current) {
        setOperationError(`当前草稿尚未保存，未执行${name}。请先保存草稿；不会丢弃输入。`);
        return;
      }
      if (!mounted.current || quitToken.current) return;
      const [parentRead, childRead] = await Promise.all([
        window.pinTask.readTaskEditor(owner.taskId), window.pinTask.readTaskEditor(child.id),
      ]);
      if (!mounted.current || quitToken.current) return;
      const head = childRead.snapshot;
      if (selectedRef.current !== owner.taskId || !matchesTarget(detailRef.current, owner) ||
          !matchesTarget(parentRead, owner) || parentRead.snapshot?.relation?.parentId !== null ||
          childRead.epoch !== owner.epoch || head?.task.id !== child.id || head.task.status !== child.status ||
          head.relation?.parentId !== owner.taskId || head.relation.revision !== child.relation.revision) {
        setOperationError(`任务状态、关系或数据集已变化，未执行${name}。请核对已保存状态。`);
        return;
      }
      // This write targets only the child; never apply its receipt to the parent's editor.
      const command: EditorCommand = { epoch: childRead.epoch, taskId: child.id, mutationId: crypto.randomUUID(),
        version: 1, operation, patch: {}, expected: { lifecycle_revision: head.revisions.lifecycle_revision } };
      writing = true;
      const result = await window.pinTask.writeTaskEditor(command);
      if (!mounted.current) return;
      if (result.kind !== 'committed') {
        setOperationError(result.kind === 'stale-dataset' || result.kind === 'stale-lifecycle'
          ? `子任务状态或数据集已变化，未执行${name}。请核对已保存状态。`
          : `未能${name}。请检查任务及本地存储后重试。`);
        return;
      }
      if (result.version !== command.version || result.head.task.id !== child.id || result.head.task.status !== status) {
        throw new Error('Unexpected child status receipt');
      }
      setOperationMessage(operation === 'complete' ? '子任务已完成。' : '子任务已重新打开；旧完成记录仍保留。');
    } catch (reason) {
      console.error('PinTask child status change could not be confirmed', reason);
      setOperationError(writing ? `${name}未获确认；请先核对已保存状态，再决定是否重试。` :
        `无法读取任务状态，未执行${name}。请重试读取。`);
    } finally {
      if (mounted.current) setRelationRefresh(value => value + 1);
      refreshQueued.current = true;
      endOperation();
    }
  }

  async function recycleOperation(operation: 'recycle' | 'restore', target: LifecycleTarget): Promise<boolean> {
    const name = operation === 'recycle' ? '移入回收站' : '恢复回收任务';
    if (!beginOperation(name)) return false;
    try {
      if (!await flushEditor()) {
        setOperationError(`当前草稿尚未保存，未执行${name}。请先修正或保存草稿；不会丢弃输入。`);
        return false;
      }
      if (quitToken.current) return false;
      await window.pinTask.setTaskDraftDirty(false);
      if (quitToken.current) return false;
      const result = await window.pinTask.changeRecycle(operation, target);
      if (result.kind !== 'recycled' && result.kind !== 'restored') {
        setOperationError('任务或数据集已变化，未执行回收操作。请刷新后核对。');
        setUndoRecycle(current => current?.taskId === target.taskId && current.lifecycle === target.lifecycle ? null : current);
        refreshQueued.current = true;
        return false;
      }
      if (result.kind === 'recycled') {
        setUndoRecycle(result.target);
        setUndoMove(current => current?.command.move.taskId === target.taskId ? null : current);
        setUndoParent(current => current?.command.taskId === target.taskId ||
          current?.command.parent?.taskId === target.taskId ? null : current);
        setRetryMove(current => (current?.operation === 'undo' ? current.move.taskId : current?.taskId) === target.taskId ? null : current);
        if (selectedRef.current === target.taskId) {
          resetDetail();
          setEditorSession(++sessionRef.current);
          selectedRef.current = null; setSelected(null); setSelectedCompletion(null);
          setDetailOpen(false);
          if (routeRef.current === 'dashboard-editor') {
            changeRoute('dashboard');
            focusDestination.current = null;
          } else focusDestination.current = 'list';
        }
      } else {
        setUndoRecycle(current => current?.taskId === target.taskId ? null : current);
      }
      if (result.kind === 'restored') setOperationMessage('任务已恢复原状态。原时间保留，提醒未启用。');
      setConfirmRecycle(null);
      refreshQueued.current = true;
      return true;
    } catch (reason) {
      console.error('PinTask recycle operation unconfirmed', reason);
      setOperationError(`${name}未获确认，请刷新并核对回收站后再操作。`);
      refreshQueued.current = true;
      return false;
    } finally { endOperation(); }
  }

  async function emptyRecycle(): Promise<EmptyRecycleResult> {
    const blocked: EmptyRecycleResult = { kind: 'failed', count: 0, message: '请等待当前操作结束，再清空回收站。' };
    if (dataChanging || !beginOperation('清空回收站')) return blocked;
    let invoked = false;
    try {
      if (!await flushEditor() || dirtyRef.current) {
        return { kind: 'failed', count: 0, message: '当前草稿尚未保存。请先保存或明确放弃草稿；未清空回收站。' };
      }
      if (quitToken.current) return blocked;
      await window.pinTask.setTaskDraftDirty(false);
      if (quitToken.current) return blocked;
      invoked = true;
      const result = await window.pinTask.emptyRecycleBin();
      if (result.kind === 'emptied') {
        setUndoRecycle(null);
        setUndoMove(null);
        setUndoParent(null);
        setRetryMove(null);
        setConfirmRecycle(null);
        setLocateRecycled(null);
        afterSettings.current = null;
        setCaptureNotice(notice => notice?.duplicate?.recycled ? null : notice);
        resetDetail();
        setEditorSession(++sessionRef.current);
      }
      return result;
    } catch (reason) {
      console.error('PinTask recycle purge unconfirmed', reason);
      return { kind: 'failed', count: 0, message: invoked
        ? '未确认清空结果，请先刷新并核对回收站，勿直接重试。'
        : '无法确认草稿已保存；未开始清空回收站。' };
    } finally {
      setDataVersion(value => value + 1);
      refreshQueued.current = true;
      endOperation();
    }
  }

  function moveIntent(item: MovableTask): MoveIntent {
    const selected = detailRef.current;
    // Capture the rendered editor base before the drain. A concurrent change
    // to the same group must conflict rather than silently becoming the baseline.
    const read = selected?.snapshot?.task.id === item.id ? Promise.resolve(selected)
      : window.pinTask.readTaskEditor(item.id).catch(reason => {
        console.error('PinTask move target snapshot unavailable', reason);
        return null;
      });
    return { item, read };
  }

  function applyMoveHead(read: EditorRead) {
    if (!read.snapshot || read.snapshot.task.id !== selectedRef.current) return true;
    if (editor.current && !editor.current.applyAfterFlush(read)) return false;
    detailRef.current = read;
    loadedSession.current = sessionRef.current;
    setDetail(read);
    setTaskError('');
    return true;
  }

  async function classify(input: { intent: MoveIntent; target: MoveTarget } | ClassificationCommand) {
    const isMove = 'intent' in input || input.operation === 'move';
    const name = isMove ? '移动任务' : '撤销移动';
    if (!beginOperation(name)) return;
    let command: ClassificationCommand | null = null;
    try {
      if (!await flushEditor()) {
        setOperationError(`当前草稿尚未保存，未执行${name}。请先修正或保存草稿，再重试；不会丢弃输入。`);
        return;
      }
      if (quitToken.current) return;
      command = 'intent' in input ? moveCommand(await input.intent.read, input.intent.item.id, crypto.randomUUID(), input.target) : input;
      if (!command) { setOperationError('无法读取要移动的任务，未执行移动。请重试读取。'); return; }
      if (quitToken.current) return;
      const request = command.operation === 'undo' ? command.move : command;
      const result = await window.pinTask.classifyTask(command);
      if (result.kind !== 'committed' && result.kind !== 'unchanged') {
        setRetryMove(null);
        setOperationError(moveErrors[result.kind]);
        if (!isMove) setUndoMove(null);
        if (result.kind === 'stale-classification' || result.kind === 'stale-lifecycle' || result.kind === 'missing-project') {
          refreshQueued.current = true;
          if (result.kind === 'missing-project') await readProjects();
          if (selectedRef.current === request.taskId) {
            try {
              const latest = await window.pinTask.readTaskEditor(request.taskId);
              if (latest.epoch === request.epoch) applyMoveHead(latest);
            } catch (reason) { console.error('PinTask could not refresh classification conflict', reason); }
          }
        }
        return;
      }
      if (result.head.task.id !== request.taskId || (result.kind === 'committed' &&
          (result.operation !== command.operation || result.mutationId !== command.mutationId))) {
        throw new Error('Unexpected classification receipt');
      }
      setRetryMove(null);
      const { target } = request;
      const destination = target.projectId === null ? '未归类' : projects.find(project => project.id === target.projectId)?.name ?? '目标项目';
      const text = result.kind === 'unchanged' ? '任务已在该目标，无需移动。'
        : isMove ? `已将「${taskLabel(result.head.task)}」移动到「${destination}」。` : '已撤销移动。';
      if (result.kind === 'committed') {
        setUndoMove(result.undo ? { command: { operation: 'undo', mutationId: crypto.randomUUID(), move: result.undo }, text } : null);
      }
      if (result.kind === 'unchanged' || !result.undo) setOperationMessage(text);
      if (!applyMoveHead({ epoch: request.epoch, snapshot: result.head })) {
        setOperationError('已确认归类结果，但无法安全刷新当前编辑器；请保留草稿，保存后重新选择该任务核对。');
      }
      if (result.kind === 'committed') await reloadList();
    } catch (reason) {
      console.error('PinTask classification could not be confirmed', reason);
      if (command) setRetryMove(command);
      else setOperationError(`${name}未获确认；请刷新并核对已保存数据。`);
    } finally { endOperation(); }
  }

  async function changeParent(input: { intent: MoveIntent; parent: MovableTask | null } | ParentUndo) {
    const undoing = 'command' in input;
    const name = undoing ? '撤销任务关系' : '调整任务关系';
    if (!window.pinTask.setTaskParent || !beginOperation(name)) return;
    const parentRead = !undoing && input.parent
      ? window.pinTask.readTaskEditor(input.parent.id).catch(() => null) : Promise.resolve(null);
    try {
      if (!await flushEditor() || dirtyRef.current) {
        setOperationError(`当前草稿尚未保存，未执行${name}。请先保存草稿；不会丢弃输入。`);
        return;
      }
      if (quitToken.current) return;
      let command: TaskParentCommand;
      if (undoing) command = input.command;
      else {
        const [source, parent] = await Promise.all([input.intent.read, parentRead]);
        const head = source?.snapshot;
        const item = input.intent.item;
        const to = input.parent;
        const target = to && parent ? lifecycleTarget(parent, to.id) : null;
        if (!source || head?.task.id !== item.id || head.relation?.revision !== item.relation?.revision ||
            !head.relation || (to && (!target || target.epoch !== source.epoch || !parent?.snapshot ||
              parent.snapshot.relation?.revision !== to.relation?.revision)) ||
            !canSetParent({ id: head.task.id, relation: head.relation },
              to && { id: to.id, relation: parent?.snapshot?.relation })) {
           setOperationError(changedRelation);
          refreshQueued.current = true;
          return;
        }
        command = { epoch: source.epoch, taskId: item.id,
          expected: { lifecycle: head.revisions.lifecycle_revision, relation: head.relation.revision }, parent: target };
      }
      if (!mounted.current || quitToken.current) return;
      const result = await window.pinTask.setTaskParent(command);
      if (!mounted.current) return;
      if (result.kind !== 'committed' && result.kind !== 'unchanged') {
        if (undoing) setUndoParent(current => current === input ? null : current);
        setOperationError(parentErrors[result.kind]);
        refreshQueued.current = true;
        return;
      }
      if (result.head.task.id !== command.taskId) throw new Error('Unexpected parent receipt');
      const text = result.kind === 'unchanged' ? '任务关系未变化。' : undoing ? '已撤销任务关系修改。'
        : command.parent ? `已将「${taskLabel(result.head.task)}」设为「${taskLabel(input.parent!)}」的子任务。`
        : `已将「${taskLabel(result.head.task)}」设为顶级任务。`;
      if (undoing || result.kind === 'committed') {
        setUndoParent(!undoing && result.kind === 'committed' && result.undo ? { command: result.undo, text } : null);
      }
      if (undoing || result.kind === 'unchanged' || !result.undo) setOperationMessage(text);
      if (!applyMoveHead({ epoch: command.epoch, snapshot: result.head })) {
        setOperationError('任务关系已确认，但无法安全刷新当前编辑器；请保留草稿，保存后重新选择任务核对。');
      }
      if (result.kind === 'committed') refreshQueued.current = true;
    } catch (reason) {
      console.error('PinTask parent change could not be confirmed', reason);
      setOperationError(`${name}未获确认；请刷新并核对已保存数据。`);
      refreshQueued.current = true;
    } finally { endOperation(); }
  }

  const rowActions: RowActions = {
    pinStatus(id) {
      return state?.pinStatuses[id] ?? 'closed';
    },
    togglePin(id, name) { void pinCommand(name, () => window.pinTask.toggleTaskPin(id)); },
    togglePinVisibility(id, name) { void pinCommand(name, () => window.pinTask.toggleTaskPinVisibility(id)); },
    disabled: moveDisabled,
    menuOrigin: moveMenu?.origin,
    showMenu(item, origin) {
      if (operationRef.current || editorBusyRef.current || navigating.current || quitToken.current) return;
      clearDrag();
      if (moveMenu?.origin === origin) { setMoveMenu(null); return; }
      const intent = moveIntent(item);
      setMoveMenu({ ...intent, origin });
      void intent.read.then(read => {
        if (read?.snapshot) {
          const current = `project:${read.snapshot.plan.projectId ?? ''}`;
          setMoveMenu(menu => menu?.read === intent.read ? { ...menu, current } : menu);
        }
      });
    },
    startDrag(event, item) {
      taskDrag.start(event, item, taskLabel(item));
    },
    parentRegion(item) {
      if (hierarchyEnabled && item.relation) {
        return taskDrag.region({ kind: 'parent', taskId: item.id }, `parent:${item.id}`);
      }
    },
  };

  function foldFor(group: PendingGroup, id: string, expanded?: boolean): RowFold | undefined {
    if (expanded === undefined) return;
    return { expanded, toggle() {
      if (locked || navigating.current || operationRef.current || editorBusyRef.current || quitToken.current) return;
      clearDrag();
      setMoveMenu(null);
      const key = `${group}:${id}`;
      setCollapsedGroups(current => {
        const next = new Set(current);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    } };
  }

  async function projectOperation(action: () => Promise<unknown>, message: string): Promise<boolean> {
    if (dirtyRef.current) { setOperationError('请先保存任务草稿，再修改项目。'); return false; }
    if (!beginOperation('项目操作')) return false;
    let committed = false;
    try {
      await action();
      committed = true;
      const latest = await readProjects();
      // A removed project filter is reset explicitly; Today remains global.
      if (latest && projectRef.current && !latest.some(project => project.id === projectRef.current)) {
        projectRef.current = null; setProjectFilter(null);
      }
      if (selectedRef.current && !creatingRef.current) {
        resetDetail();
        setTaskRetry(value => value + 1);
      }
      const listRead = await reloadList();
      setOperationMessage(message);
      if (!latest || !listRead) setOperationError('项目修改已提交，但界面未完整刷新。请重试读取，不要重复执行修改。');
      refreshQueued.current = true;
      return true;
    } catch (reason) {
      console.error('PinTask project operation failed', reason);
      setOperationError(committed ? '项目修改已提交，但刷新失败；请重试读取，不要重复执行修改。' :
        '项目操作未成功，请检查名称是否重复、项目是否存在及本地存储后重试。');
      return committed;
    } finally { endOperation(); }
  }

  async function saveProjectOrder(ids: string[]): Promise<boolean> {
    if (!beginOperation('项目排序')) return false;
    try {
      setProjects(await window.pinTask.reorderProjects(ids));
      return true;
    } catch (reason) {
      console.error('PinTask project order was not saved', reason);
      setOperationError('未确认项目排序，请重新读取项目后再试。');
      refreshQueued.current = true;
      return false;
    } finally { endOperation(); }
  }

  async function nativeOperation(kind: 'export' | 'restore' | 'hide' | 'quit') {
    if (kind === 'quit') {
      if (!operationRef.current && !editorBusyRef.current && !quitToken.current) {
        try { await window.pinTask.quitApp(); }
        catch { setOperationError('未确认退出，请重试。'); }
      }
      return;
    }
    if (kind === 'hide' && !state?.desktop?.trayAvailable) {
      setOperationError('托盘不可用，不能隐藏主窗口；请保持窗口打开。'); return;
    }
    if (kind === 'hide') {
      try { await window.pinTask.hideWindow(); }
      catch { setOperationError('隐藏失败，请保持窗口打开。'); }
      return;
    }
    if (!beginOperation(kind === 'export' ? '导出备份' : '恢复备份')) return;
    let restored = false;
    try {
      if (!await flushEditor()) {
        setOperationError('草稿未保存，备份操作未开始。请继续编辑、重试或明确放弃草稿。');
        return;
      }
      await window.pinTask.setTaskDraftDirty(false);
      const result = await (kind === 'export' ? window.pinTask.exportBackup() : window.pinTask.restoreBackup());
      if (result.kind === 'restored' && kind === 'restore') {
        restored = true;
        setRetryMove(null);
        setUndoMove(null);
        setUndoParent(null);
        setUndoRecycle(null);
        setConfirmRecycle(null);
        setLocateRecycled(null);
        setDatasetVersion(value => value + 1);
        setCollapsedGroups(new Set());
        resetDetail();
        selectedRef.current = null; setSelected(null); setSelectedCompletion(null);
        setDetailOpen(false);
        afterSettings.current = null;
        creatingRef.current = false; setCreating(false);
        setNewParent(undefined);
        sessionRef.current++; setEditorSession(sessionRef.current);
        reportDirty(false);
        clearPendingNavigation();
        homeSelection.current = null;
        changeRoute('workbench');
        setCaptureNotice(null);
        setManagingProjects(false);
        projectRef.current = null; setProjectFilter(null);
        taskFiltersRef.current = emptyTaskFilters; setTaskFilters(emptyTaskFilters);
        setSearchOpen(false);
        setInbox(null); setToday(null);
        loadedTaskCount.current = 0;
        setProjects([]); setProjectsReady(false);
        setState(null); setStateError('');
        lastSequence.current = null; lastTaskRevision.current = null;
        const next = await window.pinTask.readState();
        setState(next);
        lastSequence.current = next.captureSequence; lastTaskRevision.current = next.taskRevision;
        const [projectsRead, listRead] = await Promise.all([readProjects(), reloadList()]);
        if (!projectsRead || !listRead) setOperationError('备份已恢复，但界面未完整刷新。请重试读取，不要再次恢复。');
      }
      if ((kind === 'export' && result.kind === 'restored') || (kind === 'restore' && result.kind === 'exported')) {
        setOperationError('备份操作返回了非预期结果，请核对已保存数据。');
      } else {
        setOperationMessage(result.kind === 'cancelled' ? result.message || '已取消，未执行备份操作。' :
          result.message || (result.kind === 'exported' ? '备份已导出（仅包含已保存的数据）。' : '备份已恢复。'));
      }
    } catch (reason) {
      console.error('PinTask native operation failed', reason);
      setOperationError(restored ? '备份已恢复，但界面刷新失败；请重试读取，不要再次恢复。' :
        kind === 'restore' ? '恢复未成功，未确认数据替换。请检查备份是否有效及存储权限。' :
        '备份未导出，请检查目标位置及存储权限。');
    } finally {
      setDataVersion(value => value + 1);
      refreshQueued.current = true;
      endOperation();
    }
  }

  async function pinCommand(name: string, action: () => Promise<unknown>) {
    if (!beginOperation(name)) return;
    try { await action(); }
    catch (reason) {
      console.error('PinTask pin command failed', reason);
      setOperationError('贴图操作失败，请检查原图是否存在或重启 PinTask。');
    } finally { refreshQueued.current = true; endOperation(); }
  }

  function retryDetail() {
    if (editorBusyRef.current || operationRef.current || dirtyRef.current) return;
    loadedSession.current = -1;
    setTaskError('');
    setTaskRetry(value => value + 1);
  }

  async function forceDuplicate(duplicate: NonNullable<PrototypeState['duplicateCapture']>) {
    if (forceCaptureInFlight.current || locked) return;
    forceCaptureInFlight.current = true;
    setForcingCapture(true);
    try { await window.pinTask.forceCapture(duplicate.token); }
    catch (reason) {
      console.error('PinTask duplicate override failed', reason);
      setOperationError('未能新建。请检查本地存储或重新收录图片。');
    } finally {
      forceCaptureInFlight.current = false;
      if (mounted.current) setForcingCapture(false);
    }
  }

  const total = inbox?.total;
  const nextCursor = view === 'today' ? null : inbox?.nextCursor;
  const visiblePins = state?.pins.filter(pin => pin.visible).length ?? 0;
  const readError = stateError || loadError;
  const projectName = projectFilter === '' ? '未归类' : projects.find(project => project.id === projectFilter)?.name;
  const projectTargets: MoveOption[] = [...projects, { id: '', name: '未归类', color: null }].map(project => ({
    key: `project:${project.id}`, label: project.name, color: project.color,
    target: { kind: 'project', projectId: project.id || null },
  }));
  const dragPreview = taskDrag.preview;
  const dragDestination = dragPreview?.destination?.target;
  const dragRelation = dragPreview && liveRelationSource(dragPreview.item)?.relation;
  const dragHint = dragRelation
    ? dragRelation.parentId ? '拖到任务可更换父任务，拖到「顶级任务」可解除；也可拖到项目'
      : dragRelation.childCount ? '有子任务的任务不能再嵌套；可拖到项目'
        : '拖到任务可设为子任务；也可拖到项目'
    : '拖到项目或「未归类」后松开';
  const dragAction = dragDestination?.kind === 'project'
    ? `移动到「${projectTargets.find(option => option.target.projectId === dragDestination.projectId)?.label ?? '目标项目'}」`
    : dragDestination?.kind === 'parent' ? dragDestination.taskId === null ? '设为顶级任务'
      : `设为「${relationTargets.get(dragDestination.taskId)?.title || '目标任务'}」的子任务` : dragHint;
  const detailPin = task ? rowActions.pinStatus(task.id) : 'closed';
  const detailLifetime = pinLifetime(detailPin), detailVisibility = pinVisibility(detailPin);
  const navLabel = navOpen ? '收起工作区' : '展开工作区';
  const filterCount = Number(taskFiltersRef.current.highOnly) + Number(taskFiltersRef.current.waitingOnly);
  const searchActive = !!taskFiltersRef.current.text.trim();
  const searchLabel = taskFiltersRef.current.text.trim();
  function closeSearch() {
    setSearchOpen(false);
    searchButton.current?.focus();
  }
  const duplicate = captureNotice?.duplicate;
  const groups: { key: 'due' | 'followUp' | 'focus'; title: string; empty: string }[] = [
    { key: 'due', title: '逾期／今日到期', empty: '没有逾期或今日到期的未完成任务。' },
    { key: 'followUp', title: '待跟进', empty: '没有已到跟进时刻的未完成任务。' },
    { key: 'focus', title: '今日重点', empty: '今天还没有重点；在详情中明确选择，不要求截止时间。' },
  ];
  const detailIntro = <>
    {route === 'workbench' && <button className="back-to-list flat" disabled={locked}
      onClick={() => navigate({ type: 'back-to-list' })}>← 返回列表</button>}
    {draftSyncError && <p className="error" role="alert">{draftSyncError}</p>}
    {selectedCompletion?.archivedWithParent ? <p className="history-context">
      随父任务归档：<time dateTime={selectedCompletion.completedAt}>{localTime(selectedCompletion.completedAt)}</time>。
      当前：{statusLabel(detail?.snapshot?.task.status ?? selectedCompletion.status)}。
    </p> : selectedCompletion && detail?.snapshot?.completedAt !== selectedCompletion.completedAt && <p className="history-context">
      所选完成记录：<time dateTime={selectedCompletion.completedAt}>{localTime(selectedCompletion.completedAt)}</time>。
      下方为任务当前详情，重开或修改不会删除这次记录。
    </p>}
  </>;
  const detailContents = <>
    {taskError && <div role="alert"><p className="error">{taskError}</p>
      <button id="retry-task" disabled={locked || dirty} onClick={retryDetail}>重试详情</button></div>}
    {task && detail?.snapshot && <TaskRelations read={detail} version={`${state?.taskRevision}:${relationRefresh}`}
      active={!settingsOpen} locked={locked} canCreate={canCreate}
      open={(id, link, target) => navigate({ type: 'select', id, link, target })}
      create={parent => navigate({ type: 'new', parent })}
      changeStatus={(owner, child) => void changeChildStatus(owner, child)} />}
    {task && detail?.snapshot && <div className="detail-section">
      <button type="button" aria-haspopup="dialog" disabled={locked} onClick={() => setConfirmRecycle({
        taskId: task.id, epoch: detail.epoch, lifecycle: detail.snapshot!.revisions.lifecycle_revision,
      })}>移入回收站…</button>
    </div>}
    {(creating || selected) && !detail && !taskError && <p className="muted">正在读取编辑会话…</p>}
    {(creating || selected) && !projectsReady && <p className="muted">需先读取项目列表才能编辑计划。</p>}
    {!selected && !creating && <div className="detail-empty"><h2>选择一项任务</h2><p className="muted">或新建任务，记下下一步。</p></div>}
  </>;
  function openDashboardTask(record: CompletionRecord) {
    if (!locked && routeRef.current === 'dashboard') navigate({ type: 'select', id: record.id, event: record });
  }
  return <div className="app-shell" data-density={density}
    data-task-drag={dragPreview ? dragDestination ? 'move' : 'outside' : undefined}>
    {taskDragging && <p className="task-drop-hint" role="status">{dragHint}</p>}
    {dragPreview && <div className="task-drag-ghost" aria-hidden="true" style={{ left: dragPreview.x, top: dragPreview.y }}>
      <strong>{dragPreview.label}</strong>
      <span>{dragAction}</span>
    </div>}
    <header className="app-header" data-settings={settingsOpen} data-window-chrome={mainMaximized !== null || undefined}>
      <div className="pane-back-slot" ref={setPaneBackSlot} />
      <div className="identity">
        <strong className="brand">PinTask</strong>
      </div>
      <div className="actions header-tools">
      {!settingsOpen && route === 'workbench' && <>
         <button id="view-dashboard" ref={dashboardButton} className="icon-button flat" type="button"
           title="任务仪表盘" aria-label="任务仪表盘" disabled={locked} onClick={() => navigate({ type: 'dashboard' })}>
           <Icon name="dashboard" />
         </button>
         <button id="open-settings" className="icon-button flat" type="button" ref={settingsButton} disabled={editorLocked}
           aria-label="设置" title="设置" onClick={() => {
           void window.pinTask.requestSettings().catch(() => setOperationError('无法打开设置，请重试。'));
         }}><Icon name="settings" /></button>
      </>}
      {!settingsOpen && route === 'dashboard-editor' && <button id="back-to-dashboard" type="button" className="flat"
        disabled={locked} onClick={() => navigate({ type: 'dashboard-back' })}>← 返回仪表盘</button>}
      {mainMaximized !== null && <>
        {!settingsOpen && route !== 'dashboard' && <span className="window-divider" aria-hidden="true" />}
        <div className="window-controls" role="group" aria-label="窗口操作">
          {([
            ['minimize', 'minimize', '最小化'],
            ['toggle-maximized', mainMaximized ? 'restore' : 'maximize', mainMaximized ? '还原窗口' : '最大化'],
            ['close', 'close', '关闭窗口'],
          ] as const).map(([action, icon, label]) =>
            <button key={action} data-window-action={action} className="icon-button flat" type="button"
              title={label} aria-label={label}
              onClick={() => void window.pinTask.controlMainWindow(action).catch(() => setOperationError('窗口操作失败，请重试。'))}>
              <Icon name={icon} />
            </button>)}
        </div>
      </>}
      </div>
    </header>
    <div className="workbench-notices">
    {pendingOperation && <p id="operation-pending" className="draft-notice" role="status">
      {pendingOperation}进行中，请等待。任务编辑、导航和其他操作暂时暂停。
    </p>}
    {pendingNavigation && <div id="draft-warning" className="draft-notice" role="alert">
      <p>有未保存的修改。继续编辑，或明确放弃修改后切换。</p>
      <div className="actions">
        <button id="keep-editing" disabled={locked} onClick={() => {
          if (!editorBusyRef.current && !operationRef.current) clearPendingNavigation();
        }}>继续编辑</button>
        <button id="discard-and-switch" disabled={locked} onClick={() => {
          if (editorBusyRef.current || operationRef.current || quitToken.current || navigating.current || !editor.current?.canDiscard()) return;
          const action = pendingNavigationRef.current;
           if (action) navigate(action, true);
        }}>放弃修改并切换</button>
      </div>
    </div>}
    </div>
    {route === 'dashboard' && !settingsOpen && <div className="dashboard-page">
      <Dashboard projects={projects} onOpenTask={openDashboardTask} backSlot={paneBackSlot}
        onBack={() => { if (!locked) navigate({ type: 'dashboard-back' }); }} />
    </div>}
    <main className="workspace" hidden={settingsOpen || route === 'dashboard'} data-dashboard-editor={route === 'dashboard-editor' || undefined}
      data-detail={detailOpen} data-nav={navOpen} data-resizing-projects={splitter.dragging || undefined}
      style={splitter.preferredWidth === null ? undefined
        : { '--project-width': `${splitter.preferredWidth}px` } as CSSProperties} aria-busy={!!pendingOperation}>
      <nav className="workspace-nav" id="workspace-nav" aria-label="工作区与项目">
        <div className="nav-group">
          <h2>工作区</h2>
          {(['all', 'today'] as const).map(name =>
            <button className="nav-item flat" key={name} id={`view-${name}`}
               aria-current={view === name && projectFilter === null ? 'page' : undefined} disabled={locked}
               onClick={() => {
                if (view === name && projectFilter === null) {
                  if (detailOpen) navigate({ type: 'back-to-list' });
                 } else navigate({ type: 'view', view: name });
               }}><Icon name={name} />{viewNames[name]}</button>)}
        </div>
        <div className="nav-group projects-nav">
          <div className="projects-heading"><h2>项目</h2>
            <button type="button" id="manage-projects" className="icon-button flat" aria-label="编辑项目" title="编辑项目"
              aria-haspopup="dialog" disabled={locked || !projectsReady} onClick={() => {
                if (!editorBusyRef.current && !operationRef.current) { setMoveMenu(null); setManagingProjects(true); }
              }}><Icon name="edit" /></button>
          </div>
          {projectsReady && projectTargets.map(option => {
             const id = option.target.projectId ?? '';
               return <div className="nav-project-row" key={option.key} {...(id ? projectOrder.row(id) : {})}
                  {...taskDrag.region(option.target, `nav:${option.key}`)}>
                 <button className="nav-item flat" data-project-id={id}
                   aria-current={view === 'all' && projectFilter === id ? 'page' : undefined} disabled={locked}
                   onClick={() => navigate({ type: 'project', projectId: id })}><ProjectDot color={option.color} />{option.label}</button>
                {id && <button type="button" className="icon-button flat project-grip" {...projectOrder.handle(id)}
                  aria-label={`调整项目顺序：${option.label}，使用上下方向键`} title="拖动或按 ↑／↓ 排序"><Icon name="grip" /></button>}
              </div>;
           })}
          {projectsError && <div role="alert"><p className="error">{projectsError}</p>
          <button id="retry-projects" disabled={locked} onClick={() => {
            if (!editorBusyRef.current && !operationRef.current) void readProjects();
          }}>重试项目</button></div>}
        </div>
      </nav>
       {navOpen && route === 'workbench' && <div className="project-splitter" {...splitter.handle} />}
       <div className="list-column">
       <section ref={listPane} className="inbox-pane" aria-labelledby="inbox-heading">
        <div className="queue-navigation">
        <div className="queue-heading">
          <div className="queue-title">
            <h1 id="inbox-heading" tabIndex={-1}>{view === 'all' ? projectName ?? viewNames.all : viewNames[view]}</h1>
            <span id="inbox-count">{view === 'today' ? today ? `${today.due.length + today.followUp.length + today.focus.length} 处展示` : '读取中' :
              total === undefined ? '读取中' : `${total} 项`}</span>
            {dragRelation?.parentId && <div className="task-top-level"
              {...taskDrag.region({ kind: 'parent', taskId: null }, 'parent:')}>
              拖入子任务以解除关系
            </div>}
          </div>
           {view === 'today' && <p className="muted">跨所有项目 · {today?.date ?? clockDate}</p>}
         </div>
           <div className="project-destinations">
            <div ref={projectStrip} className="project-chips" role="group" aria-label="项目筛选与任务移动">
             <button id="filter-all" className="project-chip" type="button"
               aria-pressed={view === 'all' && projectFilter === null} disabled={locked}
               onClick={() => { if (view !== 'all' || projectFilter !== null) navigate({ type: 'project', projectId: null }); }}>
               {viewNames.all}
             </button>
             <button id="filter-today" className="project-chip" type="button" aria-pressed={view === 'today'} disabled={locked}
               onClick={() => { if (view !== 'today') navigate({ type: 'view', view: 'today' }); }}>{viewNames.today}</button>
             {projectsReady && projectTargets.map(option => {
               const id = option.target.projectId ?? '';
               return <button className="project-chip" key={option.key} type="button" title={option.label}
                 aria-pressed={view === 'all' && projectFilter === id} disabled={locked}
                   {...taskDrag.region(option.target, `chip:${option.key}`)}
                 onClick={() => { if (view !== 'all' || projectFilter !== id) navigate({ type: 'project', projectId: id }); }}>
                 <ProjectDot color={option.color} /><span>{option.label}</span>
               </button>;
             })}
           </div>
          </div>
         </div>
          {view !== 'today' && <form className="queue-filters" noValidate onSubmit={event => {
          event.preventDefault();
          if (locked) return;
          navigate({ type: 'task-filter', filters: taskFilters });
        }}>
           <div className="queue-filter-tools" role="group" aria-label="任务搜索与筛选">
             <button type="button" className="icon-button flat search-toggle" id="toggle-task-search" ref={searchButton}
               aria-expanded={searchOpen} aria-controls="task-search-field" data-search-active={searchActive || undefined}
               aria-label={`${searchOpen ? '收起搜索' : '搜索任务'}${searchActive ? `，当前关键词：${searchLabel}` : ''}`}
               title={searchActive ? `当前搜索：${searchLabel}` : searchOpen ? '收起搜索' : '搜索任务'} disabled={locked}
               onClick={() => { if (searchOpen) closeSearch(); else setSearchOpen(true); }}><Icon name="search" /></button>
             <div className="search-field" id="task-search-field" hidden={!searchOpen} onKeyDown={event => {
               if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                 event.preventDefault();
                 closeSearch();
               }
             }}>
               <input id="task-search" type="search" maxLength={500} disabled={locked}
                 aria-label="搜索标题或备注" placeholder="搜索标题或备注" ref={searchInput}
                 value={taskFilters.text} onChange={event => {
                   const text = event.target.value;
                   setTaskFilters(current => ({ ...current, text }));
                 }} />
               <button type="submit" className="icon-button flat" id="search-tasks"
                 aria-label="搜索" title="搜索 · Enter" disabled={locked}><Icon name="search" /></button>
             </div>
             <button type="button" className="filter-button flat" ref={filterToggle} aria-expanded={filtersOpen} aria-controls="queue-filter-panel"
               aria-label={filterCount > 0 ? `筛选，已应用 ${filterCount} 项` : '筛选'} title="筛选"
               onClick={() => setFiltersOpen(open => !open)} disabled={locked}><Icon name="filter" /><span className="filter-label">筛选</span>
               {filterCount > 0 && <span className="filter-count">{filterCount}</span>}
             </button>
           </div>
           <div className="filter-panel" id="queue-filter-panel" hidden={!filtersOpen}>
            <div className="task-filter-options">
              <label className="check-label"><input type="checkbox" checked={taskFilters.highOnly} disabled={locked}
                onChange={event => setTaskFilters(current => ({ ...current, highOnly: event.target.checked }))} />仅高优先级</label>
              <label className="check-label"><input type="checkbox" checked={taskFilters.waitingOnly} disabled={locked}
                onChange={event => setTaskFilters(current => ({ ...current, waitingOnly: event.target.checked }))} />仅等待中</label>
            </div>
            <div className="filter-actions">
              <button className="flat" id="clear-task-filters" type="button" disabled={locked}
                onClick={() => navigate({ type: 'task-filter', filters: emptyTaskFilters })}>清空筛选</button>
              <button type="submit" disabled={locked}>应用</button>
            </div>
          </div>
         </form>}
        {readError && <div className="list-read-error">
          <p className="error" role="alert">{readError}</p>
          <button id="retry-inbox" type="button" disabled={locked} onClick={() => void refresh(true)}>重试读取</button>
        </div>}
        {view === 'today' ? <div id="captures" className="today-board" aria-busy={!today}>
          {groups.map(group => <section key={group.key} id={`today-${group.key}`} className="today-group" aria-labelledby={`today-${group.key}-heading`}>
            <div className="pane-heading"><h2 id={`today-${group.key}-heading`}>{group.title}</h2>
              <span id={`today-${group.key}-count`}>{today ? `${today[group.key].length} 项` : '读取中'}</span></div>
            <ul className="capture-list" aria-label={group.title}>
                {todayRows[group.key].map(({ item, indented, expanded }) => <PlannedRow key={item.id} item={item} indented={indented}
                 fold={foldFor(group.key, item.id, expanded)} selected={selected === item.id} locked={locked} actions={rowActions}
                onSelect={() => navigate({ type: 'select', id: item.id })} />)}
            </ul>
            {today && today[group.key].length === 0 && <p className="empty-state">{group.empty}</p>}
            {!today && !loadError && <p className="muted">正在读取…</p>}
          </section>)}
        </div> : <>
            <ul id="captures" className="capture-list" aria-label="任务列表" aria-busy={total === undefined}>
             {pendingRows.map(({ item, indented, expanded }) => <PlannedRow key={item.id} item={item} indented={indented}
               fold={foldFor('all', item.id, expanded)} selected={selected === item.id} locked={locked} actions={rowActions}
              onSelect={() => navigate({ type: 'select', id: item.id })} />)}
          </ul>
            {total === 0 && <p className="empty-state">这里没有未完成任务。可新建任务、收录截图或调整筛选。</p>}
        </>}
        {nextCursor && <button id="load-more" className="load-more" disabled={locked || loadingMore}
           onClick={() => void loadMore()}>{loadingMore ? '正在加载…' : '加载更多任务'}</button>}
       </section>
       <button className="workspace-toggle icon-button" type="button" aria-expanded={navOpen} aria-controls="workspace-nav"
         aria-label={navLabel} title={navLabel} onClick={() => setNavOpen(value => !value)}>
         <Icon name={navOpen ? 'panel-close' : 'panel-open'} />
       </button>
       </div>
       <section ref={detailPane} className="preview-pane" aria-label="任务详情">
         {detail && (detail.snapshot?.task.id ?? null) === selected && projectsReady ? <TaskEditor
            key={editorSession} initial={detail} controls={editor}
            plan={detail.snapshot?.plan ?? newPlan} projects={projects} today={clockDate}
            parent={newParent} intro={detailIntro}
           active={!settingsOpen} isLocked={() => !!operationRef.current || !!quitToken.current || !!dataChanging}
            pin={task && !!detail.snapshot?.attachments.length ? {
              lifetime: { ...detailLifetime, toggle: () => rowActions.togglePin(task.id, detailLifetime.action) },
              visibility: detailVisibility && {
                ...detailVisibility, toggle: () => rowActions.togglePinVisibility(task.id, detailVisibility.action),
              },
              openOrShow: () => void pinCommand('打开或显示贴图', () => window.pinTask.openPin(task.id)),
           } : undefined}
            locked={!!pendingOperation || quitPending || !!dataChanging} onSaved={savedTask}
           onDirty={reportDirty} onBusy={editorOperation}
            onCancel={() => dirtyRef.current ? offerDiscard() : navigate(cancelNewAction())} onDiscard={offerDiscard}>
            {detailContents}
          </TaskEditor> : <div className="detail-scroll"><div className="detail-inner">
            {detailIntro}{detailContents}
          </div></div>}
       </section>
       {route === 'workbench' && <div className="create-dock">
         <button id="new-text-task" className="primary icon-button" type="button" title="新建任务 · Ctrl+N" aria-label="新建任务"
           disabled={locked || !canCreate || creating} onClick={() => navigate({ type: 'new' })}><Icon name="add" /></button>
       </div>}
     </main>
     {!settingsOpen && confirmRecycle && task?.id === confirmRecycle.taskId && <RecycleConfirm
       title={taskLabel(task)} onCancel={() => setConfirmRecycle(null)} onConfirm={() => {
         setConfirmRecycle(null);
         if (!locked) void recycleOperation('recycle', confirmRecycle);
       }} />}
     {!settingsOpen && managingProjects && <ProjectManager projects={projects} locked={locked} dirty={dirty} order={projectOrder}
      isLocked={() => editorBusyRef.current || !!operationRef.current || !!quitToken.current}
      onClose={() => setManagingProjects(false)} onOperation={projectOperation} />}
    {!settingsOpen && moveMenu && !locked && <MovePicker origin={moveMenu.origin} label={taskLabel(moveMenu.item)}
        options={projectTargets} current={moveMenu.current} onClose={restore => {
        if (restore) moveFocus.current = moveMenu.origin;
        setMoveMenu(null);
       }} onChoose={key => {
         moveFocus.current = moveMenu.origin;
         const option = projectTargets.find(entry => entry.key === key);
        if (!option) { setOperationError('目标项目已不可用，请重新选择。'); setMoveMenu(null); return; }
        if (key === moveMenu.current) { setMoveMenu(null); return; }
        void classify({ intent: moveMenu, target: option.target });
      }} />}
     <ToastVisibility value={!managingProjects && !confirmRecycle && (nativeVisibility ?? state?.mainVisible ?? false)}>
      <aside className="toast-stack" aria-label="操作通知">
      {undoMove && <Toast key={`move-${undoMove.command.mutationId}`} text={undoMove.text}
        onDismiss={() => setUndoMove(current => current === undoMove ? null : current)}>
        <button type="button" aria-label="撤销任务移动" disabled={locked || !!retryMove} onClick={event => {
          moveFocus.current = event.currentTarget;
          void classify(undoMove.command);
        }}>撤销</button>
       </Toast>}
       {undoParent && <Toast key={`parent-${undoParent.command.epoch}-${undoParent.command.taskId}-${undoParent.command.expected.relation}`}
         text={undoParent.text} onDismiss={() => setUndoParent(current => current === undoParent ? null : current)}>
         <button type="button" aria-label="撤销任务关系修改" disabled={locked} onClick={event => {
           moveFocus.current = event.currentTarget;
           void changeParent(undoParent);
         }}>撤销</button>
       </Toast>}
      {undoRecycle && <Toast key={`recycle-${undoRecycle.epoch}-${undoRecycle.taskId}-${undoRecycle.lifecycle}`}
        text="任务已移入回收站，可撤销或在设置中恢复。"
        onDismiss={() => setUndoRecycle(current => current === undoRecycle ? null : current)}>
        <button type="button" aria-label="撤销移入回收站" disabled={locked} onClick={() => void recycleOperation('restore', undoRecycle)}>撤销</button>
      </Toast>}
      {captureNotice && <Toast key={`capture-${captureNotice.sequence}`} text={captureNotice.text}
        error={captureNotice.status !== 'saved' && captureNotice.status !== 'duplicate'}
        onDismiss={() => setCaptureNotice(current => current === captureNotice ? null : current)}>
        {duplicate && <>
          <button type="button" disabled={locked} onClick={() => {
            if (duplicate.recycled) {
              if (settingsOpen) {
                setLocateRecycled(duplicate.id);
                setLocateVersion(value => value + 1);
              }
              else navigate({ type: 'settings', recycleId: duplicate.id });
            } else if (settingsOpen) {
              afterSettings.current = { type: 'select', id: duplicate.id };
              setOperationMessage('返回工作台时将定位已收录的任务。');
            } else navigate({ type: 'select', id: duplicate.id });
          }}>{duplicate.recycled ? '在回收站查看' : '查看已收录任务'}</button>
          <button type="button" disabled={locked || forcingCapture} onClick={() => void forceDuplicate(duplicate)}>仍新建</button>
        </>}
      </Toast>}
      {operationMessage && <Toast key={`info-${operationMessage.id}`} text={operationMessage.text}
        onDismiss={() => dismissOperation(operationMessage.id)} />}
      {operationError && <Toast key={`error-${operationError.id}`} error text={operationError.text}
        onDismiss={() => dismissError(operationError.id)} />}
      {retryMove && <Toast key={`retry-${retryMove.mutationId}`} error
        text="归类结果未获确认；可重试同一操作，或刷新后核对已保存数据。"
        onDismiss={() => setRetryMove(current => current === retryMove ? null : current)}>
        <button type="button" disabled={locked} onClick={event => {
          moveFocus.current = event.currentTarget;
          void classify(retryMove);
        }}>重试</button>
      </Toast>}
    </aside></ToastVisibility>
    {settingsOpen && <SettingsPanel locked={locked} onClose={closeSettings} onDensity={setDensity} onNotice={setOperationMessage}
      backSlot={paneBackSlot}
      dataRequest={locateRecycled === null ? null : locateVersion}
      globalTools={<>
      <section aria-labelledby="help-heading">
        <h2 id="help-heading">操作帮助</h2>
        <p>{state?.shortcutRegistered ? <>复制图片后按 <kbd id="shortcut">{state.shortcut}</kbd> 收录。</>
          : '图片收录快捷键未生效；请检查上方快捷键设置。'}</p>
        <p>在任务中选择「打开贴图」可再次打开截图。关闭贴图不结束任务，也不删除附件。</p>
         <p>今日关注始终跨项目。在任务仪表盘可搜索完成记录与随父任务归档的子任务；重新打开不会删除底层记录。</p>
      </section>
      <section aria-labelledby="desktop-heading">
        <h2 id="desktop-heading">通知与托盘</h2>
        <p id="desktop-status">{state?.desktop ? `托盘：${state.desktop.trayAvailable ? '可用' : '不可用'} · 系统通知：${state.desktop.notificationAvailable ? '可用' : '不可用'}` :
          '托盘与通知状态读取中。'}</p>
        {state?.desktop?.warning && <p id="desktop-warning" className="error" role="alert">{state.desktop.warning}</p>}
        <p className="muted">在任务详情的截止／跟进字段中分别启用提醒。关闭主窗口时有托盘则转入后台；退出将停止通知。</p>
         <div className="actions">
           <button id="hide-window" disabled={locked || !state?.desktop?.trayAvailable} onClick={() => void nativeOperation('hide')}>隐藏到托盘</button>
           <button id="quit-app" disabled={locked} onClick={() => void nativeOperation('quit')}>退出应用</button>
         </div>
       </section>
       <section aria-labelledby="diagnostics-heading">
         <h2 id="diagnostics-heading">诊断</h2>
         <ResourceCheck locked={locked} isLocked={() => editorBusyRef.current || !!operationRef.current} />
       </section>
      </>}
      pinTools={<section aria-labelledby="pin-tools-heading">
        <h2 id="pin-tools-heading">已打开的贴图</h2>
        <p id="pins-count" className="muted" role="status">已打开 {state?.pins.length ?? 0} 张 · 显示 {visiblePins} 张</p>
         <details className="desktop-tools">
          <summary>管理已打开的贴图</summary>
           <div className="actions">
            <button id="show-pins" disabled={locked} onClick={() => void pinCommand('显示贴图', () => window.pinTask.controlPins('show'))}>显示已打开贴图</button>
            <button id="hide-pins" disabled={locked} onClick={() => void pinCommand('隐藏贴图', () => window.pinTask.controlPins('hide'))}>隐藏已打开贴图</button>
            <button id="recover-pins" disabled={locked} onClick={() => void pinCommand('找回贴图', () => window.pinTask.controlPins('recover'))}>找回到可见区域</button>
           </div>
         </details>
      </section>}
      dataTools={<>
         <DataPanel key={`${datasetVersion}:${locateVersion}`} locked={editorLocked} locate={locateRecycled} location={state?.dataLocation}
          version={`${state?.taskRevision}:${state?.captureSequence}:${dataVersion}`} onRestore={target => recycleOperation('restore', target)}
          onEmpty={emptyRecycle} />
       <section aria-labelledby="backup-heading">
         <h2 id="backup-heading">本地备份</h2>
        <details className="desktop-tools">
          <summary>本地备份与恢复</summary>
           <p>导出已保存的数据，含回收站。恢复需原生确认，且会先保留当前数据的一致副本。</p>
          <div className="actions">
             <button id="export-backup" disabled={locked || state?.status === 'storage-error'} onClick={() => void nativeOperation('export')}>导出备份</button>
             <button id="restore-backup" disabled={locked || state?.status === 'storage-error'} onClick={() => void nativeOperation('restore')}>恢复备份…</button>
          </div>
        </details>
      </section>
      </>} />}
  </div>;
}

const root = document.getElementById('app');
if (!root) throw new Error('PinTask root element missing');
createRoot(root).render(<Inbox />);
