import { isAbsolute, join } from 'node:path';
import type { BrowserWindow } from 'electron';
import type { ShortcutRegistrar } from './settings';

const WM_HOTKEY = 0x0312;
const MOD_NOREPEAT = 0x4000;
// Generic virtual keys cover both left and right physical modifier keys.
const modifiers = new Map([['CommandOrControl', { flag: 2, vk: 0x11 }],
  ['Alt', { flag: 1, vk: 0x12 }], ['Shift', { flag: 4, vk: 0x10 }]]);
type HotkeyApi = {
  register(handle: bigint, id: number, modifiers: number, key: number): number;
  unregister(handle: bigint, id: number): number;
  getAsyncKeyState(key: number): number;
  isInputDesktop(): boolean;
};

function nativeWord(buffer: Buffer): bigint {
  return buffer.length === 8 ? buffer.readBigUInt64LE() : BigInt(buffer.readUInt32LE());
}

export class WindowsPinShortcut implements ShortcutRegistrar {
  private readonly bindings = new Map<string, { id: number; dispatch: () => void; keys: readonly number[] }>();
  private readonly handle: bigint;
  private nextId = 0x5000;

  constructor(private readonly window: BrowserWindow, private readonly api: HotkeyApi) {
    this.handle = nativeWord(window.getNativeWindowHandle());
    window.hookWindowMessage(WM_HOTKEY, wParam => {
      const id = Number(nativeWord(wParam));
      for (const binding of this.bindings.values()) {
        if (binding.id === id) { binding.dispatch(); break; }
      }
    });
  }

  static async create(window: BrowserWindow): Promise<WindowsPinShortcut> {
    const root = process.env.SystemRoot;
    if (process.platform !== 'win32' || !root || !isAbsolute(root)) throw new Error('Windows hotkey unavailable');
    const { load } = await import('koffi');
    const user32 = load(join(root, 'System32', 'user32.dll'));
    const kernel32 = load(join(root, 'System32', 'kernel32.dll'));
    const currentThreadId = kernel32.func('uint32_t __stdcall GetCurrentThreadId()');
    const threadDesktop = user32.func('uintptr_t __stdcall GetThreadDesktop(uint32_t threadId)');
    const openInputDesktop = user32.func('uintptr_t __stdcall OpenInputDesktop(uint32_t flags, int32_t inherit, uint32_t access)');
    const closeDesktop = user32.func('int32_t __stdcall CloseDesktop(uintptr_t desktop)');
    const desktopInfo = user32.func('int32_t __stdcall GetUserObjectInformationW(uintptr_t object, int index, _Out_ void *info, uint32_t length, _Out_ uint32_t *needed)');
    const desktopName = (handle: bigint | number): string | null => {
      const buffer = Buffer.alloc(512);
      const needed = [0];
      // UOI_NAME; compare the input desktop to the hotkey window's own desktop.
      if (!handle || !desktopInfo(handle, 2, buffer, buffer.length, needed) || needed[0] < 2) return null;
      return buffer.toString('utf16le', 0, needed[0] - 2);
    };
    const ownDesktop = desktopName(threadDesktop(currentThreadId()));
    return new WindowsPinShortcut(window, {
      register: user32.func('int32_t __stdcall RegisterHotKey(uintptr_t hwnd, int id, uint32_t modifiers, uint32_t key)'),
      unregister: user32.func('int32_t __stdcall UnregisterHotKey(uintptr_t hwnd, int id)'),
      getAsyncKeyState: user32.func('int16_t __stdcall GetAsyncKeyState(int key)'),
      isInputDesktop() {
        // GetAsyncKeyState can report zero on the secure/non-input desktop;
        // treat an inaccessible or different desktop as cancellation, not release.
        const input = openInputDesktop(0, 0, 1); // DESKTOP_READOBJECTS
        if (!input) return false;
        try { return ownDesktop !== null && desktopName(input) === ownDesktop; }
        finally { closeDesktop(input); }
      },
    });
  }

  register(accelerator: string, dispatch: () => void): boolean {
    const parts = accelerator.split('+');
    const key = parts.pop() ?? '';
    const vk = /^[A-Z0-9]$/.test(key) ? key.charCodeAt(0) :
      /^F(?:[1-9]|1[0-9]|2[0-4])$/.test(key) ? 0x6f + Number(key.slice(1)) : 0;
    const supported = parts.length === 0 || (parts.length >= 2 && parts.includes('CommandOrControl'));
    if (!vk || !supported || key === 'F12' || (key === 'F2' && !parts.length) ||
        new Set(parts).size !== parts.length || parts.some(part => !modifiers.has(part)) ||
        this.bindings.has(accelerator) || this.window.isDestroyed()) return false;
    let id: number;
    do {
      id = this.nextId++;
      if (this.nextId > 0xbfff) this.nextId = 0x5000;
    } while ([...this.bindings.values()].some(binding => binding.id === id));
    const flags = parts.reduce((value, part) => value | modifiers.get(part)!.flag, MOD_NOREPEAT);
    if (!this.api.register(this.handle, id, flags, vk)) return false;
    this.bindings.set(accelerator, { id, dispatch, keys: [vk, ...parts.map(part => modifiers.get(part)!.vk)] });
    return true;
  }

  scopeKeysDown(accelerator: string): boolean | null {
    const binding = this.bindings.get(accelerator);
    if (!binding || this.window.isDestroyed() || !this.api.isInputDesktop()) return null;
    return binding.keys.some(key => (this.api.getAsyncKeyState(key) & 0x8000) !== 0);
  }

  unregister(accelerator: string): boolean {
    const binding = this.bindings.get(accelerator);
    if (!binding) return true;
    if (!this.window.isDestroyed() && !this.api.unregister(this.handle, binding.id)) return false;
    this.bindings.delete(accelerator);
    return true;
  }
}
