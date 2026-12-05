import type {RuntimeContext} from '../../contracts/context.js';
import type {DeliveryInput, DeliveryRecord, DeliverySuppression, NotificationWorkSource, NotificationWorkerControl} from '../../contracts/dispatch.js';
import {parseInstant} from '../../modelValues.js';
import {snapshotNotificationContext} from './SimpleNotificationDispatcher.js';

export interface SimpleNotificationWorkerOptions {
  context: RuntimeContext;
  enabled?: boolean;
  pollMs: number;
  /** Number of dispatches that may be in flight during a poll. Defaults to one. */
  concurrency?: number;
  source: NotificationWorkSource;
  dispatcher: {dispatch(ctx: RuntimeContext, input: DeliveryInput, signal?: AbortSignal): Promise<DeliveryRecord | DeliverySuppression>};
  clock?: () => Date;
  onError(error: unknown): void;
}

/** One explicitly started process. Timers and retries are not persisted coordination. */
export class SimpleNotificationWorker implements NotificationWorkerControl {
  static readonly supportsConcurrency = true;
  private readonly context: RuntimeContext;
  private readonly enabled: boolean;
  private readonly concurrency: number;
  private readonly abort = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: Promise<void> | undefined;
  private disposed = false;
  private active = false;
  constructor(private readonly options: SimpleNotificationWorkerOptions) {
    this.context = snapshotNotificationContext(options.context); this.enabled = options.enabled === true;
    if (!Number.isSafeInteger(options.pollMs) || options.pollMs <= 0) throw new TypeError('Explicit positive notification poll interval required');
    this.concurrency = options.concurrency === undefined ? 1 : options.concurrency;
    if (!Number.isSafeInteger(this.concurrency) || this.concurrency <= 0) throw new TypeError('Notification concurrency must be a positive integer');
    if (typeof options.onError !== 'function') throw new TypeError('Notification worker error reporter required');
    this.options = Object.freeze({...options, context: this.context});
  }
  get running(): boolean { return this.active && !this.disposed; }
  async start(): Promise<void> {
    if (this.disposed || this.active || !this.enabled) return;
    this.active = true; this.schedule(0);
  }
  private schedule(delay = this.options.pollMs): void {
    if (!this.running || this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.reconcileNow().catch(error => { try { this.options.onError(error); } catch { /* telemetry cannot change delivery lifecycle */ } }).finally(() => this.schedule());
    }, delay);
    this.timer.unref?.();
  }
  reconcileNow(): Promise<void> {
    if (!this.running || this.abort.signal.aborted) return Promise.resolve();
    if (this.pending) return this.pending;
    const run = this.run(); this.pending = run;
    void run.then(() => { if (this.pending === run) this.pending = undefined; }, () => { if (this.pending === run) this.pending = undefined; });
    return run;
  }
  private async run(): Promise<void> {
    const instant = (this.options.clock?.() ?? new Date()).toISOString();
    const due = parseInstant(instant);
    const inputs = [...await this.options.source.read(this.context, instant)];
    const failures: {index: number; error: unknown}[] = [];
    let nextIndex = 0;
    const dispatchAvailable = async (): Promise<void> => {
      while (this.running && !this.abort.signal.aborted && nextIndex < inputs.length) {
        const index = nextIndex++;
        try {
          const input = inputs[index]!;
          if (parseInstant(input.dueAt) > due) continue;
          await this.options.dispatcher.dispatch(this.context, input, this.abort.signal);
        }
        catch (error) { failures.push({index, error}); }
      }
    };
    await Promise.all(Array.from({length: Math.min(this.concurrency, inputs.length)}, dispatchAvailable));
    if (failures.length) {
      const errors = failures.sort((a, b) => a.index - b.index).map(failure => failure.error);
      throw new AggregateError(errors, 'Some notification work failed');
    }
  }
  async stop(): Promise<void> {
    this.disposed = true; this.active = false; this.abort.abort();
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined; }
    await this.pending;
  }
}
