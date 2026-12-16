import type { Project, TodayBoard } from './protocol';

export type PinScope = { kind: 'all' } | { kind: 'today' } | { kind: 'unclassified' } |
  { kind: 'project'; id: string };

export interface PinScopeReader {
  session(): string | null;
  projects(): readonly Pick<Project, 'id' | 'name'>[];
  projectOf(taskId: string): string | null | undefined;
  today(): TodayBoard;
}

export const allPins: PinScope = { kind: 'all' };

export function pinScopeMatches(scope: PinScope, reader: PinScopeReader): (id: string) => boolean {
  switch (scope.kind) {
    case 'all': return () => true;
    case 'today': {
      const { due, followUp, focus } = reader.today();
      const ids = new Set([...due, ...followUp, ...focus].map(task => task.id));
      return id => ids.has(id);
    }
    case 'unclassified': return id => reader.projectOf(id) === null;
    case 'project': return id => reader.projectOf(id) === scope.id;
  }
}
