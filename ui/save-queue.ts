export type SaveState = 'clean' | 'pending' | 'saving' | 'saved' | 'invalid' | 'failed' | 'conflict';
type Prepared<Request> = { kind: 'clean' | 'invalid' } | { kind: 'ready'; request(): Request };
type Outcome = 'committed' | 'invalid' | 'conflict';
interface QueueIO<Request> {
  prepare(version: number): Prepared<Request>;
  send(request: Request, signal: AbortSignal): Promise<Outcome>;
  report(state: SaveState, dirty: boolean): void;
  requiresExplicitSave?(): boolean;
  requestRequiresExplicitSave?(request: Request): boolean;
  now?(): number;
}

export class SaveQueue<Request> {
  private readonly io: QueueIO<Request>;
  private version = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private first: number | undefined;
  private last = 0;
  private composing = false;
  private closed = false;
  private retry: Request | undefined;
  private inFlight: Promise<boolean> | undefined;
  private draining: Promise<boolean> | undefined;
  private saved = false;

  constructor(io: QueueIO<Request>) { this.io = io; }

  private needsExplicitSave(): boolean {
    return !!(this.io.requiresExplicitSave?.() ||
      (this.retry !== undefined && this.io.requestRequiresExplicitSave?.(this.retry)));
  }

  changed(): void {
    this.version++;
    this.last = this.io.now?.() ?? performance.now();
    this.schedule(true);
  }

  composition(active: boolean): void {
    this.composing = active;
    this.first = undefined;
    this.changed();
  }

  private schedule(input: boolean): void {
    clearTimeout(this.timer);
    if (this.closed) return;
    if (this.composing) {
      if (!this.inFlight) this.io.report('pending', true);
      return;
    }
    const prepared = this.io.prepare(this.version);
    if (prepared.kind !== 'ready') this.first = undefined;
    else this.first ??= this.last;
    if (this.inFlight || this.draining) return;
    if (prepared.kind === 'invalid' || (!this.retry && prepared.kind === 'clean')) {
      this.io.report(prepared.kind === 'clean' && this.saved ? 'saved' : prepared.kind, prepared.kind === 'invalid' || !!this.retry);
      return;
    }
    if (!input && this.retry) return;
    this.io.report('pending', true);
    if (this.needsExplicitSave()) return;
    const now = this.io.now?.() ?? performance.now();
    this.timer = setTimeout(() => {
      if (this.composing || this.closed || this.inFlight || this.needsExplicitSave()) return;
      const next = this.io.prepare(this.version);
      if (next.kind === 'invalid') { this.io.report('invalid', true); return; }
      const request = this.retry ?? (next.kind === 'ready' ? next.request() : undefined);
      if (request !== undefined) void this.start(request).then(ok => { if (ok) this.schedule(false); });
    }, Math.max(0, Math.min(this.last + 500, (this.first ?? this.last) + 2000) - now));
  }

  flush(explicit = false): Promise<boolean> {
    if (this.draining) return this.draining;
    clearTimeout(this.timer);
    const authorizedVersion = explicit ? this.version : -1;
    const run = async () => {
      if (this.inFlight && !await this.inFlight) return false;
      while (!this.closed && !this.composing) {
        const next = this.io.prepare(this.version);
        if (next.kind === 'invalid') {
          this.io.report('invalid', true);
          return false;
        }
        if (!this.retry && next.kind === 'clean') {
          this.first = undefined;
          this.io.report(this.saved ? 'saved' : 'clean', false);
          return true;
        }
        if (this.needsExplicitSave() && this.version !== authorizedVersion) {
          if (!this.retry) this.io.report('pending', true);
          return false;
        }
        const request = this.retry ?? (next.kind === 'ready' ? next.request() : undefined);
        if (!request || !await this.start(request)) return false;
      }
      return false;
    };
    // Install the drain promise before starting so input/state callbacks cannot start a second drain.
    const drain = Promise.resolve().then(run).finally(() => { this.draining = undefined; });
    this.draining = drain;
    return drain;
  }

  async action(make: (version: number) => Request | null, sameAction: (request: Request) => boolean): Promise<boolean> {
    const retryingAction = this.retry !== undefined && sameAction(this.retry);
    if (!await this.flush() || this.closed || this.composing) return false;
    if (retryingAction) return true;
    const request = make(++this.version);
    if (!request) return true;
    const ok = await this.start(request);
    if (ok) this.schedule(false);
    return ok;
  }

  private start(request: Request): Promise<boolean> {
    if (this.inFlight) return this.inFlight;
    this.retry = request;
    this.first = undefined;
    this.io.report('saving', true);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('Editor save acknowledgement timed out'));
      }, 5000);
    });
    // A timed-out IPC cannot be cancelled in Electron. Only this same immutable
    // mutation may be retried, and its expired response must not update the form.
    const attempt = Promise.resolve().then(() => this.io.send(request, controller.signal));
    this.inFlight = Promise.race([attempt, deadline]).then(outcome => {
      this.retry = undefined;
      if (this.closed) return false;
      if (outcome !== 'committed') {
        this.io.report(outcome, this.io.prepare(this.version).kind !== 'clean');
        return false;
      }
      this.saved = true;
      return true;
    }, () => {
      if (!this.closed) this.io.report('failed', true);
      return false;
    }).finally(() => {
      clearTimeout(timer);
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  dispose(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  canDiscard(): boolean { return !this.inFlight; }
  draftVersion(): number { return this.version; }
}
