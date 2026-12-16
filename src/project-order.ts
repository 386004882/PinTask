import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { Project } from './protocol';
import { exactObject, validateProjectId } from './tasks';

export const projectOrderFile = 'project-order-v03-r6.json';
const maxProjects = 25_000;
const maxBytes = 1024 * 1024;

function orderIds(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > maxProjects) throw new Error('Invalid project order');
  const ids = Array.from(input, validateProjectId);
  if (new Set(ids).size !== ids.length) throw new Error('Invalid project order: duplicate project ID');
  return ids;
}

function readOrder(path: string): string[] {
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Invalid project order file');
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length !== stat.size) throw new Error('Project order file changed while reading');
    const input = exactObject(JSON.parse(bytes.subarray(0, length).toString('utf8')), ['version', 'ids'], 'project order');
    if (input.version !== 1) throw new Error('Unsupported project order format');
    return orderIds(input.ids);
  } finally { closeSync(fd); }
}

function writeOrder(path: string, ids: string[]): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  let published = false;
  try {
    try {
      writeFileSync(fd, `${JSON.stringify({ version: 1, ids })}\n`, 'utf8');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, path);
    published = true;
  } finally {
    if (!published) rmSync(temporary, { force: true });
  }
}

export class ProjectOrder {
  private saved: string[] | undefined;

  constructor(private readonly path: string) {}

  list(projects: Project[]): Project[] {
    if (!this.saved) {
      try { this.saved = readOrder(this.path); }
      catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
          console.warn('PinTask project order unavailable; using creation order', error);
        }
        this.saved = [];
      }
    }
    const remaining = new Map(projects.map(project => [project.id, project]));
    const ordered: Project[] = [];
    for (const id of this.saved) {
      const project = remaining.get(id);
      if (project) {
        ordered.push(project);
        remaining.delete(id);
      }
    }
    // Drop missing IDs and append unlisted projects in the storage-provided creation order.
    return ordered.concat([...remaining.values()]);
  }

  reorder(input: unknown, projects: Project[]): Project[] {
    const ids = orderIds(input);
    const current = new Map(projects.map(project => [project.id, project]));
    if (ids.length !== current.size || ids.some(id => !current.has(id))) {
      throw new Error('Project order must include every current project exactly once');
    }
    try { writeOrder(this.path, ids); }
    catch (error) { throw new Error('Could not save project order', { cause: error }); }
    this.saved = ids;
    return ids.map(id => current.get(id)!);
  }
}
