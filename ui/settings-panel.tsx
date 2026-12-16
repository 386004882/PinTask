import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { pinBorderDip, pinTitleLength, thumbnailViewportDip } from '../src/pin-preferences';
import { focusedShortcutActions, globalShortcutActions, pinImageShortcutReserved, type DesktopSettings, type SettingsApplyResult, type SettingsState,
  type ShortcutAction, type ShortcutConflict } from '../src/protocol';
import { BackButton } from './back-button';

const shortcutLabels: Record<ShortcutAction, string> = {
  capture: '收录图片', toggleMain: '显示／隐藏主窗口', togglePins: '显示／隐藏已打开的贴图',
  closePin: '关闭活动贴图',
  togglePinMode: '切换活动贴图的全图／缩略视口',
  reopenPin: '重新打开最后关闭的贴图',
  switchPinScope: '切换项目贴图',
  previousPinImage: '活动贴图的上一张图片',
  nextPinImage: '活动贴图的下一张图片',
};
const globalShortcuts = ['capture', 'toggleMain', 'togglePins', 'reopenPin', 'switchPinScope'] as const;
const tabs = [['global', '全局'], ['pin', '贴图'], ['data', '数据与回收']] as const;
type Tab = typeof tabs[number][0];
type Binding = ShortcutAction;
type PreferenceDraft = Omit<DesktopSettings, 'shortcuts' | 'pin'> & { pin: Omit<DesktopSettings['pin'], 'closeKey'> };
type Editor = { binding: Binding; candidate: string | null; phase: 'starting' | 'recording' | 'paused' };
type RecordingSession = { binding: Binding; lease?: { ready: boolean }; stopped?: Promise<boolean> };

const viewportRange = `${thumbnailViewportDip.min}–${thumbnailViewportDip.max} DIP（整数）`;
const borderRange = `${pinBorderDip.min}–${pinBorderDip.max} DIP（整数）`;
const activePinHelp = '仅作用于当前有焦点的贴图；可先点击贴图使其获得焦点。';
const platform = () => navigator.platform;
const primaryLabel = () => /^Mac/.test(platform()) ? 'Cmd' : 'Ctrl';
const shown = (binding: string | null) => binding?.replace('CommandOrControl', primaryLabel()) ?? '';
const isFocusedShortcut = (action: ShortcutAction) => focusedShortcutActions.some(focused => action === focused);
const windows = () => /^Win/.test(platform());
const reservedReason = (key: string | null, local: boolean) => key === 'F2' ? '单独的 F2 保留给贴图改名'
  : !local && windows() && key?.split('+').at(-1) === 'F12' ? 'Windows 全局快捷键不能使用 F12' : null;
const bindingReservedReason = (binding: Binding, key: string | null) => reservedReason(key, isFocusedShortcut(binding))
  ?? (pinImageShortcutReserved(binding, key) ? '切图不能占用 Esc 或 Shift+F10' : null);
const unavailableReason = (action: ShortcutAction, key: string | null) => reservedReason(key, isFocusedShortcut(action))
  ?? (action === 'reopenPin' || (action === 'switchPinScope' && windows())
    ? '按键可能已被占用，或 Windows 全局快捷键不可用' : '按键可能已被系统或其他应用占用');
const bindingId = (binding: Binding) => binding === 'closePin' ? 'pin-close-key' : `assigned-${binding}`;
const conflictText = ({ accelerator, winner }: ShortcutConflict) => `${shown(accelerator)} 已用于「${shortcutLabels[winner]}」`;
const functionKey = /^F(?:[1-9]|1[0-9]|2[0-4])$/;
const localKey = /^(?:Escape|Delete|Backspace|Arrow(?:Left|Right|Up|Down))$/;

function preferences({ density, mouse, autoOpenCapturedPin, pin: { closeKey: _closeKey, ...pin } }: DesktopSettings): PreferenceDraft {
  return { density, mouse, pin, autoOpenCapturedPin };
}

function recordedKey(event: KeyboardEvent<HTMLInputElement>, binding: Binding): { chord: string } | { error: string } | null {
  if (event.repeat || event.nativeEvent.isComposing || event.keyCode === 229 ||
      /^(?:Alt|AltGraph|Control|Meta|Shift|Dead|Process|Unidentified)$/.test(event.key) ||
      event.getModifierState('AltGraph')) return null;
  const mac = /^Mac/.test(platform());
  const primary = mac ? event.metaKey : event.ctrlKey;
  if (mac ? event.ctrlKey : event.metaKey) return { error: '不支持此修饰键。' };
  const digit = event.shiftKey && !/^[0-9]$/.test(event.key) ? /^Digit([0-9])$/.exec(event.code)?.[1] : undefined;
  const key = digit ?? (localKey.test(event.key) ? event.key : event.key.toUpperCase());
  const fn = functionKey.test(key);
  const modifiers = [primary && 'CommandOrControl', event.altKey && 'Alt', event.shiftKey && 'Shift'].filter(Boolean);
  const chord = [...modifiers, key].join('+');
  const local = isFocusedShortcut(binding);
  const reserved = bindingReservedReason(binding, chord);
  if (reserved) return { error: `${reserved}。` };
  if (local) {
    if (!fn && !/^[A-Z0-9]$/.test(key) && !localKey.test(key)) return { error: '此键不能用作贴图内快捷键。' };
  } else {
    if ((!fn && !/^[A-Z0-9]$/.test(key)) || (modifiers.length && (!primary || modifiers.length < 2))) {
      return { error: `全局快捷键可使用单个字母、数字或功能键；组合键需 ${primaryLabel()} 加 Alt／Shift。` };
    }
  }
  return { chord };
}

function shortcutError(result: SettingsApplyResult): string | undefined {
  if (result.kind === 'shortcut-unavailable') {
    return `无法注册「${shortcutLabels[result.action]}」：${unavailableReason(result.action, null)}。原绑定未更改。`;
  }
  if (result.kind === 'shortcut-conflict') {
    return `${conflictText(result.conflict)}，与「${shortcutLabels[result.conflict.action]}」冲突。原绑定未更改。`;
  }
}

// A late start must never overtake a stop, including when the panel is remounted.
let recordingQueue = Promise.resolve();
function queueRecording(active: boolean, stillCurrent = () => true): Promise<boolean> {
  const operation = recordingQueue.then(() => stillCurrent() && window.pinTask.setShortcutRecording(active));
  recordingQueue = operation.then(() => {}, () => {});
  return operation;
}

function Row({ id, label, help, children }: { id: string; label: string; help?: string; children: ReactNode }) {
  return <div className="setting-row">
    <div><label htmlFor={id}>{label}</label>{help && <small id={`${id}-help`}>{help}</small>}</div>
    <div>{children}</div>
  </div>;
}

interface Props {
  locked: boolean;
  backSlot?: HTMLElement | null;
  onClose(): void;
  onDensity(density: DesktopSettings['density']): void;
  onNotice(message: string): void;
  globalTools: ReactNode;
  pinTools: ReactNode;
  dataTools: ReactNode;
  /** Change the request key to reveal a task located in the recycle bin. */
  dataRequest?: number | null;
}

export function SettingsPanel({ locked, backSlot, onClose, onDensity, onNotice, globalTools, pinTools, dataTools, dataRequest }: Props) {
  const [state, setState] = useState<SettingsState | null>(null);
  const [draft, setDraft] = useState<PreferenceDraft | null>(null);
  const [tab, setTab] = useState<Tab>(dataRequest != null ? 'data' : 'global');
  const [editor, setEditor] = useState<Editor | null>(null);
  const [rowErrors, setRowErrors] = useState<Partial<Record<Binding, string>>>({});
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<'leave' | 'reset' | null>(null);
  const back = useRef<HTMLButtonElement>(null);
  const recorder = useRef<HTMLInputElement>(null);
  const mounted = useRef(false);
  const lockedRef = useRef(locked);
  const session = useRef<RecordingSession | null>(null);
  const version = useRef(0);
  const focusRow = useRef<Binding | null>(null);
  const busyRef = useRef(false);
  const focusConfirm = useRef<HTMLButtonElement>(null);
  const densityCallback = useRef(onDensity);
  densityCallback.current = onDensity;
  const dirty = !!state && !!draft && JSON.stringify(draft) !== JSON.stringify(preferences(state.requested));

  useLayoutEffect(() => { back.current?.focus(); }, [backSlot]);
  useEffect(() => { if (confirm) focusConfirm.current?.focus(); }, [confirm]);
  useLayoutEffect(() => {
    mounted.current = true;
    const blur = () => cancelRecorder();
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('blur', blur);
      mounted.current = false;
      const current = session.current;
      session.current = null;
      if (current) void stopCapture(current).catch(() => {});
    };
  }, []);
  useLayoutEffect(() => {
    lockedRef.current = locked;
    if (locked) cancelRecorder();
  }, [locked]);
  useLayoutEffect(() => { if (dataRequest != null) selectTab('data'); }, [dataRequest]);
  useLayoutEffect(() => { if (editor) recorder.current?.focus(); }, [editor?.binding]);
  useLayoutEffect(() => {
    if (focusRow.current && !busy) {
      const binding = focusRow.current;
      focusRow.current = null;
      const button = document.getElementById(`${bindingId(binding)}-edit`);
      if (!editor && document.hasFocus() && (document.activeElement === document.body || document.activeElement === recorder.current)) {
        button?.focus();
      }
    }
  });
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    void window.pinTask.setSettingsEditing(true).then(() => active ? window.pinTask.readSettings() : null).then(result => {
      if (!active || !result) return;
      setState(result);
      setDraft(preferences(result.requested));
      densityCallback.current(result.requested.density);
    }).catch(() => {
      if (active) setError('无法安全读取设置，请重试。');
    }).finally(() => { if (active) setLoading(false); });
    return () => {
      active = false;
      void window.pinTask.setSettingsEditing(false).catch(reason => console.error('PinTask settings guard release failed', reason));
    };
  }, [retry]);

  function change(patch: Partial<PreferenceDraft>) {
    if (busyRef.current || locked) return;
    setDraft(current => current && { ...current, ...patch });
    setError('');
  }

  function rowError(binding: Binding, message: string) {
    setRowErrors(current => ({ ...current, [binding]: message }));
  }

  function startCapture() {
    const current = session.current;
    if (!current || current.lease || busyRef.current || locked) return;
    version.current++;
    const lease = { ready: false };
    current.lease = lease;
    const isCurrent = () => session.current === current && current.lease === lease;
    setEditor(value => value && { ...value, phase: 'starting' });
    void queueRecording(true, isCurrent).catch(() => false).then(started => {
      if (!isCurrent()) return;
      if (!started) {
        cancelRecorder(true);
        rowError(current.binding, '无法开始录制，请保持设置窗口在前台后重试。');
        return;
      }
      lease.ready = true;
      setEditor(value => value && { ...value, phase: 'recording' });
    });
  }

  function stopCapture(current: RecordingSession): Promise<boolean> {
    if (current.lease) {
      current.lease = undefined;
      current.stopped = queueRecording(false);
    }
    return current.stopped ?? Promise.resolve(true);
  }

  function releaseAndRefresh(current: RecordingSession) {
    const marker = ++version.current;
    const relevant = () => mounted.current && marker === version.current && !busyRef.current;
    void stopCapture(current).catch(() => false).then(async stopped => {
      if (!relevant()) return;
      if (!stopped) {
        rowError(current.binding, '无法确认快捷键已恢复；请返回工作台后重试。');
        return;
      }
      const result = await window.pinTask.readSettings().catch(() => null);
      if (relevant() && result) setState(result);
    });
  }

  function cancelRecorder(restoreFocus = false) {
    const current = session.current;
    if (!current) return;
    session.current = null;
    if (restoreFocus) focusRow.current = current.binding;
    setEditor(null);
    releaseAndRefresh(current);
  }

  function selectTab(next: Tab) {
    if (next !== tab) {
      cancelRecorder();
      setTab(next);
    }
  }

  function editBinding(binding: Binding) {
    if (busyRef.current || locked) return;
    cancelRecorder();
    session.current = { binding };
    focusRow.current = null;
    rowError(binding, '');
    setEditor({ binding, candidate: null, phase: 'starting' });
  }

  function capture(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Tab' || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    const current = session.current;
    if (!current?.lease?.ready || locked || busyRef.current) return;
    const result = recordedKey(event, current.binding);
    if (!result) return;
    setEditor(value => value && { ...value, candidate: 'chord' in result ? result.chord : null });
    rowError(current.binding, 'error' in result ? result.error : '');
  }

  async function saveBinding(binding: Binding, value: string | null) {
    const current = session.current;
    if (!state || current?.binding !== binding || busyRef.current || locked) return;
    const requested = state.requested;
    const duplicate = !isFocusedShortcut(binding) && value !== null &&
      globalShortcutActions.find(action => action !== binding && requested.shortcuts[action] === value);
    if (duplicate) {
      rowError(binding, `此快捷键已用于「${shortcutLabels[duplicate]}」。请先解绑或使用其他组合。`);
      return;
    }
    busyRef.current = true;
    version.current++;
    setBusy(true);
    session.current = null;
    setEditor(null);
    focusRow.current = binding;
    rowError(binding, '');
    try {
      const stopped = await stopCapture(current).catch(() => false);
      if (!mounted.current || lockedRef.current) return;
      if (!stopped) {
        rowError(binding, '无法确认录制已结束，未应用更改。');
        return;
      }
      const payload = binding === 'closePin'
        ? { ...requested, shortcuts: { ...requested.shortcuts, closePin: null }, pin: { ...requested.pin, closeKey: value } }
        : { ...requested, shortcuts: { ...requested.shortcuts, [binding]: value } };
      const result = await window.pinTask.applySettings(payload);
      if (!mounted.current) return;
      setState(result.state);
      if (result.kind === 'applied') {
        onNotice(`「${shortcutLabels[binding]}」${value ? '快捷键已保存。' : '已解绑。'}`);
      } else {
        rowError(binding, shortcutError(result) ?? (result.kind === 'write-failed' ? '无法写入设置；原绑定未更改。'
          : '快捷键无效或重复；原绑定未更改。'));
      }
    } catch {
      if (mounted.current) rowError(binding, '未能确认快捷键已应用；请重试并核对当前生效值。');
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  async function apply(reset = false) {
    if (busyRef.current || locked || !state || !draft) return;
    busyRef.current = true;
    version.current++;
    setBusy(true); setConfirm(null); setError('');
    try {
      const current = session.current;
      if (current) {
        session.current = null;
        setEditor(null);
      }
      if (!await (current ? stopCapture(current) : queueRecording(false))) throw new Error('Shortcut release not acknowledged');
      if (!mounted.current || lockedRef.current) return;
      const payload = { ...draft, shortcuts: state.requested.shortcuts, pin: { ...draft.pin, closeKey: state.requested.pin.closeKey } };
      const result: SettingsApplyResult = await (reset ? window.pinTask.resetSettings() : window.pinTask.applySettings(payload));
      if (!mounted.current) return;
      setState(result.state);
      if (result.kind === 'applied') {
        setDraft(preferences(result.state.requested));
        if (reset) setRowErrors({});
        onDensity(result.state.requested.density);
        onNotice(result.state.unavailable.length || result.state.shadowed.length
          ? '已保存；设置中标出的快捷键仍未生效。' : reset ? '已恢复默认设置。' : '设置已应用。');
      } else {
        setError(shortcutError(result) ?? (result.kind === 'write-failed' ? '无法写入设置；原设置仍有效。'
          : `设置无效。请检查快捷键、滚轮步长（1–50%）、描边粗细（${borderRange}）和缩略视口尺寸（${viewportRange}）；原设置仍有效。`));
      }
    } catch { if (mounted.current) setError('未能确认设置已应用；请重试并核对当前生效值。'); }
    finally { busyRef.current = false; if (mounted.current) setBusy(false); }
  }

  function shortcutRow(binding: Binding) {
    if (!state) return null;
    const id = bindingId(binding), label = shortcutLabels[binding];
    const local = isFocusedShortcut(binding);
    const legacy = binding === 'closePin' ? state.requested.shortcuts.closePin : null;
    const requested = binding === 'closePin' ? state.requested.pin.closeKey ?? legacy : state.requested.shortcuts[binding];
    const alias = legacy !== requested ? legacy : null;
    const active = binding === 'closePin' ? state.focusedShortcuts.closeKeys.map(shown).join('、') : shown(state.active[binding]);
    const failed = state.unavailable.includes(binding);
    const issues = state.shadowed.filter(conflict => conflict.action === binding).map(conflictText);
    const reserved = local && (bindingReservedReason(binding, requested) ?? bindingReservedReason(binding, alias));
    if (reserved) issues.push(reserved);
    const editing = editor?.binding === binding ? editor : null;
    const help = binding === 'reopenPin' ? 'Windows 全局快捷键。只重开本次运行中最后单独关闭的贴图，不显示隐藏的贴图。'
      : binding === 'togglePins' ? '批量显示或隐藏所有已打开的贴图。'
        : binding === 'switchPinScope' ? (windows()
          ? '首次按键预选下一范围，再按主键继续；松开全部按键后应用。仅影响已打开的贴图。'
          : '打开显示范围菜单，手动选择全部、今日关注、未归类或项目。')
          : binding === 'previousPinImage' || binding === 'nextPinImage' ? '仅在活动贴图的展开全图模式生效；编辑标题时不触发。'
            : undefined;
    const problem = rowErrors[binding];
    const status = local ? `${id}-status` : `registration-${binding}`;
    const description = `${id} ${status}${help ? ` ${id}-help` : ''}${problem ? ` ${id}-error` : ''}`;
    return <div key={binding} className="setting-row shortcut-row">
      <div>
        <span className="shortcut-label" id={`${id}-label`}>{label}</span>
        {help && <small id={`${id}-help`}>{help}</small>}
      </div>
      <div className="shortcut-control">
        <div className="shortcut-summary">
          <span id={id}>{requested ? <kbd>{shown(requested)}</kbd> : <span className="muted">未绑定</span>}
            {alias && <small>旧绑定：<kbd>{shown(alias)}</kbd></small>}</span>
          {!editing && <button type="button" id={`${id}-edit`} aria-label={`修改${label}`} aria-describedby={description}
            onClick={() => editBinding(binding)}>修改</button>}
        </div>
        <small id={status} className={failed || issues.length ? 'error' : ''}>
          生效：{active || (failed ? local ? '未生效' : `未注册（${unavailableReason(binding, requested)}）` : '未绑定')}
          {issues.length > 0 && `（${issues.join('；')}）`}
        </small>
        {editing && <div className="shortcut-recorder" role="group" aria-labelledby={`${id}-label`} onBlur={event => {
          const current = session.current;
          if (!current) return;
          if (!event.currentTarget.contains(event.relatedTarget)) {
            cancelRecorder();
          } else if (event.target === recorder.current) {
            setEditor(value => value && { ...value, phase: 'paused' });
            releaseAndRefresh(current);
          }
        }}>
          <input ref={recorder} id={`${id}-recording`} readOnly autoComplete="off" spellCheck={false}
             aria-label={`录制${label}`} aria-describedby={`${id}-prompt${local ? '' : ` ${id}-warning`}${problem ? ` ${id}-error` : ''}`}
            aria-invalid={!!problem} value={shown(editing.candidate)} placeholder="按下要绑定的按键"
            onFocus={startCapture} onKeyDown={capture} onPaste={event => event.preventDefault()} onDrop={event => event.preventDefault()} />
          <small id={`${id}-prompt`} role="status">{editing.phase === 'starting' ? '正在暂停全局快捷键…'
            : editing.candidate ? `待确认：${shown(editing.candidate)}`
              : editing.phase === 'paused' ? '聚焦录制框可继续。' : '请按单键或组合键。Tab 移到操作按钮。'}</small>
          {!local && <small id={`${id}-warning`}>全局单个字母或数字会拦截其他应用中的相同按键。</small>}
          {alias && <small>确认或解绑将同时移除旧绑定。</small>}
          <div className="actions">
            <button type="button" className="primary" disabled={!editing.candidate}
              onClick={() => editing.candidate && void saveBinding(binding, editing.candidate)}>确认</button>
            <button type="button" onClick={() => cancelRecorder(true)}>取消</button>
            <button type="button" disabled={!requested} onClick={() => void saveBinding(binding, null)}>解绑</button>
          </div>
        </div>}
        {problem && <small id={`${id}-error`} className="error" role="alert">{problem}</small>}
      </div>
    </div>;
  }

  const unavailable = !!state?.unavailable.some(action =>
    !isFocusedShortcut(action) && !reservedReason(state.requested.shortcuts[action], false));
  const disabled = busy || locked || loading || !!confirm;
  const showApply = dirty || (tab !== 'data' && (unavailable || !!state?.configWarning));
  const shortcutHelp = <>全局可用单个字母、数字或 F1–F24（单独 F2 保留给贴图改名{windows() ? '，Windows 不支持 F12' : ''}），
    或 {primaryLabel()} 加 Alt／Shift 再加字母、数字或功能键。录制时不会触发 PinTask 的快捷键。</>;
  return <main className="settings-scroll" aria-labelledby="settings-heading">
    <BackButton pane="settings" slot={backSlot} ref={back} disabled={busy || locked} onClick={() => {
      cancelRecorder();
      if (dirty) setConfirm('leave'); else onClose();
    }} />
    <div className="settings-panel settings-scroll-body" id="settings-scroll-body">
      <header className="settings-heading">
        <h1 id="settings-heading">设置</h1>
        <p className="muted">快捷键逐项确认；其他偏好使用「应用设置」保存。</p>
      </header>
      <div className="settings-tabs" role="tablist" aria-label="设置分类">
        {tabs.map(([id, label], index) => <button key={id} type="button" role="tab" id={`settings-tab-${id}`}
          aria-controls={`settings-pane-${id}`} aria-selected={tab === id} tabIndex={tab === id ? 0 : -1}
          onClick={() => selectTab(id)} onKeyDown={event => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
            const target = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
              : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
                : event.key === 'ArrowRight' ? (index + 1) % tabs.length : null;
            if (target === null) return;
            event.preventDefault();
            const next = tabs[target][0];
            selectTab(next);
            document.getElementById(`settings-tab-${next}`)?.focus();
          }}>{label}</button>)}
      </div>
      {confirm && <div className="draft-notice" role="group" aria-label="确认设置操作">
        <p>{confirm === 'reset' ? '将重置快捷键、快捷键收录后的行为、贴图和显示密度。不会修改任务或备份。' : '有尚未应用的设置。'}</p>
        <div className="actions">
          <button ref={focusConfirm} disabled={busy || locked} onClick={() => { setConfirm(null); back.current?.focus(); }}>继续编辑</button>
          <button disabled={busy || locked} onClick={() => confirm === 'reset' ? void apply(true) : onClose()}>
            {confirm === 'reset' ? '确认恢复默认' : '放弃设置并返回'}
          </button>
        </div>
      </div>}
      {loading && <p role="status">正在读取设置…</p>}
      {!loading && !draft && <button disabled={locked} onClick={() => setRetry(value => value + 1)}>重试读取设置</button>}
      {state?.configWarning && <p role="status" className="error">{state.configWarning === 'recovered-previous'
        ? '当前配置无法读取，已使用上次有效配置。' : '配置无法读取，已使用默认设置。'}</p>}
      <div id="settings-pane-global" role="tabpanel" aria-labelledby="settings-tab-global" tabIndex={0} hidden={tab !== 'global'}>
        {state && draft && <fieldset disabled={disabled}>
          <section aria-labelledby="shortcuts-heading">
            <h2 id="shortcuts-heading">全局快捷键</h2>
            <p className="muted" id="shortcut-format">{shortcutHelp}</p>
            {globalShortcuts.map(shortcutRow)}
            <Row id="auto-open-captured-pin" label="快捷键收录新图片后自动打开贴图"
              help="关闭后只保存任务，不影响已打开的贴图。">
              <input type="checkbox" id="auto-open-captured-pin" aria-describedby="auto-open-captured-pin-help"
                checked={draft.autoOpenCapturedPin} onChange={event => change({ autoOpenCapturedPin: event.target.checked })} />
            </Row>
            <p className="muted"><kbd>Ctrl+N</kbd> 新建任务 · <kbd>Ctrl+S</kbd> 立即保存／重试（仅工作台）</p>
          </section>
          <section aria-labelledby="appearance-heading">
            <h2 id="appearance-heading">外观</h2>
            <Row id="density" label="任务列表密度" help="应用后生效，仅保存在这台设备的配置中。">
              <select id="density" aria-describedby="density-help" value={draft.density}
                onChange={event => change({ density: event.target.value as DesktopSettings['density'] })}>
                <option value="compact">紧凑</option><option value="balanced">平衡</option><option value="comfortable">舒适</option>
              </select>
            </Row>
          </section>
        </fieldset>}
        {globalTools}
      </div>
      <div id="settings-pane-pin" role="tabpanel" aria-labelledby="settings-tab-pin" tabIndex={0} hidden={tab !== 'pin'}>
        {state && draft && <fieldset disabled={disabled}>
          <section aria-labelledby="pin-shortcuts-heading">
            <h2 id="pin-shortcuts-heading">仅活动贴图</h2>
            <p className="muted">{activePinHelp} 支持方向键、Esc、Delete、Backspace、字母、数字、F1–F24 及 {primaryLabel()}／Alt／Shift 组合；单独的 F2 用于改名。</p>
            {focusedShortcutActions.map(shortcutRow)}
          </section>
          <section aria-labelledby="pin-settings-heading">
            <h2 id="pin-settings-heading">贴图与鼠标</h2>
            <Row id="pin-toolbar" label="贴图工具条" help="隐藏工具条后，仍可使用贴图右键菜单。">
              <select id="pin-toolbar" aria-describedby="pin-toolbar-help" value={draft.pin.toolbar}
                 onChange={event => change({ pin: { ...draft.pin, toolbar: event.target.value as PreferenceDraft['pin']['toolbar'] } })}>
                <option value="none">无工具条</option><option value="compact">紧凑</option>
              </select>
            </Row>
            <Row id="pin-top" label="贴图默认置顶">
              <input type="checkbox" id="pin-top" checked={draft.pin.alwaysOnTop}
                onChange={event => change({ pin: { ...draft.pin, alwaysOnTop: event.target.checked } })} />
            </Row>
            <Row id="pin-shadow" label="显示贴图阴影" help="仅用于展开的贴图；不影响活动绿光或缩略视口边框。">
              <input type="checkbox" id="pin-shadow" aria-describedby="pin-shadow-help" checked={draft.pin.shadow}
                onChange={event => change({ pin: { ...draft.pin, shadow: event.target.checked } })} />
            </Row>
            <Row id="pin-border-width" label="贴图描边粗细" help={`${borderRange}，默认 ${pinBorderDip.default} DIP。`}>
              <input id="pin-border-width" aria-describedby="pin-border-width-help" type="number"
                min={pinBorderDip.min} max={pinBorderDip.max} step={1}
                value={Number.isNaN(draft.pin.borderWidth) ? '' : draft.pin.borderWidth}
                onChange={event => change({ pin: { ...draft.pin, borderWidth: event.target.valueAsNumber } })} />
            </Row>
            <Row id="pin-title-max-length" label="贴图标题最多显示字符数"
              help={`全图、缩略和贴边共用：${pinTitleLength.min}–${pinTitleLength.max}（整数），默认 ${pinTitleLength.default}。不改变保存的标题。`}>
              <input id="pin-title-max-length" aria-describedby="pin-title-max-length-help" type="number"
                min={pinTitleLength.min} max={pinTitleLength.max} step={1}
                value={Number.isNaN(draft.pin.titleMaxLength) ? '' : draft.pin.titleMaxLength ?? pinTitleLength.default}
                onChange={event => change({ pin: { ...draft.pin, titleMaxLength: event.target.valueAsNumber } })} />
            </Row>
            <p className="muted" id="thumbnail-viewport-help">拖动边缘或四角可调整缩略视口的宽和高，只改变显示范围，不改变图片倍率。</p>
            {([['thumbnailWidth', '缩略视口宽度'], ['thumbnailHeight', '缩略视口高度']] as const).map(([field, label]) => {
              const id = `pin-${field}`;
              return <Row key={field} id={id} label={label} help={`${viewportRange}，默认 ${thumbnailViewportDip.default} DIP。`}>
                <input id={id} aria-describedby={`${id}-help thumbnail-viewport-help`} type="number"
                  min={thumbnailViewportDip.min} max={thumbnailViewportDip.max} step={1}
                  value={Number.isNaN(draft.pin[field]) ? '' : draft.pin[field]}
                  onChange={event => change({ pin: { ...draft.pin, [field]: event.target.valueAsNumber } })} />
              </Row>;
            })}
            {([['drag', '按住图片区拖动贴图'], ['doubleClickClose', '双击图片区关闭贴图'], ['wheelZoom', '启用全图滚轮缩放']] as const)
              .map(([field, label]) => <Row key={field} id={`pin-${field}`} label={label}>
                <input type="checkbox" id={`pin-${field}`} checked={draft.mouse[field]}
                  onChange={event => change({ mouse: { ...draft.mouse, [field]: event.target.checked } })} />
              </Row>)}
            <Row id="wheel-step" label="滚轮缩放步长" help="每一格滚轮的缩放比例：1–50%，默认 5%。">
              <input id="wheel-step" aria-describedby="wheel-step-help" type="number" min={1} max={50} step={1}
                value={Number.isNaN(draft.mouse.wheelStepPercent) ? '' : draft.mouse.wheelStepPercent}
                onChange={event => change({ mouse: { ...draft.mouse, wheelStepPercent: event.target.valueAsNumber } })} />
            </Row>
          </section>
        </fieldset>}
        {pinTools}
      </div>
      <div id="settings-pane-data" role="tabpanel" aria-labelledby="settings-tab-data" tabIndex={0} hidden={tab !== 'data'}>
        {dataTools}
      </div>
      {state && draft && (tab !== 'data' || dirty) && <div className="actions settings-actions">
        <button type="button" disabled={disabled} onClick={() => { cancelRecorder(); setConfirm('reset'); }}>恢复默认…</button>
      </div>}
      {!state && error && <p className="error" role="alert">{error}</p>}
    </div>
    {state && draft && (showApply || error) && <footer className="settings-apply-bar" id="settings-apply-bar" aria-label="应用设置">
      <div className="settings-apply-content">
        {error && <p className="error" role="alert">{error}</p>}
        {showApply && <div className="actions">
          <button type="button" className="primary" disabled={disabled}
            onClick={() => void apply()}>{busy ? '正在应用…' : !dirty && unavailable ? '重试注册' : '应用设置'}</button>
          {dirty && <button type="button" disabled={disabled} onClick={() => { setDraft(preferences(state.requested)); setError(''); }}>
            撤销未应用修改
          </button>}
        </div>}
      </div>
    </footer>}
  </main>;
}
