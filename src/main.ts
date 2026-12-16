import { app, BrowserWindow, dialog, globalShortcut, ipcMain, nativeImage, powerMonitor, screen, shell, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, rmdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, isAbsolute, join, normalize } from 'node:path';
import { setTimeout, clearTimeout } from 'node:timers';
import { captureScreenshot, type CaptureRecord } from './capture';
import { readClipboardScreenshot } from './desktop';
import {
  prototypeStateChanged, mainVisibilityChanged, readPrototypeState, openPin, toggleTaskPin, toggleTaskPinVisibility,
  controlPins, readPinImage, readPinState,
  controlPin, beginPinDrag, updatePinDrag, endPinDrag, zoomPinWheel, editPinCrop, editPinTitle, type PinCropEdit, type PinTitleEditResult,
  readRiskMetrics, type PrototypeState, type Status, type RiskMetrics,
  readCaptureImage, type CaptureImage,
  readTasks, readTask, createTextTask, updateTask, openTaskSource, setTaskDraftDirty,
  readHistory, completeTask, reopenTask, taskRequested, type BackupResult,
  readSettings, applySettings, resetSettings, requestSettings, settingsRequested, setSettingsEditing, setShortcutRecording,
  forceCapture, type SettingsApplyResult,
  readTaskEditor, writeTaskEditor, classifyTask, editorQuitRequested, editorQuitCancelled, acknowledgeEditorQuit, type EditorCommand, type EditorQuitAck, type EditorSnapshot,
  readTaskChildren, setTaskParent,
  pickTaskImages, pasteTaskImage, readTaskAttachment, copyTaskAttachment,
  readRecyclePage, readRecycledTask, changeRecycle, readDataStats, emptyRecycleBin, type EmptyRecycleResult,
  openDataDirectory, moveDataDirectory, retryDataDirectory, usePreviousDataDirectory, restartDataDirectory,
  reorderProjects, type DataLocationStatus, type DataLocationResult, type LifecycleTarget,
  readDashboard,
  readMainWindowMaximized, mainWindowMaximizedChanged, controlMainWindow,
} from './protocol';
import { PinWindows } from './pins';
import { ResidentDesktop } from './resident';
import { SqliteCaptureStore } from './storage';
import { exactObject, parseHistoryQuery, parseTaskDraft, validateProjectColor, validateTaskId, validateSourceUrl } from './tasks';
import { parseTaskPlan, parseTaskListQuery, parseProjectFilter, parseProjectName } from './planning';
import { displayAccelerator, SettingsService, settingsDisk } from './settings';
import { editorToken } from './editor-mutation';
import { WindowsPinShortcut } from './windows-pin-shortcut';
import { DataLocation, prepareV03R6Profile, rejectReservedExport } from './data-location';
import { SCHEMA_VERSION } from './storage-schema';
import { ProjectOrder, projectOrderFile } from './project-order';
import { validateAttachmentId } from './task-attachments';
import { importTaskImages, pastedTaskImage } from './task-image-input';
import { readWindowsTaskClipboard } from './windows-task-clipboard';
import { copyStoredImage } from './image-clipboard';
import { validateDashboardYear } from './dashboard';
import { PinSession } from './pin-session';

const profile = app.commandLine.getSwitchValue('user-data-dir');
const appData = app.getPath('appData');
const profilePath = normalize(profile && isAbsolute(profile) ? profile : join(appData, 'PinTask-v03-R6'));
let profileAvailable = false;
try {
  prepareV03R6Profile(profilePath, appData);
  app.setPath('userData', profilePath);
  profileAvailable = true;
} catch (error) {
  if (profile) app.commandLine.removeSwitch('user-data-dir');
  console.error('PinTask profile unavailable', error);
  dialog.showErrorBox('PinTask', `无法打开配置目录；不会使用其他 profile 或空库。\n${profilePath}`);
}
if (process.platform === 'win32') {
  app.setAppUserModelId('local.pintask.v03.r6');
}

let window: BrowserWindow | null = null;
let store: SqliteCaptureStore | null = null;
let status: Status = 'ready';
let captureSequence = 0;
let duplicateCapture: { id: string; pending: CaptureRecord } | null = null;
let taskRevision = 0;
let taskDraftDirty = false;
let preview: PrototypeState['latest'] = null;
let quitting = false;
let quitAttempt: { token: string; finish: (result: EditorQuitAck) => void } | null = null;
let backupBusy = false;
let dataBusy = false;
let recyclePurgeBusy = false;
let pickingTaskImages = false;
let mainDocumentRevision = 0;
let dataFrozen = false;
let restartNeeded = false;
let dataMessage = '';
const dataLocation = new DataLocation(profilePath, appData);
let pinSession: PinSession | null = null;
let pinLayoutTimer: ReturnType<typeof setTimeout> | null = null;
let lastBackupAt: string | null = null;
const projectOrder = new ProjectOrder(join(profilePath, projectOrderFile));
let settingsEditing = false;
let nativeGlobalShortcuts: WindowsPinShortcut | null = null;
let lastClosedPin: { database: SqliteCaptureStore; target: LifecycleTarget } | null = null;
let reopeningPin = false;
const pins = new PinWindows(
  () => window?.webContents.send(prototypeStateChanged),
  () => settings.pinPreferences,
  id => selectActiveTask(id, true),
  rememberClosedPin,
  () => operationReady() ? settings.focusedShortcuts : null,
  {
    list: id => operationReady() ? store?.readEditor(id).snapshot?.attachments.map(attachment => attachment.id) ?? [] : [],
    read: (id, attachmentId) => operationReady() ? store?.readTaskAttachment(id, attachmentId) ?? null : null,
  },
  {
    session: () => operationReady() ? store?.readEditor(null).epoch ?? null : null,
    projects: () => projectOrder.list(store!.projects('creation')),
    projectOf: id => store!.taskTarget(id) ? store!.getTaskPlan(id).projectId : undefined,
    todayIds: () => store!.todayScopeTaskIds(),
    countsByProject: ids => store!.pinScopeCountsByProject(ids),
  },
  saveOpenPins,
  schedulePinLayoutSave,
);
const resident = new ResidentDesktop(
  () => store, () => window, requestQuit,
  id => selectActiveTask(id),
  () => window?.webContents.send(prototypeStateChanged),
  openSettings,
);
const settings = new SettingsService(
  settingsDisk(join(profilePath, 'desktop-v03-r6.json'), process.platform),
  globalShortcut,
  {
    capture,
    togglePins: () => {
      try { pins.controlAll('toggle'); }
      catch (error) {
        console.error('PinTask pin toggle failed', error);
        dialog.showErrorBox('PinTask', '无法显示／隐藏贴图，请回到主窗口重试。');
      }
    },
    toggleMain: () => {
      if (!window || window.isDestroyed() || backupBusy || dataBusy || restartNeeded) return;
      if (!window.isVisible() || window.isMinimized()) resident.show();
      else if (resident.state.trayAvailable) window.hide();
    },
    reopenPin: () => { void reopenLastPin(); },
    switchPinScope: accelerator => {
      if (!operationReady()) return;
      const native = nativeGlobalShortcuts;
      if (process.platform !== 'win32') pins.openScopePicker(window);
      else if (native) pins.switchScopeOnRelease(accelerator, () => native.scopeKeysDown(accelerator), error => {
        console.error('PinTask could not switch the pin visibility scope', error);
        resident.hint('无法切换项目贴图，本次未应用。可用贴图右键菜单切换。');
      });
    },
    cancelPinScope: () => pins.cancelScopeSwitch(),
  },
  process.platform,
  {
    register: (accelerator, dispatch) => nativeGlobalShortcuts?.register(accelerator, dispatch) ?? false,
    unregister: accelerator => nativeGlobalShortcuts?.unregister(accelerator),
  },
  () => settingsEditing && workbenchFocused(),
);

function workbenchFocused(): boolean {
  return !!window && !window.isDestroyed() && window.isVisible() && !window.isMinimized() && window.isFocused();
}

function stopShortcutRecording(): true {
  if (settings.isShortcutRecording) {
    settings.setShortcutRecording(false);
    dataChanged();
  }
  return true;
}

function operationReady(): boolean {
  return !dataBusy && !backupBusy && !dataFrozen && !quitAttempt && !quitting && !restartNeeded;
}

function forgetClosedPin(id: string): void {
  if (lastClosedPin?.target.taskId === id) lastClosedPin = null;
}

function rememberClosedPin(id: string): void {
  lastClosedPin = null;
  const database = store;
  if (!database || dataFrozen || quitting || restartNeeded) return;
  try {
    const target = database.taskTarget(id);
    if (target && database.hasCapture(id)) lastClosedPin = { database, target };
  } catch (error) {
    console.error('PinTask could not remember the closed pin', error);
  }
}

async function reopenLastPin(): Promise<void> {
  const candidate = lastClosedPin;
  if (!candidate || !operationReady() || pickingTaskImages || reopeningPin) return;
  const { database, target: { taskId, epoch, lifecycle } } = candidate;
  // Consume before opening. If another pin closes while this one loads, it becomes
  // the next candidate instead of being overwritten by this attempt.
  lastClosedPin = null;
  if (database !== store) return;
  reopeningPin = true;
  try {
    const current = database.taskTarget(taskId);
    if (!current || current.epoch !== epoch || current.lifecycle !== lifecycle ||
        pins.summary().some(pin => pin.id === taskId)) return;
    const record = database.get(taskId);
    const task = database.getTask(taskId);
    if (record && task) await pins.open(record, task.title ?? '');
  } catch (error) {
    console.error('PinTask could not reopen the closed pin', error);
  } finally {
    reopeningPin = false;
  }
}

function selectActiveTask(id: string, show = false): void {
  if (!window || window.isDestroyed() || backupBusy || dataBusy || restartNeeded || quitting || quitAttempt) return;
  const target = store?.taskTarget(id);
  if (!target) return;
  if (show) resident.show();
  window.webContents.send(taskRequested, id, target.epoch, target.lifecycle);
}

function openSettings(): void {
  if (!window || window.isDestroyed()) return;
  resident.show();
  window.webContents.send(settingsRequested);
}

function requestQuit(): void {
  if (quitting || quitAttempt) return;
  stopShortcutRecording();
  if (backupBusy || dataBusy || restartNeeded) {
    dialog.showErrorBox('PinTask', restartNeeded ? '请在数据与回收中选择重启。' : '本地数据操作正在进行，请等待结束后退出。');
    return;
  }
  const current = window;
  if (!current) { quitting = true; app.quit(); return; }
  const token = randomUUID();
  // Schedule the drain without blocking the main IPC handlers used by the editor.
  void (async () => {
    try {
      const result = await drainEditor(current, token);
      if (current.isDestroyed() || current !== window) return;
      if (result !== 'drained' || taskDraftDirty) {
        resident.show();
        const answer = await dialog.showMessageBox(current, {
          type: 'question', buttons: ['继续编辑', '放弃修改并退出'], defaultId: 0, cancelId: 0,
          title: '未确认任务已保存', message: '无法确认任务草稿已保存。可返回编辑器重试，或明确放弃未保存的修改并退出。', noLink: true,
        });
        if (answer.response !== 1) return;
      }
      if (backupBusy) return;
      taskDraftDirty = false;
      quitting = true;
      app.quit();
    } catch (error) {
      console.error('PinTask quit could not be confirmed', error);
    } finally {
      quitAttempt = null;
      if (!quitting && !current.isDestroyed()) {
        try { current.webContents.send(editorQuitCancelled, token); }
        catch (error) { console.error('PinTask quit cancellation could not be sent', error); }
      }
    }
  })();
}

function drainEditor(current: BrowserWindow, token: string): Promise<EditorQuitAck> {
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      if (quitAttempt?.token === token) quitAttempt.finish('blocked');
    }, 6000);
    quitAttempt = { token, finish: outcome => { clearTimeout(timer); resolve(outcome); } };
    try { current.webContents.send(editorQuitRequested, token); }
    catch { quitAttempt.finish('blocked'); }
  });
}

function dataChanged(): void {
  try { if (window && !window.isDestroyed()) window.webContents.send(prototypeStateChanged); }
  catch (error) { console.error('PinTask data status could not be sent', error); }
}

function dataStatus(): DataLocationStatus {
  let state: ReturnType<DataLocation['state']> | undefined;
  try { state = dataLocation.state(); } catch { /* Startup or restart warnings explain an unreadable selector. */ }
  const interrupted = state && !state.selection.pending && state.stage !== 'active' ? state.context : null;
  return {
    effective: dataLocation.activeDirectory(),
    selected: state?.selection.current.directory.path ?? null,
    previous: state?.selection.previous?.directory.path ?? null,
    phase: restartNeeded ? 'restart-required' : dataBusy ? 'working' : store ? 'available' : 'unavailable',
    message: dataMessage || (interrupted ?
      `上次切换未提交。仍使用原选择；不会自动使用或清理目标 ${interrupted.target}。` : ''),
  };
}

function openSelected(): void {
  lastClosedPin = null;
  try {
    const candidate = dataLocation.open();
    try { showLatest(candidate.latest()); }
    catch (error) { dataLocation.close(); throw error; }
    store = candidate;
    status = 'ready';
    const state = dataLocation.state();
    dataMessage = state.stage === 'active' && state.context ? `当前数据库已打开。保留目录：${state.context.source}` : '';
  } catch (error) {
    if (store) { dataLocation.close(); store = null; }
    status = 'storage-error';
    dataMessage = `未打开本地数据库，也未切换到空库。请检查原磁盘、权限或其他实例，然后重试。${error instanceof Error ? ` ${error.message}` : ''}`;
    console.error('PinTask storage initialization failed', error);
  }
}

function clearPinLayoutTimer(): void {
  if (pinLayoutTimer) clearTimeout(pinLayoutTimer);
  pinLayoutTimer = null;
}

function schedulePinLayoutSave(): void {
  clearPinLayoutTimer();
  if (!pinSession) return;
  pinLayoutTimer = setTimeout(saveOpenPins, 300);
  pinLayoutTimer.unref();
}

function saveOpenPins(): void {
  clearPinLayoutTimer();
  if (!pinSession) return;
  try { pinSession.save(pins.openSnapshot(true)); }
  catch (error) { console.error('PinTask could not save the open-pin session', error); }
}

function stopSavingOpenPins(): void {
  saveOpenPins();
  pinSession = null;
}

function restoreOpenPins(): void {
  const database = store;
  if (!database || pinSession || quitting) return;
  try {
    const session = new PinSession(profilePath, dataLocation.checkedActivePinSessionKey());
    try {
      // Register every eligible window before allowing callbacks to replace the
      // snapshot. Renderer loading and visibility follow the normal open path.
      for (const { id, visibleRequested, layout } of session.loadWithLayout()) {
        try {
          const task = database.getTask(id);
          if (!task || !database.hasCapture(id)) continue;
          void pins.open({ id }, task.title, visibleRequested, layout).catch(error => {
            if (!quitting) console.error('PinTask could not restore an open pin', error);
          });
        } catch (error) { console.error('PinTask could not resolve a saved pin', error); }
      }
    } finally {
      pinSession = session;
      saveOpenPins();
    }
  } catch (error) { console.error('PinTask could not read the open-pin session', error); }
}

function requirePrototype(event: IpcMainInvokeEvent): void {
  const frame = event.senderFrame;
  if (!window || window.isDestroyed() || event.sender !== window.webContents ||
      !frame || frame.detached || frame !== window.webContents.mainFrame) {
    throw new Error('Invalid prototype request source');
  }
}

function requireMainFrame(event: IpcMainInvokeEvent): void {
  if (!event.senderFrame || event.senderFrame.detached || event.senderFrame !== event.sender.mainFrame) throw new Error('Invalid pin request frame');
}

function validDragToken(token: unknown): token is string {
  return typeof token === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(token);
}

function captureImage(record: CaptureRecord): CaptureImage {
  return {
    id: record.id,
    createdAt: record.createdAt,
    width: record.width,
    height: record.height,
    dataUrl: `data:image/png;base64,${Buffer.from(record.png).toString('base64')}`,
  };
}

function showLatest(record: CaptureRecord | null): void {
  preview = record ? { id: record.id, createdAt: record.createdAt, width: record.width, height: record.height } : null;
}

function capture(): void {
  if (dataFrozen || recyclePurgeBusy || restartNeeded || quitting || quitAttempt) return;
  captureSequence++;
  duplicateCapture = null;
  if (backupBusy) {
    status = 'save-error';
    console.error('PinTask capture paused during local backup operation');
  } else if (!store) {
    status = 'storage-error';
  } else {
    const result = captureScreenshot(readClipboardScreenshot, store);
    status = result.kind;
    if (result.kind === 'saved') {
      showLatest(result.record);
      if (settings.autoOpenCapturedPin) {
        void pins.open(result.record).catch(error => {
          console.error('PinTask could not open the saved capture as a pin', result.record.id, error);
        });
      }
    } else if (result.kind === 'duplicate') duplicateCapture = { id: result.id, pending: result.pending };
    else if ('error' in result) console.error(`PinTask capture: ${result.kind}`, result.error);
  }
  window?.webContents.send(prototypeStateChanged);
}

async function openWindow(): Promise<void> {
  const current = new BrowserWindow({
    width: 1060,
    height: 760,
    minWidth: 560,
    minHeight: 480,
    title: 'PinTask',
    // Hide the caption, but retain the Windows resize frame and native drag handling.
    ...(process.platform === 'win32' ? { titleBarStyle: 'hidden', thickFrame: true } : {}),
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
      backgroundThrottling: false,
      navigateOnDragDrop: false,
    },
  });
  if (process.platform === 'win32') current.removeMenu();
  window = current;
  if (process.platform === 'win32') {
    const notifyMaximized = () => current.webContents.send(mainWindowMaximizedChanged, current.isMaximized());
    current.on('maximize', notifyMaximized);
    current.on('unmaximize', notifyMaximized);
    current.on('restore', notifyMaximized);
  }
  current.on('close', event => {
    stopShortcutRecording();
    if (!quitting && (backupBusy || dataBusy || restartNeeded)) {
      event.preventDefault();
      dialog.showErrorBox('PinTask', restartNeeded ? '请在数据与回收中选择重启。' : '本地数据操作正在进行，请等待结束后关闭。');
      return;
    }
    if (quitting) return;
    event.preventDefault();
    if (resident.state.trayAvailable && !quitAttempt) current.hide();
    else requestQuit();
  });
  current.webContents.on('will-prevent-unload', event => {
    if (quitting) event.preventDefault();
  });
  current.on('closed', () => {
    settingsEditing = false;
    settings.stop();
    window = null;
    stopSavingOpenPins();
    pins.closeAll();
    app.quit();
  });
  current.webContents.on('render-process-gone', () => {
    settingsEditing = false;
    stopShortcutRecording();
    mainDocumentRevision++;
  });
  current.webContents.on('did-start-navigation', details => {
    if (!details.isMainFrame) return;
    if (!details.isSameDocument) {
      settingsEditing = false;
      mainDocumentRevision++;
    }
    stopShortcutRecording();
  });
  current.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  current.webContents.on('will-navigate', event => {
    event.preventDefault();
    stopShortcutRecording();
  });
  const notifyVisibility = () => {
    if (!current.isDestroyed()) current.webContents.send(mainVisibilityChanged, current.isVisible() && !current.isMinimized());
  };
  current.on('blur', stopShortcutRecording);
  current.on('show', notifyVisibility);
  const notifyHidden = () => { stopShortcutRecording(); notifyVisibility(); };
  current.on('hide', notifyHidden);
  current.on('minimize', notifyHidden);
  current.on('restore', notifyVisibility);
  current.once('ready-to-show', () => current.show());
  if (process.platform === 'win32') {
    try {
      nativeGlobalShortcuts = await WindowsPinShortcut.create(current);
      if (!current.isDestroyed()) {
        const cancel = () => pins.cancelScopeSwitch();
        powerMonitor?.on('suspend', cancel);
        powerMonitor?.on('lock-screen', cancel);
        current.once('closed', () => {
          powerMonitor?.removeListener('suspend', cancel);
          powerMonitor?.removeListener('lock-screen', cancel);
          cancel();
        });
      }
    } catch (error) { console.error('PinTask non-repeating global shortcuts unavailable', error); }
  }
  settings.start();
  restoreOpenPins();
  await current.loadFile(join(__dirname, '..', 'ui', 'index.html'));
}

async function start(): Promise<void> {
  await pins.initialize();
  openSelected();

  ipcMain.handle(readPrototypeState, (event, ...args: unknown[]): PrototypeState => {
    requirePrototype(event);
    if (args.length !== 0) throw new Error('Invalid prototype state request');
    const { requested, active, configWarning } = settings.state;
    const pinSummary = pins.summary();
    return {
      mainVisible: !!window?.isVisible() && !window.isMinimized(),
      status,
      dataLocation: dataStatus(),
      captureSequence,
      duplicateCapture: duplicateCapture && { id: duplicateCapture.id, token: duplicateCapture.pending.id,
        ...(store?.isRecycled(duplicateCapture.id) ? { recycled: true as const } : {}) },
      taskRevision,
      shortcut: displayAccelerator(active.capture ?? requested.shortcuts.capture, process.platform),
      shortcutEnabled: requested.shortcuts.capture !== null,
      shortcutRegistered: active.capture !== null,
      pinsShortcut: displayAccelerator(active.togglePins ?? requested.shortcuts.togglePins, process.platform),
      pinsShortcutEnabled: requested.shortcuts.togglePins !== null,
      pinsShortcutRegistered: active.togglePins !== null,
      settingsWarning: configWarning,
      captures: dataFrozen ? [] : store?.recent() ?? [],
      pins: pinSummary,
      pinStatuses: Object.fromEntries(pinSummary.map(({ id, visible }) => [id, visible ? 'visible' : 'hidden'])),
      latest: preview,
      desktop: resident.state,
    };
  });
  ipcMain.handle(readSettings, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 0) throw new Error('Invalid settings request');
    return settings.state;
  });
  ipcMain.handle(requestSettings, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 0) throw new Error('Invalid settings navigation request');
    openSettings();
  });
  ipcMain.handle(setSettingsEditing, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 1 || typeof args[0] !== 'boolean') throw new Error('Invalid settings editing request');
    settingsEditing = args[0];
    if (!settingsEditing) stopShortcutRecording();
  });
  ipcMain.handle(setShortcutRecording, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 1 || typeof args[0] !== 'boolean') throw new Error('Invalid shortcut recording request');
    if (!args[0]) return stopShortcutRecording();
    if (!workbenchFocused() || event.sender.isLoadingMainFrame() || !operationReady()) return false;
    const started = settings.setShortcutRecording(true);
    if (!started) dataChanged();
    return started;
  });
  const publishSettings = (apply: () => SettingsApplyResult) => {
    if (dataBusy || restartNeeded) throw new Error('本地数据路径操作正在进行。');
    const previous = settings.pinPreferences;
    const result = apply();
    if (result.kind === 'applied') {
      pins.preferencesChanged(previous);
      window?.webContents.send(prototypeStateChanged);
    }
    return result;
  };
  ipcMain.handle(applySettings, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 1) throw new Error('Invalid settings request');
    return publishSettings(() => settings.apply(args[0]));
  });
  ipcMain.handle(resetSettings, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 0) throw new Error('Invalid settings request');
    return publishSettings(() => settings.reset());
  });

  const requireStore = () => {
    if (backupBusy) throw new Error('Local backup operation in progress');
    if (recyclePurgeBusy) throw new Error('清空回收站期间不可访问任务。');
    if (dataFrozen || restartNeeded) throw new Error('数据库路径切换期间不可访问任务。');
    if (!store) throw new Error('Local capture storage unavailable');
    return store;
  };
  const taskId = (args: unknown[]) => {
    if (args.length !== 1) throw new Error('Invalid task ID');
    return validateTaskId(args[0]);
  };
  ipcMain.handle(forceCapture, (event, ...args: unknown[]) => {
    requirePrototype(event);
    const token = taskId(args);
    if (!duplicateCapture || duplicateCapture.pending.id !== token) throw new Error('重复收录请求已失效。');
    const record = { ...duplicateCapture.pending, createdAt: new Date().toISOString() };
    requireStore().saveCapture(record, true);
    duplicateCapture = null;
    status = 'saved';
    captureSequence++;
    showLatest(record);
    window?.webContents.send(prototypeStateChanged);
  });
  const publishTaskChange = () => {
    pins.refreshScope?.();
    taskRevision++;
    window?.webContents.send(prototypeStateChanged);
  };
  const changedTask = () => {
    publishTaskChange();
    resident.check();
  };
  const updatePinTitle = (task: { id: string; title: string | null }) => {
    try { pins.updateTitle(task.id, task.title ?? ''); }
    catch (error) { console.error('PinTask title could not be updated on the open pin', error); }
  };
  ipcMain.handle(readTasks, (event, ...args: unknown[]) => {
    requirePrototype(event);
    const [view, before] = args;
    if (args.length !== 2 || view !== 'all') throw new Error('Invalid task view');
    const cursor = before === null ? null : validateTaskId(before);
    return requireStore().tasks(view, cursor);
  });
  ipcMain.handle(readTask, (event, ...args: unknown[]) => {
    requirePrototype(event);
    const task = requireStore().getTask(taskId(args));
    if (!task) throw new Error('Task not found');
    return task;
  });
  ipcMain.handle(readDashboard, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 1) throw new Error('Invalid dashboard request');
    const year = validateDashboardYear(args[0]);
    return requireStore().dashboard(year);
  });
  ipcMain.handle(createTextTask, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 1) throw new Error('Invalid task draft');
    const task = requireStore().createText(parseTaskDraft(args[0]));
    changedTask();
    return task;
  });
  ipcMain.handle(updateTask, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 2) throw new Error('Invalid task update');
    const task = requireStore().updateTask(validateTaskId(args[0]), parseTaskDraft(args[1]));
    updatePinTitle(task);
    changedTask();
    return task;
  });
  ipcMain.handle(readHistory, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 2) throw new Error('Invalid history request');
    const query = parseHistoryQuery(args[0]);
    const cursor = args[1] === null ? null : validateTaskId(args[1]);
    return requireStore().history(query, cursor);
  });
  ipcMain.handle(completeTask, (event, ...args: unknown[]) => {
    requirePrototype(event);
    const task = requireStore().completeTask(taskId(args));
    changedTask();
    return task;
  });
  ipcMain.handle(reopenTask, (event, ...args: unknown[]) => {
    requirePrototype(event);
    const task = requireStore().reopenTask(taskId(args));
    changedTask();
    return task;
  });
  ipcMain.handle(openTaskSource, async (event, ...args: unknown[]) => {
    requirePrototype(event);
    const database = requireStore();
    const id = taskId(args);
    const target = database.taskTarget(id);
    const task = database.getTask(id);
    if (!task || !target) throw new Error('Task not found');
    const url = validateSourceUrl(task.sourceUrl);
    if (!url) throw new Error('Task has no source URL');
    if (!window) throw new Error('Task window unavailable');
    const answer = await dialog.showMessageBox(window, {
      type: 'question', buttons: ['取消', '在浏览器打开'], defaultId: 0, cancelId: 0,
      title: '打开来源链接', message: '将使用系统浏览器访问以下地址：', detail: url, noLink: true,
    });
    if (answer.response !== 1) return;
    if (quitting || quitAttempt || requireStore() !== database) throw new Error('Task no longer available');
    const current = database.taskTarget(id);
    if (!current || current.epoch !== target.epoch || current.lifecycle !== target.lifecycle ||
        database.getTask(id)?.sourceUrl !== url) throw new Error('Task or source changed; reopen the task to try again');
    await shell.openExternal(url);
  });
  ipcMain.handle(setTaskDraftDirty, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 1 || typeof args[0] !== 'boolean') throw new Error('Invalid task draft state');
    taskDraftDirty = args[0];
  });
  ipcMain.handle(readTaskEditor, (event, ...args: unknown[]) => {
    requirePrototype(event);
    return requireStore().readEditor(args.length === 1 && args[0] === null ? null : taskId(args));
  });
  ipcMain.handle(writeTaskEditor, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 1) throw new Error('Invalid editor write request');
    const database = requireStore();
    const result = database.writeEditor(args[0]);
    if (result.kind === 'committed' && !result.replayed) {
      updatePinTitle(result.head.task);
      // A committed command has passed storage validation. Only attachment edits
      // can invalidate a live pin's image; pins are never reopened implicitly.
      if (Object.hasOwn((args[0] as EditorCommand).patch, 'attachments')) {
        const id = result.head.task.id;
        if (!result.head.attachments.length) forgetClosedPin(id);
        try {
          pins.refreshTaskImage(id);
          preview = database.recent()[0] ?? null;
        } catch (error) { console.error('PinTask attachment preview could not be refreshed', error); }
      }
      changedTask();
    }
    return result;
  });
  ipcMain.handle(classifyTask, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 1 || quitting || quitAttempt) throw new Error('Task classification unavailable');
    const result = requireStore().classify(args[0]);
    if (result.kind === 'committed' && !result.replayed) publishTaskChange();
    return result;
  });
  ipcMain.handle(readTaskChildren, (event, ...args: unknown[]) => {
    requirePrototype(event);
    return requireStore().readTaskChildren(taskId(args));
  });
  ipcMain.handle(setTaskParent, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 1 || quitting || quitAttempt) throw new Error('Task hierarchy change unavailable');
    const result = requireStore().setTaskParent(args[0]);
    if (result.kind === 'committed') publishTaskChange();
    return result;
  });
  ipcMain.handle(acknowledgeEditorQuit, (event, ...args: unknown[]) => {
    requirePrototype(event);
    const [token, result] = args;
    if (args.length !== 2 || (result !== 'drained' && result !== 'blocked')) throw new Error('Invalid editor quit response');
    if (editorToken(token) === quitAttempt?.token) quitAttempt.finish(result);
  });

  const noArguments = (args: unknown[]) => {
    if (args.length) throw new Error('Invalid request arguments');
  };
  ipcMain.handle(readDataStats, (event, ...args: unknown[]) => {
    requirePrototype(event); noArguments(args);
    if (!store || dataFrozen || backupBusy) return null;
    return { ...store.dataStats(), lastBackupAt };
  });
  ipcMain.handle(openDataDirectory, async (event, ...args: unknown[]) => {
    requirePrototype(event); noArguments(args);
    if (dataBusy || restartNeeded) throw new Error('本地数据路径操作正在进行。');
    const failure = await shell.openPath(dataLocation.checkedActiveDirectory());
    if (failure) throw new Error(`无法打开数据目录：${failure}`);
  });
  const requireAttachmentStore = () => {
    if (!operationReady()) throw new Error('当前无法访问任务图片。');
    return requireStore();
  };
  ipcMain.handle(pickTaskImages, async (event, ...args: unknown[]) => {
    requirePrototype(event); noArguments(args);
    const database = requireAttachmentStore();
    if (pickingTaskImages) throw new Error('请选择或关闭已打开的图片选择窗口。');
    const { epoch } = database.readEditor(null);
    const document = mainDocumentRevision;
    const checkCurrent = () => {
      requirePrototype(event);
      if (document !== mainDocumentRevision || requireAttachmentStore() !== database ||
          database.readEditor(null).epoch !== epoch) throw new Error('任务窗口或数据库已变更，请重新选择图片。');
    };
    pickingTaskImages = true;
    try {
      const choice = await dialog.showOpenDialog(window!, {
        title: '选择本机任务图片', properties: ['openFile', 'multiSelections', 'noResolveAliases', 'dontAddToRecent'],
        filters: [{ name: 'PNG / JPEG 图片', extensions: ['png', 'jpg', 'jpeg'] }],
      });
      checkCurrent();
      if (choice.canceled) return [];
      const images = await importTaskImages(choice.filePaths, bytes => nativeImage.createFromBuffer(bytes), checkCurrent);
      checkCurrent();
      return images;
    } finally { pickingTaskImages = false; }
  });
  ipcMain.handle(pasteTaskImage, (event, ...args: unknown[]) => {
    requirePrototype(event); noArguments(args);
    requireAttachmentStore();
    if (pickingTaskImages) throw new Error('请先关闭图片选择窗口。');
    return pastedTaskImage(readWindowsTaskClipboard(), (pixels, size) => nativeImage.createFromBitmap(pixels, size));
  });
  ipcMain.handle(readTaskAttachment, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 2) throw new Error('Invalid task attachment request');
    const id = validateTaskId(args[0]);
    const attachmentId = validateAttachmentId(args[1]);
    const record = requireAttachmentStore().readTaskAttachment(id, attachmentId);
    if (!record) throw new Error('Saved task attachment not found');
    return captureImage(record);
  });
  ipcMain.handle(copyTaskAttachment, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 2) throw new Error('Invalid task attachment request');
    const id = validateTaskId(args[0]);
    const attachmentId = validateAttachmentId(args[1]);
    return copyStoredImage(requireAttachmentStore().readTaskAttachment(id, attachmentId));
  });
  const failedLocation = (error: unknown, detail: string): DataLocationResult => {
    console.error('PinTask data location operation failed', error);
    dataMessage = `${detail}${error instanceof Error ? ` ${error.message}` : ''}`;
    return { kind: 'failed', message: dataMessage };
  };
  ipcMain.handle(moveDataDirectory, async (event, ...args: unknown[]): Promise<DataLocationResult> => {
    requirePrototype(event); noArguments(args);
    const current = window!;
    if (!operationReady() || !store) throw new Error('当前无法切换数据库。');
    dataBusy = true;
    dataMessage = '正在选择本机目标目录…';
    dataChanged();
    let token: string | null = null;
    try {
      const choice = await dialog.showOpenDialog(current, { title: '选择新的本机数据库目录', properties: ['openDirectory'] });
      if (choice.canceled || choice.filePaths.length !== 1) {
        return { kind: 'cancelled', message: dataMessage = '已取消。未更改数据库路径。' };
      }
      const target = dataLocation.preflight(choice.filePaths[0]);
      const answer = await dialog.showMessageBox(current, {
        type: 'warning', buttons: ['取消', '复制并准备重启'], defaultId: 0, cancelId: 0, noLink: true,
        title: '确认更换数据库目录', message: '校验副本后，需重启才能使用新目录。',
        detail: `原目录：${dataLocation.activeDirectory()}\n新目录：${target.path}\n原库保留，不同步，不覆盖任何现有库。`,
      });
      if (answer.response !== 1 || current.isDestroyed()) {
        return { kind: 'cancelled', message: dataMessage = '已取消。未更改数据库路径。' };
      }
      token = randomUUID();
      const result = await drainEditor(current, token);
      if (result !== 'drained' || taskDraftDirty || current.isDestroyed()) {
        return { kind: 'failed', message: dataMessage = '无法确认草稿已保存。数据库未移动；请回到编辑器修正或重试。' };
      }
      dataFrozen = true;
      resident.setPaused(true);
      dataMessage = '正在暂停提醒并准备一致副本；暂不可修改任务或退出。';
      dataChanged();
      await dataLocation.move(target, () => resident.settleDeliveries(), stage => {
        dataMessage = ({
          preflight: '等待在途提醒完成…', quiesced: '正在复制 SQLite 一致快照…',
          staged: '正在校验副本及全部 PNG…', verified: '校验通过，正在独占发布目标…',
          'target-published': '目标已发布，正在提交路径选择…',
          'pointer-committed': '新目录已选定。请重启后使用；原库保留。', active: '',
        })[stage];
        dataChanged();
      });
      restartNeeded = true;
      return { kind: 'restart-required', message: dataMessage };
    } catch (error) {
      if (dataFrozen && !dataLocation.canResumeSource()) restartNeeded = true;
      return failedLocation(error, restartNeeded ?
        '无法确认原连接仍可用。为保护数据，写入保持暂停，请重启核对已提交的选择。' :
        '未切换数据路径，原库保留。目标文件如已产生会保留；请使用另一个可用目录重试。');
    } finally {
      dataBusy = false;
      quitAttempt = null;
      if (!restartNeeded && dataFrozen) { dataFrozen = false; resident.setPaused(false); }
      if (token && !current.isDestroyed()) {
        try { current.webContents.send(editorQuitCancelled, token); }
        catch (error) { console.error('PinTask migration draft guard could not be released', error); }
      }
      dataChanged();
    }
  });
  ipcMain.handle(retryDataDirectory, (event, ...args: unknown[]): DataLocationResult => {
    requirePrototype(event); noArguments(args);
    if (!operationReady() || store) throw new Error('当前不需要重试打开。');
    openSelected();
    if (store) {
      restoreOpenPins();
      taskRevision++;
      resident.check();
    }
    dataChanged();
    return { kind: store ? 'opened' : 'failed', message: dataMessage || '已重新打开所选数据库。' };
  });
  ipcMain.handle(usePreviousDataDirectory, async (event, ...args: unknown[]): Promise<DataLocationResult> => {
    requirePrototype(event); noArguments(args);
    if (!operationReady() || store || taskDraftDirty) throw new Error('当前无法使用以前的数据库。');
    dataBusy = true;
    dataChanged();
    try {
      const { selection } = dataLocation.state();
      if (!selection.previous) throw new Error('没有已记录的以前目录。');
      const previous = selection.previous;
      const answer = await dialog.showMessageBox(window!, {
        type: 'warning', buttons: ['取消', '验证以前的数据库'], defaultId: 0, cancelId: 0, noLink: true,
        title: '明确使用以前的数据库',
        message: '仅在不能重新访问所选数据库时使用。以前的库可能缺少切换后新增或修改的任务；不会合并两份数据。',
        detail: `当前选择：${selection.current.directory.path}\n以前目录：${previous.directory.path}\n校验后仍需重启；两个目录都保留。`,
      });
      if (answer.response !== 1) return { kind: 'cancelled', message: '已取消，数据库选择不变。' };
      try { dataLocation.recoverPrevious(previous); }
      catch (error) {
        // A failed commit or close can be ambiguous. Do not retry a different pointer in this process.
        try { restartNeeded = JSON.stringify(dataLocation.state().selection) !== JSON.stringify(selection); }
        catch { restartNeeded = true; }
        throw error;
      }
      restartNeeded = true;
      dataMessage = '已验证并选定以前的数据库。请重启后使用；原选择仍保留。';
      return { kind: 'restart-required', message: dataMessage };
    } catch (error) {
      return failedLocation(error, restartNeeded ? '请重启核对数据库选择。' : '未能使用以前的数据库，不会打开空库。');
    } finally { dataBusy = false; dataChanged(); }
  });
  ipcMain.handle(restartDataDirectory, (event, ...args: unknown[]) => {
    requirePrototype(event); noArguments(args);
    if (!restartNeeded || dataBusy || quitting || taskDraftDirty) throw new Error('当前无法安全重启。');
    try {
      // Electron's default relaunch arguments preserve the original command line, including --user-data-dir.
      app.relaunch();
    } catch (error) {
      failedLocation(error, '无法安排重启。请重试；未恢复对原连接的写入。');
      dataChanged();
      throw new Error(dataMessage);
    }
    quitting = true;
    app.quit();
  });
  ipcMain.handle(readRecyclePage, (event, ...args: unknown[]) => {
    requirePrototype(event);
    const [before] = args;
    if (args.length !== 1 || (before !== null && typeof before !== 'number')) throw new Error('Invalid recycle request');
    return requireStore().recyclePage(before);
  });
  ipcMain.handle(readRecycledTask, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 2 || typeof args[1] !== 'boolean') throw new Error('Invalid recycle task request');
    return requireStore().recycledTask(validateTaskId(args[0]), args[1]);
  });
  ipcMain.handle(changeRecycle, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 2 || taskDraftDirty || quitting || quitAttempt) throw new Error('Recycle operation unavailable');
    const database = requireStore();
    const result = database.changeRecycle(args[0], args[1]);
    if (result.kind === 'recycled') {
      forgetClosedPin(result.target.taskId);
      resident.closeTask(result.target.taskId);
      try { pins.closeTask(result.target.taskId); }
      catch (error) { console.error('PinTask could not close recycled task pin cleanly', error); }
    }
    if (result.kind === 'recycled' || result.kind === 'restored') {
      // Only refresh metadata, never reopen a pin or deliver a previous notification.
      preview = database.recent()[0] ?? null;
      publishTaskChange();
    }
    return result;
  });
  ipcMain.handle(emptyRecycleBin, async (event, ...args: unknown[]): Promise<EmptyRecycleResult> => {
    requirePrototype(event); noArguments(args);
    const current = window!;
    const database = store;
    if (!database || !operationReady() || dataFrozen || taskDraftDirty || pickingTaskImages) {
      return { kind: 'failed', count: 0, message: '当前无法清空回收站。请先保存或放弃草稿，并等待其他操作结束。' };
    }
    const document = mainDocumentRevision;
    let backupPath: string | undefined;
    let remindersPaused = false;
    recyclePurgeBusy = dataBusy = true;
    dataChanged();
    try {
      if (!dataLocation.canResumeSource()) throw new Error('当前数据库或独占租约不可用。');
      const directory = dataLocation.checkedActiveDirectory();
      const { epoch } = database.readEditor(null);
      const snapshot = database.recyclePurgeSnapshot();
      if (snapshot.tasks === 0) return { kind: 'empty', count: 0, message: '回收站已经为空。' };
      const checkCurrent = () => {
        requirePrototype(event);
        if (document !== mainDocumentRevision || !recyclePurgeBusy || !dataBusy || store !== database ||
            taskDraftDirty || quitAttempt || quitting || backupBusy || dataFrozen || restartNeeded ||
            !dataLocation.canResumeSource() || dataLocation.checkedActiveDirectory() !== directory ||
            database.readEditor(null).epoch !== epoch ||
            database.recyclePurgeSnapshot().stamp !== snapshot.stamp) {
          throw new Error('回收站、草稿或数据库已变更，请重新确认。');
        }
      };
      const answer = await dialog.showMessageBox(current, {
        type: 'warning', title: '确认清空回收站', buttons: ['取消', '清空回收站'], defaultId: 0, cancelId: 0, noLink: true,
        message: `从当前数据库移除回收站中的 ${snapshot.tasks} 项任务、${snapshot.attachments} 张图片及这些任务的事件历史。`,
        detail: '不影响未回收任务或已有备份。清空前会保存并校验本地保护备份；不能直接撤销，只能显式恢复备份。不执行磁盘安全擦除。',
      });
      if (answer.response !== 1) return { kind: 'cancelled', count: 0, message: '已取消，回收站未改变。' };
      checkCurrent();
      remindersPaused = true;
      resident.setPaused(true);
      await resident.settleDeliveries();
      checkCurrent();

      // A uniquely and exclusively created directory keeps export from replacing
      // any existing backup (including an empty file reserved by another action).
      const backupDirectory = join(directory, `pre-purge-${randomUUID()}`);
      mkdirSync(backupDirectory, { mode: 0o700 });
      const destination = join(backupDirectory, `PinTask-v${SCHEMA_VERSION}-pre-purge.sqlite`);
      try {
        database.exportBackup(destination); // Publishes only after full snapshot validation.
        const file = openSync(destination, 'r+');
        try { fsyncSync(file); } finally { closeSync(file); }
        backupPath = destination;
        lastBackupAt = new Date().toISOString();
      } catch (error) {
        try { rmdirSync(backupDirectory); } catch { /* Never delete a published file. */ }
        throw error;
      }
      checkCurrent();
      const count = database.purgeRecycle(snapshot.stamp);
      try {
        if (duplicateCapture && !database.getTask(duplicateCapture.id) && !database.isRecycled(duplicateCapture.id)) {
          duplicateCapture = null;
          if (status === 'duplicate') status = 'ready';
        }
        preview = database.recent()[0] ?? null;
      } catch (error) { console.error('PinTask purge preview could not be refreshed', error); }
      taskRevision++;
      return { kind: 'emptied', count, backupPath, message: `已清空 ${count} 项回收任务；本地保护备份已保留。` };
    } catch (error) {
      console.error('PinTask recycle purge failed', error);
      return {
        kind: 'failed', count: 0, ...(backupPath ? { backupPath } : {}),
        message: `未清空回收站。${error instanceof Error ? ` ${error.message}` : ''}`,
      };
    } finally {
      recyclePurgeBusy = dataBusy = false;
      try { if (remindersPaused) resident.setPaused(false); }
      catch (error) { console.error('PinTask reminder scheduling could not be resumed', error); }
      dataChanged();
    }
  });
  ipcMain.handle('pintask:read-projects', (event, ...args: unknown[]) => {
    requirePrototype(event); noArguments(args);
    return projectOrder.list(requireStore().projects('creation'));
  });
  ipcMain.handle('pintask:create-project', (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 2) throw new Error('Invalid project request');
    const result = requireStore().createProject(parseProjectName(args[0]), validateProjectColor(args[1]));
    changedTask(); return result;
  });
  ipcMain.handle('pintask:rename-project', (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 3) throw new Error('Invalid project request');
    const result = requireStore().renameProject(validateTaskId(args[0]), parseProjectName(args[1]), validateProjectColor(args[2]));
    changedTask(); return result;
  });
  ipcMain.handle('pintask:delete-project', (event, ...args: unknown[]) => {
    requirePrototype(event);
    const id = taskId(args);
    if (taskDraftDirty) throw new Error('Save or discard task draft before deleting a project');
    requireStore().deleteProject(id);
    changedTask();
  });
  ipcMain.handle(reorderProjects, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 1 || !operationReady()) throw new Error('Invalid or unavailable project order request');
    const result = projectOrder.reorder(args[0], requireStore().projects('creation'));
    publishTaskChange();
    return result;
  });
  ipcMain.handle('pintask:read-task-plan', (event, ...args: unknown[]) => {
    requirePrototype(event);
    return requireStore().getTaskPlan(taskId(args));
  });
  ipcMain.handle('pintask:save-planned-task', (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 3) throw new Error('Invalid planned task request');
    const result = requireStore().savePlannedTask(
      args[0] === null ? null : validateTaskId(args[0]), parseTaskDraft(args[1]), parseTaskPlan(args[2]),
    );
    updatePinTitle(result);
    changedTask(); return result;
  });
  ipcMain.handle('pintask:read-task-page', (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 2) throw new Error('Invalid task page request');
    return requireStore().taskPage(parseTaskListQuery(args[0]), args[1] === null ? null : validateTaskId(args[1]));
  });
  ipcMain.handle('pintask:read-project-history', (event, ...args: unknown[]) => {
    requirePrototype(event);
    const [query, project, before, category] = args;
    if ((args.length !== 3 && args.length !== 4) || (args.length === 4 && category === undefined) ||
        (category !== undefined && category !== 'tasks' && category !== 'subtasks')) {
      throw new Error('Invalid project history request');
    }
    if (before !== null && typeof before !== 'string') throw new Error('Invalid task id');
    return requireStore().projectHistory(
      parseHistoryQuery(query), parseProjectFilter(project), before, category,
    );
  });
  ipcMain.handle('pintask:read-today', (event, ...args: unknown[]) => {
    requirePrototype(event); noArguments(args);
    resident.check();
    return requireStore().today();
  });
  ipcMain.handle('pintask:set-waiting', (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (args.length !== 2 || typeof args[1] !== 'boolean') throw new Error('Invalid waiting request');
    const result = requireStore().setWaiting(validateTaskId(args[0]), args[1]);
    changedTask(); return result;
  });
  ipcMain.handle('pintask:hide-window', (event, ...args: unknown[]) => {
    requirePrototype(event); noArguments(args);
    if (!resident.state.trayAvailable || backupBusy || dataBusy || restartNeeded) throw new Error('Tray unavailable or data operation in progress');
    window?.hide();
  });
  ipcMain.handle(readMainWindowMaximized, (event, ...args: unknown[]) => {
    requirePrototype(event); noArguments(args);
    return process.platform === 'win32' ? window!.isMaximized() : null;
  });
  ipcMain.handle(controlMainWindow, (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (process.platform !== 'win32') throw new Error('Custom window controls unavailable');
    const [action] = args;
    if (args.length !== 1 || (action !== 'minimize' && action !== 'toggle-maximized' && action !== 'close')) {
      throw new Error('Invalid window control request');
    }
    const current = window!;
    if (!current.isVisible() || current.isMinimized()) return;
    if (action === 'minimize') current.minimize();
    else if (action === 'close') current.close();
    else if (current.isMaximized()) current.unmaximize();
    else current.maximize();
  });
  ipcMain.handle('pintask:quit-app', (event, ...args: unknown[]) => {
    requirePrototype(event); noArguments(args);
    requestQuit();
  });
  async function backupOperation(restore: boolean): Promise<BackupResult> {
    const current = window;
    const database = requireStore();
    if (!current || taskDraftDirty || quitAttempt || !operationReady()) throw new Error('Save or discard draft before local backup operation');
    backupBusy = true;
    resident.setPaused(true);
    try {
      if (restore) {
        const choice = await dialog.showOpenDialog(current, {
          title: `选择 PinTask v${SCHEMA_VERSION} 本地备份`, properties: ['openFile'],
          filters: [{ name: 'PinTask SQLite 备份', extensions: ['sqlite'] }],
        });
        if (choice.canceled || choice.filePaths.length !== 1) return { kind: 'cancelled', message: '已取消恢复，原数据未改变。' };
        const answer = await dialog.showMessageBox(current, {
          type: 'warning', buttons: ['取消', '恢复所选备份'], defaultId: 0, cancelId: 0, noLink: true,
          title: '确认恢复本地备份',
          message: `将用所选 PinTask v${SCHEMA_VERSION} 备份替换当前任务（含回收站）、图片、项目及提醒记录。`,
          detail: `当前数据会先保留一致的 pre-restore 副本。不支持旧版本备份；损坏或不兼容的备份将被拒绝。\n${choice.filePaths[0]}`,
        });
        if (answer.response !== 1) return { kind: 'cancelled', message: '已取消恢复，原数据未改变。' };
        // Backup restore replaces contents, not the DataLocation file identity.
        // Clear the old generation before committing; on failure the old windows
        // still belong to the old data and can be snapshotted again.
        const session = pinSession ?? new PinSession(profilePath, dataLocation.checkedActivePinSessionKey());
        session.clear();
        clearPinLayoutTimer();
        pinSession = null;
        try { database.restoreBackup(choice.filePaths[0]); }
        catch (error) {
          pinSession = session;
          saveOpenPins();
          throw error;
        }
        lastClosedPin = null;
        duplicateCapture = null;
        try { pins.closeAll(); }
        finally { pinSession = session; }
        resident.reset();
        pins.resetScope?.();
        showLatest(database.latest());
        status = 'ready';
        taskDraftDirty = false;
        taskRevision++;
        current.webContents.send(prototypeStateChanged);
        return { kind: 'restored', message: '备份已恢复；当前数据的一致副本保留在数据库目录。请重新选择任务。' };
      }
      const choice = await dialog.showSaveDialog(current, {
        title: `导出 PinTask v${SCHEMA_VERSION} 本地备份`,
        defaultPath: `PinTask-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`,
        filters: [{ name: 'PinTask SQLite 备份', extensions: ['sqlite'] }],
        properties: ['showOverwriteConfirmation'],
      });
      if (choice.canceled || !choice.filePath) return { kind: 'cancelled', message: '已取消备份。' };
      if (basename(choice.filePath).toLowerCase() === projectOrderFile) throw new Error('不能将备份写入项目排序配置文件。');
      rejectReservedExport(choice.filePath, appData);
      database.exportBackup(choice.filePath);
      lastBackupAt = new Date().toISOString();
      current.webContents.send(prototypeStateChanged);
      return { kind: 'exported', message: '本地一致备份已导出，包含回收站、图片、任务、项目、历史和提醒；请妥善保管。' };
    } finally {
      backupBusy = false;
      resident.setPaused(false);
    }
  }
  ipcMain.handle('pintask:export-backup', (event, ...args: unknown[]) => {
    requirePrototype(event); noArguments(args);
    return backupOperation(false);
  });
  ipcMain.handle('pintask:restore-backup', (event, ...args: unknown[]) => {
    requirePrototype(event); noArguments(args);
    return backupOperation(true);
  });

  ipcMain.handle(readCaptureImage, (event, ...args: unknown[]) => {
    requirePrototype(event);
    const [id] = args;
    if (args.length !== 1 || typeof id !== 'string' || id.length === 0 || id.length > 128) {
      throw new Error('Invalid capture ID');
    }
    const record = requireStore().get(id);
    if (!record) throw new Error('Saved screenshot not found');
    return captureImage(record);
  });

  ipcMain.handle(openPin, async (event, ...args: unknown[]) => {
    requirePrototype(event);
    if (!operationReady()) throw new Error('Task pin operation unavailable');
    if (args.length !== 1 || typeof args[0] !== 'string' || args[0].length === 0 || args[0].length > 128) {
      throw new Error('Invalid capture ID');
    }
    const database = requireStore();
    const record = database.get(args[0]);
    if (!record) throw new Error('Saved screenshot not found');
    forgetClosedPin(record.id);
    await pins.open(record, database.getTask(record.id)?.title ?? '');
  });
  function taskPinTarget(event: IpcMainInvokeEvent, args: unknown[]) {
    requirePrototype(event);
    const id = taskId(args);
    if (!operationReady()) throw new Error('Task pin operation unavailable');
    const database = requireStore();
    if (!database.hasCapture(id)) throw new Error('Saved screenshot not found');
    return { id, database };
  }
  ipcMain.handle(toggleTaskPin, async (event, ...args: unknown[]) => {
    const { id, database } = taskPinTarget(event, args);
    await pins.toggle(id, () => {
      const record = database.get(id);
      if (!record) throw new Error('Saved screenshot not found');
      forgetClosedPin(id);
      return record;
    }, database.getTask(id)?.title ?? '');
  });
  ipcMain.handle(toggleTaskPinVisibility, async (event, ...args: unknown[]) => {
    const { id } = taskPinTarget(event, args);
    await pins.toggleVisibility(id);
  });
  ipcMain.handle(controlPins, (event, ...args: unknown[]) => {
    requirePrototype(event);
    const [action] = args;
    if (args.length !== 1 ||
        (action !== 'show' && action !== 'hide' && action !== 'toggle' && action !== 'recover')) {
      throw new Error('Invalid batch pin action');
    }
    pins.controlAll(action);
  });
  ipcMain.handle(readPinImage, (event, ...args: unknown[]) => {
    requireMainFrame(event);
    const [revision] = args;
    if (args.length === 0) return pins.image(event.sender);
    if (args.length !== 1 || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision <= 0) {
      throw new Error('Invalid pin image request');
    }
    return pins.image(event.sender, revision);
  });
  ipcMain.handle(readPinState, (event, ...args: unknown[]) => {
    requireMainFrame(event);
    if (args.length !== 0) throw new Error('Invalid pin state request');
    return pins.state(event.sender);
  });
  const titleEdits = new WeakMap<WebContents, { database: SqliteCaptureStore; epoch: string; head: EditorSnapshot }>();
  ipcMain.handle(editPinTitle, (event, ...args: unknown[]): PinTitleEditResult => {
    requireMainFrame(event);
    const { sender } = event;
    const [input] = args;
    if (args.length !== 1 || !input || typeof input !== 'object' || !('kind' in input)) {
      throw new Error('Invalid pin title operation');
    }
    const { kind } = input;
    if (kind !== 'begin' && kind !== 'cancel' && kind !== 'save') throw new Error('Invalid pin title operation');
    const { title } = exactObject(input, kind === 'save' ? ['kind', 'title'] : ['kind'], 'pin title operation');
    const unavailable = '当前贴图或任务不可编辑，请重新选中贴图后按 F2。';
    const finish = () => { titleEdits.delete(sender); pins.finishTitleEdit(sender); };
    if (kind === 'cancel') {
      if (titleEdits.has(sender)) finish();
      return { kind: 'cancelled' };
    }
    if (!operationReady() || dataFrozen || !store) return { kind: 'failed', message: '数据操作进行中或本地库不可用。' };
    const database = store;
    if (kind === 'begin') {
      const id = pins.beginTitleEdit(sender);
      if (!id) return { kind: 'failed', message: unavailable };
      try {
        const { epoch, snapshot: head } = database.readEditor(id);
        if (head?.attachments.length) {
          titleEdits.set(sender, { database, epoch, head });
          return { kind: 'editing', title: head.task.title ?? '' };
        }
      } catch (error) {
        finish();
        throw error;
      }
      finish();
      return { kind: 'failed', message: unavailable };
    }
    const edit = titleEdits.get(sender);
    if (!edit || edit.database !== database || pins.titleEditTask(sender) !== edit.head.task.id) {
      return { kind: 'failed', message: unavailable };
    }
    if (typeof title !== 'string' || title.length > 500 || /[\0\r\n]/.test(title)) {
      return { kind: 'failed', message: '请输入不超过 500 字的单行标题。' };
    }
    const { task, revisions } = edit.head;
    const result = database.writeEditor({
      epoch: edit.epoch, taskId: task.id, mutationId: randomUUID(), version: 0, operation: 'patch',
      patch: { content: { title, notes: task.notes, sourceUrl: task.sourceUrl } },
      expected: { lifecycle_revision: revisions.lifecycle_revision, content_revision: revisions.content_revision },
    } satisfies EditorCommand);
    if (result.kind !== 'committed') return { kind: 'failed', message: result.kind === 'stale-groups'
      ? '任务内容已在别处修改。按 Esc 取消，再按 F2 读取最新标题。'
      : '任务或数据集已变更。请取消后重新打开贴图。' };
    finish();
    updatePinTitle(result.head.task);
    changedTask();
    return { kind: 'saved', title: result.head.task.title ?? '' };
  });
  ipcMain.handle(controlPin, (event, ...args: unknown[]) => {
    requireMainFrame(event);
    const [action] = args;
    if (args.length !== 1 ||
        (action !== 'zoom-in' && action !== 'zoom-out' && action !== 'toggle-topmost' && action !== 'menu' &&
           action !== 'close' && action !== 'double-click-close' && action !== 'toggle-mode' &&
            action !== 'reset-crop' && action !== 'undock' && action !== 'edge-enter' && action !== 'edge-leave' &&
            action !== 'previous-image' && action !== 'next-image')) {
      throw new Error('Invalid pin action');
    }
    pins.control(event.sender, action);
  });
  ipcMain.handle(beginPinDrag, (event, ...args: unknown[]) => {
    requireMainFrame(event);
    if (args.length !== 0) throw new Error('Invalid pin drag start');
    return pins.beginDrag(event.sender);
  });
  ipcMain.handle(updatePinDrag, (event, ...args: unknown[]) => {
    requireMainFrame(event);
    const [token] = args;
    if (args.length !== 1 || !validDragToken(token)) throw new Error('Invalid pin drag update');
    return pins.updateDrag(event.sender, token);
  });
  ipcMain.handle(endPinDrag, (event, ...args: unknown[]) => {
    requireMainFrame(event);
    const [token, commit] = args;
    if (args.length !== 2 || !validDragToken(token) || typeof commit !== 'boolean') throw new Error('Invalid pin drag end');
    pins.endDrag(event.sender, token, commit);
  });
  ipcMain.handle(zoomPinWheel, (event, ...args: unknown[]) => {
    requireMainFrame(event);
    const [steps] = args;
    if (args.length !== 1 || typeof steps !== 'number' || !Number.isInteger(steps) || steps === 0 || Math.abs(steps) > 4) {
      throw new Error('Invalid pin wheel steps');
    }
    return pins.wheel(event.sender, steps);
  });
  ipcMain.handle(editPinCrop, (event, ...args: unknown[]) => {
    requireMainFrame(event);
    const [input] = args;
    if (args.length !== 1 || !input || typeof input !== 'object' || !('kind' in input)) {
      throw new Error('Invalid pin crop request');
    }
    const numberIn = (value: unknown, min: number) =>
      typeof value === 'number' && Number.isFinite(value) && value >= min && value <= 1;
    let edit: PinCropEdit;
    if (input.kind === 'select') {
      const { x, y, width, height } = exactObject(input, ['kind', 'x', 'y', 'width', 'height'], 'pin crop selection');
      if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number' ||
          ![x, y, width, height].every(value => numberIn(value, 0)) || width <= 0 || height <= 0 ||
          x + width > 1 + Number.EPSILON || y + height > 1 + Number.EPSILON) {
        throw new Error('Invalid pin crop bounds');
      }
      edit = { kind: 'select', x, y, width, height };
    } else if (input.kind === 'pan') {
      const { dx, dy } = exactObject(input, ['kind', 'dx', 'dy'], 'pin crop pan');
      if (typeof dx !== 'number' || typeof dy !== 'number' || !numberIn(dx, -1) || !numberIn(dy, -1)) {
        throw new Error('Invalid pin crop pan');
      }
      edit = { kind: 'pan', dx, dy };
    } else throw new Error('Invalid pin crop operation');
    pins.editCrop(event.sender, edit);
  });
  ipcMain.handle(readRiskMetrics, (event, ...args: unknown[]): RiskMetrics => {
    requirePrototype(event);
    if (args.length !== 0) throw new Error('Invalid metrics request');
    return {
      timestamp: new Date().toISOString(), platform: process.platform, arch: process.arch,
      electron: process.versions.electron, logicalProcessors: availableParallelism(),
      displays: screen.getAllDisplays().map(({ id, scaleFactor, workArea }) => ({ id, scaleFactor, workArea })),
      pins: pins.diagnostics(),
      processes: app.getAppMetrics().map(({ pid, type, cpu, memory }) => ({
        pid, type, cpuPercent: cpu.percentCPUUsage,
        workingSetKiB: memory.workingSetSize, privateKiB: memory.privateBytes,
      })),
    };
  });
  screen.on('display-added', () => pins.recover());
  screen.on('display-removed', () => pins.recover());
  screen.on('display-metrics-changed', () => pins.recover());

  await openWindow();
  resident.start();
  if (process.platform === 'win32' && settings.state.unavailable.includes('switchPinScope')) {
    const key = displayAccelerator(settings.state.requested.shortcuts.switchPinScope, process.platform);
    resident.hint(`「切换项目贴图」快捷键 ${key} 未注册。按键可能被占用，或 Windows 快捷键不可用；请在设置中检查。`);
  }
}

if (!profileAvailable || !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!window) return;
    resident.show();
  });
  app.on('before-quit', event => {
    if (!quitting && (backupBusy || dataBusy || restartNeeded)) { event.preventDefault(); return; }
    if (!quitting && window) {
      event.preventDefault();
      requestQuit();
      return;
    }
    quitting = true;
    stopSavingOpenPins();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => {
    lastClosedPin = null;
    settings.stop();
    resident.stop();
    stopSavingOpenPins();
    pins.closeAll();
    dataLocation.close();
    store = null;
  });
  void app.whenReady().then(start).catch((error: unknown) => {
    console.error('PinTask startup failed', error);
    dialog.showErrorBox('PinTask', 'PinTask could not open its prototype window.');
    app.quit();
  });
}
