export const readPrototypeState = 'pintask:read-prototype-state';
export const prototypeStateChanged = 'pintask:prototype-state-changed';
export const mainVisibilityChanged = 'pintask:main-visibility-changed';
export const readMainWindowMaximized = 'pintask:read-main-window-maximized';
export const mainWindowMaximizedChanged = 'pintask:main-window-maximized-changed';
export const controlMainWindow = 'pintask:control-main-window';
export type MainWindowAction = 'minimize' | 'toggle-maximized' | 'close';
export const openPin = 'pintask:open-pin';
export const toggleTaskPin = 'pintask:toggle-task-pin';
export const toggleTaskPinVisibility = 'pintask:toggle-task-pin-visibility';
export const reorderProjects = 'pintask:reorder-projects';
export const controlPins = 'pintask:control-pins';
export const readPinImage = 'pintask:read-pin-image';
export const readPinState = 'pintask:read-pin-state';
export const controlPin = 'pintask:control-pin';
export const beginPinDrag = 'pintask:begin-pin-drag';
export const updatePinDrag = 'pintask:update-pin-drag';
export const endPinDrag = 'pintask:end-pin-drag';
export const zoomPinWheel = 'pintask:zoom-pin-wheel';
export const editPinCrop = 'pintask:edit-pin-crop';
export const editPinTitle = 'pintask:edit-pin-title';
export const pinTitleEditRequested = 'pintask:pin-title-edit-requested';
export const pinStateChanged = 'pintask:pin-state-changed';
export const readRiskMetrics = 'pintask:read-risk-metrics';
export const readCaptureImage = 'pintask:read-capture-image';
export const pickTaskImages = 'pintask:pick-task-images';
export const pasteTaskImage = 'pintask:paste-task-image';
export const readTaskAttachment = 'pintask:read-task-attachment';
export const copyTaskAttachment = 'pintask:copy-task-attachment';
export const readTasks = 'pintask:read-tasks';
export const readTask = 'pintask:read-task';
export const createTextTask = 'pintask:create-text-task';
export const updateTask = 'pintask:update-task';
export const openTaskSource = 'pintask:open-task-source';
export const setTaskDraftDirty = 'pintask:set-task-draft-dirty';
export const readHistory = 'pintask:read-history';
export const completeTask = 'pintask:complete-task';
export const reopenTask = 'pintask:reopen-task';
export const taskRequested = 'pintask:task-requested';
export const readSettings = 'pintask:read-settings';
export const applySettings = 'pintask:apply-settings';
export const resetSettings = 'pintask:reset-settings';
export const requestSettings = 'pintask:request-settings';
export const settingsRequested = 'pintask:settings-requested';
export const setSettingsEditing = 'pintask:set-settings-editing';
export const setShortcutRecording = 'pintask:set-shortcut-recording';
export const forceCapture = 'pintask:force-capture';
export const readTaskEditor = 'pintask:read-task-editor';
export const writeTaskEditor = 'pintask:write-task-editor';
export const setTaskParent = 'pintask:set-task-parent';
export const readTaskChildren = 'pintask:read-task-children';
export const classifyTask = 'pintask:classify-task';
export const readRecyclePage = 'pintask:read-recycle-page';
export const readRecycledTask = 'pintask:read-recycled-task';
export const changeRecycle = 'pintask:change-recycle';
export const emptyRecycleBin = 'pintask:empty-recycle-bin';
export const readDataStats = 'pintask:read-data-stats';
export const readDashboard = 'pintask:read-dashboard';
export const openDataDirectory = 'pintask:open-data-directory';
export const moveDataDirectory = 'pintask:move-data-directory';
export const retryDataDirectory = 'pintask:retry-data-directory';
export const usePreviousDataDirectory = 'pintask:use-previous-data-directory';
export const restartDataDirectory = 'pintask:restart-data-directory';
export const editorQuitRequested = 'pintask:editor-quit-requested';
export const editorQuitCancelled = 'pintask:editor-quit-cancelled';
export const acknowledgeEditorQuit = 'pintask:acknowledge-editor-quit';

export const globalShortcutActions = ['capture', 'togglePins', 'toggleMain', 'reopenPin', 'switchPinScope'] as const;
export const focusedShortcutActions = ['closePin', 'togglePinMode', 'previousPinImage', 'nextPinImage'] as const;
export type GlobalShortcutAction = typeof globalShortcutActions[number];
export type FocusedShortcutAction = typeof focusedShortcutActions[number];
export type ShortcutAction = GlobalShortcutAction | FocusedShortcutAction;
export function pinImageShortcutReserved(action: ShortcutAction, accelerator: string | null): boolean {
  if ((action !== 'previousPinImage' && action !== 'nextPinImage') || !accelerator) return false;
  const keys = accelerator.split('+');
  // Keep the focused window's cancel and keyboard context-menu interactions.
  return keys.at(-1) === 'Escape' || (keys.at(-1) === 'F10' && keys.includes('Shift'));
}

export type FocusedPinShortcuts = {
  closeKeys: string[];
  modeKey: string | null;
  previousImageKey: string | null;
  nextImageKey: string | null;
};
export type ShortcutConflict = { accelerator: string; action: FocusedShortcutAction; winner: ShortcutAction };
export interface PinPreferences {
  mouse: { drag: boolean; doubleClickClose: boolean; wheelZoom: boolean; wheelStepPercent: number };
  pin: { toolbar: 'none' | 'compact'; alwaysOnTop: boolean; closeKey: string | null;
    shadow: boolean; thumbnailWidth: number; thumbnailHeight: number; borderWidth: number; titleMaxLength?: number };
}
export interface DesktopSettings extends PinPreferences {
  shortcuts: Record<ShortcutAction, string | null>;
  density: 'compact' | 'balanced' | 'comfortable';
  autoOpenCapturedPin: boolean;
}
export interface SettingsState {
  requested: DesktopSettings;
  // Global registrations and the primary effective key of each focused action.
  active: DesktopSettings['shortcuts'];
  focusedShortcuts: FocusedPinShortcuts;
  shadowed: ShortcutConflict[];
  unavailable: ShortcutAction[];
  configWarning: 'using-defaults' | 'recovered-previous' | null;
}
export type SettingsApplyResult =
  | { kind: 'applied' | 'invalid-settings' | 'write-failed'; state: SettingsState }
  | { kind: 'shortcut-unavailable'; action: GlobalShortcutAction; state: SettingsState }
  | { kind: 'shortcut-conflict'; conflict: ShortcutConflict; state: SettingsState };

export interface CaptureSummary {
  id: string;
  createdAt: string;
  width: number;
  height: number;
}

export interface TaskItem {
  id: string;
  createdAt: string;
  title: string | null;
  width: number | null;
  height: number | null;
}

export type TaskView = 'all';
export interface TaskDraft {
  title: string;
  notes: string;
  sourceUrl: string;
}
export const maxTaskAttachments = 12;
export const maxTaskAttachmentBytes = 16 * 1024 * 1024;
export const maxTaskAttachmentTotalBytes = 48 * 1024 * 1024;
export interface TaskAttachment { id: string; width: number; height: number; bytes: number }
export type AttachmentEdit = { id: string } | { id: string; png: Uint8Array };
export interface TaskDetail extends TaskItem {
  notes: string;
  sourceUrl: string;
  status: 'todo' | 'waiting' | 'done';
}

export interface TaskPage {
  items: TaskItem[];
  total: number;
  nextCursor: string | null;
}

export type HistoryQuery = { fromDate: string; toDate: string } &
  ({ title: string; text?: never } | { text: string; title?: never });

export type HistoryCategory = 'tasks' | 'subtasks';

export interface CompletionRecord extends TaskItem {
  eventId: string;
  completedAt: string;
  status: TaskDetail['status'];
  /** The event and timestamp belong to the completed parent, so siblings can share eventId. */
  archivedWithParent?: boolean;
}

export interface HistoryPage {
  items: CompletionRecord[];
  total: number;
  nextCursor: string | null;
}

export const projectColors = ['blue', 'green', 'gold', 'red'] as const;
export type ProjectColor = (typeof projectColors)[number] | null;
export interface Project { id: string; name: string; color: ProjectColor }
export interface TaskPlan {
  projectId: string | null;
  priority: 'high' | 'normal';
  dueAt: string | null;
  followUpAt: string | null;
  dueReminder: boolean;
  followUpReminder: boolean;
  focusDate: string | null;
}
export interface EditorPatch {
  content: TaskDraft;
  classification: Pick<TaskPlan, 'projectId'>;
  priority: Pick<TaskPlan, 'priority'>;
  due: Pick<TaskPlan, 'dueAt' | 'dueReminder'>;
  follow_up: Pick<TaskPlan, 'followUpAt' | 'followUpReminder'>;
  focus: Pick<TaskPlan, 'focusDate'>;
  attachments: AttachmentEdit[];
}
export const editorGroups = ['content', 'classification', 'priority', 'due', 'follow_up', 'focus', 'attachments'] as const;
export type EditorGroup = (typeof editorGroups)[number];
export type EditorRevision = `${EditorGroup | 'lifecycle'}_revision`;
export type TaskRevisions = Record<EditorRevision | 'revision', number>;
export interface TaskRelation { parentId: string | null; revision: number; childCount: number }
export interface EditorSnapshot {
  task: TaskDetail;
  plan: TaskPlan;
  revisions: TaskRevisions;
  attachments: TaskAttachment[];
  completedAt: string | null;
  relation: TaskRelation;
}
export interface EditorRead { epoch: string; snapshot: EditorSnapshot | null }
export type EditorAction = 'complete' | 'reopen' | 'wait' | 'todo';
export interface EditorCommand {
  epoch: string;
  taskId: string;
  mutationId: string;
  version: number;
  operation: 'create' | 'patch' | EditorAction;
  patch: Partial<EditorPatch>;
  expected: Partial<Record<EditorRevision, number>>;
  parent?: LifecycleTarget;
}
export type EditorWriteResult =
  | { kind: 'committed'; version: number; revisions: TaskRevisions; head: EditorSnapshot; replayed: boolean }
  | { kind: 'stale-dataset' | 'stale-lifecycle' | 'stale-creation' | 'invalid-command' }
  | { kind: 'stale-groups'; groups: EditorGroup[] }
  | { kind: 'invalid-fields'; field: 'projectId' | 'title' | 'attachments' | 'parentId' };
export type MoveTarget = { kind: 'project'; projectId: string | null };
export interface MoveCommand {
  operation: 'move';
  epoch: string;
  taskId: string;
  mutationId: string;
  expected: Pick<TaskRevisions, 'classification_revision' | 'lifecycle_revision'>;
  target: MoveTarget;
  previous: MoveTarget;
}
export type ClassificationCommand = MoveCommand | { operation: 'undo'; mutationId: string; move: MoveCommand };
export type ClassificationResult =
  | { kind: 'committed'; operation: ClassificationCommand['operation']; mutationId: string; head: EditorSnapshot;
      replayed: boolean; undo: MoveCommand | null }
  | { kind: 'unchanged'; head: EditorSnapshot }
  | { kind: 'stale-dataset' | 'stale-classification' | 'stale-lifecycle' | 'missing-project' | 'invalid-command' };
export type EditorQuitAck = 'drained' | 'blocked';
export interface TaskFilters { text: string; highOnly: boolean; waitingOnly: boolean }
export interface TaskListQuery { view: TaskView; projectId: string | null; filters?: TaskFilters }
export interface PlannedTask extends TaskItem {
  status: TaskDetail['status'];
  projectName: string | null;
  plan: TaskPlan;
  relation: TaskRelation;
}
export interface TaskListPage {
  items: PlannedTask[];
  total: number;
  nextCursor: string | null;
}
export interface TodayBoard {
  date: string;
  due: PlannedTask[];
  followUp: PlannedTask[];
  focus: PlannedTask[];
}
export interface ReminderItem { id: string; taskId: string; kind: 'due' | 'follow-up'; title: string | null; at: string }
export interface LifecycleTarget { taskId: string; epoch: string; lifecycle: number }
export interface TaskParentCommand {
  epoch: string;
  taskId: string;
  expected: { lifecycle: number; relation: number };
  parent: LifecycleTarget | null;
}
export type TaskParentResult =
  | { kind: 'committed'; head: EditorSnapshot; undo: TaskParentCommand | null }
  | { kind: 'unchanged'; head: EditorSnapshot }
  | { kind: 'stale-dataset' | 'stale-lifecycle' | 'stale-relation' | 'invalid-parent' | 'invalid-command' };
export interface RecycleItem extends TaskItem {
  target: LifecycleTarget;
  status: TaskDetail['status'];
  deletedAt: string;
  projectName: string | null;
  formerProjectMissing: boolean;
}
export interface RecyclePage { items: RecycleItem[]; nextCursor: number | null }
export interface RecycledTask {
  item: RecycleItem;
  notes: string;
  dueAt: string | null;
  followUpAt: string | null;
  events: { id: string; kind: 'completed' | 'reopened'; occurredAt: string }[];
  image: CaptureImage | null;
}
export type RecycleResult = { kind: 'recycled' | 'restored'; target: LifecycleTarget } |
  { kind: 'stale-lifecycle' | 'stale-dataset' | 'invalid-command' };
export interface DataStats {
  directory: string;
  activeTasks: number;
  recycledTasks: number;
  attachments: number;
  attachmentBytes: number;
  recycledAttachments: number;
  recycledAttachmentBytes: number;
  databaseBytes: number;
  sidecarBytes: number;
  lastBackupAt: string | null;
}
export interface DataLocationStatus {
  effective: string | null;
  selected: string | null;
  previous: string | null;
  phase: 'available' | 'unavailable' | 'working' | 'restart-required';
  message: string;
}
export type DataLocationResult = { kind: 'cancelled' | 'failed' | 'opened' | 'restart-required'; message: string };
export interface BackupResult { kind: 'cancelled' | 'exported' | 'restored'; message: string }
export interface EmptyRecycleResult {
  kind: 'emptied' | 'cancelled' | 'empty' | 'failed';
  count: number;
  message: string;
  backupPath?: string;
}
export interface DesktopState { trayAvailable: boolean; notificationAvailable: boolean; warning: string }

export interface CaptureImage extends CaptureSummary {
  dataUrl: string;
}

export interface DashboardSummary {
  year: number;
  days: { date: string; count: number }[];
  years: { year: number; count: number }[];
  projects: {
    id: string | null;
    name: string;
    count: number;
    averageDurationMs: number | null;
    longestDurationMs: number | null;
  }[];
  total: number;
  averageDurationMs: number | null;
  longestDurationMs: number | null;
}

export interface PinTaskApi {
  readState(): Promise<PrototypeState>;
  forceCapture(token: string): Promise<void>;
  readSettings(): Promise<SettingsState>;
  applySettings(settings: DesktopSettings): Promise<SettingsApplyResult>;
  resetSettings(): Promise<SettingsApplyResult>;
  requestSettings(): Promise<void>;
  setSettingsEditing(editing: boolean): Promise<void>;
  /** True when capture started, or when capture is no longer active after a stop. */
  setShortcutRecording(active: boolean): Promise<boolean>;
  onSettingsRequested(callback: () => void): () => void;
  readCaptureImage(id: string): Promise<CaptureImage>;
  pickTaskImages(): Promise<Uint8Array[]>;
  pasteTaskImage(): Promise<Uint8Array | null>;
  readTaskAttachment(taskId: string, attachmentId: string): Promise<CaptureImage>;
  copyTaskAttachment(taskId: string, attachmentId: string): Promise<boolean>;
  readTasks(view: TaskView, before: string | null): Promise<TaskPage>;
  readTask(id: string): Promise<TaskDetail>;
  createTextTask(draft: TaskDraft): Promise<TaskDetail>;
  updateTask(id: string, draft: TaskDraft): Promise<TaskDetail>;
  openTaskSource(id: string): Promise<void>;
  setTaskDraftDirty(dirty: boolean): Promise<void>;
  readHistory(query: HistoryQuery, before: string | null): Promise<HistoryPage>;
  completeTask(id: string): Promise<TaskDetail>;
  reopenTask(id: string): Promise<TaskDetail>;
  readProjects(): Promise<Project[]>;
  createProject(name: string, color: ProjectColor): Promise<Project>;
  renameProject(id: string, name: string, color: ProjectColor): Promise<Project>;
  deleteProject(id: string): Promise<void>;
  reorderProjects(ids: string[]): Promise<Project[]>;
  readTaskPlan(id: string): Promise<TaskPlan>;
  readTaskEditor(id: string | null): Promise<EditorRead>;
  writeTaskEditor(command: EditorCommand): Promise<EditorWriteResult>;
  setTaskParent(command: TaskParentCommand): Promise<TaskParentResult>;
  readTaskChildren(parentId: string): Promise<PlannedTask[]>;
  classifyTask(command: ClassificationCommand): Promise<ClassificationResult>;
  readRecyclePage(before: number | null): Promise<RecyclePage>;
  readRecycledTask(id: string, withImage: boolean): Promise<RecycledTask | null>;
  changeRecycle(operation: 'recycle' | 'restore', target: LifecycleTarget): Promise<RecycleResult>;
  emptyRecycleBin(): Promise<EmptyRecycleResult>;
  readDataStats(): Promise<DataStats | null>;
  /** Summarize the selected local calendar year (an integer from 1 to 9999). */
  readDashboard(year: number): Promise<DashboardSummary>;
  openDataDirectory(): Promise<void>;
  moveDataDirectory(): Promise<DataLocationResult>;
  retryDataDirectory(): Promise<DataLocationResult>;
  usePreviousDataDirectory(): Promise<DataLocationResult>;
  restartDataDirectory(): Promise<void>;
  onEditorQuitRequested(callback: (token: string) => void): () => void;
  onEditorQuitCancelled(callback: (token: string) => void): () => void;
  acknowledgeEditorQuit(token: string, result: EditorQuitAck): Promise<void>;
  savePlannedTask(id: string | null, draft: TaskDraft, plan: TaskPlan): Promise<TaskDetail>;
  readTaskPage(query: TaskListQuery, before: string | null): Promise<TaskListPage>;
  readProjectHistory(query: HistoryQuery, projectId: string | null, before: string | null, category?: HistoryCategory): Promise<HistoryPage>;
  readToday(): Promise<TodayBoard>;
  setWaiting(id: string, waiting: boolean): Promise<TaskDetail>;
  exportBackup(): Promise<BackupResult>;
  restoreBackup(): Promise<BackupResult>;
  hideWindow(): Promise<void>;
  readMainWindowMaximized(): Promise<boolean | null>;
  onMainWindowMaximizedChanged(callback: (maximized: boolean) => void): () => void;
  controlMainWindow(action: MainWindowAction): Promise<void>;
  quitApp(): Promise<void>;
  openPin(id: string): Promise<void>;
  toggleTaskPin(id: string): Promise<void>;
  toggleTaskPinVisibility(id: string): Promise<void>;
  controlPins(action: PinsAction): Promise<void>;
  readPinImage(revision?: number): Promise<string | null>;
  readPinState(): Promise<PinState>;
  controlPin(action: PinAction): Promise<void>;
  beginPinDrag(): Promise<string | null>;
  updatePinDrag(token: string): Promise<boolean>;
  endPinDrag(token: string, commit: boolean): Promise<void>;
  zoomPinWheel(steps: number): Promise<number | null>;
  editPinCrop(edit: PinCropEdit): Promise<void>;
  editPinTitle(edit: PinTitleEdit): Promise<PinTitleEditResult>;
  readRiskMetrics(): Promise<RiskMetrics>;
  onStateChanged(callback: () => void): () => void;
  onMainVisibilityChanged(callback: (visible: boolean) => void): () => void;
  onPinStateChanged(callback: (imageRevision?: number) => void): () => void;
  onPinTitleEditRequested(callback: () => void): () => void;
  onTaskRequested(callback: (id: string, target: LifecycleTarget) => void): () => void;
}

export type PinAction = 'zoom-in' | 'zoom-out' | 'toggle-topmost' | 'menu' | 'close' | 'double-click-close'
  | 'toggle-mode' | 'reset-crop' | 'undock' | 'edge-enter' | 'edge-leave' | 'previous-image' | 'next-image';
export type PinsAction = 'show' | 'hide' | 'toggle' | 'recover';
export type TaskPinStatus = 'visible' | 'hidden';
export type PinEdge = 'left' | 'right' | 'top' | 'bottom';
export interface PinCrop { x: number; y: number; width: number; height: number }
export type PinCropEdit =
  | ({ kind: 'select' } & PinCrop)
  | { kind: 'pan'; dx: number; dy: number };
export type PinTitleEdit = { kind: 'begin' | 'cancel' } | { kind: 'save'; title: string };
export type PinTitleEditResult =
  | { kind: 'editing' | 'saved'; title: string }
  | { kind: 'cancelled' }
  | { kind: 'failed'; message: string };

export interface PinState {
  id: string;
  zoom: number;
  alwaysOnTop: boolean;
  imageResize: boolean;
  active: boolean;
  effectInset: number;
  preferences: PinPreferences;
  title: string;
  caption: { text: string; left: number; width: number };
  imageShell: { left: number; right: number };
  mode: 'full' | 'thumbnail';
  crop: PinCrop;
  edge: PinEdge | null;
  collapsed: boolean;
  imageIndex: number;
  imageCount: number;
  imageRevision: number;
}

export interface RiskMetrics {
  timestamp: string;
  platform: string;
  arch: string;
  electron: string;
  logicalProcessors: number;
  displays: { id: number; scaleFactor: number; workArea: { x: number; y: number; width: number; height: number } }[];
  pins: { id: string; visible: boolean; focused: boolean; alwaysOnTop: boolean; bounds: { x: number; y: number; width: number; height: number } }[];
  processes: { pid: number; type: string; cpuPercent: number; workingSetKiB: number; privateKiB?: number }[];
}

export type Status = 'ready' | 'saved' | 'duplicate' | 'no-image' | 'clipboard-error' | 'save-error' | 'storage-error';

export interface PrototypeState {
  mainVisible: boolean;
  dataLocation: DataLocationStatus;
  status: Status;
  captureSequence: number;
  duplicateCapture: { id: string; token: string; recycled?: true } | null;
  taskRevision: number;
  shortcut: string;
  shortcutEnabled: boolean;
  shortcutRegistered: boolean;
  pinsShortcut: string;
  pinsShortcutEnabled: boolean;
  pinsShortcutRegistered: boolean;
  settingsWarning: SettingsState['configWarning'];
  captures: CaptureSummary[];
  pins: { id: string; visible: boolean }[];
  pinStatuses: Record<string, TaskPinStatus>;
  latest: CaptureSummary | null;
  desktop?: DesktopState;
}
