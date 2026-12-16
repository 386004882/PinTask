import { isAbsolute, join } from 'node:path';

type Handle = bigint;

export interface WindowsPinApi {
  isWindow(handle: Handle): number;
  getWindowThreadProcessId(handle: Handle, processId: Buffer): number;
  isIconic(handle: Handle): number;
  isWindowVisible(handle: Handle): number;
  showWindow(handle: Handle, command: number): number;
  setWindowPos(handle: Handle, after: Handle, x: number, y: number, width: number, height: number, flags: number): number;
  getLastError(): number;
}

async function loadWindowsApi(): Promise<WindowsPinApi> {
  if (process.platform !== 'win32') throw new Error('Windows pin display is only available on Windows');
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot)) throw new Error('Windows system directory is unavailable');
  const { load } = await import('koffi');
  const user32 = load(join(systemRoot, 'System32', 'user32.dll'));
  const kernel32 = load(join(systemRoot, 'System32', 'kernel32.dll'));
  return {
    isWindow: user32.func('int32_t __stdcall IsWindow(uintptr_t hwnd)'),
    getWindowThreadProcessId: user32.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hwnd, void *processId)'),
    isIconic: user32.func('int32_t __stdcall IsIconic(uintptr_t hwnd)'),
    isWindowVisible: user32.func('int32_t __stdcall IsWindowVisible(uintptr_t hwnd)'),
    showWindow: user32.func('int32_t __stdcall ShowWindow(uintptr_t hwnd, int command)'),
    setWindowPos: user32.func('int32_t __stdcall SetWindowPos(uintptr_t hwnd, intptr_t after, int x, int y, int width, int height, uint32_t flags)'),
    getLastError: kernel32.func('uint32_t __stdcall GetLastError(void)'),
  };
}

export class WindowsPinDisplay {
  constructor(private readonly api: WindowsPinApi) {}

  static async create(): Promise<WindowsPinDisplay> {
    return new WindowsPinDisplay(await loadWindowsApi());
  }

  show(nativeHandle: Buffer, alwaysOnTop: boolean): void {
    if (nativeHandle.length !== 4 && nativeHandle.length !== 8) throw new Error('Invalid pin window handle');
    const handle = nativeHandle.length === 8 ? nativeHandle.readBigUInt64LE() : BigInt(nativeHandle.readUInt32LE());
    if (handle === 0n || !this.api.isWindow(handle)) throw new Error('Pin window no longer exists');
    const owner = Buffer.alloc(4);
    if (!this.api.getWindowThreadProcessId(handle, owner)) {
      throw new Error(`Cannot identify pin window owner (Win32 ${this.api.getLastError()})`);
    }
    if (owner.readUInt32LE() !== process.pid) throw new Error('Refusing to show a window outside PinTask');

    if (this.api.isIconic(handle)) {
      // ShowWindow returns previous visibility, not success; zero is valid for a hidden window.
      this.api.showWindow(handle, 4); // SW_SHOWNOACTIVATE restores without activating.
    }
    const flags = 0x0001 | 0x0002 | 0x0010 | 0x0040 | 0x0200 | 0x0400;
    // NOSENDCHANGING prevents Chromium's pre-change handler from overriding the native z-order request.
    // NOACTIVATE + NOOWNERZORDER raises only this window, not its owner or the input focus.
    // HWND_NOTOPMOST preserves the preference and puts a restored topmost window in the normal band.
    if (!alwaysOnTop && !this.api.setWindowPos(handle, -1n, 0, 0, 0, 0, flags)) {
      throw new Error(`Cannot raise pin window (Win32 ${this.api.getLastError()})`);
    }
    if (!this.api.setWindowPos(handle, alwaysOnTop ? -1n : -2n, 0, 0, 0, 0, flags)) {
      throw new Error(`Cannot show pin window (Win32 ${this.api.getLastError()})`);
    }
    if (this.api.isIconic(handle) || !this.api.isWindowVisible(handle)) {
      throw new Error('Windows did not display the pin window');
    }
  }
}
