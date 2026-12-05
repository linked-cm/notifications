import {createHash} from 'node:crypto';
import type {ExpressionNode} from '@_linked/core/expressions/ExpressionNode';
import type {RuntimeContext, RuntimeScope} from '../../contracts/context.js';
import type {DeliveryHistoryPort, DeliveryObservation, DeliveryRecord} from '../../contracts/dispatch.js';
import {assertRuntimeScope, parseInstant, scopedRecordId, scopeFields} from '../../modelValues.js';
import {NotificationReceipt, DeliveryAttempt} from '../../shapes/models.js';
import {NotificationModelProvider} from '../models.js';
import type {ProviderBinding, ProviderReceiptEvent, RawProviderCallback, ReceiptVerifier} from '../channels/receiptTypes.js';
import {CallbackAuthenticationError} from '../channels/receiptVerifiers.js';
import {assertStoredScope, identifier, InProcessSerial} from './historyValues.js';
import {snapshotNotificationContext} from './SimpleNotificationDispatcher.js';

export interface StoredDeliveryReceipt {
  id: string; event: ProviderReceiptEvent; provider: ProviderBinding; applied: boolean;
}
export interface DeliveryReceiptStore {
  /** Read immutable provider facts before a batch mutates either receipts or delivery history. */
  find(ctx: RuntimeContext, provider: ProviderBinding, eventId: string): Promise<StoredDeliveryReceipt|null>;
  save(ctx: RuntimeContext, provider: ProviderBinding, event: ProviderReceiptEvent): Promise<StoredDeliveryReceipt>;
  pending(ctx: RuntimeContext, provider: ProviderBinding): Promise<readonly StoredDeliveryReceipt[]>;
  applied(ctx: RuntimeContext, receiptId: string, attemptId: string): Promise<void>;
}
interface ScopeQuery {
  organizationId: {equals(value: string): ExpressionNode}; applicationId: {equals(value: string): ExpressionNode};
  environmentId: {equals(value: string): ExpressionNode}; branchId: {equals(value: string): ExpressionNode};
}
interface ReceiptRow {
  id: string; eventId: string; operationId?: string; providerReceiptId?: string;
  state: ProviderReceiptEvent['state']; observedAt: Date; providerKind: string; providerAccountId: string; processingState: string;
}
function eventSnapshot(value: ProviderReceiptEvent): ProviderReceiptEvent {
  const {eventId, operationId, providerMessageId, state, observedAt} = value;
  identifier(eventId);
  if (operationId !== undefined) identifier(operationId);
  if (providerMessageId !== undefined) identifier(providerMessageId);
  if (operationId === undefined && providerMessageId === undefined) throw new TypeError('Receipt correlation identifier required');
  if (!['accepted', 'delivered', 'failed', 'uncertain'].includes(state)) throw new TypeError('Invalid provider receipt outcome');
  const instant = parseInstant(observedAt).toISOString();
  return {eventId, state, observedAt: instant, ...(operationId !== undefined ? {operationId} : {}), ...(providerMessageId !== undefined ? {providerMessageId} : {})};
}
function providerSnapshot(value: ProviderBinding): ProviderBinding {
  const {kind, accountId} = value; identifier(kind); identifier(accountId); return {kind, accountId};
}
function receiptSnapshot(value:StoredDeliveryReceipt):StoredDeliveryReceipt{
  const {id,event,provider,applied}=value;identifier(id);
  if(typeof applied!=='boolean')throw new TypeError('Receipt processing status required');
  return Object.freeze({id,event:Object.freeze(eventSnapshot(event)),provider:Object.freeze(providerSnapshot(provider)),applied});
}
function sameReceipt(stored:StoredDeliveryReceipt,provider:ProviderBinding,event:ProviderReceiptEvent):boolean{
  return stored.provider.kind===provider.kind&&stored.provider.accountId===provider.accountId&&JSON.stringify(stored.event)===JSON.stringify(event);
}
/** Refuse whole ambiguous association components, never select the first pair. */
function ambiguousAssociations(events: readonly ProviderReceiptEvent[]): (event: ProviderReceiptEvent) => boolean {
  const operations = new Map<string, Set<string>>(), messages = new Map<string, Set<string>>();
  for (const {operationId, providerMessageId} of events) {
    if (operationId === undefined || providerMessageId === undefined) continue;
    if (!operations.has(operationId)) operations.set(operationId, new Set());
    if (!messages.has(providerMessageId)) messages.set(providerMessageId, new Set());
    operations.get(operationId)!.add(providerMessageId); messages.get(providerMessageId)!.add(operationId);
  }
  const badOperations = new Set([...operations].filter(([,ids]) => ids.size > 1).map(([id]) => id));
  const badMessages = new Set([...messages].filter(([,ids]) => ids.size > 1).map(([id]) => id));
  let changed = true;
  while (changed) {
    const before = badOperations.size + badMessages.size;
    for (const id of badOperations) for (const message of operations.get(id) ?? []) badMessages.add(message);
    for (const id of badMessages) for (const operation of messages.get(id) ?? []) badOperations.add(operation);
    changed = before !== badOperations.size + badMessages.size;
  }
  return event => (event.operationId !== undefined && badOperations.has(event.operationId)) ||
    (event.providerMessageId !== undefined && badMessages.has(event.providerMessageId));
}

/** Minimal authenticated provider facts only; no raw callback body or pending notification queue. */
export class GraphDeliveryReceiptStore extends NotificationModelProvider implements DeliveryReceiptStore {
  private readonly serial = new InProcessSerial();
  private scope(p: ScopeQuery, ctx: RuntimeContext): ExpressionNode {
    const s = scopeFields(ctx);
    return p.organizationId.equals(s.organizationId).and(p.applicationId.equals(s.applicationId))
      .and(p.environmentId.equals(s.environmentId)).and(p.branchId.equals(s.branchId));
  }
  private record(ctx: RuntimeContext, row: ReceiptRow): StoredDeliveryReceipt {
    assertStoredScope(ctx, row);
    return {id: row.id, provider: {kind: row.providerKind, accountId: row.providerAccountId}, applied: row.processingState === 'applied',
      event: eventSnapshot({eventId: row.eventId, state: row.state, observedAt: row.observedAt.toISOString(),
        ...(row.operationId ? {operationId: row.operationId} : {}), ...(row.providerReceiptId ? {providerMessageId: row.providerReceiptId} : {})})};
  }
  private id(ctx:RuntimeContext,provider:ProviderBinding,eventId:string):string{
    return scopedRecordId(this.binding.dataRoot,ctx,'delivery-receipt',createHash('sha256').update(JSON.stringify([provider.kind,provider.accountId,eventId])).digest('hex'));
  }
  async find(context:RuntimeContext,binding:ProviderBinding,eventId:string):Promise<StoredDeliveryReceipt|null>{
    const ctx=snapshotNotificationContext(context),provider=providerSnapshot(binding);identifier(eventId);
    await this.check(ctx,'read');
    const id=this.id(ctx,provider,eventId);
    const row=await NotificationReceipt.selectAll().where(p=>this.scope(p,ctx).and(p.equals({id}))).one().exec(this.binding.dataset);
    if(row===null)return null;
    if(!row)throw new Error('Receipt lookup unconfirmed');
    const stored=this.record(ctx,row as unknown as ReceiptRow);
    if(stored.id!==id||stored.provider.kind!==provider.kind||stored.provider.accountId!==provider.accountId||stored.event.eventId!==eventId)throw new Error('Receipt lookup binding conflict');
    return stored;
  }
  async save(context: RuntimeContext, binding: ProviderBinding, value: ProviderReceiptEvent): Promise<StoredDeliveryReceipt> {
    const ctx = snapshotNotificationContext(context), provider = providerSnapshot(binding), event = eventSnapshot(value);
    await this.check(ctx, 'write');
    const id = this.id(ctx,provider,event.eventId);
    return this.serial.run(id, async () => {
      const previous = await NotificationReceipt.selectAll().where(p => this.scope(p, ctx).and(p.equals({id}))).one().exec(this.binding.dataset);
      if (previous!==null) {
        const stored = this.record(ctx, previous as unknown as ReceiptRow);
        if (JSON.stringify(stored.event) !== JSON.stringify(event) || stored.provider.kind !== provider.kind || stored.provider.accountId !== provider.accountId) throw new Error('Provider receipt identifier conflict');
        return stored;
      }
      await NotificationReceipt.create({...scopeFields(ctx), providerKind: provider.kind, providerAccountId: provider.accountId,
        eventId: event.eventId, operationId: event.operationId ?? '', providerReceiptId: event.providerMessageId ?? '',
        state: event.state, observedAt: parseInstant(event.observedAt), processingState: 'unmatched',
      }).withId(id).exec(this.binding.dataset);
      const saved = await NotificationReceipt.selectAll().where(p => this.scope(p, ctx).and(p.equals({id}))).one().exec(this.binding.dataset);
      if (!saved) throw new Error('Receipt persistence unconfirmed');
      const canonical = this.record(ctx, saved as unknown as ReceiptRow);
      if (canonical.id !== id || canonical.provider.kind !== provider.kind || canonical.provider.accountId !== provider.accountId ||
          JSON.stringify(canonical.event) !== JSON.stringify(event)) throw new Error('Receipt persistence changed the authenticated event');
      return canonical;
    });
  }
  async pending(context: RuntimeContext, binding: ProviderBinding): Promise<readonly StoredDeliveryReceipt[]> {
    const ctx = snapshotNotificationContext(context), provider = providerSnapshot(binding);
    await this.check(ctx, 'read');
    const rows = await NotificationReceipt.selectAll().where(p => this.scope(p, ctx).and(p.providerKind.equals(provider.kind))
      .and(p.providerAccountId.equals(provider.accountId)).and(p.processingState.equals('unmatched'))).exec(this.binding.dataset);
    return rows.map(row => this.record(ctx, row as unknown as ReceiptRow));
  }
  async applied(context: RuntimeContext, receiptId: string, attemptId: string): Promise<void> {
    const ctx = snapshotNotificationContext(context); identifier(receiptId); identifier(attemptId);
    await this.check(ctx, 'write');
    const receipt = await NotificationReceipt.selectAll().where(p => this.scope(p, ctx).and(p.equals({id: receiptId}))).one().exec(this.binding.dataset);
    const attempt = await DeliveryAttempt.selectAll().where(p => this.scope(p, ctx).and(p.equals({id: attemptId}))).one().exec(this.binding.dataset);
    if (receipt) assertStoredScope(ctx, receipt); if (attempt) assertStoredScope(ctx, attempt);
    if (!receipt || !attempt || receipt.providerKind !== attempt.providerKind || receipt.providerAccountId !== attempt.providerAccountId ||
        (receipt.operationId && receipt.operationId !== attempt.operationId) || (receipt.providerReceiptId && receipt.providerReceiptId !== attempt.providerReceiptId)) throw new Error('Receipt attempt correlation unavailable');
    await NotificationReceipt.update({processingState: 'applied', attempt: {id: attemptId}})
      .where(p => this.scope(p, ctx).and(p.equals({id: receiptId}))).exec(this.binding.dataset);
  }
}

export interface SimpleReceiptLedgerOptions {
  scope: RuntimeScope; history: DeliveryHistoryPort; receipts: DeliveryReceiptStore;
  /** Authenticated callback/automation admission, separate from provider signature validation. */
  authorize(ctx: RuntimeContext): Promise<void>;
}
const receiptCoordinators = new WeakMap<DeliveryReceiptStore, InProcessSerial>();
export class SimpleReceiptLedger {
  private readonly scope: Readonly<RuntimeScope>;
  private readonly serial: InProcessSerial;
  constructor(private readonly options: SimpleReceiptLedgerOptions) {
    this.scope = Object.freeze({...options.scope}); scopeFields(this.scope);
    this.options = Object.freeze({...options, scope: this.scope});
    let serial = receiptCoordinators.get(options.receipts);
    if (!serial) { serial = new InProcessSerial(); receiptCoordinators.set(options.receipts, serial); }
    this.serial = serial;
  }
  async handle(context: RuntimeContext, binding: ProviderBinding, verifier: ReceiptVerifier, callback: RawProviderCallback): Promise<{stored: number; applied: number; unmatched: number}> {
    const ctx = snapshotNotificationContext(context), provider = providerSnapshot(binding);
    const {body, rawBody, headers} = callback;
    const raw = {body, headers: {...headers}, ...(rawBody === undefined ? {} : {rawBody: Uint8Array.from(rawBody)})};
    assertRuntimeScope(ctx, this.scope); await this.options.authorize(ctx);
    if (verifier.providerAccountId !== provider.accountId) throw new CallbackAuthenticationError();
    const verified = await verifier.verify(raw);
    // Snapshot/validate all duplicates before any graph or history mutation.
    const unique=new Map<string,ProviderReceiptEvent>();
    for(const value of verified){
      const event=Object.freeze(eventSnapshot(value)),previous=unique.get(event.eventId);
      if(previous&&JSON.stringify(previous)!==JSON.stringify(event))throw new Error('Provider receipt identifier conflict');
      unique.set(event.eventId,event);
    }
    const events=[...unique.values()];
    return this.serial.run(JSON.stringify([scopeFields(ctx),provider]),async()=>{
      // One process owns this binding. Batch admission and existing-ID checks stay
      // serialized with save/apply; there is no distributed graph claim or lease.
      for(const event of events){
        const previous=await this.options.receipts.find(ctx,provider,event.eventId);
        if(previous!==null&&!sameReceipt(receiptSnapshot(previous),provider,event))throw new Error('Provider receipt identifier conflict');
      }
      const pending = (await this.options.receipts.pending(ctx,provider)).map(receiptSnapshot);
      const ambiguous = ambiguousAssociations([...events, ...pending.filter(value =>
        value.provider.kind === provider.kind && value.provider.accountId === provider.accountId).map(value => value.event)]);
      if (events.some(ambiguous)) throw new Error('Provider receipt association conflict');
      let applied=0;
      for(const event of events){
        const stored=receiptSnapshot(await this.options.receipts.save(ctx,provider,event));
        if(!sameReceipt(stored,provider,event))throw new Error('Receipt persistence changed the authenticated event');
        if(await this.apply(ctx,stored,provider))applied++;
      }
      return {stored:events.length,applied,unmatched:events.length-applied};
    });
  }
  async reconcilePending(context: RuntimeContext, binding: ProviderBinding): Promise<{applied: number; unmatched: number}> {
    const ctx = snapshotNotificationContext(context), provider = providerSnapshot(binding);
    assertRuntimeScope(ctx, this.scope); await this.options.authorize(ctx);
    return this.serial.run(JSON.stringify([scopeFields(ctx),provider]),async()=>{
      const pending=(await this.options.receipts.pending(ctx,provider)).map(receiptSnapshot);let applied=0;
      const ambiguous = ambiguousAssociations(pending.filter(value => value.provider.kind === provider.kind &&
        value.provider.accountId === provider.accountId).map(value => value.event));
      for(const receipt of pending)if(!ambiguous(receipt.event)&&await this.apply(ctx,receipt,provider))applied++;
      return {applied,unmatched:pending.length-applied};
    });
  }
  private apply(ctx: RuntimeContext, receipt: StoredDeliveryReceipt, expected: ProviderBinding): Promise<boolean> {
    if (receipt.provider.kind !== expected.kind || receipt.provider.accountId !== expected.accountId) return Promise.resolve(false);
    if(receipt.applied)return Promise.resolve(true);
    return (async () => {
      const attempt = await this.correlate(ctx, receipt);
      if (!attempt) return false;
      const observation: DeliveryObservation = {outcome: receipt.event.state, observedAt: receipt.event.observedAt,
        ...(receipt.event.providerMessageId !== undefined ? {providerMessageId: receipt.event.providerMessageId} : {})};
      await this.options.history.observe(ctx, attempt.attemptId, observation);
      await this.options.receipts.applied(ctx, receipt.id, attempt.attemptId);
      return true;
    })();
  }
  private async correlate(ctx: RuntimeContext, receipt: StoredDeliveryReceipt): Promise<DeliveryRecord|null> {
    const binding = {providerKind: receipt.provider.kind, providerAccountId: receipt.provider.accountId};
    const {operationId, providerMessageId} = receipt.event;
    // An authenticated operation is known before transport. It can establish the
    // first provider message ID even if the HTTP response is permanently lost.
    // Never use a partial match to override an existing binding or ambiguity.
    if (operationId !== undefined && providerMessageId !== undefined) {
      const operations = await this.options.history.find(ctx, {...binding, operationId});
      if (operations.length !== 1) return null;
      const attempt = Object.freeze({...operations[0]!});
      if (attempt.providerKind !== binding.providerKind || attempt.providerAccountId !== binding.providerAccountId ||
          attempt.operationId !== operationId || (attempt.providerMessageId !== undefined && attempt.providerMessageId !== providerMessageId)) return null;
      const owners = await this.options.history.find(ctx, {...binding, providerMessageId});
      if (owners.length > 1 || (owners.length === 1 &&
          (owners[0]!.attemptId !== attempt.attemptId || !this.exact(owners[0]!, receipt)))) return null;
      return attempt;
    }
    const matches = await this.options.history.find(ctx, {...binding,
      ...(operationId !== undefined ? {operationId} : {providerMessageId: providerMessageId!})});
    return matches.length === 1 && this.exact(matches[0]!, receipt) ? Object.freeze({...matches[0]!}) : null;
  }
  private exact(attempt: DeliveryRecord, receipt: StoredDeliveryReceipt): boolean {
    return attempt.providerKind === receipt.provider.kind && attempt.providerAccountId === receipt.provider.accountId &&
      (receipt.event.operationId === undefined || receipt.event.operationId === attempt.operationId) &&
      (receipt.event.providerMessageId === undefined || receipt.event.providerMessageId === attempt.providerMessageId);
  }
}
