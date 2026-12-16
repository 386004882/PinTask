import { contextBridge, ipcRenderer } from 'electron';
import type { PinTaskApi } from './protocol';

// Sandboxed preload cannot require local modules at runtime.
function onQuitToken(channel: string, callback: (token: string) => void) {
  const listener = (_event: Electron.IpcRendererEvent, token: unknown) => {
    if (typeof token === 'string' && /^[0-9a-f-]{36}$/.test(token)) callback(token);
  };
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}
const api: PinTaskApi = {
  readState: () => ipcRenderer.invoke('pintask:read-prototype-state'),
  forceCapture: token => ipcRenderer.invoke('pintask:force-capture', token),
  readSettings: () => ipcRenderer.invoke('pintask:read-settings'),
  applySettings: settings => ipcRenderer.invoke('pintask:apply-settings', settings),
  resetSettings: () => ipcRenderer.invoke('pintask:reset-settings'),
  requestSettings: () => ipcRenderer.invoke('pintask:request-settings'),
  setSettingsEditing: editing => ipcRenderer.invoke('pintask:set-settings-editing', editing),
  setShortcutRecording: active => ipcRenderer.invoke('pintask:set-shortcut-recording', active),
  onSettingsRequested(callback) {
    const listener = () => callback();
    ipcRenderer.on('pintask:settings-requested', listener);
    return () => ipcRenderer.removeListener('pintask:settings-requested', listener);
  },
  readCaptureImage: id => ipcRenderer.invoke('pintask:read-capture-image', id),
  pickTaskImages: () => ipcRenderer.invoke('pintask:pick-task-images'),
  pasteTaskImage: () => ipcRenderer.invoke('pintask:paste-task-image'),
  readTaskAttachment: (taskId, attachmentId) => ipcRenderer.invoke('pintask:read-task-attachment', taskId, attachmentId),
  copyTaskAttachment: (taskId, attachmentId) => ipcRenderer.invoke('pintask:copy-task-attachment', taskId, attachmentId),
  readTasks: (view, before) => ipcRenderer.invoke('pintask:read-tasks', view, before),
  readTask: id => ipcRenderer.invoke('pintask:read-task', id),
  createTextTask: draft => ipcRenderer.invoke('pintask:create-text-task', draft),
  updateTask: (id, draft) => ipcRenderer.invoke('pintask:update-task', id, draft),
  openTaskSource: id => ipcRenderer.invoke('pintask:open-task-source', id),
  setTaskDraftDirty: dirty => ipcRenderer.invoke('pintask:set-task-draft-dirty', dirty),
  readHistory: (query, before) => ipcRenderer.invoke('pintask:read-history', query, before),
  completeTask: id => ipcRenderer.invoke('pintask:complete-task', id),
  reopenTask: id => ipcRenderer.invoke('pintask:reopen-task', id),
  readProjects: () => ipcRenderer.invoke('pintask:read-projects'),
  createProject: (name, color) => ipcRenderer.invoke('pintask:create-project', name, color),
  renameProject: (id, name, color) => ipcRenderer.invoke('pintask:rename-project', id, name, color),
  deleteProject: id => ipcRenderer.invoke('pintask:delete-project', id),
  reorderProjects: ids => ipcRenderer.invoke('pintask:reorder-projects', ids),
  readTaskPlan: id => ipcRenderer.invoke('pintask:read-task-plan', id),
  readTaskEditor: id => ipcRenderer.invoke('pintask:read-task-editor', id),
  writeTaskEditor: command => ipcRenderer.invoke('pintask:write-task-editor', command),
  setTaskParent: command => ipcRenderer.invoke('pintask:set-task-parent', command),
  readTaskChildren: parentId => ipcRenderer.invoke('pintask:read-task-children', parentId),
  classifyTask: command => ipcRenderer.invoke('pintask:classify-task', command),
  readRecyclePage: before => ipcRenderer.invoke('pintask:read-recycle-page', before),
  readRecycledTask: (id, withImage) => ipcRenderer.invoke('pintask:read-recycled-task', id, withImage),
  changeRecycle: (operation, target) => ipcRenderer.invoke('pintask:change-recycle', operation, target),
  emptyRecycleBin: () => ipcRenderer.invoke('pintask:empty-recycle-bin'),
  readDataStats: () => ipcRenderer.invoke('pintask:read-data-stats'),
  readDashboard: year => ipcRenderer.invoke('pintask:read-dashboard', year),
  openDataDirectory: () => ipcRenderer.invoke('pintask:open-data-directory'),
  moveDataDirectory: () => ipcRenderer.invoke('pintask:move-data-directory'),
  retryDataDirectory: () => ipcRenderer.invoke('pintask:retry-data-directory'),
  usePreviousDataDirectory: () => ipcRenderer.invoke('pintask:use-previous-data-directory'),
  restartDataDirectory: () => ipcRenderer.invoke('pintask:restart-data-directory'),
  onEditorQuitRequested: callback => onQuitToken('pintask:editor-quit-requested', callback),
  onEditorQuitCancelled: callback => onQuitToken('pintask:editor-quit-cancelled', callback),
  acknowledgeEditorQuit: (token, result) => ipcRenderer.invoke('pintask:acknowledge-editor-quit', token, result),
  savePlannedTask: (id, draft, plan) => ipcRenderer.invoke('pintask:save-planned-task', id, draft, plan),
  readTaskPage: (query, before) => ipcRenderer.invoke('pintask:read-task-page', query, before),
  readProjectHistory: (query, projectId, before, category) => category === undefined
    ? ipcRenderer.invoke('pintask:read-project-history', query, projectId, before)
    : ipcRenderer.invoke('pintask:read-project-history', query, projectId, before, category),
  readToday: () => ipcRenderer.invoke('pintask:read-today'),
  setWaiting: (id, waiting) => ipcRenderer.invoke('pintask:set-waiting', id, waiting),
  exportBackup: () => ipcRenderer.invoke('pintask:export-backup'),
  restoreBackup: () => ipcRenderer.invoke('pintask:restore-backup'),
  hideWindow: () => ipcRenderer.invoke('pintask:hide-window'),
  readMainWindowMaximized: () => ipcRenderer.invoke('pintask:read-main-window-maximized'),
  onMainWindowMaximizedChanged(callback) {
    const channel = 'pintask:main-window-maximized-changed';
    const listener = (_event: Electron.IpcRendererEvent, maximized: unknown) => {
      if (typeof maximized === 'boolean') callback(maximized);
    };
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
  controlMainWindow: action => ipcRenderer.invoke('pintask:control-main-window', action),
  quitApp: () => ipcRenderer.invoke('pintask:quit-app'),
  openPin: id => ipcRenderer.invoke('pintask:open-pin', id),
  toggleTaskPin: id => ipcRenderer.invoke('pintask:toggle-task-pin', id),
  toggleTaskPinVisibility: id => ipcRenderer.invoke('pintask:toggle-task-pin-visibility', id),
  controlPins: action => ipcRenderer.invoke('pintask:control-pins', action),
  readPinImage: revision => revision === undefined ? ipcRenderer.invoke('pintask:read-pin-image')
    : ipcRenderer.invoke('pintask:read-pin-image', revision),
  readPinState: () => ipcRenderer.invoke('pintask:read-pin-state'),
  controlPin: action => ipcRenderer.invoke('pintask:control-pin', action),
  beginPinDrag: () => ipcRenderer.invoke('pintask:begin-pin-drag'),
  updatePinDrag: token => ipcRenderer.invoke('pintask:update-pin-drag', token),
  endPinDrag: (token, commit) => ipcRenderer.invoke('pintask:end-pin-drag', token, commit),
  zoomPinWheel: steps => ipcRenderer.invoke('pintask:zoom-pin-wheel', steps),
  editPinCrop: edit => ipcRenderer.invoke('pintask:edit-pin-crop', edit),
  editPinTitle: edit => ipcRenderer.invoke('pintask:edit-pin-title', edit),
  readRiskMetrics: () => ipcRenderer.invoke('pintask:read-risk-metrics'),
  onStateChanged(callback) {
    const listener = () => callback();
    ipcRenderer.on('pintask:prototype-state-changed', listener);
    return () => ipcRenderer.removeListener('pintask:prototype-state-changed', listener);
  },
  onMainVisibilityChanged(callback) {
    const listener = (_event: Electron.IpcRendererEvent, visible: unknown) => {
      if (typeof visible === 'boolean') callback(visible);
    };
    ipcRenderer.on('pintask:main-visibility-changed', listener);
    return () => ipcRenderer.removeListener('pintask:main-visibility-changed', listener);
  },
  onPinStateChanged(callback) {
    const listener = (_event: Electron.IpcRendererEvent, revision: unknown) =>
      callback(typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0 ? revision : undefined);
    ipcRenderer.on('pintask:pin-state-changed', listener);
    return () => ipcRenderer.removeListener('pintask:pin-state-changed', listener);
  },
  onPinTitleEditRequested(callback) {
    const listener = () => callback();
    ipcRenderer.on('pintask:pin-title-edit-requested', listener);
    return () => ipcRenderer.removeListener('pintask:pin-title-edit-requested', listener);
  },
  onTaskRequested(callback) {
    const listener = (_event: Electron.IpcRendererEvent, id: unknown, epoch?: unknown, lifecycle?: unknown) => {
      if (typeof id !== 'string' || id.length === 0 || id.length > 128) return;
      if (typeof epoch === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(epoch) &&
          typeof lifecycle === 'number' && Number.isSafeInteger(lifecycle) && lifecycle >= 0) {
        callback(id, { taskId: id, epoch, lifecycle });
      }
    };
    ipcRenderer.on('pintask:task-requested', listener);
    return () => ipcRenderer.removeListener('pintask:task-requested', listener);
  },
};
contextBridge.exposeInMainWorld('pinTask', api);
