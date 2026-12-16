import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, rmdirSync, statfsSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, parse } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validateSnapshotFile } from './backup';
import { existingSqliteFile } from './sqlite-file';
import { SqliteCaptureStore } from './storage';
import { inspectDatabaseHeader } from './storage-schema';
import { lockWindowsDatasetFile, publishWindowsFile, requireLocalWindowsDrive } from './windows-dataset-files';

export const datasetName = 'pintask-v03-r6.sqlite';
const leaseName = '.pintask-v03-r6.lease';
const bootstrapName = '.pintask-location-v03-r6';
const selectorName = 'data-location-v03-r6.sqlite';
const enrollmentName = '.pintask-profile-v03-r6-enrolled';
const publicationName = '.pintask-v03-r6-published';
const sidecars = ['-journal', '-wal', '-shm'];
const selectorMarker = 0x50544c32;
const legacyNames = ['captures.sqlite', 'pintask-v02.sqlite', '.pintask-v02.lease', '.pintask-location-v1',
  'data-location-v1.sqlite', '.pintask-profile-enrolled', '.pintask-v02-published', 'desktop-v02.json',
  'desktop-v02.json.previous', 'pintask-v02-r2.sqlite', '.pintask-v02-r2.lease', '.pintask-location-r2',
  'data-location-r2.sqlite', '.pintask-profile-r2-enrolled', '.pintask-v02-r2-published', 'desktop-v02-r2.json',
  'desktop-v02-r2.json.previous', 'pintask-v02-r3.sqlite', '.pintask-v02-r3.lease', '.pintask-location-r3',
  'data-location-r3.sqlite', '.pintask-profile-r3-enrolled', '.pintask-v02-r3-published', 'desktop-v02-r3.json',
  'desktop-v02-r3.json.previous', 'pintask-v03.sqlite', '.pintask-v03.lease', '.pintask-location-v03',
  'data-location-v03.sqlite', '.pintask-profile-v03-enrolled', '.pintask-v03-published', 'desktop-v03.json',
  'desktop-v03.json.previous', 'project-order-v03.json',
  'pintask-v03-r2.sqlite', '.pintask-v03-r2.lease', '.pintask-location-v03-r2',
  'data-location-v03-r2.sqlite', '.pintask-profile-v03-r2-enrolled', '.pintask-v03-r2-published',
  'desktop-v03-r2.json', 'desktop-v03-r2.json.previous', 'project-order-v03-r2.json',
  'pintask-v03-r3.sqlite', '.pintask-v03-r3.lease', '.pintask-location-v03-r3',
  'data-location-v03-r3.sqlite', '.pintask-profile-v03-r3-enrolled', '.pintask-v03-r3-published',
  'desktop-v03-r3.json', 'desktop-v03-r3.json.previous', 'project-order-v03-r3.json',
  'pintask-v03-r4.sqlite', '.pintask-v03-r4.lease', '.pintask-location-v03-r4',
  'data-location-v03-r4.sqlite', '.pintask-profile-v03-r4-enrolled', '.pintask-v03-r4-published',
  'desktop-v03-r4.json', 'desktop-v03-r4.json.previous', 'project-order-v03-r4.json',
  'pintask-v03-r5.sqlite', '.pintask-v03-r5.lease', '.pintask-location-v03-r5',
  'data-location-v03-r5.sqlite', '.pintask-profile-v03-r5-enrolled', '.pintask-v03-r5-published',
  'desktop-v03-r5.json', 'desktop-v03-r5.json.previous', 'project-order-v03-r5.json'];
const legacyProfiles = ['PinTask', 'PinTask Prototype', 'PinTask-POC', 'PinTask POC',
  'PinTask-v02', 'PinTask v0.2 POC', 'pintask-v02-poc', 'pintask-poc', 'PinTask-v02-R2',
  'PinTask v0.2.1 POC', 'pintask-v02-r2-poc', 'PinTask-v02-R3', 'PinTask v0.2.2 POC', 'pintask-v02-r3-poc',
  'PinTask-v03', 'PinTask v0.3.0 POC', 'pintask-v03-poc',
  'PinTask-v03-R2', 'PinTask v0.3.1 POC', 'pintask-v03-r2-poc',
  'PinTask-v03-R3', 'PinTask v0.3.2 POC', 'pintask-v03-r3-poc',
  'PinTask-v03-R4', 'PinTask v0.3.3 POC', 'pintask-v03-r4-poc',
  'PinTask-v03-R5', 'PinTask v0.3.4 POC', 'pintask-v03-r5-poc'];
const legacyEntries = [...legacyNames, ...legacyNames.filter(name => name.endsWith('.sqlite'))
  .flatMap(name => sidecars.map(suffix => name + suffix))];

type Directory = { path: string; identity: string };
type Binding = { directory: Directory; file: string };
type Selection = { current: Binding; previous: Binding | null; pending: boolean };
type Stage = 'preflight' | 'quiesced' | 'staged' | 'verified' | 'target-published' | 'pointer-committed' | 'active';
type Context = { source: string; target: string; staging: string };
type OpenDataset = { store: SqliteCaptureStore; binding: Binding; lease: Lease };
const key = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
const equal = (a: Directory, b: Directory) => key(a.path) === key(b.path) && a.identity === b.identity;
const sameBinding = (a: Binding, b: Binding) => equal(a.directory, b.directory) && a.file === b.file;
const entry = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const identity = (stat: NonNullable<ReturnType<typeof entry>>) => {
  if (stat.ino === 0n) throw new Error('磁盘不提供可靠的文件身份，不能安全使用此目录。');
  return `${stat.dev}:${stat.ino}`;
};

function assertPath(path: string): void {
  if (!isAbsolute(path) || path.includes('\0')) throw new Error('请选择本机绝对目录。');
  if (process.platform !== 'win32') return;
  const root = parse(path).root;
  const parts = path.slice(root.length).split(/[\\/]/);
  if (parts.some(part => part && (/[. ]$|[:*?"<>|]/.test(part)))) {
    throw new Error('不支持包含设备别名、数据流、尾随空格或点的路径。');
  }
  requireLocalWindowsDrive(root.replace(/\//g, '\\'));
}

// Inspect metadata before creating files or letting Electron use a profile.
function assertV03Directory(path: string, appData?: string): void {
  assertPath(path);
  const protectedRoots = appData ? legacyProfiles.map(name => key(join(appData, name))) : [];
  const ancestors: string[] = [];
  const absolute = normalize(path);
  for (let cursor = absolute === parse(absolute).root ? absolute : absolute.replace(/[\\/]+$/, '');; cursor = dirname(cursor)) {
    if (protectedRoots.includes(key(cursor))) throw new Error('早期 PinTask 配置目录不可在此版本中使用。');
    ancestors.push(cursor);
    if (cursor === dirname(cursor)) break;
  }
  for (const cursor of ancestors.reverse()) {
    const stat = entry(cursor);
    if (!stat) continue;
    if (!stat.isDirectory() || stat.isSymbolicLink() || key(realpathSync.native(cursor)) !== key(cursor)) {
      throw new Error('不支持目录链接、联接点或其他路径别名。');
    }
    if (legacyEntries.some(name => entry(join(cursor, name)))) {
      throw new Error('目录包含早期 PinTask 数据或配置；未打开或修改这些文件。');
    }
  }
}

export function prepareV03R6Profile(path: string, appData: string): void {
  assertV03Directory(path, appData);
  mkdirSync(path, { recursive: true });
  assertV03Directory(path, appData);
}

function directory(path: string): Directory {
  assertPath(path);
  const absolute = normalize(path);
  const ancestors: string[] = [];
  for (let cursor = absolute; cursor !== dirname(cursor); cursor = dirname(cursor)) ancestors.push(cursor);
  for (const component of ancestors.reverse()) {
    const stat = entry(component);
    if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error('目录不可用，或路径中包含不支持的目录链接。');
  }
  const canonical = realpathSync.native(absolute);
  assertPath(canonical);
  const trim = (value: string) => value === parse(value).root ? value : value.replace(/[\\/]+$/, '');
  if (key(trim(absolute)) !== key(trim(canonical))) throw new Error('不支持目录链接、联接点或其他路径别名。');
  const stat = entry(canonical);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error('所选目录不可用。');
  return { path: canonical, identity: identity(stat) };
}

function assertDirectory(expected: Directory): void {
  if (!equal(directory(expected.path), expected)) throw new Error('目录身份已改变；请重新连接原磁盘。');
}

function regular(path: string): NonNullable<ReturnType<typeof entry>> {
  const stat = entry(path);
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n ||
      key(realpathSync.native(path)) !== key(path)) {
    throw new Error(`文件缺失或不是唯一的常规文件（不支持链接）：${path}`);
  }
  return stat;
}

function requireVacant(path: string): void {
  for (const suffix of ['', ...sidecars]) {
    if (entry(path + suffix)) throw new Error(`目标已有数据库或 SQLite 辅助文件，不会覆盖：${path + suffix}`);
  }
}

function assertBinding(expected: Binding): string {
  assertDirectory(expected.directory);
  const filename = join(expected.directory.path, datasetName);
  if (identity(regular(filename)) !== expected.file) throw new Error('数据库文件身份已改变；不会打开替换文件。');
  for (const suffix of sidecars) if (entry(filename + suffix)) regular(filename + suffix);
  return filename;
}

function createExclusive(path: string): void {
  closeSync(openSync(path, 'wx', 0o600));
}

function flushFile(path: string): void {
  const fd = openSync(path, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

class Lease {
  private readonly path: string;
  private readonly file: string;
  private readonly release: () => void;

  constructor(private readonly location: Directory) {
    assertDirectory(location);
    this.path = join(location.path, leaseName);
    try { createExclusive(this.path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const stat = regular(this.path);
    if (stat.size !== 0n || sidecars.some(suffix => entry(this.path + suffix))) {
      throw new Error('协调文件不安全；未修改或删除该文件。');
    }
    this.file = identity(stat);
    if (process.platform !== 'win32') throw new Error('数据目录协调目前仅支持 Windows。');
    this.release = lockWindowsDatasetFile(this.path);
    try {
      this.check();
    } catch (error) {
      this.release();
      throw error;
    }
  }

  check(): void {
    assertDirectory(this.location);
    const stat = regular(this.path);
    if (identity(stat) !== this.file || stat.size !== 0n || sidecars.some(suffix => entry(this.path + suffix))) {
      throw new Error('数据库目录协调文件已改变。');
    }
  }

  close(): void { this.release(); } // Never unlink a coordination file.
}

interface JournalState { selection: Selection; stage: string; context: Context | null }
function parseSelection(raw: string): Selection {
  const selection = JSON.parse(raw) as Selection;
  const binding = (value: Binding | null) => value && typeof value.directory?.path === 'string' &&
    isAbsolute(value.directory.path) && /^\d+:\d+$/.test(value.directory.identity) && /^\d+:\d+$/.test(value.file);
  if (!binding(selection.current) || (selection.previous !== null && !binding(selection.previous)) ||
      typeof selection.pending !== 'boolean') throw new Error('本地数据库选择记录无效。');
  return selection;
}

export class DataLocation {
  private readonly bootstrap: string;
  private active: OpenDataset | null = null;

  constructor(private readonly profile: string, private readonly appData?: string) {
    this.bootstrap = join(profile, bootstrapName);
  }

  private journal<T>(fn: (journal: DatabaseSync) => T): T {
    const profile = directory(this.profile);
    const filename = join(directory(join(profile.path, bootstrapName)).path, selectorName);
    regular(filename);
    for (const suffix of sidecars) if (entry(filename + suffix)) regular(filename + suffix);
    const db = new DatabaseSync(existingSqliteFile(filename));
    try {
      db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA');
      if (db.prepare('PRAGMA application_id').get()?.application_id !== selectorMarker ||
          db.prepare('PRAGMA user_version').get()?.user_version !== 1 ||
          db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') {
        throw new Error('无法识别本地数据库选择记录。未打开或创建替代库。');
      }
      return fn(db);
    } finally { db.close(); }
  }

  private read(journal: DatabaseSync): JournalState {
    const choice = journal.prepare('SELECT selection FROM moves WHERE selection IS NOT NULL ORDER BY seq DESC LIMIT 1').get();
    const last = journal.prepare('SELECT stage, context FROM moves ORDER BY seq DESC LIMIT 1').get();
    if (typeof choice?.selection !== 'string' || typeof last?.stage !== 'string') {
      throw new Error('本地数据库选择记录不完整。未打开或创建替代库。');
    }
    return { selection: parseSelection(choice.selection), stage: last.stage,
      context: typeof last.context === 'string' ? JSON.parse(last.context) as Context : null };
  }

  state(): JournalState { return this.journal(db => this.read(db)); }

  private append(stage: Stage, context: Context | null, selection?: Selection, expected?: Selection): void {
    this.journal(db => {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (expected && JSON.stringify(this.read(db).selection) !== JSON.stringify(expected)) {
          throw new Error('本地数据库选择已改变；请重启后再试。');
        }
        db.prepare('INSERT INTO moves(stage, context, selection) VALUES (?, ?, ?)')
          .run(stage, context ? JSON.stringify(context) : null, selection ? JSON.stringify(selection) : null);
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    });
  }

  private initialize(): SqliteCaptureStore {
    const profile = directory(this.profile);
    const lease = new Lease(profile);
    let store: SqliteCaptureStore | undefined;
    try {
      const filename = join(profile.path, datasetName);
      if (entry(join(profile.path, publicationName))) throw new Error('此目录是迁移目标；只能由已配置的 PinTask profile 打开。');
      const fresh = !entry(filename);
      if (fresh) requireVacant(filename);
      else { regular(filename); inspectDatabaseHeader(filename, false); }
      // Reserve the selector first. A failed initialization must not look like a brand-new profile.
      const bootstrapDir = join(profile.path, bootstrapName);
      const enrollment = join(profile.path, enrollmentName);
      createExclusive(enrollment);
      flushFile(enrollment);
      mkdirSync(bootstrapDir);
      const bootstrap = join(bootstrapDir, selectorName);
      createExclusive(bootstrap);
      if (fresh) createExclusive(filename);
      const binding = { directory: profile, file: identity(regular(filename)) };
      assertBinding(binding);
      store = new SqliteCaptureStore(filename, undefined, fresh ? 'reserved' : 'existing');
      if (fresh) flushFile(filename);
      lease.check();
      assertBinding(binding);
      const db = new DatabaseSync(existingSqliteFile(bootstrap));
      try {
        db.exec(`PRAGMA journal_mode = DELETE; PRAGMA synchronous = EXTRA; BEGIN IMMEDIATE;
          PRAGMA application_id = ${selectorMarker}; PRAGMA user_version = 1;
          CREATE TABLE moves(seq INTEGER PRIMARY KEY, stage TEXT NOT NULL, context TEXT, selection TEXT) STRICT;`);
        db.prepare("INSERT INTO moves(stage, selection) VALUES ('active', ?)").run(
          JSON.stringify({ current: binding, previous: null, pending: false } satisfies Selection));
        db.exec('COMMIT');
      } finally { db.close(); }
      this.active = { store, binding, lease };
      return store;
    } catch (error) {
      try { store?.close(); } finally { lease.close(); }
      throw error;
    }
  }

  open(): SqliteCaptureStore {
    if (this.active) throw new Error('数据库已经打开。');
    assertV03Directory(this.profile, this.appData);
    directory(this.profile);
    if (!entry(this.bootstrap)) {
      if (entry(join(this.profile, enrollmentName))) {
        throw new Error('配置目录的选择记录丢失。未打开默认库；请恢复原 profile 的选择记录。');
      }
      return this.initialize();
    }
    const { selection, context } = this.state();
    const { current } = selection;
    if (current.directory.path !== this.profile) assertV03Directory(current.directory.path, this.appData);
    assertBinding(current);
    const lease = new Lease(current.directory);
    let store: SqliteCaptureStore | undefined;
    try {
      const filename = assertBinding(current);
      if (selection.pending) validateSnapshotFile(filename);
      lease.check();
      assertBinding(current);
      store = new SqliteCaptureStore(filename, undefined, 'existing');
      if (selection.pending) this.append('active', context, { ...selection, pending: false }, selection);
      this.active = { binding: current, lease, store };
      return store;
    } catch (error) {
      try { store?.close(); } finally { lease.close(); }
      throw error;
    }
  }

  close(): void {
    const active = this.active;
    this.active = null;
    if (active) try { active.store.close(); } finally { active.lease.close(); }
  }

  activeDirectory(): string | null { return this.active?.binding.directory.path ?? null; }

  checkedActiveDirectory(): string {
    const active = this.active;
    if (!active) throw new Error('本地数据库未打开。');
    active.lease.check();
    assertBinding(active.binding);
    return active.binding.directory.path;
  }

  checkedActivePinSessionKey(): string {
    this.checkedActiveDirectory();
    const { directory, file } = this.active!.binding;
    return createHash('sha256').update(JSON.stringify([key(directory.path), directory.identity, file])).digest('hex');
  }

  canResumeSource(): boolean {
    try {
      this.checkedActiveDirectory();
      const { selection } = this.state();
      return !selection.pending && sameBinding(selection.current, this.active!.binding);
    } catch { return false; }
  }

  preflight(chosen: string): Directory {
    const source = this.active?.binding;
    if (!source || !this.canResumeSource()) throw new Error('当前数据库不可用或已安排切换。');
    assertV03Directory(chosen, this.appData);
    const target = directory(chosen);
    if (target.identity === source.directory.identity || key(target.path) === key(source.directory.path)) {
      throw new Error('所选目录是当前数据库目录（或其别名）。');
    }
    if (entry(join(target.path, publicationName)) || key(basename(target.path)) === bootstrapName) {
      throw new Error('目录已保留给一次迁移或配置记录；请使用另一个本机目录。');
    }
    requireVacant(join(target.path, datasetName));
    const { bsize, bavail } = statfsSync(target.path, { bigint: true });
    const origin = join(source.directory.path, datasetName);
    const needed = regular(origin).size + (entry(origin + '-wal')?.size ?? 0n) + 2n * 1024n * 1024n;
    if (bsize * bavail < needed) throw new Error('目标磁盘可用空间不足。');
    return target;
  }

  async move(confirmed: Directory, settleReminders: () => Promise<void>, stageChanged: (stage: Stage) => void): Promise<void> {
    const target = this.preflight(confirmed.path);
    if (!equal(target, confirmed)) throw new Error('确认后目标目录已改变，请重新选择。');
    const source = this.active!;
    const { selection } = this.state();
    const staging = join(target.path, `.pintask-move-${randomUUID()}`);
    const context = { source: source.binding.directory.path, target: target.path, staging };
    const mark = (stage: Stage, next?: Selection) => {
      this.append(stage, context, next, selection);
      stageChanged(stage);
    };
    const lease = new Lease(target);
    const destination = join(target.path, datasetName);
    const staged = join(staging, datasetName);
    try {
      this.preflight(target.path);
      mark('preflight');
      await settleReminders();
      source.lease.check();
      assertBinding(source.binding);
      lease.check();
      this.preflight(target.path);
      mark('quiesced');
      mkdirSync(staging, { mode: 0o700 });
      const stageDir = directory(staging);
      createExclusive(staged);
      const stagedIdentity = identity(regular(staged));
      await source.store.snapshotForMove(staged);
      assertDirectory(stageDir);
      if (identity(regular(staged)) !== stagedIdentity) throw new Error('迁移暂存文件已改变。');
      requireNoSidecars(staged);
      mark('staged');
      validateSnapshotFile(staged);
      flushFile(staged);
      mark('verified');
      source.lease.check();
      assertBinding(source.binding);
      lease.check();
      requireVacant(destination);
      assertDirectory(stageDir);
      if (identity(regular(staged)) !== stagedIdentity) throw new Error('迁移暂存文件已改变。');
      const publication = join(target.path, publicationName);
      createExclusive(publication); // Prevent a different, uninitialized profile from adopting this target after a crash.
      flushFile(publication);
      publishWindowsFile(staged, destination);
      flushFile(destination);
      mark('target-published');
      const binding = { directory: target, file: stagedIdentity };
      lease.check();
      assertBinding(binding);
      requireNoSidecars(destination);
      try { assertDirectory(stageDir); rmdirSync(staging); } catch { /* Only remove our own empty staging directory. */ }
      source.lease.check();
      assertBinding(source.binding);
      mark('pointer-committed', { current: binding, previous: selection.current, pending: true });
    } finally {
      // On any ambiguity leave staging and published target untouched; the selector is authoritative.
      lease.close();
    }
  }

  recoverPrevious(confirmed: Binding): void {
    if (this.active) throw new Error('当前数据库仍在使用，不允许回退。');
    const { selection } = this.state();
    if (!selection.previous || !sameBinding(selection.previous, confirmed)) throw new Error('以前的目录选择已改变。');
    const previous = selection.previous;
    assertV03Directory(previous.directory.path, this.appData);
    assertBinding(previous);
    const lease = new Lease(previous.directory);
    try {
      validateSnapshotFile(assertBinding(previous));
      lease.check();
      assertBinding(previous);
      this.append('pointer-committed', { source: selection.current.directory.path, target: previous.directory.path, staging: '' },
        { current: previous, previous: selection.current, pending: true }, selection);
    } finally { lease.close(); }
  }
}

function requireNoSidecars(filename: string): void {
  if (sidecars.some(suffix => entry(filename + suffix))) throw new Error('独立迁移副本不应有 SQLite 辅助文件。');
}

export function rejectReservedExport(path: string, appData?: string): void {
  // Avoid exporting over any dataset coordination file, including another profile's empty lease.
  assertPath(path);
  assertV03Directory(dirname(normalize(path)), appData);
  const names = [path, ...(entry(path) ? [realpathSync.native(path)] : [])].map(value => basename(value).toLowerCase());
  if (names.some(name => [datasetName, leaseName, selectorName, publicationName, enrollmentName, ...legacyNames].some(reserved =>
    name === reserved || sidecars.some(suffix => name === reserved + suffix)))) {
    throw new Error('备份不能使用数据库、选择记录或协调文件名。请选择独立的备份文件名。');
  }
}
