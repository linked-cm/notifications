import {createHash} from 'node:crypto';
import type {ExpressionNode} from '@_linked/core/expressions/ExpressionNode';
import type {RuntimeContext} from '../../contracts/context.js';
import type {DeliveryAttemptLookup, DeliveryAttemptStart, DeliveryHistoryPort, DeliveryObservation, DeliveryRecord} from '../../contracts/dispatch.js';
import {scopeFields, scopedRecordId, parseInstant} from '../../modelValues.js';
import {DeliveryAttempt} from '../../shapes/models.js';
import {NotificationModelProvider} from '../models.js';
import {advanceDelivery, assertStoredScope, identifier, InProcessSerial, validateAttempt} from './historyValues.js';
import {snapshotNotificationContext} from './SimpleNotificationDispatcher.js';

interface ScopeQuery {
  organizationId: {equals(value: string): ExpressionNode}; applicationId: {equals(value: string): ExpressionNode};
  environmentId: {equals(value: string): ExpressionNode}; branchId: {equals(value: string): ExpressionNode};
}
interface AttemptRow {
  id: string; idempotencyKey: string; sourceRevision: string; destinationId: string;
  operationId: string; providerKind: string; providerAccountId: string; startedAt: Date;
  state: DeliveryRecord['outcome']; receiptObservedAt?: Date; providerReceiptId?: string;
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
// One process, one canonical dataset object per physical private binding. Sharing
// this coordinator across history instances also covers HTTP/callback writers.
const coordinators = new WeakMap<object, InProcessSerial>();

/** Private product delivery evidence. No pending work, queue, ownership, marker or lease records. */
export class GraphDeliveryHistory extends NotificationModelProvider implements DeliveryHistoryPort {
  private coordinator(): InProcessSerial {
    let serial = coordinators.get(this.binding.dataset);
    if (!serial) { serial = new InProcessSerial(); coordinators.set(this.binding.dataset, serial); }
    return serial;
  }
  private attemptMutationKey(ctx: RuntimeContext, attemptId: string): string {
    return JSON.stringify(['attempt', scopeFields(ctx), attemptId]);
  }
  private receiptMutationKey(ctx: RuntimeContext, record: DeliveryRecord, providerMessageId: string): string {
    return JSON.stringify(['provider-receipt', scopeFields(ctx), record.providerKind, record.providerAccountId, providerMessageId]);
  }
  attemptId(ctx: RuntimeContext, operationId: string): string {
    identifier(operationId);
    return scopedRecordId(this.binding.dataRoot, ctx, 'delivery-history-attempt', hash(operationId));
  }
  private scope(p: ScopeQuery, ctx: RuntimeContext): ExpressionNode {
    const s = scopeFields(ctx);
    return p.organizationId.equals(s.organizationId).and(p.applicationId.equals(s.applicationId))
      .and(p.environmentId.equals(s.environmentId)).and(p.branchId.equals(s.branchId));
  }
  private record(ctx: RuntimeContext, row: AttemptRow): DeliveryRecord {
    assertStoredScope(ctx, row);
    const record: DeliveryRecord = {
      key: row.idempotencyKey, attemptId: row.id, operationId: row.operationId,
      destinationId: row.destinationId, sourceRevision: row.sourceRevision,
      providerKind: row.providerKind, providerAccountId: row.providerAccountId,
      attemptedAt: row.startedAt.toISOString(), outcome: row.state,
      ...(row.receiptObservedAt ? {observedAt: row.receiptObservedAt.toISOString()} : {}),
      ...(row.providerReceiptId ? {providerMessageId: row.providerReceiptId} : {}),
    };
    validateAttempt(record);
    if (!['attempting', 'accepted', 'delivered', 'failed', 'uncertain'].includes(record.outcome)) throw new Error('Invalid stored delivery outcome');
    return record;
  }
  private async one(ctx: RuntimeContext, id: string): Promise<DeliveryRecord | null> {
    const row = await DeliveryAttempt.selectAll().where(p => this.scope(p, ctx).and(p.equals({id}))).one().exec(this.binding.dataset);
    if(row===null)return null;
    if(!row)throw new Error('Delivery history read unconfirmed');
    return this.record(ctx,row as unknown as AttemptRow);
  }
  async read(context: RuntimeContext, key: string): Promise<readonly DeliveryRecord[]> {
    const ctx = snapshotNotificationContext(context);
    await this.check(ctx, 'read'); identifier(key);
    const rows = await DeliveryAttempt.selectAll().where(p => this.scope(p, ctx).and(p.idempotencyKey.equals(key))).exec(this.binding.dataset);
    return rows.map(row => this.record(ctx, row as unknown as AttemptRow));
  }
  /** Advisory poll read. Every key is covered in bounded graph queries. */
  async readMany(context: RuntimeContext, keys: readonly string[]): Promise<readonly DeliveryRecord[]> {
    const ctx = snapshotNotificationContext(context);
    if (!Array.isArray(keys)) throw new TypeError('Delivery history keys must be an array');
    const unique = new Set<string>();
    for (const key of keys) {
      identifier(key);
      unique.add(key);
    }
    await this.check(ctx, 'read');
    const requested = [...unique], records: DeliveryRecord[] = [];
    const attempts = new Set<string>();
    const queryBatchSize = 128;
    for (let index = 0; index < requested.length; index += queryBatchSize) {
      const chunk = requested.slice(index, index + queryBatchSize);
      const membership = new Set(chunk);
      const rows = await DeliveryAttempt.selectAll().where(p => this.scope(p, ctx).and(p.idempotencyKey.oneOf(chunk))).exec(this.binding.dataset);
      await this.check(ctx, 'read');
      for (const row of rows) {
        const record = this.record(ctx, row as unknown as AttemptRow);
        if (!membership.has(record.key) || attempts.has(record.attemptId)) throw new Error('Delivery history batch binding mismatch');
        attempts.add(record.attemptId);
        records.push(record);
      }
    }
    return records;
  }
  async find(context: RuntimeContext, value: DeliveryAttemptLookup): Promise<readonly DeliveryRecord[]> {
    const ctx = snapshotNotificationContext(context), lookup = {...value};
    await this.check(ctx, 'read'); identifier(lookup.providerKind); identifier(lookup.providerAccountId);
    if (lookup.operationId !== undefined) identifier(lookup.operationId);
    if (lookup.providerMessageId !== undefined) identifier(lookup.providerMessageId);
    if (lookup.operationId === undefined && lookup.providerMessageId === undefined) throw new TypeError('Receipt identifier required');
    const rows = await DeliveryAttempt.selectAll().where(p => {
      let expression = this.scope(p, ctx).and(p.idempotencyKey.equals('').not()).and(p.providerKind.equals(lookup.providerKind)).and(p.providerAccountId.equals(lookup.providerAccountId));
      if (lookup.operationId !== undefined) expression = expression.and(p.operationId.equals(lookup.operationId));
      if (lookup.providerMessageId !== undefined) expression = expression.and(p.providerReceiptId.equals(lookup.providerMessageId));
      return expression;
    }).exec(this.binding.dataset);
    return rows.map(row => this.record(ctx, row as unknown as AttemptRow));
  }
  async begin(context: RuntimeContext, input: DeliveryAttemptStart): Promise<DeliveryRecord> {
    const ctx = snapshotNotificationContext(context);
    const {key, attemptId, operationId, destinationId, sourceRevision, providerKind, providerAccountId, attemptedAt} = input;
    const attempt: DeliveryAttemptStart = {key, attemptId, operationId, destinationId, sourceRevision, providerKind, providerAccountId,
      attemptedAt: parseInstant(attemptedAt).toISOString()};
    validateAttempt(attempt);
    await this.check(ctx, 'write');
    if (attempt.attemptId !== this.attemptId(ctx, attempt.operationId)) throw new Error('Delivery attempt identifier does not match the trusted binding');
    return this.coordinator().run(this.attemptMutationKey(ctx, attempt.attemptId), async () => {
      await this.check(ctx, 'write');
      const existing = await this.one(ctx, attempt.attemptId);
      if (existing) {
        if (Object.entries(attempt).some(([key, value]) => existing[key as keyof DeliveryAttemptStart] !== value)) throw new Error('Delivery attempt identity conflict');
        return existing;
      }
      await DeliveryAttempt.create({...scopeFields(ctx), idempotencyKey: attempt.key, sourceRevision: attempt.sourceRevision,
        destinationId: attempt.destinationId, operationId: attempt.operationId, providerKind: attempt.providerKind,
        providerAccountId: attempt.providerAccountId, startedAt: parseInstant(attempt.attemptedAt), state: 'attempting', actorId: ctx.actorId,
      }).withId(attempt.attemptId).exec(this.binding.dataset);
      const saved = await this.one(ctx, attempt.attemptId);
      if (!saved || Object.entries(attempt).some(([key, value]) => saved[key as keyof DeliveryAttemptStart] !== value) || saved.outcome !== 'attempting') throw new Error('Delivery attempt persistence unconfirmed');
      return saved;
    });
  }
  async observe(context: RuntimeContext, attemptId: string, observation: DeliveryObservation): Promise<void> {
    await this.observeAttempt(context, attemptId, observation);
  }

  async observeNoSend(context: RuntimeContext, attempt: DeliveryAttemptStart, observedAt: string): Promise<boolean> {
    const {key, attemptId, operationId, destinationId, sourceRevision, providerKind, providerAccountId, attemptedAt} = attempt;
    const expected = {key, attemptId, operationId, destinationId, sourceRevision, providerKind, providerAccountId, attemptedAt};
    validateAttempt(expected);
    parseInstant(observedAt);
    return this.observeAttempt(context, attemptId, {outcome: 'failed', observedAt}, expected);
  }

  private async observeAttempt(context: RuntimeContext, attemptId: string, observation: DeliveryObservation,
    expectedNoSend?: DeliveryAttemptStart): Promise<boolean> {
    const ctx = snapshotNotificationContext(context);
    const snapshot = {...observation}; identifier(attemptId);
    const retryable = (record: DeliveryRecord, expected: DeliveryAttemptStart) =>
      !record.providerMessageId && (record.outcome === 'attempting' || record.outcome === 'failed') &&
      Object.entries(expected).every(([field, value]) => record[field as keyof DeliveryAttemptStart] === value);
    await this.check(ctx, 'write');
    return this.coordinator().run(this.attemptMutationKey(ctx, attemptId), async () => {
      await this.check(ctx, 'write');
      const current = await this.one(ctx, attemptId);
      if (expectedNoSend) {
        if (!current || !retryable(current, expectedNoSend)) return false;
        if (current.outcome === 'failed') return true;
      }
      if (!current || current.attemptId !== attemptId) throw new Error('Delivery attempt unavailable');
      const next = advanceDelivery(current, snapshot);
      const save = async (): Promise<void> => {
        await this.check(ctx, 'write');
        await DeliveryAttempt.update({state: next.outcome,
          ...(next.observedAt ? {receiptObservedAt: parseInstant(next.observedAt)} : {}),
          ...(next.providerMessageId ? {providerReceiptId: next.providerMessageId} : {}),
        }).where(p => {
          const attempt = this.scope(p, ctx).and(p.equals({id: attemptId})).and(p.operationId.equals(current.operationId));
          return expectedNoSend ? attempt.and(p.state.equals(current.outcome)) : attempt;
        })
          .exec(this.binding.dataset);
      };
      const providerMessageId = next.providerMessageId;
      if (!providerMessageId) {
        await save();
        if (expectedNoSend) {
          // A resolved graph update may have matched no rows. Keep the in-process proof until the transition is confirmed.
          const saved = await this.one(ctx, attemptId);
          if (saved && !retryable(saved, expectedNoSend)) return false;
          if (saved?.outcome !== 'failed') throw new Error('Delivery no-send persistence unconfirmed');
        }
        return true;
      }
      // Other attempts can progress independently. Writers claiming the same
      // provider receipt must prove ownership under the same narrower lock.
      await this.coordinator().run(this.receiptMutationKey(ctx, current, providerMessageId), async () => {
        const binding = {providerKind: current.providerKind, providerAccountId: current.providerAccountId};
        const [operations, owners] = await Promise.all([
          this.find(ctx, {...binding, operationId: current.operationId}),
          this.find(ctx, {...binding, providerMessageId}),
        ]);
        if (operations.length !== 1 || operations[0]!.attemptId !== current.attemptId || operations[0]!.operationId !== current.operationId ||
            operations[0]!.providerKind !== binding.providerKind || operations[0]!.providerAccountId !== binding.providerAccountId) throw new Error('Delivery operation binding ambiguous');
        if (owners.some(owner => owner.attemptId !== current.attemptId) || owners.length > 1) throw new Error('Delivery provider identifier already bound');
        await save();
      });
      return true;
    });
  }
}
