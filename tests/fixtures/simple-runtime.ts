import type {RuntimeContext} from '../../src/contracts/context.js';
import type {DeliveryAttemptLookup, DeliveryAttemptStart, DeliveryHistoryPort, DeliveryObservation, DeliveryRecord} from '../../src/contracts/dispatch.js';
import type {DeliveryReceiptStore, StoredDeliveryReceipt} from '../../src/backend/simple/SimpleReceiptLedger.js';
import type {ProviderBinding, ProviderReceiptEvent} from '../../src/backend/channels/receiptTypes.js';
import {advanceDelivery} from '../../src/backend/simple/historyValues.js';

const scope = (ctx: RuntimeContext) => JSON.stringify([ctx.organizationId, ctx.applicationId, ctx.environmentId, ctx.branchId ?? null]);
const clone = <T>(value: T): T => structuredClone(value);
export interface FixtureHistoryState {attempts: Map<string, {scope: string; record: DeliveryRecord}>}
/** Test-only persistence fixture. Reusing its state models reconstruction, not a real graph/process proof. */
export class FixtureHistory implements DeliveryHistoryPort {
  readonly state: FixtureHistoryState;
  constructor(state: FixtureHistoryState = {attempts: new Map()}) { this.state = state; }
  async read(ctx: RuntimeContext, key: string): Promise<readonly DeliveryRecord[]> {
    return [...this.state.attempts.values()].filter(value => value.scope === scope(ctx) && value.record.key === key).map(value => clone(value.record));
  }
  async find(ctx: RuntimeContext, lookup: DeliveryAttemptLookup): Promise<readonly DeliveryRecord[]> {
    return [...this.state.attempts.values()].filter(value => value.scope === scope(ctx) && value.record.providerKind === lookup.providerKind &&
      value.record.providerAccountId === lookup.providerAccountId && (lookup.operationId === undefined || value.record.operationId === lookup.operationId) &&
      (lookup.providerMessageId === undefined || value.record.providerMessageId === lookup.providerMessageId)).map(value => clone(value.record));
  }
  async begin(ctx: RuntimeContext, value: DeliveryAttemptStart): Promise<DeliveryRecord> {
    if (this.state.attempts.has(value.attemptId)) throw new Error('Fixture duplicate attempt');
    const record: DeliveryRecord = {...clone(value), outcome: 'attempting'};
    this.state.attempts.set(value.attemptId, {scope: scope(ctx), record}); return clone(record);
  }
  async observeNoSend(ctx: RuntimeContext, attempt: DeliveryAttemptStart, observedAt: string): Promise<boolean> {
    const value = this.state.attempts.get(attempt.attemptId);
    if (!value || value.scope !== scope(ctx) || value.record.providerMessageId ||
        (value.record.outcome !== 'attempting' && value.record.outcome !== 'failed') ||
        Object.entries(attempt).some(([field, expected]) => value.record[field as keyof DeliveryAttemptStart] !== expected)) return false;
    if (value.record.outcome === 'attempting') {
      await this.observe(ctx, attempt.attemptId, {outcome: 'failed', observedAt});
    }
    return true;
  }
  async observe(ctx: RuntimeContext, id: string, observation: DeliveryObservation): Promise<void> {
    const value = this.state.attempts.get(id);
    if (!value || value.scope !== scope(ctx)) throw new Error('Fixture attempt unavailable');
    value.record = advanceDelivery(value.record, observation);
  }
}
export class FixtureReceipts implements DeliveryReceiptStore {
  readonly values = new Map<string, {scope: string; receipt: StoredDeliveryReceipt}>();
  async find(ctx:RuntimeContext,provider:ProviderBinding,eventId:string):Promise<StoredDeliveryReceipt|null>{
    const value=this.values.get(JSON.stringify([scope(ctx),provider,eventId]));return value?clone(value.receipt):null;
  }
  async save(ctx: RuntimeContext, provider: ProviderBinding, event: ProviderReceiptEvent): Promise<StoredDeliveryReceipt> {
    const id = JSON.stringify([scope(ctx), provider, event.eventId]), previous = this.values.get(id);
    if (previous) {
      if (JSON.stringify(previous.receipt.event) !== JSON.stringify(event)) throw new Error('Receipt event conflict');
      return clone(previous.receipt);
    }
    const receipt: StoredDeliveryReceipt = {id, event: clone(event), provider: clone(provider), applied: false};
    this.values.set(id, {scope: scope(ctx), receipt}); return clone(receipt);
  }
  async pending(ctx: RuntimeContext, provider: ProviderBinding): Promise<readonly StoredDeliveryReceipt[]> {
    return [...this.values.values()].filter(value => value.scope === scope(ctx) && !value.receipt.applied &&
      value.receipt.provider.kind === provider.kind && value.receipt.provider.accountId === provider.accountId).map(value => clone(value.receipt));
  }
  async applied(ctx: RuntimeContext, id: string): Promise<void> {
    const value = this.values.get(id); if (!value || value.scope !== scope(ctx)) throw new Error('Fixture receipt unavailable');
    value.receipt.applied = true;
  }
}
