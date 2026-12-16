import type { PinScope } from './pin-scope';

export const pinScopeLabel = '切换项目贴图';
export type ScopeChoice = { label: string; scope: PinScope };
export type ScopeSnapshot = { session: string; choices: readonly ScopeChoice[]; current: PinScope };
export type ScopeKeyState = () => boolean | null; // Any bound key down, or null if unavailable.
export type ScopePreview = {
  update(labels: readonly string[], pending: number, shown: () => void): void;
  close(): void;
};

export function sameScope(a: PinScope, b: PinScope): boolean {
  return a.kind === b.kind && (a.kind !== 'project' || (b.kind === 'project' && a.id === b.id));
}

export function scopeSnapshotUnchanged(a: ScopeSnapshot, b: ScopeSnapshot | null): boolean {
  return !!b && a.session === b.session && sameScope(a.current, b.current) &&
    a.choices.length === b.choices.length && a.choices.every((choice, i) =>
      sameScope(choice.scope, b.choices[i].scope) && choice.label === b.choices[i].label);
}

const pollMs = 20;
const previewMs = 120;
const timeoutMs = 8_000;

const clock = {
  now: () => performance.now(),
  every(delay: number, tick: () => void): () => void {
    const timer = setInterval(tick, delay);
    timer.unref();
    return () => clearInterval(timer);
  },
};

type SwitchCycle = {
  binding: string;
  sample: ScopeKeyState;
  snapshot: ScopeSnapshot;
  preview: ScopePreview;
  pending: number;
  version: number;
  shownAt: number | null;
  releasedAt: number | null;
  deadline: number;
  stop: () => void;
};

export class PinScopeSwitch {
  private active: SwitchCycle | null = null;

  constructor(
    private readonly open: (cancel: () => void) => ScopePreview,
    private readonly available: (session: string) => boolean,
    private readonly commit: (snapshot: ScopeSnapshot, scope: PinScope) => void,
    private readonly timing = clock,
  ) {}

  // A press is a registered non-repeat WM_HOTKEY, never an edge inferred from polling.
  press(binding: string, snapshot: ScopeSnapshot, sample: ScopeKeyState): void {
    let cycle = this.active;
    if (cycle && (cycle.binding !== binding || !scopeSnapshotUnchanged(cycle.snapshot, snapshot) ||
        this.timing.now() >= cycle.deadline)) {
      this.cancel();
      cycle = null;
    }
    if (!snapshot.choices.length) return;
    try {
      if (!cycle) {
        const preview = this.open(() => { if (this.active?.preview === preview) this.cancel(); });
        cycle = {
          binding, sample, snapshot, preview,
          pending: snapshot.choices.findIndex(choice => sameScope(choice.scope, snapshot.current)),
          version: 0, shownAt: null, releasedAt: null, deadline: this.timing.now() + timeoutMs, stop: () => {},
        };
        this.active = cycle;
        const started = cycle;
        cycle.stop = this.timing.every(pollMs, () => this.poll(started));
      }
      const { preview } = cycle;
      cycle.pending = (cycle.pending + 1) % snapshot.choices.length;
      cycle.shownAt = cycle.releasedAt = null;
      const version = ++cycle.version;
      preview.update(snapshot.choices.map(choice => choice.label), cycle.pending, () => {
        if (this.active?.preview === preview && this.active.version === version) {
          this.active.shownAt = this.timing.now();
        }
      });
    } catch (error) {
      this.cancel();
      console.error('PinTask scope preview could not open or update', error);
    }
  }

  reconcile(read: () => ScopeSnapshot | null): void {
    if (this.active && !scopeSnapshotUnchanged(this.active.snapshot, read())) this.cancel();
  }

  cancel(): void {
    const cycle = this.active;
    if (!cycle) return;
    this.active = null;
    cycle.stop();
    cycle.preview.close();
  }

  private poll(cycle: SwitchCycle): void {
    if (this.active !== cycle) return;
    try {
      const now = this.timing.now();
      if (now >= cycle.deadline || !this.available(cycle.snapshot.session)) {
        this.cancel();
        return;
      }
      const down = cycle.sample();
      if (down === null) this.cancel();
      else if (down) cycle.releasedAt = null;
      else {
        cycle.releasedAt ??= now;
        // A quick tap can be released before load completes. Still show the last
        // selection, and require a second all-up sample before applying it.
        if (now - cycle.releasedAt < pollMs || cycle.shownAt === null || now - cycle.shownAt < previewMs) return;
        const scope = cycle.snapshot.choices[cycle.pending].scope;
        this.cancel();
        this.commit(cycle.snapshot, scope);
      }
    } catch (error) {
      this.cancel();
      console.error('PinTask scope preview could not apply', error);
    }
  }
}
