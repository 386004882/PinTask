import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { pinBorderDip, pinTitleLength, thumbnailViewportDip } from './pin-preferences';
import { focusedShortcutActions, globalShortcutActions, pinImageShortcutReserved, type DesktopSettings, type FocusedPinShortcuts, type FocusedShortcutAction,
  type GlobalShortcutAction, type PinPreferences, type SettingsApplyResult, type SettingsState, type ShortcutConflict } from './protocol';

const legacyActions = ['capture', 'togglePins', 'toggleMain'] as const;
const priorActions = [...legacyActions, 'closePin'] as const;
const modeActions = [...priorActions, 'togglePinMode'] as const;
const reopenActions = [...modeActions, 'reopenPin'] as const;
const pinShortcutDefaults = {
  switchPinScope: 'CommandOrControl+Alt+Shift+G',
  previousPinImage: 'ArrowLeft',
  nextPinImage: 'ArrowRight',
} as const;
type PinShortcutOverride = keyof typeof pinShortcutDefaults;
const pinShortcutOverrides = Object.keys(pinShortcutDefaults) as PinShortcutOverride[];
const actions = [...reopenActions, ...pinShortcutOverrides] as const;
const reopenPinDefault = 'CommandOrControl+Alt+Shift+U';
const modifiers = ['CommandOrControl', 'Alt', 'Shift'] as const;
const functionKey = /^F(?:[1-9]|1[0-9]|2[0-4])$/;
const alphanumericKey = /^[A-Z0-9]$/;
const localKeyNames = new Map(['Escape', 'Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']
  .map(key => [key.toUpperCase(), key]));
const currentVersion = 4;
const legacyPinFields = ['toolbar', 'alwaysOnTop', 'closeKey'] as const;
const presentationFields = [...legacyPinFields, 'shadow', 'thumbnailWidth', 'thumbnailHeight'] as const;
const presentationDefaults = { shadow: false, thumbnailWidth: thumbnailViewportDip.default,
  thumbnailHeight: thumbnailViewportDip.default, borderWidth: pinBorderDip.default, titleMaxLength: pinTitleLength.default };
const defaults: DesktopSettings = {
  shortcuts: {
    capture: 'CommandOrControl+Alt+Shift+P',
    togglePins: 'CommandOrControl+Alt+Shift+O',
    toggleMain: 'CommandOrControl+Alt+Shift+M',
    closePin: null,
    togglePinMode: null,
    reopenPin: null,
    ...pinShortcutDefaults,
  },
  mouse: { drag: true, doubleClickClose: true, wheelZoom: true, wheelStepPercent: 5 },
  pin: { toolbar: 'none', alwaysOnTop: true, closeKey: 'Escape', ...presentationDefaults },
  density: 'compact',
  autoOpenCapturedPin: true,
};

function platformDefaults(platform: NodeJS.Platform): DesktopSettings {
  return { ...defaults, shortcuts: { ...defaults.shortcuts,
    togglePinMode: platform === 'win32' ? 'CommandOrControl+Alt+Shift+R' : null,
    reopenPin: platform === 'win32' ? reopenPinDefault : null },
  };
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid settings object');
  return value as Record<string, unknown>;
}

function parseAccelerator(value: unknown, platform: NodeJS.Platform, local = false): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > 64) throw new Error('Invalid shortcut');
  const parts = value.toUpperCase().split('+').map(part => part.trim());
  const rawKey = parts.pop() ?? '';
  const isFunctionKey = functionKey.test(rawKey);
  const localName = local ? localKeyNames.get(rawKey) : undefined;
  if (!isFunctionKey && !alphanumericKey.test(rawKey) && !localName) throw new Error('Invalid shortcut key');
  const key = localName ?? rawKey;
  const selected = new Set<typeof modifiers[number]>();
  for (const part of parts) {
    const modifier = part === 'COMMANDORCONTROL' || part === 'CMDORCTRL' ||
      (platform === 'darwin' ? /^(CMD|COMMAND)$/.test(part) : /^(CTRL|CONTROL)$/.test(part))
      ? 'CommandOrControl' : part === 'ALT' ? 'Alt' : part === 'SHIFT' ? 'Shift' : null;
    if (modifier === null || selected.has(modifier)) throw new Error('Invalid shortcut modifier');
    selected.add(modifier);
  }
  if (!local && selected.size > 0 && (selected.size < 2 || !selected.has('CommandOrControl'))) {
    throw new Error('Unsafe global shortcut');
  }
  return [...modifiers.filter(modifier => selected.has(modifier)), key].join('+');
}

function reserved(key: string | null, platform: NodeJS.Platform, local = false): boolean {
  return key === 'F2' || (!local && platform === 'win32' && !!key && key.split('+').at(-1) === 'F12');
}

function closeKeys(settings: DesktopSettings): string[] {
  return [...new Set([settings.pin.closeKey, settings.shortcuts.closePin])].filter(key => key !== null);
}

function focusedBindings(settings: DesktopSettings, globals: ReadonlyMap<string, GlobalShortcutAction>,
  platform: NodeJS.Platform): { focusedShortcuts: FocusedPinShortcuts; shadowed: ShortcutConflict[] } {
  const shadowed: ShortcutConflict[] = [];
  const occupied = new Map<string, GlobalShortcutAction | FocusedShortcutAction>(globals);
  function claim(accelerator: string | null, action: FocusedShortcutAction): string | null {
    if (!accelerator || reserved(accelerator, platform, true) || pinImageShortcutReserved(action, accelerator)) return null;
    const winner = occupied.get(accelerator);
    if (winner) shadowed.push({ accelerator, action, winner });
    else occupied.set(accelerator, action);
    return winner ? null : accelerator;
  }
  // Under the old routing a registered mode hotkey took precedence over the pin's close key.
  const modeKey = claim(settings.shortcuts.togglePinMode, 'togglePinMode');
  const activeCloseKeys = closeKeys(settings).flatMap(key => claim(key, 'closePin') ?? []);
  const previousImageKey = claim(settings.shortcuts.previousPinImage, 'previousPinImage');
  const nextImageKey = claim(settings.shortcuts.nextPinImage, 'nextPinImage');
  return { focusedShortcuts: { modeKey, closeKeys: activeCloseKeys, previousImageKey, nextImageKey }, shadowed };
}

function requestedGlobalRoutes(settings: DesktopSettings): Map<string, GlobalShortcutAction> {
  const routes = new Map<string, GlobalShortcutAction>();
  for (const action of globalShortcutActions) {
    const key = settings.shortcuts[action];
    if (key) routes.set(key, action);
  }
  return routes;
}

function fields(input: Record<string, unknown>, keys: readonly string[]): void {
  if (Reflect.ownKeys(input).length !== keys.length || !keys.every(key => Object.hasOwn(input, key))) {
    throw new Error('Invalid settings fields');
  }
}

function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('Invalid settings flag');
  return value;
}

function viewportDimension(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) ||
      value < thumbnailViewportDip.min || value > thumbnailViewportDip.max) throw new Error('Invalid thumbnail viewport dimension');
  return value;
}

function borderWidth(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) ||
      value < pinBorderDip.min || value > pinBorderDip.max) throw new Error('Invalid pin border width');
  return value;
}

function titleMaxLength(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) ||
      value < pinTitleLength.min || value > pinTitleLength.max) throw new Error('Invalid pin title length');
  return value;
}

function defaultPinShortcutIsFree(settings: Pick<DesktopSettings, 'shortcuts' | 'pin'>, action: PinShortcutOverride): boolean {
  const key = pinShortcutDefaults[action];
  return settings.pin.closeKey !== key && !actions.some(other => other !== action && settings.shortcuts[other] === key);
}

function fillPinShortcutDefaults(settings: DesktopSettings, absent: readonly PinShortcutOverride[]): DesktopSettings {
  // An upgrade must not take over a key already assigned in this profile.
  for (const action of absent) {
    if (defaultPinShortcutIsFree(settings, action)) settings.shortcuts[action] = pinShortcutDefaults[action];
  }
  return settings;
}

function parseSettings(value: unknown, platform: NodeJS.Platform, diskVersion?: 1 | 2 | 3 | typeof currentVersion): DesktopSettings {
  const input = object(value);
  const legacy = diskVersion === 1;
  const current = diskVersion === undefined || diskVersion === currentVersion;
  const keys = legacy ? ['shortcuts'] : diskVersion === 2 ? ['shortcuts', 'mouse', 'pin'] : ['shortcuts', 'mouse', 'pin', 'density'];
  const hasAutoOpen = diskVersion === undefined || (current && Object.hasOwn(input, 'autoOpenCapturedPin'));
  fields(input, hasAutoOpen ? [...keys, 'autoOpenCapturedPin'] : keys);
  const shortcuts = object(input.shortcuts);
  // Current Apply requires the whole set. Legacy layouts keep their original bindings.
  const hasMode = current || (diskVersion === 3 && Object.hasOwn(shortcuts, 'togglePinMode'));
  const hasReopen = diskVersion === undefined || (current && Object.hasOwn(shortcuts, 'reopenPin'));
  const overrides = current ? pinShortcutOverrides.filter(action => diskVersion === undefined || Object.hasOwn(shortcuts, action)) : [];
  fields(shortcuts, [...(legacy ? legacyActions : hasReopen ? reopenActions : hasMode ? modeActions : priorActions), ...overrides]);
  const normalized: DesktopSettings['shortcuts'] = {
    capture: parseAccelerator(shortcuts.capture, platform),
    togglePins: parseAccelerator(shortcuts.togglePins, platform),
    toggleMain: parseAccelerator(shortcuts.toggleMain, platform),
    closePin: legacy ? null : parseAccelerator(shortcuts.closePin, platform, current),
    togglePinMode: hasMode ? parseAccelerator(shortcuts.togglePinMode, platform, current) : null,
    reopenPin: hasReopen ? parseAccelerator(shortcuts.reopenPin, platform) : null,
    switchPinScope: overrides.includes('switchPinScope') ? parseAccelerator(shortcuts.switchPinScope, platform) : null,
    previousPinImage: overrides.includes('previousPinImage') ? parseAccelerator(shortcuts.previousPinImage, platform, true) : null,
    nextPinImage: overrides.includes('nextPinImage') ? parseAccelerator(shortcuts.nextPinImage, platform, true) : null,
  };
  const enabled = actions.flatMap(action => normalized[action] ?? []);
  const unique = current ? globalShortcutActions.flatMap(action => normalized[action] ?? []) : enabled;
  if (new Set(unique).size !== unique.length) throw new Error('Duplicate shortcut');
  if (diskVersion === currentVersion && !hasReopen && platform === 'win32' && !enabled.includes(reopenPinDefault)) {
    normalized.reopenPin = reopenPinDefault;
  }
  const absent = pinShortcutOverrides.filter(action => !overrides.includes(action));
  if (legacy) return fillPinShortcutDefaults(
    { ...defaults, shortcuts: normalized, mouse: { ...defaults.mouse }, pin: { ...defaults.pin } }, absent);
  const mouse = object(input.mouse), pin = object(input.pin);
  fields(mouse, ['drag', 'doubleClickClose', 'wheelZoom', 'wheelStepPercent']);
  // Only pre-reopen v4 files may use the original pin layout without a border preference.
  const hasBorderWidth = hasReopen || (current && Object.hasOwn(pin, 'borderWidth'));
  const hasTitleLength = current && Object.hasOwn(pin, 'titleMaxLength');
  const pinFields = hasBorderWidth ? [...presentationFields, 'borderWidth'] : current ? presentationFields : legacyPinFields;
  fields(pin, hasTitleLength ? [...pinFields, 'titleMaxLength'] : pinFields);
  const { wheelStepPercent } = mouse;
  const { toolbar } = pin;
  const density = diskVersion === 2 ? defaults.density : input.density;
  if (density !== 'compact' && density !== 'balanced' && density !== 'comfortable') throw new Error('Invalid density');
  if (typeof wheelStepPercent !== 'number' || !Number.isInteger(wheelStepPercent) ||
      wheelStepPercent < 1 || wheelStepPercent > 50) throw new Error('Invalid wheel step');
  if (toolbar !== 'none' && toolbar !== 'compact') throw new Error('Invalid pin toolbar');
  const closeKey = parseAccelerator(pin.closeKey, platform, true);
  const presentation = current ? {
    shadow: flag(pin.shadow),
    thumbnailWidth: viewportDimension(pin.thumbnailWidth),
    thumbnailHeight: viewportDimension(pin.thumbnailHeight),
    borderWidth: hasBorderWidth ? borderWidth(pin.borderWidth) : pinBorderDip.default,
    titleMaxLength: hasTitleLength ? titleMaxLength(pin.titleMaxLength) : pinTitleLength.default,
  } : presentationDefaults;
  return fillPinShortcutDefaults({
    shortcuts: normalized,
    mouse: { drag: flag(mouse.drag), doubleClickClose: flag(mouse.doubleClickClose),
      wheelZoom: flag(mouse.wheelZoom), wheelStepPercent },
    // Load older preferences without rewriting them or silently assigning a different close key.
    pin: { toolbar, alwaysOnTop: flag(pin.alwaysOnTop), closeKey: !current && closeKey === 'F2' ? null : closeKey, ...presentation },
    density,
    autoOpenCapturedPin: hasAutoOpen ? flag(input.autoOpenCapturedPin) : defaults.autoOpenCapturedPin,
  }, absent);
}

export function displayAccelerator(value: string | null, platform: NodeJS.Platform): string {
  return value?.replace('CommandOrControl', platform === 'darwin' ? 'Cmd' : 'Ctrl').replaceAll('+', ' + ') ?? '未绑定';
}

type SettingsLoad = { settings: DesktopSettings; warning: SettingsState['configWarning'] };
type SettingsDisk = { load(): SettingsLoad; save(settings: DesktopSettings): void };

function readConfig(path: string, platform: NodeJS.Platform): DesktopSettings {
  const fd = openSync(path, 'r');
  try {
    if (!fstatSync(fd).isFile()) throw new Error('Settings file is not a regular file');
    const buffer = Buffer.alloc(4097);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length === buffer.length) throw new Error('Settings file exceeds size limit');
    const decoded = object(JSON.parse(buffer.subarray(0, length).toString('utf8')));
    fields(decoded, ['version', 'settings']);
    if (decoded.version !== 1 && decoded.version !== 2 && decoded.version !== 3 && decoded.version !== currentVersion) {
      throw new Error('Unsupported settings format');
    }
    return parseSettings(decoded.settings, platform, decoded.version);
  } finally { closeSync(fd); }
}

function writeConfig(path: string, { autoOpenCapturedPin, ...settings }: DesktopSettings): void {
  const shortcuts: Partial<DesktopSettings['shortcuts']> = { ...settings.shortcuts };
  // Omit defaults only if a reload will infer them; null is an explicit unbind.
  for (const action of pinShortcutOverrides) {
    if (shortcuts[action] === pinShortcutDefaults[action] && defaultPinShortcutIsFree(settings, action)) {
      delete shortcuts[action];
    }
  }
  const { titleMaxLength, ...pin } = settings.pin;
  const document = { version: currentVersion,
    settings: { ...settings, shortcuts, ...(autoOpenCapturedPin ? {} : { autoOpenCapturedPin }),
      pin: { ...pin, ...(titleMaxLength === pinTitleLength.default || titleMaxLength === undefined ? {} : { titleMaxLength }) } } };
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  let published = false;
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, path);
    published = true;
  } finally {
    if (!published) rmSync(temporary, { force: true });
  }
}

export function settingsDisk(path: string, platform: NodeJS.Platform): SettingsDisk {
  const previous = `${path}.previous`;
  let lastSaved: DesktopSettings | undefined;
  return {
    load() {
      let missing: boolean;
      try {
        lastSaved = readConfig(path, platform);
        return { settings: lastSaved, warning: null };
      } catch (error) {
        missing = typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
      }
      try {
        lastSaved = readConfig(previous, platform);
        return { settings: lastSaved, warning: 'recovered-previous' };
      } catch (error) {
        const noPrevious = typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
        return { settings: platformDefaults(platform), warning: missing && noPrevious ? null : 'using-defaults' };
      }
    },
    save(settings) {
      if (lastSaved) writeConfig(previous, lastSaved);
      writeConfig(path, settings);
      lastSaved = settings;
    },
  };
}

export type ShortcutRegistrar = {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void | boolean;
};

type ShortcutHandlers = Record<Exclude<GlobalShortcutAction, 'switchPinScope'>, () => void> & {
  switchPinScope?(accelerator: string): void;
  cancelPinScope?(): void;
};

export class SettingsService {
  private readonly registered = new Map<string, { action: GlobalShortcutAction; backend: ShortcutRegistrar; dispatch: () => void }>();
  private routes = new Map<string, GlobalShortcutAction>();
  private recording = false;
  private requested: DesktopSettings = defaults;
  private configWarning: SettingsState['configWarning'] = null;

  constructor(
    private readonly disk: SettingsDisk,
    private readonly registrar: ShortcutRegistrar,
    private readonly handlers: ShortcutHandlers,
    private readonly platform: NodeJS.Platform,
    private readonly nonRepeating?: ShortcutRegistrar,
    private readonly suppressDispatch: () => boolean = () => false,
  ) {}

  get pinPreferences(): PinPreferences {
    return { mouse: { ...this.requested.mouse }, pin: { ...this.requested.pin } };
  }

  get autoOpenCapturedPin(): boolean { return this.requested.autoOpenCapturedPin; }

  get isShortcutRecording(): boolean { return this.recording; }

  get focusedShortcuts(): FocusedPinShortcuts | null {
    return this.recording ? null : this.effectiveFocusedBindings().focusedShortcuts;
  }

  private effectiveFocusedBindings() {
    const occupied = new Map(this.routes);
    // A failed unregister can still consume local input even though callbacks no longer dispatch.
    for (const [key, { action }] of this.registered) if (!occupied.has(key)) occupied.set(key, action);
    return focusedBindings(this.requested, occupied, this.platform);
  }

  setShortcutRecording(active: boolean): boolean {
    if (active === this.recording) return true;
    if (active) {
      this.recording = true;
      this.handlers.cancelPinScope?.();
      // Keep the committed routes for display while releasing their physical keys.
      if (this.release([...this.registered.keys()])) return true;
    }
    // Restore only the routes that were effective before recording. An external
    // app might have taken a released key; report that route as unavailable.
    for (const [accelerator, action] of this.routes) {
      if (!this.registered.has(accelerator) && !this.register(accelerator, action)) {
        this.routes.delete(accelerator);
      }
    }
    this.recording = false;
    return !active;
  }

  get state(): SettingsState {
    const active = { ...this.requested.shortcuts };
    for (const action of globalShortcutActions) active[action] = null;
    for (const [accelerator, action] of this.routes) active[action] = accelerator;
    const { focusedShortcuts, shadowed } = this.effectiveFocusedBindings();
    active.closePin = focusedShortcuts.closeKeys[0] ?? null;
    active.togglePinMode = focusedShortcuts.modeKey;
    active.previousPinImage = focusedShortcuts.previousImageKey;
    active.nextPinImage = focusedShortcuts.nextImageKey;
    const unavailable = actions.filter(action => active[action] === null &&
      (action === 'closePin' ? closeKeys(this.requested).length > 0 : this.requested.shortcuts[action] !== null));
    return { requested: { ...this.requested, shortcuts: { ...this.requested.shortcuts }, ...this.pinPreferences },
      active, focusedShortcuts, shadowed, unavailable, configWarning: this.configWarning };
  }

  start(): void {
    const loaded = this.disk.load();
    this.requested = loaded.settings;
    this.configWarning = loaded.warning;
    for (const [accelerator, action] of requestedGlobalRoutes(this.requested)) {
      if (!reserved(accelerator, this.platform) && this.register(accelerator, action)) this.routes.set(accelerator, action);
    }
  }

  apply(input: unknown, resetting = false): SettingsApplyResult {
    if (this.recording) return { kind: 'invalid-settings', state: this.state };
    let next: DesktopSettings;
    try { next = parseSettings(input, this.platform); }
    catch { return { kind: 'invalid-settings', state: this.state }; }
    // Keep formerly valid stored assignments editable without activating reserved keys
    // or making a legacy collision block unrelated writes.
    if (actions.some(action => next.shortcuts[action] !== this.requested.shortcuts[action] &&
        (reserved(next.shortcuts[action], this.platform, focusedShortcutActions.some(focused => focused === action)) ||
         pinImageShortcutReserved(action, next.shortcuts[action]))) ||
        (next.pin.closeKey !== this.requested.pin.closeKey && reserved(next.pin.closeKey, this.platform, true))) {
      return { kind: 'invalid-settings', state: this.state };
    }
    const globalRoutes = requestedGlobalRoutes(next);
    const previousConflicts = focusedBindings(this.requested, requestedGlobalRoutes(this.requested), this.platform).shadowed;
    const conflict = focusedBindings(next, globalRoutes, this.platform).shadowed.find(nextConflict =>
      !previousConflicts.some(old => old.accelerator === nextConflict.accelerator &&
        old.action === nextConflict.action && old.winner === nextConflict.winner));
    if (conflict) return { kind: 'shortcut-conflict', conflict, state: this.state };
    const changed = JSON.stringify(next) !== JSON.stringify(this.requested);
    const added: string[] = [];
    const routes = new Map<string, GlobalShortcutAction>();
    for (const [accelerator, action] of globalRoutes) {
      if (!this.handlers[action] || reserved(accelerator, this.platform)) continue;
      const backend = this.backend(action);
      const existing = this.registered.get(accelerator)?.backend;
      // Do not release a live binding just to attempt a different registration mode.
      if (existing ? existing !== backend : !this.register(accelerator, action)) {
        // A startup conflict may remain unresolved without blocking changes to other preferences.
        if (changed && !resetting && !existing && this.requested.shortcuts[action] === accelerator) continue;
        this.release(added);
        return { kind: 'shortcut-unavailable', action, state: this.state };
      }
      if (!existing) added.push(accelerator);
      routes.set(accelerator, action);
    }
    try { this.disk.save(next); }
    catch {
      this.release(added);
      return { kind: 'write-failed', state: this.state };
    }
    if (this.activePinScopeKey(routes) !== this.activePinScopeKey(this.routes)) this.handlers.cancelPinScope?.();
    this.requested = next;
    this.configWarning = null;
    this.routes = routes;
    for (const [accelerator, action] of routes) this.registered.get(accelerator)!.action = action;
    this.release([...this.registered.keys()].filter(accelerator => !routes.has(accelerator)));
    return { kind: 'applied', state: this.state };
  }

  reset(): SettingsApplyResult { return this.apply(platformDefaults(this.platform), true); }

  stop(): void {
    this.handlers.cancelPinScope?.();
    this.routes.clear();
    this.release([...this.registered.keys()]);
    this.recording = false;
  }

  private backend(action: GlobalShortcutAction): ShortcutRegistrar | undefined {
    if (this.platform === 'win32' && (action === 'reopenPin' || action === 'switchPinScope')) return this.nonRepeating;
    return action === 'reopenPin' ? undefined : this.registrar;
  }

  private activePinScopeKey(routes: ReadonlyMap<string, GlobalShortcutAction>): string | undefined {
    for (const [key, action] of routes) if (action === 'switchPinScope') return key;
    return undefined;
  }

  private register(accelerator: string, action: GlobalShortcutAction): boolean {
    const backend = this.backend(action);
    if (!backend || !this.handlers[action]) return false;
    const dispatch = () => {
      // Ignore callbacks queued by a registration that was already released.
      if (this.recording || this.registered.get(accelerator)?.dispatch !== dispatch) return;
      const action = this.routes.get(accelerator);
      if (!action) return;
      // The Windows scope preview is non-activating; only active shortcut recording should block it in Settings.
      if (!(action === 'switchPinScope' && this.platform === 'win32') && this.suppressDispatch()) return;
      if (action === 'switchPinScope') this.handlers.switchPinScope?.(accelerator);
      else this.handlers[action]();
    };
    try {
      if (!backend.register(accelerator, dispatch)) return false;
    } catch { return false; }
    this.registered.set(accelerator, { action, backend, dispatch });
    return true;
  }

  private release(accelerators: string[]): boolean {
    let released = true;
    for (const accelerator of accelerators) {
      try {
        if (this.registered.get(accelerator)?.backend.unregister(accelerator) === false) {
          released = false;
          continue;
        }
      } catch {
        released = false;
        continue;
      }
      this.registered.delete(accelerator);
    }
    return released;
  }
}
