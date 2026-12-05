import type {DeliveryAttemptStart, DeliveryObservation, DeliveryRecord} from '../../contracts/dispatch.js';
import {parseInstant} from '../../modelValues.js';
import {scopeFields} from '../../modelValues.js';
import type {RuntimeContext} from '../../contracts/context.js';

/** Read-back consistency check; query predicates and host authorization remain mandatory. */
export function assertStoredScope(ctx: RuntimeContext, row: unknown): void {
  if (!row || typeof row !== 'object') throw new Error('Notification scope unavailable');
  const expected = scopeFields(ctx), values = row as Record<string, unknown>;
  if (Object.entries(expected).some(([key, value]) => values[key] !== value)) throw new Error('Notification stored scope mismatch');
}

export function identifier(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('Opaque notification identifier required');
}

export function validateAttempt(value: DeliveryAttemptStart): void {
  for (const field of ['key', 'attemptId', 'operationId', 'destinationId', 'sourceRevision', 'providerKind', 'providerAccountId'] as const) identifier(value[field]);
  parseInstant(value.attemptedAt);
}

export function validateObservation(value: DeliveryObservation): void {
  if (!['accepted', 'delivered', 'failed', 'uncertain'].includes(value.outcome)) throw new TypeError('Invalid delivery observation');
  parseInstant(value.observedAt);
  if (value.providerMessageId !== undefined) identifier(value.providerMessageId);
}

/** A late HTTP acceptance must not overwrite an earlier terminal provider callback. */
export function advanceDelivery(record: DeliveryRecord, observation: DeliveryObservation): DeliveryRecord {
  validateObservation(observation);
  if (record.providerMessageId && observation.providerMessageId && record.providerMessageId !== observation.providerMessageId) {
    throw new Error('Delivery provider identifier conflict');
  }
  const providerMessageId = record.providerMessageId ?? observation.providerMessageId;
  const withId = {...record, ...(providerMessageId ? {providerMessageId} : {})};
  if (record.outcome === 'delivered') {
    if (observation.outcome !== 'delivered' || (record.observedAt && parseInstant(observation.observedAt) < parseInstant(record.observedAt))) return withId;
  } else if (record.outcome === 'failed') {
    if (!['failed','delivered'].includes(observation.outcome) || (record.observedAt && parseInstant(observation.observedAt) < parseInstant(record.observedAt))) return withId;
  } else if (record.outcome === 'accepted' && observation.outcome === 'uncertain') return withId;
  return {...withId, outcome: observation.outcome, observedAt: observation.observedAt};
}

/** Only serializes calls inside the designated process; this is not a graph lock or lease. */
export class InProcessSerial {
  private readonly pending = new Map<string, Promise<unknown>>();
  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.pending.get(key) ?? Promise.resolve();
    const result = previous.then(work, work);
    const tail = result.catch(() => undefined);
    this.pending.set(key, tail);
    void tail.then(() => { if (this.pending.get(key) === tail) this.pending.delete(key); });
    return result;
  }
}
