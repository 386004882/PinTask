import { Menu, nativeImage, Notification, powerMonitor, Tray, type BrowserWindow } from 'electron';
import type { DesktopState } from './protocol';
import type { SqliteCaptureStore } from './storage';

export class ResidentDesktop {
  private tray: Tray | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private paused = false;
  private readonly notifications = new Map<string, { taskId: string; notification: Notification }>();
  private readonly timeouts = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly deliveryWaiters = new Set<() => void>();
  private epoch = 0;
  private stateValue: DesktopState = { trayAvailable: false, notificationAvailable: false, warning: '' };
  private readonly resume = () => this.check();

  constructor(
    private readonly store: () => SqliteCaptureStore | null,
    private readonly window: () => BrowserWindow | null,
    private readonly quit: () => void,
    private readonly selectTask: (id: string) => void,
    private readonly changed: () => void,
    private readonly openSettings: () => void,
  ) {}

  get state(): DesktopState { return { ...this.stateValue }; }

  start(): void {
    try {
      const bitmap = Buffer.alloc(32 * 32 * 4);
      const letter = ['11110', '10001', '10001', '11110', '10000', '10000', '10000'];
      for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
        const row = Math.floor((y - 6) / 3);
        const col = Math.floor((x - 9) / 3);
        const value = letter[row]?.[col] === '1' ? 255 : 34;
        const offset = (y * 32 + x) * 4;
        bitmap.fill(value, offset, offset + 3);
        bitmap[offset + 3] = 255;
      }
      const icon = nativeImage.createFromBitmap(bitmap, { width: 32, height: 32 });
      if (icon.isEmpty()) throw new Error('Tray icon could not be decoded');
      this.tray = new Tray(icon);
      this.tray.setToolTip('PinTask · 本地任务与提醒');
      this.tray.setContextMenu(Menu.buildFromTemplate([
        { label: '打开 PinTask', click: () => this.show() },
        { label: '设置…', click: this.openSettings },
        { type: 'separator' },
        { label: '退出（停止提醒）', click: this.quit },
      ]));
      this.tray.on('double-click', () => this.show());
      this.stateValue.trayAvailable = true;
    } catch (error) {
      console.error('PinTask tray unavailable', error);
      this.tray?.destroy();
      this.tray = null;
      this.warn('托盘不可用，关闭窗口将退出；请保持主窗口打开以运行提醒。');
    }
    this.stateValue.notificationAvailable = Notification.isSupported();
    if (!this.stateValue.notificationAvailable) this.warn('系统通知不可用；到期与跟进仍显示在今日关注。');
    powerMonitor.on('resume', this.resume);
    this.timer = setInterval(() => this.check(), 30000);
    this.timer.unref();
    this.check();
    this.changed();
  }

  show(): void {
    const window = this.window();
    if (!window || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }

  hint(content: string): void {
    if (process.platform !== 'win32' || !this.tray) return;
    try { this.tray.displayBalloon({ title: 'PinTask', content, iconType: 'info' }); }
    catch (error) { console.error('PinTask tray hint unavailable', error); }
  }

  setPaused(value: boolean): void {
    this.paused = value;
    if (!value) this.check();
  }

  settleDeliveries(): Promise<void> {
    if (!this.paused) throw new Error('Pause reminder dispatch before draining deliveries');
    return this.timeouts.size ? new Promise(resolve => this.deliveryWaiters.add(resolve)) : Promise.resolve();
  }

  private deliverySettled(): void {
    if (this.timeouts.size) return;
    for (const resolve of this.deliveryWaiters) resolve();
    this.deliveryWaiters.clear();
  }

  check(): void {
    const store = this.store();
    if (!store || this.paused || this.busy) return;
    this.busy = true;
    try {
      const due = store.dueReminders();
      if (due.length && !this.stateValue.notificationAvailable) {
        this.warn('系统通知不可用，请查看今日关注；不会把提醒记为已发送。');
        return;
      }
      for (const item of due) {
        const epoch = this.epoch;
        let settled = false;
        const notification = new Notification({
          title: item.kind === 'due' ? 'PinTask · 截止提醒' : 'PinTask · 跟进提醒',
          body: `${item.title || '未命名任务'}\n${new Date(item.at).toLocaleString()}`,
          silent: false,
        });
        if (!store.claimReminder(item.id)) continue;
        const live = () => epoch === this.epoch && this.notifications.get(item.id)?.notification === notification;
        const finish = (delivered: boolean, message?: string) => {
          if (settled || !live()) return;
          settled = true;
          clearTimeout(timeout);
          this.timeouts.delete(item.id);
          try { store.finishReminder(item.id, delivered); }
          catch (error) {
            console.error('PinTask reminder delivery state failed', error);
            this.warn('提醒记录写入失败，恢复或重启时可能再次提示；请检查本地存储。');
          }
          this.deliverySettled();
          if (message) this.warn(message);
        };
        const timeout = setTimeout(() => {
          finish(false, '未确认系统通知显示，未记为发送成功。请检查 Windows 通知设置并查看今日关注。');
          if (live()) this.retire(item.id);
        }, 10000);
        timeout.unref();
        this.timeouts.set(item.id, timeout);
        notification.on('show', () => finish(true));
        notification.on('failed', (_event, error) => {
          if (!live()) return;
          console.error('PinTask notification failed', error);
          finish(false, '系统提醒发送失败；请查看今日关注，修改时间或重新启用提醒后可重试。');
          this.notifications.delete(item.id);
        });
        notification.on('click', () => {
          if (!live() || this.paused) return;
          try {
            if (!store.canOpenReminder(item.id, item.taskId)) return;
            this.show(); this.selectTask(item.taskId);
          } catch (error) { console.error('PinTask reminder no longer available', error); }
        });
        notification.on('close', () => {
          if (!live()) return;
          finish(false, '未确认提醒显示；请查看今日关注。');
          this.notifications.delete(item.id);
        });
        this.notifications.set(item.id, { taskId: item.taskId, notification });
        try { notification.show(); }
        catch (error) {
          console.error('PinTask notification could not open', error);
          finish(false, '系统提醒无法显示；请检查通知设置并查看今日关注。');
          this.notifications.delete(item.id);
        }
      }
    } catch (error) {
      console.error('PinTask reminder scheduling failed', error);
      this.warn('无法读取或调度本地提醒；任务仍保留，请检查存储后重启。');
    } finally { this.busy = false; }
  }

  private warn(message: string): void {
    this.stateValue.warning = message;
    this.changed();
  }

  private retire(id: string): void {
    const entry = this.notifications.get(id);
    this.notifications.delete(id);
    clearTimeout(this.timeouts.get(id));
    this.timeouts.delete(id);
    this.deliverySettled();
    try { entry?.notification.close(); }
    catch (error) { console.error('PinTask notification could not be closed', error); }
  }

  closeTask(taskId: string): void {
    for (const [id, entry] of this.notifications) if (entry.taskId === taskId) this.retire(id);
  }

  reset(): void {
    this.epoch++;
    for (const id of this.notifications.keys()) this.retire(id);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    powerMonitor.removeListener('resume', this.resume);
    this.reset();
    this.tray?.destroy();
    this.tray = null;
  }
}
