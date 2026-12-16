import { BrowserWindow, screen, type Display, type Point, type Rectangle } from 'electron';
import { join } from 'node:path';
import { pinScopeLabel, type ScopePreview } from './pin-scope-switch';

const renderScope = 'pin-scope:render';
const scopeShown = 'pin-scope:shown';

export function scopePreviewBounds(cursor: Point, area: Rectangle, count: number): Rectangle {
  const width = Math.min(280, area.width);
  const height = Math.min(64 + count * 28, 344, area.height);
  const x = cursor.x + 12 + width <= area.x + area.width ? cursor.x + 12 : cursor.x - width - 12;
  const y = cursor.y + 16 + height <= area.y + area.height ? cursor.y + 16 : cursor.y - height - 12;
  return {
    x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(y, area.y + area.height - height)),
    width, height,
  };
}

function showInactive(window: BrowserWindow): void {
  window.showInactive();
  if (!window.isVisible()) throw new Error('Scope preview not visible');
}

export function openScopePreview(cancel: () => void, reveal = showInactive): ScopePreview {
  const cursor = screen.getCursorScreenPoint();
  const { id, workArea: area } = screen.getDisplayNearestPoint(cursor);
  const window = new BrowserWindow({
    ...scopePreviewBounds(cursor, area, 3), title: pinScopeLabel,
    show: false, frame: false, focusable: false, skipTaskbar: true, alwaysOnTop: true,
    resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
    backgroundColor: '#ffffff',
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false,
      devTools: false, partition: 'pin-scope-preview',
      preload: join(__dirname, '..', 'ui', 'pin-scope-preview.js'),
    },
  });
  let closed = false, loaded = false, revealed = false, version = 0;
  let pending: { labels: readonly string[]; selected: number; shown: () => void } | null = null;
  const send = () => {
    if (loaded && pending && !closed) window.webContents.send(renderScope, version, pending.labels, pending.selected);
  };
  const fail = () => { if (!closed) cancel(); };
  const displayChanged = (_event: unknown, display: Display) => { if (display.id === id) fail(); };
  const detachDisplayListeners = () => {
    screen.removeListener('display-removed', displayChanged);
    screen.removeListener('display-metrics-changed', displayChanged);
  };
  try {
    window.setIgnoreMouseEvents(true);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.on('render-process-gone', fail);
    window.on('hide', fail);
    window.once('closed', () => { detachDisplayListeners(); fail(); });
    screen.on('display-removed', displayChanged);
    screen.on('display-metrics-changed', displayChanged);
    window.webContents.ipc.on(scopeShown, (event, painted) => {
      if (closed || event.senderFrame !== window.webContents.mainFrame || painted !== version || !pending) return;
      try {
        if (!revealed) {
          revealed = true;
          reveal(window);
        }
        const { shown } = pending;
        pending = null;
        shown();
      } catch (error) {
        console.error('PinTask scope preview could not show', error);
        fail();
      }
    });
    void window.loadFile(join(__dirname, '..', 'ui', 'pin-scope-preview.html')).then(() => {
      loaded = true;
      send();
    }).catch(error => {
      if (!closed) console.error('PinTask scope preview could not load', error);
      fail();
    });
  } catch (error) {
    closed = true;
    detachDisplayListeners();
    if (!window.isDestroyed()) window.destroy();
    throw error;
  }
  return {
    update(labels, selected, shown) {
      if (closed) return;
      version++;
      pending = { labels, selected, shown };
      if (!revealed) window.setBounds(scopePreviewBounds(cursor, area, labels.length));
      send();
    },
    close() {
      closed = true;
      pending = null;
      if (!window.isDestroyed()) window.destroy();
    },
  };
}
