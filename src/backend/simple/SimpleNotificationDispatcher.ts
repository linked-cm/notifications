import {randomUUID} from 'node:crypto';
import type {RuntimeContext, RuntimeScope} from '../../contracts/context.js';
import type {Destination, SendReceipt, Uncertain} from '../../contracts/channels.js';
import type {DeliveryAttemptStart, DeliveryHistoryPort, DeliveryInput, DeliveryRecord, DeliverySuppression, NotificationDispatcher} from '../../contracts/dispatch.js';
import {deliveryKey} from '../../contracts/deliveryKey.js';
import {assertRuntimeScope, parseInstant, scopeFields} from '../../modelValues.js';
import {portableJson} from '../json.js';
import {ChannelRejectedError,NotificationNotSentError,prepareNotification} from '../channels/types.js';
import {identifier, InProcessSerial, validateAttempt} from './historyValues.js';

export interface SimpleDeliveryRequest {
  input: DeliveryInput; destination: Destination; attempt: DeliveryRecord; signal: AbortSignal;
  /** Must be invoked after all async transport preparation and before the external effect. */
  beforeSend():Promise<void>;
}
export interface SimpleDispatcherOptions {
  scope: RuntimeScope;
  /** Explicit host/operator send activation. Missing/false means no external I/O. */
  enabled?: boolean;
  history: DeliveryHistoryPort;
  authorize(ctx: RuntimeContext): Promise<void>;
  /** Rebuild from current source, registration, policy and preference facts. Null means no longer eligible. */
  current(ctx: RuntimeContext, previous: DeliveryInput): Promise<DeliveryInput | null>;
  resolveDestination(ctx: RuntimeContext, input: DeliveryInput): Promise<Destination | null>;
  /** Resolve both values from the same fresh projection. Undefined selects the separate resolvers. */
  currentAndDestination?(ctx: RuntimeContext, previous: DeliveryInput):
    Promise<{input: DeliveryInput; destination: Destination} | null | undefined>;
  provider(destination: Destination): {kind: string; accountId: string};
  attemptId(ctx: RuntimeContext, operationId: string): string;
  deliver(ctx: RuntimeContext, request: SimpleDeliveryRequest): Promise<SendReceipt | Uncertain>;
  /** Bind/reconcile authenticated early receipts after a provider response. */
  afterObservation?(ctx: RuntimeContext, record: DeliveryRecord): Promise<void>;
  clock?: () => Date;
  operationId?: () => string;
  /** Optional in-process retry only after definite rejection and an actual provider Retry-After. */
  providerRetry?: {maxAttempts: number};
}
type DeliveryRetry = {
  at: number;
  count: number;
  pendingNoSend?: {attempt: DeliveryAttemptStart; observedAt: string};
};

export function snapshotNotificationContext(ctx: RuntimeContext): RuntimeContext {
  const {organizationId, applicationId, environmentId, branchId, actorId} = ctx;
  const snapshot = {organizationId, applicationId, environmentId, ...(branchId !== undefined ? {branchId} : {}), actorId};
  scopeFields(snapshot); identifier(actorId);
  return Object.freeze(snapshot);
}
export function snapshotDeliveryInput(value: DeliveryInput): DeliveryInput {
  const input = JSON.parse(portableJson(value)) as DeliveryInput;
  deliveryKey(input); identifier(input.sourceRevision); identifier(input.template?.key); identifier(input.template?.version);
  if (!input.template.data || typeof input.template.data !== 'object' || Array.isArray(input.template.data)) throw new TypeError('Template data record required');
  parseInstant(input.dueAt); if (input.expiresAt !== undefined) parseInstant(input.expiresAt);
  const freeze = (value: unknown): void => {
    if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  };
  freeze(input);
  return input;
}

/** Supported single-process dispatcher. It stores evidence, never a pending intent/job. */
export class SimpleNotificationDispatcher implements NotificationDispatcher {
  private readonly serial = new InProcessSerial();
  private readonly scope: Readonly<RuntimeScope>;
  private readonly enabled: boolean;
  private readonly retries = new Map<string, DeliveryRetry>();
  constructor(private readonly options: SimpleDispatcherOptions) {
    this.scope = Object.freeze({...options.scope}); scopeFields(this.scope);
    this.enabled = options.enabled === true;
    if (options.providerRetry && (!Number.isSafeInteger(options.providerRetry.maxAttempts) || options.providerRetry.maxAttempts < 1)) throw new TypeError('Explicit positive provider retry policy required');
    this.options = Object.freeze({...options, scope: this.scope,
      ...(options.providerRetry ? {providerRetry: Object.freeze({...options.providerRetry})} : {})});
  }
  private now(): string { return (this.options.clock?.() ?? new Date()).toISOString(); }
  private allowed(input: DeliveryInput, now: string): DeliverySuppression['reason'] | null {
    const time = parseInstant(now);
    if (parseInstant(input.dueAt) > time) return 'not-due';
    if (input.expiresAt && parseInstant(input.expiresAt) <= time) return 'expired';
    return null;
  }
  private destination(input: DeliveryInput, value: Destination | null): value is Destination {
    return !!value && value.applicationId === this.scope.applicationId && value.personId === input.recipientId &&
      value.channel === input.channel && (input.destinationId === undefined || input.destinationId === value.id) &&
      value.enabled === true && value.permission === 'granted';
  }
  /**
   * Read-only history/retry eligibility for a host's zero-send preview. Null is
   * not a reservation or general send authorization: current source, timing,
   * destination, activation and final transport checks remain the host/dispatch's.
   */
  async checkHistoryEligibility(context: RuntimeContext, value: DeliveryInput): Promise<DeliverySuppression | null> {
    const ctx = snapshotNotificationContext(context), input = snapshotDeliveryInput(value);
    assertRuntimeScope(ctx, this.scope); assertRuntimeScope({...input.scope, actorId: ctx.actorId}, this.scope);
    await this.options.authorize(ctx);
    return (await this.historyDecision(ctx, deliveryKey(input))).suppression;
  }
  private async historyDecision(ctx: RuntimeContext, key: string): Promise<{
    suppression: DeliverySuppression | null; retry: DeliveryRetry | undefined;
  }> {
    const previous = await this.options.history.read(ctx, key), retry = this.retries.get(key);
    const suppression: DeliverySuppression | null = retry?.pendingNoSend ||
      (previous.length && (!retry || previous.some(record => record.outcome !== 'failed')))
      ? {state: 'skipped', key, reason: 'already-recorded'}
      : retry && parseInstant(this.now()).getTime() < retry.at ? {state: 'skipped', key, reason: 'not-due'} : null;
    return {suppression, retry};
  }
  private async recordNoSend(ctx: RuntimeContext, key: string): Promise<void> {
    const retry = this.retries.get(key);
    const pending = retry?.pendingNoSend;
    if (!retry || !pending || !this.options.history.observeNoSend) return;
    if (await this.options.history.observeNoSend(ctx, pending.attempt, pending.observedAt)) {
      this.retries.set(key, {at: retry.at, count: retry.count});
    } else {
      this.retries.delete(key);
    }
  }
  /** Settle failed history writes before the work source filters recorded reminders. */
  async repairNoSendHistory(context: RuntimeContext): Promise<void> {
    if (!this.enabled) return;
    const keys = [...this.retries].filter(([, retry]) => retry.pendingNoSend).map(([key]) => key);
    if (!keys.length) return;
    const ctx = snapshotNotificationContext(context);
    assertRuntimeScope(ctx, this.scope);
    await this.options.authorize(ctx);
    const failures: unknown[] = [];
    for (const key of keys) {
      try { await this.serial.run(key, () => this.recordNoSend(ctx, key)); }
      catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Could not repair known no-send history');
  }
  async dispatch(context: RuntimeContext, value: DeliveryInput, signal?: AbortSignal): Promise<DeliveryRecord | DeliverySuppression> {
    const ctx = snapshotNotificationContext(context), original = snapshotDeliveryInput(value), key = deliveryKey(original);
    assertRuntimeScope(ctx, this.scope); assertRuntimeScope({...original.scope, actorId: ctx.actorId}, this.scope);
    await this.options.authorize(ctx);
    const skip = (reason: DeliverySuppression['reason']): DeliverySuppression => ({state: 'skipped', key, reason});
    if (!this.enabled || signal?.aborted) return skip('ineligible');
    return this.serial.run(key, async () => {
      if (signal?.aborted) return skip('ineligible');
      if (this.retries.get(key)?.pendingNoSend) await this.recordNoSend(ctx, key);
      const {suppression, retry} = await this.historyDecision(ctx, key);
      if (suppression) return suppression;
      const projection = await this.options.currentAndDestination?.(ctx, original);
      const current = projection === undefined ? await this.options.current(ctx, original) : projection?.input;
      if (!current) return skip('ineligible');
      const input = snapshotDeliveryInput(current);
      assertRuntimeScope({...input.scope, actorId: ctx.actorId}, this.scope);
      if (deliveryKey(input) !== key) return skip('ineligible');
      const timing = this.allowed(input, this.now()); if (timing) return skip(timing);
      const resolved = projection === undefined ? await this.options.resolveDestination(ctx, input) : projection?.destination;
      const destination = resolved ? {...resolved} : null;
      if (!this.destination(input, destination)) return skip('ineligible');
      const provider = {...this.options.provider(destination)}; identifier(provider.kind); identifier(provider.accountId); identifier(destination.id);
      if (signal?.aborted) return skip('ineligible');
      const operationId = this.options.operationId?.() ?? randomUUID(); identifier(operationId);
      // A failed begin/read-back is visible and must never allow an untracked external send.
      const start = {
        key, operationId, attemptId: this.options.attemptId(ctx, operationId), destinationId: destination.id,
        sourceRevision: input.sourceRevision, providerKind: provider.kind, providerAccountId: provider.accountId, attemptedAt: this.now(),
      };
      const attempt = {...await this.options.history.begin(ctx, start)}; validateAttempt(attempt);
      if (Object.entries(start).some(([key, value]) => attempt[key as keyof typeof start] !== value)) throw new Error('Delivery attempt persistence changed the transport binding');
      if (attempt.outcome !== 'attempting') return attempt;
      // A new attempt consumes the previous retry even if recording its outcome fails.
      this.retries.delete(key);
      const stopBeforeSend = async () => {
        const observedAt = this.now();
        const nextRetry = {at: parseInstant(observedAt).getTime(), count: retry?.count ?? 0};
        if (this.options.history.observeNoSend) {
          // Preserve the proof in this process if saving it also hits a storage error.
          this.retries.set(key, {...nextRetry, pendingNoSend: {attempt: start, observedAt}});
          await this.recordNoSend(ctx, key);
        } else {
          await this.options.history.observe(ctx, attempt.attemptId, {outcome: 'failed', observedAt});
          this.retries.set(key, nextRetry);
        }
        return this.result(ctx, key, attempt.attemptId);
      };
      if (signal?.aborted) return stopBeforeSend();
      let prepared: {input: DeliveryInput; destination: Destination} | undefined;
      try {
        const refreshedProjection = await this.options.currentAndDestination?.(ctx, input);
        const refreshed = refreshedProjection === undefined ? await this.options.current(ctx, input) : refreshedProjection?.input;
        if (refreshed) {
          const latest = snapshotDeliveryInput(refreshed);
          const latestDestination = refreshedProjection === undefined
            ? await this.options.resolveDestination(ctx, latest)
            : refreshedProjection?.destination ?? null;
          if (deliveryKey(latest) === key && latest.sourceRevision === input.sourceRevision && !this.allowed(latest, this.now()) &&
              this.destination(latest, latestDestination) && latestDestination.id === destination.id && !signal?.aborted) {
            prepared = {input: latest, destination: latestDestination};
          }
        }
      } catch (error) {
        try {
          await stopBeforeSend();
        } catch (historyError) {
          throw new AggregateError([error, historyError], 'Could not record a failed preparation before transport');
        }
        throw error;
      }
      if (!prepared) return stopBeforeSend();
      const controller = new AbortController();
      const abort = () => controller.abort(); signal?.addEventListener('abort', abort, {once: true});
      if (signal?.aborted) controller.abort();
      const beforeSend = ():Promise<void> => prepareNotification(true,async()=>{
        if(controller.signal.aborted)throw new NotificationNotSentError('aborted');
        await this.options.authorize(ctx);
        const projection = await this.options.currentAndDestination?.(ctx, input);
        const selected = projection === undefined ? await this.options.resolveDestination(ctx, input) : projection?.destination ?? null;
        if(!this.destination(input,selected)||selected.id!==destination.id)throw new NotificationNotSentError('ineligible');
        const current = projection === undefined ? await this.options.current(ctx, input) : projection?.input;
        if(!current)throw new NotificationNotSentError('ineligible');
        const refreshed=snapshotDeliveryInput(current);
        if(deliveryKey(refreshed)!==key||refreshed.sourceRevision!==input.sourceRevision)throw new NotificationNotSentError('ineligible');
        const binding=this.options.provider(selected);
        if(binding.kind!==attempt.providerKind||binding.accountId!==attempt.providerAccountId)throw new NotificationNotSentError('binding-changed');
        const timing=this.allowed(refreshed,this.now());
        if(timing)throw new NotificationNotSentError(timing==='expired'?'expired':'ineligible');
        if(controller.signal.aborted)throw new NotificationNotSentError('aborted');
      });
      let response: SendReceipt | Uncertain;
      try {
        await beforeSend();
        response = await this.options.deliver(ctx, {input: prepared.input, destination: {...prepared.destination}, attempt, signal: controller.signal,beforeSend});
      } catch (error) {
        if(error instanceof NotificationNotSentError){
          const stopped=await stopBeforeSend();
          if(error.reason==='check-failed')throw error;
          return stopped;
        }
        if (error instanceof ChannelRejectedError && error.status >= 400 && error.status < 500 && error.status !== 408) {
          await this.options.history.observe(ctx, attempt.attemptId, {outcome: 'failed', observedAt: this.now()});
          const count = (retry?.count ?? 0) + 1;
          let at = NaN; try { if (error.retryAt) at = parseInstant(error.retryAt).getTime(); } catch { /* invalid backoff is not retry authority */ }
          if (error.status === 429 && Number.isFinite(at) && at > parseInstant(this.now()).getTime() &&
              this.options.providerRetry && count < this.options.providerRetry.maxAttempts) this.retries.set(key, {at, count});
          else this.retries.delete(key);
        } else {
          this.retries.delete(key);
          await this.options.history.observe(ctx, attempt.attemptId, {outcome: 'uncertain', observedAt: this.now()});
        }
        return this.result(ctx, key, attempt.attemptId);
      } finally { signal?.removeEventListener('abort', abort); }
      this.retries.delete(key);
      await this.options.history.observe(ctx, attempt.attemptId, response.state === 'accepted'
        ? {outcome: 'accepted', observedAt: response.acceptedAt, ...(response.providerMessageId ? {providerMessageId: response.providerMessageId} : {})}
        : {outcome: 'uncertain', observedAt: this.now()});
      const recorded = await this.result(ctx, key, attempt.attemptId);
      await this.options.afterObservation?.(ctx, recorded);
      return this.result(ctx, key, attempt.attemptId);
    });
  }
  private async result(ctx: RuntimeContext, key: string, attemptId: string): Promise<DeliveryRecord> {
    const record = (await this.options.history.read(ctx, key)).find(value => value.attemptId === attemptId);
    if (!record) throw new Error('Delivery result persistence unconfirmed');
    return record;
  }
}
