import type { Project } from './protocol';

export type PinScope = { kind: 'all' } | { kind: 'today' } | { kind: 'unclassified' } |
  { kind: 'project'; id: string };

export type ScopeCounts = { opened: number; total: number };

export interface PinScopeReader {
  session(): string | null;
  projects(): readonly Pick<Project, 'id' | 'name'>[];
  projectOf(taskId: string): string | null | undefined;
  todayIds(): ReadonlySet<string>;
  countsByProject(openIds: readonly string[]): ReadonlyMap<string | null, ScopeCounts>;
}

export const allPins: PinScope = { kind: 'all' };

export function pinScopeMatches(scope: PinScope, reader: PinScopeReader): (id: string) => boolean {
  switch (scope.kind) {
    case 'all': return () => true;
    case 'today': {
      const ids = reader.todayIds();
      return id => ids.has(id);
    }
    case 'unclassified': return id => reader.projectOf(id) === null;
    case 'project': return id => reader.projectOf(id) === scope.id;
  }
}
