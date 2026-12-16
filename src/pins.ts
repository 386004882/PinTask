import { BaseWindow, BrowserWindow, Menu, screen, type MenuItemConstructorOptions, type WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { OpenPin, PinLayout } from './pin-session';
import type { CaptureRecord } from './capture';
import { copyStoredImage } from './image-clipboard';
import { captionMeasureScript, pinCaption, pinCaptionLayout, pinTitleHeight } from './pin-caption';
import { actualZoom, centerPinCrop, constrainedZoom, containsPoint, displayedImageBounds, fullPinCrop, fullPinMinimum,
  imageBounds, panPinCrop, pinCropCenter, pinImagePoint, pinInnerBounds, pinResizeGrip, pinShadowInset, pinToolbarHeight,
  recoverBounds, resizePinBounds, resizeThumbnailViewport, selectPinCrop, thumbnailResizeGrip, thumbnailViewport, zoomBounds,
  type Bounds, type Point, type ResizeGrip, type Size } from './pin-geometry';
import { dockAfterDrag, placePinDock, type PinDock } from './pin-dock-geometry';
import { thumbnailViewportDip } from './pin-preferences';
import { allPins, pinScopeMatches, type PinScope, type PinScopeReader } from './pin-scope';
import { PinScopeSwitch, logScopeFailure, pinScopeLabel, sameScope, scopeSnapshotUnchanged,
  type ScopeKeyState, type ScopeSnapshot } from './pin-scope-switch';
import { openScopePreview } from './pin-scope-preview';
import { pinStateChanged, pinTitleEditRequested, type FocusedPinShortcuts, type PinAction, type PinCrop, type PinCropEdit,
  type PinPreferences, type PinState, type PinsAction } from './protocol';
import { WindowsPinDisplay } from './windows-pin-display';

interface ThumbnailResize {
  kind: 'thumbnail';
  grip: ResizeGrip;
  image: Bounds;
  crop: PinCrop;
  size: Partial<Size> | null;
  lastTarget?: { bounds: Bounds; crop: PinCrop };
}
type Resize = { kind: 'full'; grip: ResizeGrip } | ThumbnailResize;

interface Drag {
  entry: PinEntry;
  token: string;
  cursor: Point;
  bounds: Bounds;
  resize: Resize | null;
  moved: boolean;
  lastSample: number;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
}

type PinMode = PinState['mode'];
interface PinView { width: number; height: number; zoom: number; originOffset: Point }

interface PinEntry {
  id: string;
  window: BrowserWindow;
  width: number;
  height: number;
  dataUrl: string;
  attachmentIds: readonly string[];
  imageIndex: number;
  imageRevision: number;
  ready: Promise<void>;
  cancelOpening: (() => void) | null;
  loaded: boolean;
  visibleRequested: boolean;
  inScope: boolean;
  intentZoom: number;
  toolbar: number;
  readonly effectInset: number;
  title: string;
  titleVisible: boolean;
  captionText: string;
  captionWidth: number;
  captionRequest: number;
  captionDeferred: boolean;
  nativeLayout: ReturnType<typeof pinCaptionLayout>;
  shaped: boolean;
  editingTitle: boolean;
  titleRequestUntil: number;
  mode: PinMode;
  crop: PinCrop;
  fullView: PinView | null;
  thumbnailZoom: number;
  thumbnailSize: Partial<Size> | null;
  dock: PinDock | null;
  collapsed: boolean;
  restoringCollapse: boolean;
  edgeTimer: ReturnType<typeof setTimeout> | null;
  resizeTimer: ReturnType<typeof setTimeout> | null;
  outsideSince: number | null;
  revealingStrip: boolean;
  cropPress: { button: 'left' | 'right'; expires: number } | null;
  menu: Menu | null;
  menuEpoch: number;
  grip: { cursor: Point; bounds: Bounds; resize: Resize | null; time: number } | null;
}

// Electron's Windows thick frame supplies native edge resizing. Without that
// frame, reuse the bounded, native-cursor drag session at the visible image edge.
const usesImageResize = process.platform === 'win32';
const displayedTitle = (entry: PinEntry) => entry.titleVisible ? entry.title : '';
const captionHeight = (entry: PinEntry) => entry.editingTitle || displayedTitle(entry) ? pinTitleHeight : 0;
const chromeHeight = (entry: PinEntry) => entry.toolbar + captionHeight(entry);
const visibleCrop = (entry: PinEntry) => entry.mode === 'full' ? fullPinCrop : entry.crop;
const sameBounds = (a: Bounds, b: Bounds) =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
const imageUrl = (image: CaptureRecord) => `data:image/png;base64,${Buffer.from(image.png).toString('base64')}`;

export interface PinAttachmentReader {
  list(taskId: string): readonly string[];
  read(taskId: string, attachmentId: string): CaptureRecord | null;
}

type PinShortcutBindings = Pick<FocusedPinShortcuts, 'closeKeys' | 'modeKey'> &
  Partial<Pick<FocusedPinShortcuts, 'previousImageKey' | 'nextImageKey'>>;

export class PinWindows {
  private readonly entries = new Map<string, PinEntry>();
  private closingAll = false;
  private windowsDisplay: WindowsPinDisplay | null = null;
  private focused: PinEntry | null = null;
  private drag: Drag | null = null;
  private scope = allPins;
  private scopeSession: string | null = null;
  private scopeTimer: ReturnType<typeof setTimeout> | null = null;
  private scopeMenuEpoch = 0;
  private closeScopePicker: (() => void) | null = null;
  private readonly scopeSwitch = new PinScopeSwitch(
    openScopePreview,
    session => this.scopeReader?.session() === session,
    (snapshot, scope) => {
      if (scopeSnapshotUnchanged(snapshot, this.readScopeSnapshot())) this.selectScope(scope);
    },
  );

  constructor(
    private readonly onChanged: () => void,
    private readonly preferences: () => PinPreferences,
    private readonly selectTask: (id: string) => void,
    private readonly onUserClose: (id: string) => void,
    private readonly shortcuts: () => PinShortcutBindings | null,
    private readonly attachments: PinAttachmentReader,
    private readonly scopeReader?: PinScopeReader,
    private readonly onSessionChanged: () => void = () => {},
    private readonly onLayoutChanged: () => void = () => {},
  ) {}

  async initialize(): Promise<void> {
    if (process.platform === 'win32') this.windowsDisplay = await WindowsPinDisplay.create();
  }

  private workAreas(): Bounds[] {
    const primary = screen.getPrimaryDisplay();
    return [primary, ...screen.getAllDisplays().filter(display => display.id !== primary.id)]
      .map(display => display.workArea);
  }

  async open(record: Pick<CaptureRecord, 'id'>, title?: string | null, visibleRequested = true,
    saved?: PinLayout): Promise<void> {
    const existing = this.entries.get(record.id);
    if (existing) {
      if (title !== undefined) this.updateTitle(record.id, title);
      await this.setVisibility(existing, visibleRequested);
      return;
    }
    const attachmentIds = [...this.attachments.list(record.id)];
    let imageIndex = saved?.attachmentId ? Math.max(0, attachmentIds.indexOf(saved.attachmentId)) : 0;
    let image = attachmentIds.length ? this.attachments.read(record.id, attachmentIds[imageIndex]) : null;
    if (!image && imageIndex) {
      imageIndex = 0;
      image = this.attachments.read(record.id, attachmentIds[0]);
    }
    if (!image) throw new Error('Saved task attachment not found');
    const { width, height } = image;
    const savedDisplay = saved?.dock && screen.getAllDisplays().find(display => display.id === saved.dock?.displayId);
    const area = (savedDisplay || screen.getDisplayNearestPoint(saved?.position ?? screen.getCursorScreenPoint())).workArea;
    const prefs = this.preferences();
    const toolbar = pinToolbarHeight(prefs.pin.toolbar);
    // Reserve room for either effect without moving or resizing the image when appearance changes.
    const effectInset = pinShadowInset;
    const actionTitle = title?.trim() ?? '';
    const chrome = toolbar + (actionTitle ? pinTitleHeight : 0);
    const zoom = Math.min(1, (area.width * 0.65 - effectInset * 2) / width,
      (area.height * 0.65 - chrome - effectInset * 2) / height);
    const full = imageBounds(width, height, saved?.zoom ?? Math.max(0.01, zoom), area,
      (this.entries.size % 8) * 22, chrome, effectInset);
    const bounds = saved?.position ? recoverBounds({ ...full, ...saved.position }, [area]) : full;
    const caption = pinCaption(actionTitle, prefs.pin.titleMaxLength);
    const nativeLayout = pinCaptionLayout(bounds, area, caption.estimate);
    const minimum = fullPinMinimum(width, height, area, chrome, effectInset);
    const window = new BrowserWindow({
      ...nativeLayout.bounds,
      title: `PinTask · ${record.id}`,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      roundedCorners: false,
      thickFrame: false,
      show: false,
      alwaysOnTop: prefs.pin.alwaysOnTop,
      skipTaskbar: true,
      resizable: !usesImageResize,
      minWidth: minimum.width,
      minHeight: minimum.height,
      webPreferences: {
        preload: join(__dirname, 'preload.js'),
        sandbox: true,
        nodeIntegration: false,
        contextIsolation: true,
        navigateOnDragDrop: false,
      },
    });
    const entry: PinEntry = {
      id: record.id, window, width, height, toolbar, effectInset,
      dataUrl: imageUrl(image), attachmentIds, imageIndex, imageRevision: 1,
      ready: Promise.resolve(), cancelOpening: null,
      loaded: false,
      visibleRequested,
      inScope: this.scope.kind === 'all',
      intentZoom: actualZoom(bounds, width, height, chrome, effectInset),
      title: actionTitle, titleVisible: true, editingTitle: false, titleRequestUntil: 0, mode: 'full',
      captionText: caption.text, captionWidth: caption.estimate, captionRequest: 0, captionDeferred: false,
      nativeLayout, shaped: false,
      crop: { ...fullPinCrop }, fullView: null, thumbnailZoom: 1, thumbnailSize: null,
      dock: null, collapsed: false, restoringCollapse: false, edgeTimer: null, resizeTimer: null,
      outsideSince: null, revealingStrip: false, cropPress: null,
      menu: null, menuEpoch: 0,
      grip: null,
    };
    this.entries.set(record.id, entry);
    try {
      if (saved) this.restoreLayout(entry, saved, full, area);
      else {
        this.applyAspect(entry);
        this.applyShape(entry, bounds);
      }
    } catch (error) {
      this.entries.delete(record.id);
      window.destroy();
      throw error;
    }
    if (process.platform === 'darwin') {
      window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.on('before-mouse-event', (_event, input) => {
      if (!entry.visibleRequested || !this.displayed(window) || entry.editingTitle || entry.menu || entry.collapsed) return;
      if (input.type !== 'mouseDown') {
        if (input.type === 'mouseUp' && input.button === 'left' && entry.grip?.resize?.kind === 'thumbnail') {
          entry.grip = null;
        }
        const press = entry.cropPress;
        if (!press) return;
        if (input.type === 'mouseUp' && input.button === press.button) {
          entry.cropPress = null;
          this.pauseEdge(entry);
          this.watchEdge(entry);
        } else if (input.type === 'mouseMove' && input.modifiers?.includes(
          press.button === 'left' ? 'leftbuttondown' : 'rightbuttondown')) {
          press.expires = performance.now() + 5_000;
        }
        return;
      }
      entry.grip = null;
      if (input.button !== 'left' && input.button !== 'right') return;
      const cursor = screen.getCursorScreenPoint();
      const content = this.imageShell(entry, window.getContentBounds());
      if (!this.pinContains(entry, cursor, false)) return;
      if (!window.isFocused()) window.focus();
      if (window.isFocused()) this.recordFocus(entry);
      const shift = input.modifiers?.includes('shift');
      const image = this.imageRect(entry, content);
      if (entry.dock && entry.mode === 'thumbnail' && (input.button === 'right' || shift) &&
          containsPoint(image, cursor)) {
        entry.cropPress = { button: input.button, expires: performance.now() + 5_000 };
      }
      if (input.button !== 'left' || shift) return;
      const resize = this.resizeAt(entry, image, cursor);
      if (resize || this.preferences().mouse.drag) {
        entry.grip = { cursor, bounds: this.expandedBounds(entry), resize, time: performance.now() };
      }
    });
    window.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || input.isComposing || /^(?:Dead|Process|Unidentified)$/.test(input.key) ||
          input.modifiers?.some(modifier => /^alt(?:gr|graph)$/i.test(modifier)) ||
          entry.menu || !this.isActive(entry)) return;
      const modified = input.alt || input.control || input.meta || input.shift;
      if (!modified && input.key.toUpperCase() === 'F2') {
        event.preventDefault();
        if (!input.isAutoRepeat) this.requestTitleEdit(entry);
        return;
      }
      // Escape must reach the title editor, including while its IPC is pending.
      if (entry.editingTitle || entry.titleRequestUntil > performance.now() || input.isAutoRepeat ||
          (process.platform === 'darwin' ? input.control : input.meta)) return;
      const bindings = this.shortcuts();
      if (!bindings) return;
      const commandOrControl = process.platform === 'darwin' ? input.meta : input.control;
      // Shift can turn the digit row into punctuation (e.g. Shift+1 into '!').
      const base = input.shift && !/^[0-9]$/.test(input.key) ? /^Digit([0-9])$/.exec(input.code)?.[1] ?? input.key : input.key;
      const chord = [commandOrControl && 'CommandOrControl', input.alt && 'Alt', input.shift && 'Shift', base]
        .filter(Boolean).join('+').toUpperCase();
      if (chord === bindings.modeKey?.toUpperCase()) {
        event.preventDefault();
        this.toggleCurrentMode();
      } else if (bindings.closeKeys.some(key => chord === key.toUpperCase())) {
        event.preventDefault();
        this.closeCurrent();
      } else {
        // Keep native button activation, tab traversal, and keyboard context menus.
        if (/^(?:Tab|Enter| |Space|ContextMenu)$/i.test(input.key) ||
            (input.shift && input.key.toUpperCase() === 'F10') || !this.canStartPinAction(entry)) return;
        const previous = bindings.previousImageKey === undefined ? 'ArrowLeft' : bindings.previousImageKey;
        const next = bindings.nextImageKey === undefined ? 'ArrowRight' : bindings.nextImageKey;
        const direction = chord === previous?.toUpperCase() ? -1 : chord === next?.toUpperCase() ? 1 : 0;
        try {
          if (direction && this.stepImage(entry, direction)) event.preventDefault();
        } catch (error) { console.error('PinTask could not switch the pin image', error); }
      }
    });
    // Chromium's context-menu can fire at button-down. Renderer IPC owns
    // right-click, right-drag arbitration and the keyboard menu shortcut.
    window.on('will-resize', event => {
      if (usesImageResize || entry.collapsed || entry.mode !== 'full' || entry.editingTitle) { event.preventDefault(); return; }
      this.cancelDrag(entry, false);
      if (this.displayed(window)) {
        this.pauseEdge(entry);
        this.trackResize(entry);
      }
    });
    window.on('resized', () => this.finishResize(entry));
    window.on('move', () => {
      if (this.drag?.entry !== entry) this.layoutChanged(entry);
    });
    window.on('resize', () => {
      if (entry.resizeTimer) this.trackResize(entry);
      if (entry.resizeTimer) this.applyShape(entry, this.expandedBounds(entry));
      if (this.drag?.entry !== entry) this.layoutChanged(entry);
      this.notify(entry);
    });
    window.on('focus', () => this.recordFocus(entry));
    window.on('blur', () => {
      this.clearFocus(entry);
      entry.cropPress = null;
      this.endTitleEdit(entry);
      this.cancelDrag(entry);
    });
    window.on('show', () => this.onChanged());
    const hidden = () => { this.invalidate(entry); this.onChanged(); };
    window.on('hide', hidden);
    window.on('minimize', hidden);
    window.on('restore', () => { this.watchEdge(entry); this.onChanged(); });
    window.on('closed', () => {
      entry.cancelOpening?.();
      this.invalidate(entry);
      if (this.entries.get(record.id) === entry) {
        this.entries.delete(record.id);
        if (!this.closingAll) this.onSessionChanged();
      }
      this.watchScopeClock();
      this.onChanged();
    });
    window.webContents.on('render-process-gone', (_event, details) => {
      console.error('PinTask pin renderer exited', record.id, details.reason);
      window.destroy();
    });
    const closed = new Promise<never>((_, reject) => {
      entry.cancelOpening = () => reject(new Error('Pin window is no longer open'));
    });
    const load = Promise.resolve().then(async () => {
      this.requireOpen(entry);
      await window.loadFile(join(__dirname, '..', 'ui', 'pin.html'));
      this.requireOpen(entry);
      const openingCaption = entry.captionText;
      await this.measureCaption(entry, !!saved?.dock);
      this.requireOpen(entry);
      if (entry.restoringCollapse) {
        entry.restoringCollapse = false;
        if (entry.dock) {
          const display = screen.getAllDisplays().find(candidate => candidate.id === entry.dock?.displayId);
          if (display) {
            entry.collapsed = true;
            this.applyDockBounds(entry, display.workArea, true);
          } else this.undock(entry);
        }
      }
      this.refreshScope();
      entry.loaded = true;
      this.layoutChanged(entry);
      this.notify(entry);
      if (entry.captionText !== openingCaption) void this.measureCaption(entry);
      if (entry.visibleRequested && entry.inScope) this.show(entry);
    });
    entry.ready = Promise.race([load, closed]).catch(error => {
      if (!window.isDestroyed()) window.destroy();
      throw error;
    }).finally(() => { entry.cancelOpening = null; });
    this.onSessionChanged();
    this.onChanged();
    await entry.ready;
  }

  private restoreLayout(entry: PinEntry, saved: PinLayout, full: Bounds, area: Bounds): void {
    const { effectInset: inset, width, height } = entry;
    const chrome = chromeHeight(entry);
    entry.crop = saved.thumbnail?.crop ?? { ...fullPinCrop };
    entry.thumbnailSize = saved.thumbnail?.size ?? null;
    entry.thumbnailZoom = saved.thumbnail?.zoom ?? entry.intentZoom;
    let bounds = this.expandedBounds(entry);
    if (saved.mode === 'thumbnail') {
      entry.mode = 'thumbnail';
      // Fit the thumbnail from its own origin before clamping the expanded full view.
      const fitted = this.fitBounds(entry, { ...bounds, ...saved.position }, [area]);
      bounds = fitted.bounds;
      if (fitted.crop) entry.crop = fitted.crop;
      entry.fullView = { width: full.width - inset * 2, height: full.height - chrome - inset * 2,
        zoom: actualZoom(full, width, height, chrome, inset),
        originOffset: saved.thumbnail?.fullOffset ?? { x: 0, y: 0 } };
    }
    const displays = saved.dock ? screen.getAllDisplays() : [];
    const display = displays.find(candidate => candidate.id === saved.dock?.displayId);
    if (display && saved.dock) {
      entry.dock = placePinDock(display, displays, bounds, saved.dock.edge, !!displayedTitle(entry),
        this.reservedDocks(entry), entry.captionWidth);
      if (entry.dock) {
        // Native minimums may still be enforced during window construction.
        entry.restoringCollapse = saved.dock.collapsed;
        this.applyDockBounds(entry, display.workArea);
        return;
      }
    }
    this.setBounds(entry, bounds, area);
  }

  async toggle(id: string, readCapture: () => CaptureRecord, title?: string | null): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry || entry.window.isDestroyed()) {
      await this.open(readCapture(), title);
    } else this.close(entry);
  }

  async toggleVisibility(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) throw new Error('Pin window is no longer open');
    await this.setVisibility(entry, !(entry.loaded && entry.inScope ? this.displayed(entry.window) : entry.visibleRequested));
  }

  private requireOpen(entry: PinEntry): void {
    if (this.entries.get(entry.id) !== entry || entry.window.isDestroyed()) throw new Error('Pin window is no longer open');
  }

  private async setVisibility(entry: PinEntry, show: boolean): Promise<void> {
    this.requireOpen(entry);
    this.requestVisibility(entry, show);
    if (entry.loaded) {
      if (!show) this.hide(entry);
      else if (entry.inScope) this.show(entry);
    } else {
      // Only the opening continuation can show a loading pin; it reads the latest intent.
      await entry.ready;
    }
    this.requireOpen(entry);
  }

  private requestVisibility(entry: PinEntry, show: boolean): void {
    if (entry.visibleRequested === show) return;
    entry.visibleRequested = show;
    this.onSessionChanged();
  }

  private hide(entry: PinEntry): void {
    this.requestVisibility(entry, false);
    this.invalidate(entry);
    entry.window.hide();
  }

  private show(entry: PinEntry): void {
    const { window } = entry;
    this.requireOpen(entry);
    this.cancelDrag(entry, false);
    this.clearResize(entry);
    this.pauseEdge(entry);
    if (window.isMinimized()) window.hide();
    this.recoverWindow(entry, this.workAreas());
    this.present(entry);
  }

  private present(entry: PinEntry): void {
    const { window } = entry;
    window.showInactive();
    if (process.platform === 'win32') {
      if (!this.windowsDisplay) throw new Error('Windows pin display adapter is unavailable');
      this.windowsDisplay.show(window.getNativeWindowHandle(), window.isAlwaysOnTop());
    }
    this.watchEdge(entry);
    this.onChanged();
  }

  private applyScope(scope: PinScope): void {
    const matches = scope.kind === 'all' ? () => true : pinScopeMatches(scope, this.scopeReader!);
    const changes = [...this.entries.values()].filter(entry => !entry.window.isDestroyed())
      .map(entry => ({ entry, visible: matches(entry.id) }));
    this.scope = scope;
    for (const { entry, visible } of changes) {
      if (entry.inScope === visible) continue;
      entry.inScope = visible;
      if (!entry.loaded) continue;
      try {
        if (!visible) {
          this.invalidate(entry, false);
          if (entry.window.isVisible()) entry.window.hide();
        } else if (entry.visibleRequested && !this.displayed(entry.window)) {
          // Unlike explicit recovery, unmasking must not refit or redock the pin.
          this.present(entry);
        }
      } catch (error) { console.error('PinTask could not apply the pin visibility scope', error); }
    }
    this.watchScopeClock();
  }

  private watchScopeClock(): void {
    if (this.scope.kind !== 'today' || !this.entries.size) {
      if (this.scopeTimer) clearTimeout(this.scopeTimer);
      this.scopeTimer = null;
    } else if (!this.scopeTimer) {
      // Today can change at midnight or when a follow-up becomes due without a task write.
      this.scopeTimer = setTimeout(() => {
        this.scopeTimer = null;
        this.refreshScope();
        this.watchScopeClock();
      }, 30_000);
      this.scopeTimer.unref();
    }
  }

  refreshScope(): void {
    try {
      if (!this.scopeReader || (!this.scopeSession && this.scope.kind === 'all')) return;
      const session = this.scopeReader.session();
      if (session === null) { this.scopeSwitch.cancel(); return; }
      if (this.scopeSession !== session) this.resetScope();
      else if (this.scope.kind !== 'all') {
        const scope = this.scope;
        if (scope.kind === 'project' && !this.scopeReader.projects().some(project => project.id === scope.id)) {
          this.applyScope(allPins);
        } else if (this.entries.size) this.applyScope(scope);
      }
      this.scopeSwitch.reconcile(() => this.readScopeSnapshot());
    } catch (error) {
      this.scopeSwitch.cancel();
      console.error('PinTask could not refresh the pin visibility scope', error);
    }
  }

  resetScope(): void {
    this.scopeSession = null;
    this.scopeMenuEpoch++;
    this.cancelScopeSwitch();
    this.applyScope(allPins);
  }

  controlAll(action: PinsAction): void {
    if (action === 'recover') {
      this.recover();
      return;
    }
    const show = action === 'show' ||
      (action === 'toggle' && !Array.from(this.entries.values())
        .some(entry => entry.loaded && entry.inScope ? this.displayed(entry.window) : entry.visibleRequested));
    const entries = [...this.entries.values()];
    const changed = entries.some(entry => entry.visibleRequested !== show);
    for (const entry of entries) entry.visibleRequested = show;
    if (changed) this.onSessionChanged();
    for (const entry of entries) {
      if (show && entry.loaded && entry.inScope) this.show(entry);
      else if (!show) this.hide(entry);
    }
    this.onChanged();
  }

  recover(): void {
    const areas = this.workAreas();
    for (const entry of this.entries.values()) {
      this.cancelDrag(entry, false);
      this.clearResize(entry);
      this.undock(entry, areas);
    }
    this.onChanged();
  }

  private expandedBounds(entry: PinEntry): Bounds {
    const { window, collapsed, dock } = entry;
    if (collapsed && dock) return dock.expanded;
    return this.imageShell(entry, window.isMinimized() ? window.getNormalBounds() : window.getBounds());
  }

  private imageShell(entry: PinEntry, native: Bounds): Bounds {
    const { left, right } = entry.nativeLayout.imageShell;
    return { ...native, x: native.x + left, width: Math.max(1, native.width - left - right) };
  }

  private captionRect(entry: PinEntry, base: Bounds): Bounds {
    const { caption, imageShell } = entry.nativeLayout;
    const image = this.imageRect(entry, base);
    const bottom = image.y + image.height;
    return { x: base.x - imageShell.left + caption.left, y: Math.floor(bottom),
      width: caption.width, height: pinTitleHeight + Math.ceil(bottom - Math.floor(bottom)) };
  }

  private pinContains(entry: PinEntry, cursor: Point, includeInset: boolean): boolean {
    const { window } = entry;
    if (entry.collapsed) return containsPoint(window.getBounds(), cursor);
    const base = this.imageShell(entry, window.getContentBounds());
    return containsPoint(includeInset ? base : pinInnerBounds(base, entry.effectInset), cursor) ||
      containsPoint(this.captionRect(entry, base), cursor);
  }

  private applyShape(entry: PinEntry, base: Bounds): void {
    const { window, nativeLayout: { imageShell, caption } } = entry;
    if (process.platform === 'darwin' || !window.setShape) return;
    if (entry.collapsed || !(imageShell.left || imageShell.right)) {
      if (entry.shaped) window.setShape([]);
      entry.shaped = false;
      return;
    }
    const rect = this.captionRect(entry, base);
    // Clip only the newly added blank side wings; preserve the image's existing effect and pointer area.
    // In edit mode allow its validation message to surface above the input.
    const rowsAbove = entry.editingTitle ? Math.min(42, rect.y - base.y) : 0;
    window.setShape([
      { x: imageShell.left, y: 0, width: base.width, height: base.height },
      { x: caption.left, y: rect.y - base.y - rowsAbove, width: caption.width, height: rect.height + rowsAbove },
    ]);
    entry.shaped = true;
  }

  private fitBounds(entry: PinEntry, old: Bounds, areas: Bounds[], anchor?: Point):
    { bounds: Bounds; area: Bounds; crop?: PinCrop } {
    const { width, height, effectInset: inset } = entry;
    const chrome = chromeHeight(entry);
    const position = recoverBounds(old, areas);
    const area = areas.length === 1 ? areas[0] : screen.getDisplayMatching(position).workArea;
    if (entry.mode === 'thumbnail') {
      const { thumbnailWidth = thumbnailViewportDip.default, thumbnailHeight = thumbnailViewportDip.default } =
        this.preferences().pin;
      const desiredWidth = entry.thumbnailSize?.width ?? thumbnailWidth;
      const desiredHeight = entry.thumbnailSize?.height ?? thumbnailHeight;
      const view = thumbnailViewport(width, height, entry.thumbnailZoom, desiredWidth, desiredHeight,
        area, chrome, inset, anchor ?? pinCropCenter(entry.crop));
      const crop = !anchor && view.crop.width === entry.crop.width && view.crop.height === entry.crop.height
        ? entry.crop : view.crop;
      const target = { ...old, width: view.width, height: view.height };
      if (anchor) {
        const fullImage = displayedImageBounds(old, width, height, entry.toolbar, captionHeight(entry), inset);
        const cropImage = displayedImageBounds({ ...target, x: 0, y: 0 }, crop.width * width, crop.height * height,
          entry.toolbar, captionHeight(entry), inset, entry.thumbnailZoom);
        // Keep the visible source pixels in place while the rest of the window shrinks away.
        target.x = Math.round(fullImage.x + crop.x * fullImage.width - cropImage.x);
        target.y = Math.round(fullImage.y + crop.y * fullImage.height - cropImage.y);
      }
      return { bounds: recoverBounds(target, [area]), area, crop };
    }
    const minimum = fullPinMinimum(width, height, area, chrome, inset);
    const size = old.width !== position.width || old.height !== position.height ||
      old.width < minimum.width || old.height < minimum.height
      ? imageBounds(width, height, actualZoom(old, width, height, chrome, inset), area, 0, chrome, inset) : old;
    return { bounds: recoverBounds({ ...position, width: size.width, height: size.height }, [area]), area };
  }

  private recoverWindow(entry: PinEntry, areas: Bounds[], anchor?: Point): void {
    const old = this.expandedBounds(entry);
    const { bounds, area, crop } = this.fitBounds(entry, old, areas, anchor);
    if (crop) entry.crop = crop;
    this.layout(entry, bounds, area);
    if (entry.mode === 'full' && (old.width !== bounds.width || old.height !== bounds.height)) {
      entry.intentZoom = this.measure(entry);
    }
  }

  private applyAspect(entry: PinEntry): void {
    if (usesImageResize) return;
    const inset = entry.effectInset * 2;
    const { left, right } = entry.nativeLayout.imageShell;
    entry.window.setAspectRatio(entry.collapsed || entry.mode !== 'full' ? 0 : entry.width / entry.height,
      { width: inset + left + right, height: chromeHeight(entry) + inset });
  }

  private setBounds(entry: PinEntry, bounds: Bounds, area: Bounds): void {
    const { window } = entry;
    entry.captionDeferred = false;
    entry.nativeLayout = entry.collapsed
      ? pinCaptionLayout(bounds, area, 0)
      : pinCaptionLayout(bounds, area, entry.editingTitle
        ? Math.max(160, bounds.width - entry.effectInset * 2) : entry.captionWidth);
    const native = entry.nativeLayout.bounds;
    this.applyAspect(entry);
    // Frameless Electron may otherwise retain a normal resize hit target or clamp a strip
    // to the expanded minimum window size. No click-through window covers the hidden image.
    const resizable = !entry.collapsed && entry.mode === 'full';
    const minimum = resizable
      ? fullPinMinimum(entry.width, entry.height, area, chromeHeight(entry), entry.effectInset)
      : { width: 1, height: 1 };
    const { left, right } = entry.nativeLayout.imageShell;
    window.setMinimumSize(minimum.width + left + right, minimum.height);
    if (!usesImageResize && window.isResizable() !== resizable) window.setResizable(resizable);
    if (window.isMinimized() || !sameBounds(native, window.getBounds())) {
      window.setBounds(native);
    }
    this.applyShape(entry, bounds);
  }

  private reservedDocks(entry: PinEntry): PinDock[] {
    return [...this.entries.values()].flatMap(other => other !== entry && other.dock &&
      !other.window.isDestroyed() ? [other.dock] : []);
  }

  private layout(entry: PinEntry, bounds: Bounds, area: Bounds, keepDockAnchor = false): void {
    if (entry.dock) {
      const displays = screen.getAllDisplays();
      const display = displays.find(candidate => candidate.id === entry.dock?.displayId);
      const dock = display && placePinDock(display, displays, bounds, entry.dock.edge,
        !!displayedTitle(entry), this.reservedDocks(entry), entry.captionWidth);
      if (dock && display && (!keepDockAnchor || sameBounds(dock.expanded, bounds))) {
        entry.dock = dock;
        this.applyDockBounds(entry, display.workArea);
        return;
      }
      this.pauseEdge(entry);
      entry.dock = null;
      entry.collapsed = false;
      entry.revealingStrip = false;
      entry.cropPress = null;
    }
    this.setBounds(entry, bounds, area);
    this.layoutChanged(entry);
    this.notify(entry);
  }

  private applyDockBounds(entry: PinEntry, area: Bounds, keepExpandedDock = false): void {
    const dock = entry.dock;
    if (!dock) return;
    const target = entry.collapsed ? dock.strip : dock.expanded;
    this.setBounds(entry, target, area);
    if (entry.collapsed) {
      const actual = entry.window.getBounds();
      // Some platform minimums can override the requested fixed-size strip.
      if (Math.abs(actual.width - target.width) > 1 || Math.abs(actual.height - target.height) > 1 ||
          Math.abs(actual.x - target.x) > 1 || Math.abs(actual.y - target.y) > 1) {
        if (keepExpandedDock) {
          entry.collapsed = false;
          this.applyDockBounds(entry, area);
        } else this.undock(entry);
        return;
      }
    }
    this.layoutChanged(entry);
    this.notify(entry);
    this.watchEdge(entry);
  }

  private undock(entry: PinEntry, areas = this.workAreas()): void {
    const old = this.expandedBounds(entry);
    this.pauseEdge(entry);
    entry.dock = null;
    entry.collapsed = false;
    entry.revealingStrip = false;
    entry.cropPress = null;
    const { bounds, area, crop } = this.fitBounds(entry, old, areas);
    if (crop) entry.crop = crop;
    this.setBounds(entry, bounds, area);
    if (entry.mode === 'full' && (old.width !== bounds.width || old.height !== bounds.height)) {
      entry.intentZoom = this.measure(entry);
    }
    this.layoutChanged(entry);
    this.notify(entry);
  }

  private pauseEdge(entry: PinEntry): void {
    if (entry.edgeTimer) clearTimeout(entry.edgeTimer);
    entry.edgeTimer = null;
    entry.outsideSince = null;
  }

  private watchEdge(entry: PinEntry): void {
    if (!entry.dock || entry.collapsed || entry.edgeTimer || entry.menu || entry.resizeTimer ||
        entry.editingTitle || this.drag?.entry === entry || !this.displayed(entry.window)) return;
    const now = performance.now();
    if (entry.cropPress && entry.cropPress.expires <= now) entry.cropPress = null;
    const cursor = screen.getCursorScreenPoint();
    const inPreview = this.pinContains(entry, cursor, true);
    const inReveal = entry.revealingStrip && containsPoint(entry.dock.strip, cursor);
    if (inPreview || !inReveal) entry.revealingStrip = false;
    const inside = !!entry.cropPress || inPreview || inReveal;
    if (inside) entry.outsideSince = null;
    else entry.outsideSince ??= now;
    const elapsed = entry.outsideSince === null ? 0 : now - entry.outsideSince;
    if (entry.outsideSince !== null && elapsed >= 240) {
      this.setCollapsed(entry, true);
      return;
    }
    // Scoped to open edge previews: native cursor sampling also handles missed DOM
    // leave events when the window resizes, a drag ends, or a native menu closes.
    entry.edgeTimer = setTimeout(() => {
      entry.edgeTimer = null;
      this.watchEdge(entry);
    }, inside ? 140 : Math.max(1, 240 - elapsed));
    entry.edgeTimer.unref();
  }

  private setCollapsed(entry: PinEntry, collapsed: boolean): void {
    if (!entry.dock || entry.collapsed === collapsed || (collapsed && entry.editingTitle)) return;
    this.pauseEdge(entry);
    const display = screen.getAllDisplays().find(candidate => candidate.id === entry.dock?.displayId);
    if (!display) { this.undock(entry); return; }
    entry.collapsed = collapsed;
    entry.revealingStrip = !collapsed;
    this.applyDockBounds(entry, display.workArea);
    if (entry.collapsed) {
      this.clearFocus(entry);
      if (entry.window.isFocused()) entry.window.blur();
    }
  }

  private clearResize(entry: PinEntry): void {
    if (entry.resizeTimer) clearTimeout(entry.resizeTimer);
    entry.resizeTimer = null;
  }

  private trackResize(entry: PinEntry): void {
    this.clearResize(entry);
    entry.resizeTimer = setTimeout(() => this.finishResize(entry), 240);
    entry.resizeTimer.unref();
  }

  private finishResize(entry: PinEntry): void {
    if (!entry.resizeTimer) return;
    this.clearResize(entry);
    if (entry.collapsed || entry.mode !== 'full' || !this.displayed(entry.window)) return;
    entry.intentZoom = this.measure(entry);
    this.layoutChanged(entry);
    if (entry.dock || entry.captionWidth || entry.captionDeferred) this.recoverWindow(entry, this.workAreas());
    else this.notify(entry);
  }

  private findOwned(sender: WebContents): PinEntry | null {
    for (const entry of this.entries.values()) {
      if (!entry.window.isDestroyed() && entry.window.webContents === sender) return entry;
    }
    return null;
  }

  private owned(sender: WebContents): PinEntry {
    const entry = this.findOwned(sender);
    if (!entry) throw new Error('Invalid pin request source');
    return entry;
  }

  private canEditTitle(entry: PinEntry): boolean {
    return this.isActive(entry);
  }

  private canStartPinAction(entry: PinEntry): boolean {
    return this.canEditTitle(entry) && !entry.editingTitle && !entry.menu && !entry.resizeTimer &&
      !(entry.cropPress && entry.cropPress.expires > performance.now()) && this.drag?.entry !== entry;
  }

  private requestTitleEdit(entry: PinEntry): void {
    if (!this.canStartPinAction(entry)) return;
    entry.titleRequestUntil = performance.now() + 500;
    entry.window.webContents.send(pinTitleEditRequested);
  }

  beginTitleEdit(sender: WebContents): string | null {
    const entry = this.findOwned(sender);
    if (!entry || !this.canStartPinAction(entry)) return null;
    entry.titleRequestUntil = 0;
    entry.grip = null;
    entry.cropPress = null;
    this.pauseEdge(entry);
    this.changeChrome(entry, () => { entry.editingTitle = true; });
    return entry.id;
  }

  titleEditTask(sender: WebContents): string | null {
    const entry = this.findOwned(sender);
    return entry?.editingTitle && this.canEditTitle(entry) ? entry.id : null;
  }

  finishTitleEdit(sender: WebContents): void {
    const entry = this.findOwned(sender);
    if (entry) this.endTitleEdit(entry);
  }

  private endTitleEdit(entry: PinEntry): void {
    entry.titleRequestUntil = 0;
    if (!entry.editingTitle) return;
    if (entry.window.isDestroyed()) { entry.editingTitle = false; return; }
    this.changeChrome(entry, () => { entry.editingTitle = false; });
    this.watchEdge(entry);
  }

  image(sender: WebContents): string;
  image(sender: WebContents, revision: number): string | null;
  image(sender: WebContents, revision?: number): string | null {
    const entry = this.owned(sender);
    return revision === undefined || revision === entry.imageRevision ? entry.dataUrl : null;
  }

  state(sender: WebContents): PinState {
    const entry = this.owned(sender);
    const caption = entry.collapsed ? { left: 0, width: entry.dock?.strip.width ?? 0 } : entry.nativeLayout.caption;
    return { id: entry.id, zoom: this.measure(entry), alwaysOnTop: entry.window.isAlwaysOnTop(),
      imageResize: usesImageResize && entry.mode === 'full' && !entry.collapsed,
      active: this.isActive(entry), effectInset: entry.collapsed ? 0 : entry.effectInset,
      preferences: this.preferences(), title: displayedTitle(entry), mode: entry.mode,
      caption: { text: entry.captionText, ...caption }, imageShell: entry.nativeLayout.imageShell,
      crop: { ...visibleCrop(entry) }, edge: entry.dock?.edge ?? null, collapsed: entry.collapsed,
      imageIndex: entry.imageIndex, imageCount: entry.attachmentIds.length, imageRevision: entry.imageRevision };
  }

  control(sender: WebContents, action: PinAction): void {
    const entry = this.owned(sender);
    if (!this.displayed(entry.window) || entry.editingTitle || entry.menu || this.drag?.entry === entry) return;
    if (action === 'edge-enter' || action === 'edge-leave') {
      if (!entry.dock || entry.resizeTimer) return;
      const inside = this.pinContains(entry, screen.getCursorScreenPoint(), true);
      if (action === 'edge-enter' && inside) this.setCollapsed(entry, false);
      if (!entry.collapsed) {
        if (inside) this.pauseEdge(entry);
        else if (entry.edgeTimer && entry.outsideSince === null) this.pauseEdge(entry);
        this.watchEdge(entry);
      }
    } else if (action === 'previous-image' || action === 'next-image') {
      this.stepImage(entry, action === 'previous-image' ? -1 : 1);
    } else if (action === 'menu') this.openMenu(entry);
    else if (action === 'close' || (action === 'double-click-close' && this.preferences().mouse.doubleClickClose)) {
      this.close(entry);
    } else if (action === 'toggle-mode' && !entry.resizeTimer) {
      this.toggleMode(entry);
    } else if (action === 'reset-crop' && entry.mode === 'thumbnail' && !entry.resizeTimer) {
      this.resetCrop(entry);
    } else if (action === 'undock' && entry.dock) {
      this.clearResize(entry);
      this.undock(entry);
    } else if (action === 'toggle-topmost') this.toggleTopmost(entry);
    else if (!entry.collapsed && !entry.resizeTimer && (action === 'zoom-in' || action === 'zoom-out')) {
      this.zoomStep(entry, action === 'zoom-in' ? 1 : -1);
    }
  }

  private stepImage(entry: PinEntry, direction: -1 | 1): boolean {
    if (entry.mode !== 'full' || entry.collapsed || entry.resizeTimer || entry.titleRequestUntil > performance.now() ||
        (entry.cropPress && entry.cropPress.expires > performance.now())) return false;
    const index = entry.imageIndex + direction;
    const id = entry.attachmentIds[index];
    if (!id) return false;
    const image = this.attachments.read(entry.id, id);
    if (!image) return false;
    this.replaceImage(entry, entry.attachmentIds, index, image, imageUrl(image));
    return true;
  }

  updateTitle(id: string, title: string | null): void {
    const entry = this.entries.get(id);
    if (!entry || entry.window.isDestroyed()) return;
    this.changeChrome(entry, () => { entry.title = title?.trim() ?? ''; });
  }

  private syncCaption(entry: PinEntry): boolean {
    const caption = pinCaption(displayedTitle(entry), this.preferences().pin.titleMaxLength);
    if (caption.text === entry.captionText) return false;
    entry.captionText = caption.text;
    entry.captionWidth = caption.estimate;
    entry.captionRequest++;
    return true;
  }

  private relayoutCaption(entry: PinEntry, keepDockAnchor = true): void {
    // Keep in-flight mouse coordinates and pointer captures stable during gestures.
    if (this.drag?.entry === entry || entry.resizeTimer) { entry.captionDeferred = true; return; }
    const base = this.expandedBounds(entry);
    this.layout(entry, base, screen.getDisplayMatching(base).workArea, keepDockAnchor);
  }

  private async measureCaption(entry: PinEntry, restoringDock = false): Promise<void> {
    const { captionText, window } = entry;
    if (!captionText || !window.webContents.executeJavaScript) return;
    const request = ++entry.captionRequest;
    try {
      const width: unknown = await window.webContents.executeJavaScript(captionMeasureScript(captionText));
      if (request !== entry.captionRequest || window.isDestroyed() || typeof width !== 'number' ||
          !Number.isSafeInteger(width) || width < 12 || width === entry.captionWidth) return;
      entry.captionWidth = width;
      this.relayoutCaption(entry, !restoringDock);
    } catch (error) {
      if (!window.isDestroyed()) console.error('PinTask could not measure the pin caption', error);
    }
  }

  private changeChrome(entry: PinEntry, change: () => void): void {
    const before = displayedTitle(entry);
    const wasEditing = entry.editingTitle;
    const previousChrome = chromeHeight(entry);
    change();
    const captionChanged = this.syncCaption(entry);
    const chrome = chromeHeight(entry);
    if (previousChrome === chrome) {
      if (captionChanged || entry.editingTitle !== wasEditing) this.relayoutCaption(entry);
      else if (before !== displayedTitle(entry)) this.notify(entry);
    } else {
      this.cancelDrag(entry, false);
      this.clearResize(entry);
      const old = this.expandedBounds(entry);
      const { bounds, area, crop } = this.fitBounds(entry, {
        ...old, height: old.height + chrome - previousChrome,
      }, this.workAreas());
      if (crop) entry.crop = crop;
      this.layout(entry, bounds, area);
      if (entry.mode === 'full' && (bounds.width !== old.width ||
          bounds.height - chrome !== old.height - previousChrome)) {
        entry.intentZoom = this.measure(entry);
      }
    }
    if (captionChanged && entry.loaded) void this.measureCaption(entry);
  }

  preferencesChanged(previous: PinPreferences): void {
    const prefs = this.preferences();
    const toolbar = pinToolbarHeight(prefs.pin.toolbar);
    for (const entry of this.entries.values()) {
      const thumbnailChanged = entry.mode === 'thumbnail' &&
        ((entry.thumbnailSize?.width === undefined && previous.pin.thumbnailWidth !== prefs.pin.thumbnailWidth) ||
         (entry.thumbnailSize?.height === undefined && previous.pin.thumbnailHeight !== prefs.pin.thumbnailHeight));
      if (entry.toolbar !== toolbar || thumbnailChanged || previous.mouse.drag !== prefs.mouse.drag) {
        this.cancelDrag(entry);
      }
      const { window } = entry;
      if (entry.toolbar !== toolbar) {
        this.changeChrome(entry, () => { entry.toolbar = toolbar; });
      } else {
        const captionChanged = this.syncCaption(entry);
        if (thumbnailChanged) this.recoverWindow(entry, this.workAreas());
        else if (captionChanged) this.relayoutCaption(entry);
        if (captionChanged && entry.loaded) void this.measureCaption(entry);
      }
      if (previous.pin.alwaysOnTop !== prefs.pin.alwaysOnTop) window.setAlwaysOnTop(prefs.pin.alwaysOnTop);
      this.notify(entry);
    }
  }

  private measure(entry: PinEntry): number {
    const crop = visibleCrop(entry);
    const fitted = actualZoom(this.expandedBounds(entry), crop.width * entry.width, crop.height * entry.height,
      chromeHeight(entry), entry.effectInset);
    return entry.mode === 'full' ? fitted : Math.min(entry.thumbnailZoom, fitted);
  }

  private imageRect(entry: PinEntry, bounds: Bounds): Bounds {
    const crop = visibleCrop(entry);
    return displayedImageBounds(bounds, crop.width * entry.width, crop.height * entry.height,
      entry.toolbar, captionHeight(entry), entry.effectInset, entry.mode === 'full' ? Infinity : entry.thumbnailZoom);
  }

  private isActive(entry: PinEntry): boolean {
    return this.focused === entry && entry.loaded && entry.visibleRequested && entry.inScope && !entry.collapsed &&
      this.displayed(entry.window) && entry.window.isFocused();
  }

  private recordFocus(entry: PinEntry): void {
    if (this.focused === entry || !entry.visibleRequested || !entry.inScope || entry.collapsed || !this.displayed(entry.window) ||
        !entry.window.isFocused()) return;
    const previous = this.focused;
    this.focused = entry;
    if (previous) this.notify(previous);
    this.notify(entry);
  }

  private clearFocus(entry: PinEntry): void {
    if (this.focused !== entry) return;
    this.focused = null;
    this.notify(entry);
  }

  private notify(entry: PinEntry): void {
    if (!entry.loaded || entry.window.isDestroyed()) return;
    entry.window.webContents.send(pinStateChanged, entry.imageRevision);
  }

  private invalidate(entry: PinEntry, recoverDrag = !entry.window.isDestroyed()): void {
    this.clearFocus(entry);
    this.cancelDrag(entry, recoverDrag);
    this.clearResize(entry);
    this.endTitleEdit(entry);
    this.pauseEdge(entry);
    entry.cropPress = null;
    this.invalidateMenu(entry);
  }

  private invalidateMenu(entry: PinEntry): void {
    const menu = entry.menu;
    entry.menu = null;
    entry.menuEpoch++;
    if (menu && !entry.window.isDestroyed()) menu.closePopup(entry.window);
  }

  private close(entry: PinEntry): void {
    if (this.entries.get(entry.id) !== entry || entry.window.isDestroyed()) return;
    this.closeTask(entry.id);
    this.onUserClose(entry.id);
  }

  closeTask(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.window.isDestroyed()) return;
    entry.visibleRequested = false;
    try { this.invalidate(entry); }
    finally { if (!entry.window.isDestroyed()) entry.window.destroy(); }
  }

  refreshTaskImage(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.window.isDestroyed()) return;
    try {
      const ids = [...this.attachments.list(id)];
      const selectedId = entry.attachmentIds[entry.imageIndex];
      const index = Math.max(0, ids.indexOf(selectedId));
      const current = ids.length ? this.attachments.read(id, ids[index]) : null;
      if (!current) { this.closeTask(id); return; }
      const url = imageUrl(current);
      if (selectedId !== ids[index] || current.width !== entry.width || current.height !== entry.height ||
          url !== entry.dataUrl) {
        this.replaceImage(entry, ids, index, current, url);
      } else {
        entry.attachmentIds = ids;
        entry.imageIndex = index;
        this.notify(entry);
      }
    } catch (error) {
      this.closeTask(id);
      throw error;
    }
  }

  private replaceImage(entry: PinEntry, ids: readonly string[], index: number, image: CaptureRecord, url: string): void {
    const old = this.expandedBounds(entry);
    const area = screen.getDisplayMatching(old).workArea;
    const chrome = chromeHeight(entry), inset = entry.effectInset;
    this.cancelDrag(entry, false);
    this.clearResize(entry);
    this.invalidateMenu(entry);
    entry.cropPress = null;
    entry.attachmentIds = ids;
    entry.imageIndex = index;
    entry.imageRevision++;
    entry.width = image.width;
    entry.height = image.height;
    entry.dataUrl = url;
    entry.crop = { ...fullPinCrop };
    // Hide the previous revision before the native resize and fit the new image at the intended scale.
    this.notify(entry);
    const view = entry.fullView;
    const scale = constrainedZoom(image.width, image.height, view?.zoom ?? entry.intentZoom, area, chrome, inset);
    const size = imageBounds(image.width, image.height, scale, area, 0, chrome, inset);
    if (entry.mode === 'thumbnail' && view) {
      view.width = size.width - 2 * inset;
      view.height = size.height - chrome - 2 * inset;
      view.zoom = scale;
      entry.thumbnailZoom = actualZoom(size, image.width, image.height, chrome, inset);
      const { bounds, area: targetArea, crop } = this.fitBounds(entry, old, [area]);
      if (crop) entry.crop = crop;
      this.layout(entry, bounds, targetArea);
    } else {
      entry.intentZoom = scale;
      this.layout(entry, recoverBounds({ ...size, x: old.x, y: old.y }, [area]), area);
    }
    this.watchEdge(entry);
  }

  closeCurrent(): boolean {
    const entry = this.focused;
    if (!entry || !this.isActive(entry) || entry.editingTitle || entry.menu ||
        entry.titleRequestUntil > performance.now()) return false;
    if (this.drag?.entry === entry) this.cancelDrag(entry);
    else this.close(entry);
    return true;
  }

  toggleCurrentMode(): boolean {
    const entry = this.focused;
    if (!entry || !this.canStartPinAction(entry) || entry.titleRequestUntil > performance.now()) return false;
    this.toggleMode(entry);
    return true;
  }

  private thumbnailAnchor(entry: PinEntry): Point {
    return (!entry.collapsed && pinImagePoint(this.imageRect(entry, this.imageShell(entry, entry.window.getContentBounds())),
      screen.getCursorScreenPoint())) || { x: .5, y: .5 };
  }

  private toggleMode(entry: PinEntry, anchor = this.thumbnailAnchor(entry)): void {
    const old = this.expandedBounds(entry);
    entry.cropPress = null;
    entry.grip = null;
    const inset = entry.effectInset * 2, chrome = chromeHeight(entry);
    if (entry.mode === 'full') {
      entry.fullView = { width: old.width - inset, height: old.height - chrome - inset, zoom: entry.intentZoom,
        originOffset: { x: 0, y: 0 } };
      entry.thumbnailZoom = this.measure(entry);
      entry.mode = 'thumbnail';
      this.recoverWindow(entry, this.workAreas(), anchor);
      const thumb = this.expandedBounds(entry);
      entry.fullView.originOffset = { x: old.x - thumb.x, y: old.y - thumb.y };
      return;
    }
    const view = entry.fullView!;
    entry.mode = 'full';
    entry.fullView = null;
    const next = { x: old.x + view.originOffset.x, y: old.y + view.originOffset.y,
      width: view.width + inset, height: view.height + chrome + inset };
    const { bounds, area } = this.fitBounds(entry, next, this.workAreas());
    this.layout(entry, bounds, area);
    entry.intentZoom = bounds.width === next.width && bounds.height === next.height ? view.zoom : this.measure(entry);
  }

  editCrop(sender: WebContents, edit: PinCropEdit): void {
    const entry = this.owned(sender);
    if (entry.mode !== 'thumbnail' || entry.collapsed || entry.editingTitle || entry.menu || entry.resizeTimer ||
        this.drag?.entry === entry || !this.displayed(entry.window)) return;
    if (edit.kind === 'select') {
      const next = selectPinCrop(entry.crop, edit, entry.width, entry.height);
      if (!next) return;
      entry.crop = centerPinCrop(entry.crop, pinCropCenter(next));
      this.layoutChanged(entry);
      this.notify(entry);
    } else if (edit.kind === 'pan') {
      const next = panPinCrop(entry.crop, edit.dx, edit.dy);
      if (next.x === entry.crop.x && next.y === entry.crop.y) return;
      entry.crop = next;
      this.layoutChanged(entry);
      this.notify(entry);
    }
  }

  private resetCrop(entry: PinEntry): void {
    entry.crop = centerPinCrop(entry.crop);
    this.layoutChanged(entry);
    this.notify(entry);
  }

  private resizeAt(entry: PinEntry, image: Bounds, cursor: Point): Resize | null {
    if (entry.mode === 'thumbnail') {
      const grip = thumbnailResizeGrip(image, cursor);
      return grip ? { kind: 'thumbnail', grip, image, crop: entry.crop, size: entry.thumbnailSize } : null;
    }
    const grip = usesImageResize ? pinResizeGrip(image, cursor) : null;
    return grip ? { kind: 'full', grip } : null;
  }

  beginDrag(sender: WebContents): string | null {
    const entry = this.owned(sender);
    const grip = entry.grip;
    entry.grip = null;
    if (this.drag || entry.menu || entry.collapsed || entry.editingTitle || entry.resizeTimer ||
        !this.displayed(entry.window) || !grip || performance.now() - grip.time > 500 ||
        (!grip.resize && !this.preferences().mouse.drag) ||
        (grip.resize?.kind === 'thumbnail' && (entry.crop !== grip.resize.crop ||
          !sameBounds(this.expandedBounds(entry), grip.bounds)))) return null;
    const token = randomUUID();
    const lifetime = 30_000;
    const timer = setTimeout(() => this.cancelDrag(entry), lifetime);
    timer.unref();
    this.pauseEdge(entry);
    this.drag = { entry, token, cursor: grip.cursor, bounds: grip.bounds, resize: grip.resize, moved: false,
      lastSample: -Infinity, deadline: performance.now() + lifetime, timer };
    return token;
  }

  private sampleDrag(drag: Drag, final: boolean): boolean {
    const now = performance.now();
    if (now >= drag.deadline || !this.displayed(drag.entry.window)) {
      this.cancelDrag(drag.entry);
      return false;
    }
    if (!final && now - drag.lastSample < 16) return true;
    const cursor = screen.getCursorScreenPoint();
    const dx = cursor.x - drag.cursor.x, dy = cursor.y - drag.cursor.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return true;
    drag.lastSample = now;
    drag.moved = true;
    if (drag.resize) {
      const entry = drag.entry;
      const { width, height } = entry;
      const area = screen.getDisplayMatching(drag.bounds).workArea;
      if (drag.resize.kind === 'thumbnail') this.resizeThumbnail(entry, drag.resize, { x: dx, y: dy }, area);
      else {
        this.setBounds(entry, resizePinBounds(drag.bounds, width, height, { x: dx, y: dy },
          drag.resize.grip, area, chromeHeight(entry), entry.effectInset), area);
        this.notify(entry);
      }
      return true;
    }
    // Let the window straddle displays during drag; full work-area clamping here would trap it
    // on the first display. The native cursor and the initial grip are the only position inputs.
    drag.entry.window.setPosition(drag.bounds.x + dx - drag.entry.nativeLayout.imageShell.left, drag.bounds.y + dy);
    return true;
  }

  private resizeThumbnail(entry: PinEntry, resize: ThumbnailResize, delta: Point, area: Bounds): void {
    const { width, height, thumbnailZoom, toolbar, effectInset } = entry;
    const target = resizeThumbnailViewport(resize.image, resize.crop,
      { width: width * thumbnailZoom, height: height * thumbnailZoom }, delta, resize.grip,
      area, toolbar, captionHeight(entry), effectInset);
    const { bounds, crop, size } = target;
    const last = resize.lastTarget;
    if (last && sameBounds(last.bounds, bounds) && sameBounds(last.crop, crop)) return;
    resize.lastTarget = target;
    const old = this.expandedBounds(entry);
    if (sameBounds(old, bounds) && sameBounds(entry.crop, crop)) return;
    const widthChanged = crop.width !== resize.crop.width;
    const heightChanged = crop.height !== resize.crop.height;
    entry.thumbnailSize = widthChanged || heightChanged ? {
      ...resize.size,
      ...(widthChanged ? { width: size.width } : {}),
      ...(heightChanged ? { height: size.height } : {}),
    } : resize.size;
    entry.crop = crop;
    this.layout(entry, bounds, area);
    // Resizing from the left/top is not a move of the saved full view.
    if (entry.fullView) {
      const next = this.expandedBounds(entry);
      entry.fullView.originOffset.x += old.x - next.x;
      entry.fullView.originOffset.y += old.y - next.y;
    }
  }

  updateDrag(sender: WebContents, token: string): boolean {
    const entry = this.owned(sender), drag = this.drag;
    return drag?.entry === entry && drag.token === token ? this.sampleDrag(drag, false) : false;
  }

  endDrag(sender: WebContents, token: string, commit: boolean): void {
    const entry = this.owned(sender), drag = this.drag;
    if (drag?.entry !== entry || drag.token !== token) return;
    if (!commit || !this.sampleDrag(drag, true)) {
      this.cancelDrag(entry);
      return;
    }
    this.cancelDrag(entry, false);
    if (!drag.moved || drag.resize?.kind === 'thumbnail') {
      if (drag.moved) this.layoutChanged(entry);
      if (entry.captionDeferred) this.relayoutCaption(entry);
      this.watchEdge(entry);
      return;
    }
    if (drag.resize) {
      this.recoverWindow(entry, this.workAreas());
      entry.intentZoom = this.measure(entry);
      this.notify(entry);
      return;
    }
    const cursor = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursor);
    const old = this.expandedBounds(entry);
    const fitted = this.fitBounds(entry, old, [display.workArea]);
    entry.dock = display.bounds ? dockAfterDrag(display, screen.getAllDisplays(), pinInnerBounds(old, entry.effectInset), fitted.bounds,
      cursor, !!displayedTitle(entry), this.reservedDocks(entry), entry.captionWidth) : null;
    if (entry.dock) {
      if (fitted.crop) entry.crop = fitted.crop;
      this.applyDockBounds(entry, display.workArea);
    }
    else this.recoverWindow(entry, this.workAreas());
    if (entry.mode === 'full' &&
        (old.width !== this.expandedBounds(entry).width || old.height !== this.expandedBounds(entry).height)) {
      entry.intentZoom = this.measure(entry);
    }
  }

  private cancelDrag(entry: PinEntry, recover = true): void {
    entry.grip = null;
    if (this.drag?.entry !== entry) return;
    const { timer, moved, resize } = this.drag;
    this.drag = null;
    clearTimeout(timer);
    if (moved) this.layoutChanged(entry);
    if (recover && !entry.window.isDestroyed()) {
      if (moved && resize?.kind !== 'thumbnail') {
        this.recoverWindow(entry, this.workAreas());
        if (resize) {
          entry.intentZoom = this.measure(entry);
          this.notify(entry);
        }
      }
      else {
        if (entry.captionDeferred) this.relayoutCaption(entry);
        this.watchEdge(entry);
      }
    }
  }

  wheel(sender: WebContents, steps: number): number | null {
    const entry = this.owned(sender);
    if (!Number.isInteger(steps) || steps === 0 || Math.abs(steps) > 4 ||
        entry.mode !== 'full' || !this.preferences().mouse.wheelZoom || !this.displayed(entry.window) ||
        entry.editingTitle || entry.menu ||
        entry.collapsed || entry.resizeTimer || this.drag?.entry === entry) return null;
    const point = screen.getCursorScreenPoint();
    if (!containsPoint(this.imageRect(entry, this.imageShell(entry, entry.window.getContentBounds())), point)) return null;
    this.zoomStep(entry, steps, point);
    return this.measure(entry);
  }

  private zoomStep(entry: PinEntry, steps: number, anchor?: Point): void {
    this.zoom(entry, entry.intentZoom * Math.pow(1 + this.preferences().mouse.wheelStepPercent / 100, steps), anchor);
  }

  private zoom(entry: PinEntry, target: number, anchor?: Point): void {
    if (entry.mode !== 'full' || entry.editingTitle || entry.resizeTimer) return;
    const { width, height, effectInset } = entry;
    const chrome = chromeHeight(entry);
    const old = this.expandedBounds(entry);
    const area = (anchor ? screen.getDisplayNearestPoint(anchor) : screen.getDisplayMatching(old)).workArea;
    const dockArea = entry.dock && screen.getAllDisplays().find(display => display.id === entry.dock?.displayId)?.workArea;
    const workArea = dockArea || area;
    const scale = constrainedZoom(width, height, target, workArea, chrome, effectInset);
    const image = this.imageRect(entry, old);
    const center = { x: image.x + image.width / 2, y: image.y + image.height / 2 };
    this.layout(entry, zoomBounds(old, width, height, scale, workArea, entry.toolbar, anchor ?? center,
      captionHeight(entry), effectInset), workArea);
    entry.intentZoom = scale;
    this.notify(entry);
  }

  private toggleTopmost(entry: PinEntry): void {
    entry.window.setAlwaysOnTop(!entry.window.isAlwaysOnTop());
    this.notify(entry);
  }

  private readScopeSnapshot(): ScopeSnapshot | null {
    const reader = this.scopeReader;
    const session = reader?.session();
    if (!reader || !session) return null;
    return {
      session, current: this.scope,
      choices: [
        { label: '全部', scope: allPins },
        { label: '今日关注', scope: { kind: 'today' } },
        { label: '未归类', scope: { kind: 'unclassified' } },
        ...reader.projects().map(({ id, name }): ScopeSnapshot['choices'][number] => ({
          label: name, scope: { kind: 'project', id },
        })),
      ],
    };
  }

  private prepareScopeSnapshot(): ScopeSnapshot | null {
    const session = this.scopeReader?.session();
    if (!session) return null;
    if (this.scopeSession !== session) {
      this.resetScope();
      this.scopeSession = session;
    } else this.refreshScope();
    return this.readScopeSnapshot();
  }

  private selectScope(scope: PinScope): void {
    this.scopeSwitch.cancel();
    this.applyScope(scope);
    this.scopeMenuEpoch++;
  }

  cancelScopeSwitch(): void {
    this.scopeSwitch.cancel();
    this.closeScopePicker?.();
  }

  switchScopeOnRelease(accelerator: string, sample: ScopeKeyState, fail = logScopeFailure): void {
    try {
      const snapshot = this.prepareScopeSnapshot(), reader = this.scopeReader;
      if (!snapshot || !reader) throw new Error('Pin scope data is unavailable');
      const openIds = [...this.entries].filter(([, entry]) => !entry.window.isDestroyed()).map(([id]) => id);
      const counts = reader.countsByProject(openIds);
      const today = reader.todayIds();
      let total = 0, openedToday = 0;
      for (const group of counts.values()) total += group.total;
      for (const id of openIds) if (today.has(id)) openedToday++;
      const choices = snapshot.choices.map(choice => {
        switch (choice.scope.kind) {
          case 'all': return { ...choice, opened: openIds.length, total };
          case 'today': return { ...choice, opened: openedToday, total: today.size };
          default: return { ...choice,
            ...(counts.get(choice.scope.kind === 'project' ? choice.scope.id : null) ?? { opened: 0, total: 0 }) };
        }
      });
      this.scopeSwitch.press(accelerator, { ...snapshot, choices }, sample, fail);
    } catch (error) {
      this.scopeSwitch.cancel();
      fail(error);
    }
  }

  private scopeItems(isLive: () => boolean): MenuItemConstructorOptions[] {
    try {
      const snapshot = this.prepareScopeSnapshot();
      if (!snapshot) return [];
      const epoch = ++this.scopeMenuEpoch;
      return snapshot.choices.map(({ label, scope }) => ({
        // Ampersands are native mnemonic markers, including in user-supplied project names.
        label: label.replaceAll('&', '&&'),
        type: 'radio',
        checked: sameScope(scope, snapshot.current),
        click: () => {
          if (epoch !== this.scopeMenuEpoch || !isLive()) return;
          try {
            const current = this.readScopeSnapshot();
            if (current?.session !== snapshot.session ||
                !current.choices.some(choice => sameScope(choice.scope, scope))) return;
            this.selectScope(scope);
          } catch (error) { console.error('PinTask could not select the pin visibility scope', error); }
        },
      }));
    } catch (error) {
      console.error('PinTask could not read the pin visibility scopes', error);
      return [];
    }
  }

  openScopePicker(workbench: BrowserWindow | null): boolean {
    let active = true;
    let host: BaseWindow | null = null;
    let temporaryHost = false;
    this.cancelScopeSwitch();
    const items = this.scopeItems(() => active && !!host && this.displayed(host));
    if (!items.length) return false;
    const usable = (entry: PinEntry) => entry.loaded && entry.inScope && entry.visibleRequested &&
      !entry.menu && !entry.editingTitle && entry.titleRequestUntil <= performance.now() && !entry.resizeTimer &&
      this.drag?.entry !== entry && this.displayed(entry.window);
    const owner = (this.focused && usable(this.focused) && this.isActive(this.focused) ? this.focused : null) ??
      (!workbench || !this.displayed(workbench) ? [...this.entries.values()].find(usable) : null);
    host = owner?.window ?? (workbench && this.displayed(workbench) ? workbench : null);
    try {
      if (!host) {
        // A renderer-free, non-activating owner keeps the shortcut usable even if
        // the workbench is in the tray and the chosen scope has no visible pins.
        host = new BaseWindow({ ...screen.getCursorScreenPoint(), width: 1, height: 1, show: false,
          frame: false, transparent: true, opacity: 0, focusable: false, skipTaskbar: true,
          resizable: false, hasShadow: false });
        temporaryHost = true;
        host.showInactive();
      }
      if (!this.displayed(host)) {
        if (temporaryHost) host.destroy();
        return false;
      }
      const window = host;
      const menu = Menu.buildFromTemplate(items);
      const dismiss = () => {
        if (!active) return;
        active = false;
        this.closeScopePicker = null;
        window.removeListener('hide', close);
        window.removeListener('minimize', close);
        window.removeListener('closed', close);
        if (owner?.menu === menu) {
          owner.menu = null;
          this.watchEdge(owner);
        }
        if (temporaryHost && !window.isDestroyed()) window.destroy();
      };
      const close = () => {
        if (!active) return;
        try {
          if (!window.isDestroyed()) menu.closePopup(window);
        } catch (error) {
          console.error('PinTask could not dismiss the visibility picker', error);
        } finally { dismiss(); }
      };
      window.once('hide', close);
      window.once('minimize', close);
      window.once('closed', close);
      if (owner) {
        this.pauseEdge(owner);
        owner.menu = menu;
      }
      this.closeScopePicker = close;
      menu.popup({ window, callback: dismiss });
      return true;
    } catch (error) {
      this.closeScopePicker?.();
      if (temporaryHost && host && !host.isDestroyed()) host.destroy();
      console.error('PinTask pin visibility picker could not open', error);
      return false;
    }
  }

  private openMenu(entry: PinEntry): void {
    const { window } = entry;
    if (!this.displayed(window) || entry.editingTitle || entry.menu || entry.resizeTimer || this.drag?.entry === entry) return;
    this.scopeSwitch.cancel();
    entry.grip = null;
    const anchor = this.thumbnailAnchor(entry);
    const menuEpoch = ++entry.menuEpoch;
    const attachmentId = entry.attachmentIds[entry.imageIndex];
    const revision = entry.imageRevision;
    const command = (label: string, run: () => void, options: MenuItemConstructorOptions = {}): MenuItemConstructorOptions => ({
      ...options, label, click: () => {
        if (options.enabled === false || entry.menuEpoch !== menuEpoch || this.entries.get(entry.id) !== entry ||
            !entry.visibleRequested || !this.displayed(window)) return;
        try { run(); }
        catch (error) { console.error('PinTask pin menu action failed', error); }
      },
    });
    const separator = { type: 'separator' } as const;
    const fullOnly = { enabled: entry.mode === 'full' };
    let renameRequested = false;
    const rename = () => {
      if (entry.collapsed || !this.displayed(window)) return;
      // This is an explicit menu command, not the passive hover reveal.
      if (!window.isFocused()) window.focus();
      this.recordFocus(entry);
      this.requestTitleEdit(entry);
    };
    const scope = this.scopeItems(() => entry.menu === menu && entry.menuEpoch === menuEpoch &&
      this.entries.get(entry.id) === entry && entry.inScope && entry.visibleRequested && this.displayed(window));
    if (!this.displayed(window)) return;
    const menu = Menu.buildFromTemplate([
      command('在主窗口查看任务', () => this.selectTask(entry.id)),
      command('复制图片', () => {
        if (entry.menu !== menu || entry.imageRevision !== revision ||
            entry.attachmentIds[entry.imageIndex] !== attachmentId) return;
        copyStoredImage(this.attachments.read(entry.id, attachmentId));
      }),
      separator,
      command('置顶', () => this.toggleTopmost(entry),
        { type: 'checkbox', checked: window.isAlwaysOnTop() }),
      command('显示行动标题', () => this.changeChrome(entry, () => { entry.titleVisible = !entry.titleVisible; }),
        { type: 'checkbox', checked: entry.titleVisible, enabled: !!entry.title }),
      command('重命名行动标题（F2）', () => {
        if (entry.menu) renameRequested = true;
        else rename();
      }, { enabled: !entry.collapsed }),
      command(entry.mode === 'full' ? '切换为缩略视口' : '切换为全图', () => this.toggleMode(entry, anchor)),
      command('取消贴边', () => this.undock(entry), { enabled: !!entry.dock }),
      separator,
      ...(entry.mode === 'full'
        ? [command(`重置缩放（当前缩放：${Math.round(this.measure(entry) * 100)}%）`, () => this.zoom(entry, 1))]
        : []),
      command('适应当前屏幕', () => this.zoom(entry, Infinity), fullOnly),
      separator,
      ...(scope.length ? [{ label: pinScopeLabel, submenu: scope }] : []),
      command('隐藏当前贴图', () => this.hide(entry)),
      command(this.scope.kind === 'all' ? '显示所有已打开贴图' : '显示所有已打开贴图（仍受显示范围限制）',
        () => this.controlAll('show')),
      command('隐藏所有已打开贴图', () => this.controlAll('hide')),
      separator,
      command('关闭当前贴图（不改变任务）', () => this.close(entry)),
      command('关闭所有贴图（不改变任务）', () => this.closeAll()),
      { label: '操作提示', submenu: [
        { label: '按住图片拖动；在全图模式拖动图片边缘调整大小', enabled: false },
        { label: '缩略视口：右键拖动选择中心；Shift + 左键拖动平移', enabled: false },
        { label: '滚轮缩放；双击或窗口内关闭键按设置生效', enabled: false },
      ] },
    ]);
    this.pauseEdge(entry);
    entry.menu = menu;
    const dismiss = () => {
      if (entry.menu !== menu) return;
      entry.menu = null;
      if (renameRequested) rename();
      this.watchEdge(entry);
    };
    try { menu.popup({ window, callback: dismiss }); }
    catch (error) { dismiss(); console.error('PinTask pin menu could not open', error); }
  }

  summary(): { id: string; visible: boolean }[] {
    return Array.from(this.entries.values())
      .filter(({ window }) => !window.isDestroyed())
      .map(({ id, window }) => ({ id, visible: this.displayed(window) }));
  }

  private layoutChanged(entry: PinEntry): void {
    if (entry.loaded && !entry.window.isDestroyed() && this.drag?.entry !== entry) this.onLayoutChanged();
  }

  openSnapshot(includeLayout = false): OpenPin[] {
    return Array.from(this.entries.values())
      .filter(({ window }) => !window.isDestroyed())
      .map(entry => {
        const { id, visibleRequested } = entry;
        if (!includeLayout) return { id, visibleRequested };
        const { x, y } = this.expandedBounds(entry);
        const { dock, mode, fullView } = entry;
        const zoom = fullView?.zoom ?? (entry.resizeTimer || this.drag?.entry === entry && this.drag.resize?.kind === 'full'
          ? this.measure(entry) : entry.intentZoom);
        const layout: PinLayout = {
          attachmentId: entry.attachmentIds[entry.imageIndex],
          position: { x, y }, mode, zoom,
          thumbnail: { zoom: entry.thumbnailZoom, crop: { ...entry.crop },
            size: entry.thumbnailSize ?? undefined, fullOffset: fullView?.originOffset },
          dock: dock ? { displayId: dock.displayId, edge: dock.edge,
            collapsed: entry.collapsed || entry.restoringCollapse } : undefined,
        };
        return { id, visibleRequested, layout };
      });
  }

  private displayed(window: BaseWindow): boolean {
    return !window.isDestroyed() && window.isVisible() && !window.isMinimized();
  }

  diagnostics() {
    return Array.from(this.entries, ([id, { window }]) => ({
      id, visible: this.displayed(window), focused: window.isFocused(),
      alwaysOnTop: window.isAlwaysOnTop(), bounds: window.getBounds(),
    }));
  }

  closeAll(): void {
    this.scopeMenuEpoch++;
    this.cancelScopeSwitch();
    if (!this.entries.size || this.closingAll) return;
    this.closingAll = true;
    try {
      for (const { window } of this.entries.values()) if (!window.isDestroyed()) window.destroy();
    } finally {
      this.closingAll = false;
      this.onSessionChanged();
    }
  }
}
