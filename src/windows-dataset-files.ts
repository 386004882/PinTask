import { isAbsolute, join } from 'node:path';

let api: {
  driveType(root: string): number;
  move(source: string, target: string, flags: number): number;
  open(path: string, access: number, share: number, security: null, creation: number, attributes: number, template: number): number | bigint;
  close(handle: number | bigint): number;
} | undefined;

function nativeFiles() {
  if (!api) {
    const root = process.env.SystemRoot;
    if (!root || !isAbsolute(root)) throw new Error('无法检查 Windows 本地磁盘。');
    const { load } = require('koffi') as typeof import('koffi', { with: { 'resolution-mode': 'import' } });
    const kernel = load(join(root, 'System32', 'kernel32.dll'));
    api = {
      driveType: kernel.func('uint32_t __stdcall GetDriveTypeW(str16 root)'),
      move: kernel.func('int32_t __stdcall MoveFileExW(str16 source, str16 target, uint32_t flags)'),
      open: kernel.func('intptr_t __stdcall CreateFileW(str16 path, uint32_t access, uint32_t share, void *security, uint32_t creation, uint32_t attributes, intptr_t template)'),
      close: kernel.func('int32_t __stdcall CloseHandle(intptr_t handle)'),
    };
  }
  return api;
}

export function lockWindowsDatasetFile(path: string): () => void {
  const native = nativeFiles();
  // GENERIC_READ|WRITE, FILE_SHARE_READ, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT:
  // compatible with metadata reads; denies a second lease and denies replacement/deletion.
  const handle = native.open(`\\\\?\\${path}`, 0xc0000000, 1, null, 3, 0x00200000, 0);
  if (handle === -1 || handle === -1n) {
    throw new Error('无法独占数据库目录：可能被另一个 PinTask 实例占用、不可写或已离线。请正常退出其他实例后重试。');
  }
  return () => { if (!native.close(handle)) throw new Error('无法释放数据库目录协调句柄。请正常重启。'); };
}

export function requireLocalWindowsDrive(root: string): void {
  // DRIVE_REMOVABLE / DRIVE_FIXED only; never network, unknown, optical or RAM drives.
  if (!/^[A-Z]:\\$/i.test(root) || ![2, 3].includes(nativeFiles().driveType(root))) {
    throw new Error('请选择可用的本地固定或可移动磁盘；不支持网络目录。');
  }
}

export function publishWindowsFile(source: string, target: string): void {
  const native = nativeFiles();
  // WRITE_THROUGH only: no REPLACE_EXISTING and no cross-volume copy fallback.
  if (!native.move(`\\\\?\\${source}`, `\\\\?\\${target}`, 0x8)) {
    throw new Error('无法独占发布目标数据库；未授权覆盖任何文件。');
  }
}
