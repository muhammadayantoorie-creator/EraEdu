import type { ExamOfflineStore, OfflineAnswer } from './examOfflineStore';

// Sends answers that are saved on this device to the server, oldest change
// first, and records what the server confirmed. It never decides time: the
// server accepts or rejects each update against its own deadlines.

export type SendOutcome =
  | { kind: 'confirmed'; confirmedSeq: number | null }
  | { kind: 'closed' }
  | { kind: 'rejected'; reason: string }
  | { kind: 'transient'; offline: boolean; reason?: string };

export type SubmitOutcome =
  | { kind: 'done' }
  | { kind: 'transient'; offline: boolean; reason?: string };

export type SyncPhase = 'idle' | 'syncing' | 'waiting' | 'offline';

export interface SyncSnapshot {
  phase: SyncPhase;
  pending: number;
  failures: number;
  nextRetryAt: number | null;
  lastError: string | null;
  rejected: OfflineAnswer[];
  closed: boolean;
  submission: 'none' | 'pending' | 'confirmed';
  serverHasNewer: boolean;
}

export interface SyncDeps {
  send: (answer: OfflineAnswer) => Promise<SendOutcome>;
  submit?: () => Promise<SubmitOutcome>;
  onChange?: (snapshot: SyncSnapshot) => void;
  now?: () => number;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  // Cross-tab mutual exclusion; returns false when another tab holds it.
  withLock?: (fn: () => Promise<void>) => Promise<boolean>;
}

export const MAX_BACKOFF_MS = 30_000;

// 1s, 2s, 4s, ... capped at 30s, with +/-25% jitter so many students who lose
// the same Wi-Fi do not all retry at the same instant.
export function backoffDelay(failures: number, random: () => number = Math.random) {
  const base = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.max(0, failures - 1));
  return Math.round(base * (0.75 + random() * 0.5));
}

// Turn an HTTP/axios error into what the queue should do with an update.
export function classifyAnswerError(error: any): SendOutcome {
  const status: number | undefined = error?.response?.status;
  const message = String(
    error?.response?.data?.error?.message
    ?? error?.response?.data?.message
    ?? error?.message
    ?? 'Request failed',
  );
  if (!status) return { kind: 'transient', offline: true, reason: 'No connection to the server' };
  if (status === 409 && /already submitted|no longer active/i.test(message)) return { kind: 'closed' };
  if (status === 409 && /deadline|expired/i.test(message)) {
    return { kind: 'rejected', reason: 'The time for this question had already ended on the server.' };
  }
  if (status === 400 && /out of range|does not belong|must be|version/i.test(message)) {
    return { kind: 'rejected', reason: message };
  }
  // 401/403/404/408/429/5xx and anything unexpected: keep the answer and retry.
  return { kind: 'transient', offline: false, reason: message };
}

export function classifySubmitError(error: any): SubmitOutcome {
  const status: number | undefined = error?.response?.status;
  const message = String(error?.response?.data?.error?.message ?? error?.response?.data?.message ?? error?.message ?? '');
  if (status === 409 && /already submitted|no longer active/i.test(message)) return { kind: 'done' };
  if (!status) return { kind: 'transient', offline: true, reason: 'No connection to the server' };
  return { kind: 'transient', offline: false, reason: message || 'Submission failed' };
}

export class ExamAnswerSync {
  private running: Promise<void> | null = null;
  private again = false;
  private timer: unknown = null;
  private failures = 0;
  private stopped = false;
  private snapshot: SyncSnapshot = {
    phase: 'idle', pending: 0, failures: 0, nextRetryAt: null, lastError: null,
    rejected: [], closed: false, submission: 'none', serverHasNewer: false,
  };
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  private readonly store: ExamOfflineStore;
  private readonly deps: SyncDeps;

  constructor(store: ExamOfflineStore, deps: SyncDeps) {
    this.store = store;
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  get state() { return this.snapshot; }

  private emit(patch: Partial<SyncSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch, failures: this.failures };
    this.deps.onChange?.(this.snapshot);
  }

  stop() {
    this.stopped = true;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  async refreshCounts() {
    const record = await this.store.load();
    const answers = Object.values(record?.answers ?? {});
    this.emit({
      pending: answers.filter((answer) => answer.status === 'pending').length,
      rejected: answers.filter((answer) => answer.status === 'rejected'),
      ...(record?.submission && this.snapshot.submission === 'none' ? { submission: 'pending' as const } : {}),
    });
    return record;
  }

  private schedule(delayMs: number) {
    if (this.stopped) return;
    if (this.timer !== null) this.clearTimer(this.timer);
    const at = this.now() + delayMs;
    this.timer = this.setTimer(() => { this.timer = null; void this.flush(); }, delayMs);
    this.snapshot = { ...this.snapshot, nextRetryAt: at };
  }

  // Retry right away (connection came back or the student pressed retry).
  retryNow() {
    this.failures = 0;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    return this.flush();
  }

  // Single flight per tab; a call during a run makes the run go round again.
  flush(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.runOnce();
        } while (this.again && !this.stopped && !this.snapshot.closed);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  private async runOnce() {
    const work = async () => { await this.drain(); };
    if (this.deps.withLock) {
      const acquired = await this.deps.withLock(work);
      if (!acquired) {
        // Another tab is sending; look again shortly so this tab's own changes
        // are never left behind if that tab closes.
        await this.refreshCounts();
        if (this.snapshot.pending > 0 || this.snapshot.submission === 'pending') this.schedule(1000);
        return;
      }
    } else {
      await work();
    }
  }

  private async drain() {
    for (;;) {
      if (this.stopped || this.snapshot.closed) return;
      const pending = await this.store.pendingAnswers();
      this.emit({ pending: pending.length });
      if (!pending.length) break;
      const answer = pending[0];
      this.emit({ phase: 'syncing' });
      let outcome: SendOutcome;
      try {
        outcome = await this.deps.send(answer);
      } catch (error) {
        outcome = classifyAnswerError(error);
      }
      if (outcome.kind === 'closed') {
        this.emit({ closed: true, phase: 'idle' });
        return;
      }
      if (outcome.kind === 'transient') {
        this.failures += 1;
        const delay = backoffDelay(this.failures, this.random);
        this.schedule(delay);
        this.emit({
          phase: outcome.offline ? 'offline' : 'waiting',
          lastError: outcome.reason ?? null,
          nextRetryAt: this.now() + delay,
        });
        return;
      }
      this.failures = 0;
      if (outcome.kind === 'rejected') {
        await this.store.markAnswer(answer.questionId, answer.seq, 'rejected', outcome.reason);
      } else {
        // confirmedSeq null: the database predates versioning; a 200 still
        // means this exact update was applied.
        if (outcome.confirmedSeq !== null && outcome.confirmedSeq > answer.seq) {
          this.emit({ serverHasNewer: true });
        }
        await this.store.markAnswer(answer.questionId, answer.seq, 'synced');
      }
      await this.refreshCounts();
      this.emit({ lastError: null, nextRetryAt: null });
    }
    this.emit({ phase: 'idle', lastError: null, nextRetryAt: null, pending: 0 });
    if (this.snapshot.submission === 'pending') await this.trySubmit();
  }

  // The submission request is saved first, so it survives a refresh or crash
  // and is sent once every saved answer has been delivered.
  async requestSubmission(automatic: boolean) {
    await this.store.requestSubmission(automatic);
    this.emit({ submission: 'pending' });
    await this.flush();
  }

  private async trySubmit() {
    if (!this.deps.submit || this.snapshot.closed) return;
    let outcome: SubmitOutcome;
    try {
      outcome = await this.deps.submit();
    } catch (error) {
      outcome = classifySubmitError(error);
    }
    if (outcome.kind === 'done') {
      this.emit({ submission: 'confirmed', closed: true, phase: 'idle' });
      return;
    }
    this.failures += 1;
    const delay = backoffDelay(this.failures, this.random);
    this.schedule(delay);
    this.emit({ phase: outcome.offline ? 'offline' : 'waiting', lastError: outcome.reason ?? null, nextRetryAt: this.now() + delay });
  }
}
