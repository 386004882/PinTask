import { useEffect, useState } from 'react';
import type { EditorRead, LifecycleTarget, PlannedTask, TaskItem } from '../src/protocol';
import { statusLabel } from './planning';

export type RelatedTask = { target: LifecycleTarget; label: string };
export type RelationLink = { owner: LifecycleTarget; kind: 'parent' | 'child'; revision: number };
type RelationRow = { id: string; relation?: PlannedTask['relation'] };

export const taskLabel = (task: TaskItem) => task.title || (task.width === null ? '文字任务' : '无标题截图');

export function lifecycleTarget(read: EditorRead, id: string): LifecycleTarget | null {
  const head = read.snapshot;
  return head?.task.id === id ? { epoch: read.epoch, taskId: id, lifecycle: head.revisions.lifecycle_revision } : null;
}

export function matchesTarget(read: EditorRead | null, target: LifecycleTarget): boolean {
  return !!read && read.epoch === target.epoch && lifecycleTarget(read, target.taskId)?.lifecycle === target.lifecycle;
}

export function canSetParent(source: RelationRow, parent: RelationRow | null): boolean {
  const relation = source.relation;
  if (!relation) return false;
  if (!parent) return relation.parentId !== null;
  return source.id !== parent.id && relation.childCount === 0 && parent.relation?.parentId === null &&
    relation.parentId !== parent.id;
}

export function groupTasks<T extends RelationRow>(items: readonly T[], isCollapsed: (id: string) => boolean):
    { item: T; indented: boolean; expanded?: boolean }[] {
  const byId = new Map(items.map(item => [item.id, item]));
  const children = new Map<string, T[]>();
  const grouped = new Set<string>();
  for (const item of items) {
    const parentId = item.relation?.parentId;
    if (!parentId || parentId === item.id || byId.get(parentId)?.relation?.parentId !== null) continue;
    const siblings = children.get(parentId) ?? [];
    siblings.push(item);
    children.set(parentId, siblings);
    grouped.add(item.id);
  }
  // An absent parent (another filter, page, or Today bucket) never hides a matching child.
  return items.flatMap<{ item: T; indented: boolean; expanded?: boolean }>(item => {
    if (grouped.has(item.id)) return [];
    const siblings = children.get(item.id);
    if (!siblings) return [{ item, indented: false }];
    const expanded = !isCollapsed(item.id);
    return [{ item, indented: false, expanded },
      ...(expanded ? siblings.map(child => ({ item: child, indented: true })) : [])];
  });
}

type RelationRead = { read: EditorRead; version: string; retry: number } &
  ({ kind: 'parent'; parent: RelatedTask | null } | { kind: 'children'; children: PlannedTask[] } | { kind: 'error' });

export function TaskRelations({ read, version, active, locked, canCreate, open, create, changeStatus }: {
  read: EditorRead; version: string; active: boolean; locked: boolean; canCreate: boolean;
  open(id: string, link: RelationLink, target?: LifecycleTarget): void;
  create(parent: RelatedTask): void;
  changeStatus(owner: LifecycleTarget, child: PlannedTask): void;
}) {
  const [result, setResult] = useState<RelationRead | null>(null);
  const [retry, setRetry] = useState(0);
  const head = read.snapshot;
  const relation = head?.relation;
  const current = result?.read === read && result.version === version && result.retry === retry ? result : null;

  useEffect(() => {
    if (!active || locked || !head || !relation || !window.pinTask.readTaskChildren) return;
    const owner = lifecycleTarget(read, head.task.id)!;
    let activeRead = true;
    const publish = (next: RelationRead) => { if (activeRead) setResult(next); };
    const key = { read, version, retry };
    void (async () => {
      try {
        const parentId = relation.parentId;
        const parentRead = parentId ? await window.pinTask.readTaskEditor(parentId) : null;
        const children = parentId ? null : await window.pinTask.readTaskChildren(owner.taskId);
        const latest = await window.pinTask.readTaskEditor(owner.taskId);
        if (!matchesTarget(latest, owner) || latest.snapshot?.relation?.parentId !== parentId ||
            latest.snapshot.relation.revision !== relation.revision ||
            latest.snapshot.relation.childCount !== relation.childCount ||
            (parentRead && parentRead.epoch !== owner.epoch)) {
          publish({ ...key, kind: 'error' });
          return;
        }
        if (parentRead) {
          const target = lifecycleTarget(parentRead, parentId!);
          publish({ ...key, kind: 'parent', parent: target && parentRead.snapshot?.relation?.parentId === null
            ? { target, label: taskLabel(parentRead.snapshot.task) } : null });
        } else {
          publish({ ...key, kind: 'children', children: children!.filter(item => item.relation?.parentId === owner.taskId) });
        }
      } catch {
        publish({ ...key, kind: 'error' });
      }
    })();
    return () => { activeRead = false; };
  }, [active, head, locked, read, relation, retry, version]);

  if (!head || !relation || !window.pinTask.readTaskChildren) return null;
  const owner = lifecycleTarget(read, head.task.id)!;
  const parent = current?.kind === 'parent' ? current.parent : null;
  return <section className="detail-section task-relations" aria-labelledby="task-relations-heading">
    <div className="pane-heading">
      <h3 id="task-relations-heading">{relation.parentId ? '父任务' : '子任务'}</h3>
      {relation.parentId === null && <button className="flat" type="button" disabled={locked || !canCreate}
        onClick={() => create({ target: owner, label: taskLabel(head.task) })}>新建子任务</button>}
    </div>
    {!current && <p className="muted" role="status">正在读取任务关系…</p>}
    {current?.kind === 'error' && <div className="actions">
      <p className="error" role="alert">无法确认任务关系。</p>
      <button type="button" disabled={locked} onClick={() => setRetry(value => value + 1)}>重试关系</button>
    </div>}
    {current?.kind === 'parent' && (parent
      ? <button className="flat relation-link" type="button" disabled={locked}
        onClick={() => open(parent.target.taskId, { owner, kind: 'parent', revision: relation.revision }, parent.target)}>
        <span>{parent.label}</span><span className="muted">查看父任务</span></button>
      : <p className="muted">父任务当前不可用。</p>)}
    {current?.kind === 'children' && (current.children.length
       ? <ul>{current.children.map(child => {
          return <li key={child.id} className="relation-child">
            <input className="relation-status" type="checkbox" checked={child.status === 'done'} disabled={locked}
              aria-label={`子任务完成状态：${taskLabel(child)}`} onChange={() => changeStatus(owner, child)} />
            <button className="flat relation-link" type="button" disabled={locked}
             onClick={() => open(child.id, { owner, kind: 'child', revision: child.relation.revision })}>
             <span>{taskLabel(child)}</span><span className="muted">{statusLabel(child.status)}</span>
           </button>
         </li>;
       })}</ul> : <p className="muted">没有可查看的子任务。</p>)}
  </section>;
}
