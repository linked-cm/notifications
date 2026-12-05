import {createHash} from 'node:crypto';
import type {ExpressionNode} from '@_linked/core/expressions/ExpressionNode';
import type {RuntimeContext} from '../../contracts/context.js';
import type {Destination} from '../../contracts/channels.js';
import type {DeliveryInput} from '../../contracts/dispatch.js';
import {assertRuntimeScope, scopeFields, scopedRecordId} from '../../modelValues.js';
import {NotificationDestination, NotificationPreference, NotificationTemplate, InboxItem} from '../../shapes/models.js';
import {NotificationModelProvider} from '../models.js';
import type {ChannelRepositoryOptions, DestinationSummary, RegisterDestination} from '../channels/repositoryTypes.js';
import {snapshotNotificationContext} from './SimpleNotificationDispatcher.js';
import {assertStoredScope, identifier, InProcessSerial} from './historyValues.js';
import type {PrivateDestination, ChannelDestinationResolver} from '../channels/types.js';

interface ScopeQuery {
  organizationId: {equals(value: string): ExpressionNode}; applicationId: {equals(value: string): ExpressionNode};
  environmentId: {equals(value: string): ExpressionNode}; branchId: {equals(value: string): ExpressionNode};
}
interface StoredDestination {
  id: string; personId: string; channel: string; privateDestinationReference: string; verified: boolean;
  enabled: boolean; locale: string; permission: string; platform: string; revokedAt?: Date;
}
/** Preferences, opaque destinations and inbox facts only. No initialization/intent/job records. */
export class SimpleChannelRepository extends NotificationModelProvider implements ChannelDestinationResolver {
  private readonly serial = new InProcessSerial();
  constructor(private readonly options: ChannelRepositoryOptions) { super(options.binding); this.options = Object.freeze({...options}); }
  private now(): Date { return this.options.clock?.() ?? new Date(); }
  private id(ctx: RuntimeContext, kind: string, key: string): string {
    return scopedRecordId(this.binding.dataRoot, ctx, kind, createHash('sha256').update(key).digest('hex'));
  }
  private scope(p: ScopeQuery, ctx: RuntimeContext): ExpressionNode {
    const s = scopeFields(ctx);
    return p.organizationId.equals(s.organizationId).and(p.applicationId.equals(s.applicationId))
      .and(p.environmentId.equals(s.environmentId)).and(p.branchId.equals(s.branchId));
  }
  async setPreference(context: RuntimeContext, value: {personId: string; channel: string; enabled: boolean; locale: string; permissionReference: string}): Promise<void> {
    const ctx = snapshotNotificationContext(context), input = {...value};
    for (const key of ['personId', 'channel', 'locale', 'permissionReference'] as const) identifier(input[key]);
    if (typeof input.enabled !== 'boolean') throw new TypeError('Explicit notification preference required');
    await this.check(ctx, 'write'); await this.options.authorizePerson(ctx, input.personId, 'write');
    const id = this.id(ctx, 'notification-preference', input.personId+'\0'+input.channel);
    await this.serial.run(id, async () => {
      const values = {...scopeFields(ctx), personId: input.personId, channel: input.channel, enabled: input.enabled, language: input.locale, permissionReference: input.permissionReference};
      const existing = await NotificationPreference.selectAll().where(p => this.scope(p, ctx).and(p.equals({id}))).one().exec(this.binding.dataset);
      if (existing) assertStoredScope(ctx, existing);
      if (existing) await NotificationPreference.update(values).where(p => this.scope(p, ctx).and(p.equals({id}))).exec(this.binding.dataset);
      else await NotificationPreference.create(values).withId(id).exec(this.binding.dataset);
    });
  }
  async registerDestination(context: RuntimeContext, value: RegisterDestination): Promise<{id: string}> {
    const ctx = snapshotNotificationContext(context), input = {...value};
    for (const key of ['opaqueId', 'personId', 'channel', 'privateReference', 'locale'] as const) identifier(input[key]);
    if (typeof input.enabled !== 'boolean' || typeof input.verified !== 'boolean' || !['granted', 'denied', 'unknown'].includes(input.permission)) throw new TypeError('Explicit destination permission required');
    await this.check(ctx, 'write'); await this.options.authorizePerson(ctx, input.personId, 'write');
    const id = this.id(ctx, 'notification-destination', input.personId+'\0'+input.channel+'\0'+input.opaqueId);
    return this.serial.run(id, async () => {
      const existing = await this.destination(ctx, id);
      if (existing) {
        if (existing.revokedAt) throw new Error('Revoked destination requires a new registration identifier');
        if (existing.privateDestinationReference !== input.privateReference || existing.personId !== input.personId || existing.channel !== input.channel) throw new Error('Destination identity conflict');
        return {id};
      }
      await NotificationDestination.create({...scopeFields(ctx), personId: input.personId, channel: input.channel,
        privateDestinationReference: input.privateReference, verified: input.verified, enabled: input.enabled,
        permission: input.permission, locale: input.locale, platform: input.platform ?? '',
      }).withId(id).exec(this.binding.dataset);
      return {id};
    });
  }
  private async destination(ctx: RuntimeContext, id: string): Promise<StoredDestination | null> {
    await this.check(ctx, 'read'); identifier(id);
    const row = await NotificationDestination.selectAll().where(p => this.scope(p, ctx).and(p.equals({id}))).one().exec(this.binding.dataset);
    if (row) assertStoredScope(ctx, row);
    return row ? row as unknown as StoredDestination : null;
  }
  async resolve(context: RuntimeContext, id: string): Promise<Destination | null> {
    const ctx = snapshotNotificationContext(context), row = await this.destination(ctx, id);
    if (!row) return null;
    await this.options.authorizePerson(ctx, row.personId, 'read');
    const preferences = await this.preferences(ctx, row.personId), preference = preferences.find(value => value.channel === row.channel);
    preferences.forEach(preference => assertStoredScope(ctx, preference));
    return {id: row.id, applicationId: ctx.applicationId, personId: row.personId, channel: row.channel,
      privateReference: row.privateDestinationReference, enabled: row.enabled && row.verified && !row.revokedAt && (preference?.enabled ?? true),
      permission: ['granted', 'denied', 'unknown'].includes(row.permission) ? row.permission as Destination['permission'] : 'unknown',
      locale: preference?.language || row.locale || 'en'};
  }
  async privateValue(context: RuntimeContext, reference: string): Promise<PrivateDestination> {
    const ctx = snapshotNotificationContext(context); identifier(reference); await this.check(ctx, 'read');
    return this.options.privateValue(ctx, reference);
  }
  async revokeDestination(context: RuntimeContext, id: string): Promise<void> {
    const ctx = snapshotNotificationContext(context); await this.check(ctx, 'write');
    const row = await this.destination(ctx, id); if (!row) throw new Error('Destination unavailable');
    await this.options.authorizePerson(ctx, row.personId, 'write');
    await NotificationDestination.update({enabled: false, revokedAt: this.now()}).where(p => this.scope(p, ctx).and(p.equals({id}))).exec(this.binding.dataset);
  }
  async revokeInvalid(ctx: RuntimeContext, id: string): Promise<void> { return this.revokeDestination(ctx, id); }
  async listDestinations(context: RuntimeContext, personId: string): Promise<DestinationSummary[]> {
    const ctx = snapshotNotificationContext(context); identifier(personId); await this.check(ctx, 'read');
    await this.options.authorizePerson(ctx, personId, 'read');
    const rows = await NotificationDestination.selectAll().where(p => this.scope(p, ctx).and(p.personId.equals(personId))).exec(this.binding.dataset) as unknown as StoredDestination[];
    rows.forEach(row => assertStoredScope(ctx, row));
    return rows.map(row => ({id: row.id, channel: row.channel, platform: row.platform, enabled: row.enabled && !row.revokedAt,
      verified: row.verified, locale: row.locale, revoked: !!row.revokedAt}));
  }
  async pushDestinations(context: RuntimeContext, personId: string): Promise<Destination[]> {
    const ctx = snapshotNotificationContext(context), destinations: Destination[] = [];
    for (const summary of await this.listDestinations(ctx, personId)) {
      if (summary.channel !== 'push' || !summary.enabled || !summary.verified || summary.revoked) continue;
      const destination = await this.resolve(ctx, summary.id);
      if (destination?.enabled && destination.permission === 'granted') destinations.push(destination);
    }
    return destinations;
  }
  async registerTemplateReference(context: RuntimeContext, value: {key: string; version: string; locale: string; bodyReference: string}): Promise<void> {
    const ctx = snapshotNotificationContext(context), input = {...value}; Object.values(input).forEach(identifier);
    await this.check(ctx, 'write');
    const id = this.id(ctx, 'notification-template', input.key+'\0'+input.version+'\0'+input.locale);
    await this.serial.run(id, async () => {
      const existing = await NotificationTemplate.selectAll().where(p => this.scope(p, ctx).and(p.equals({id}))).one().exec(this.binding.dataset);
      if (existing) assertStoredScope(ctx, existing);
      if (existing) { if (existing.bodyReference !== input.bodyReference) throw new Error('Template version is immutable'); return; }
      await NotificationTemplate.create({...scopeFields(ctx), templateKey: input.key, version: input.version, language: input.locale, bodyReference: input.bodyReference}).withId(id).exec(this.binding.dataset);
    });
  }
  async putInbox(context: RuntimeContext, value: {personId: string; bodyReference: string; idempotencyKey: string}): Promise<{id: string}> {
    const ctx = snapshotNotificationContext(context), input = {...value}; Object.values(input).forEach(identifier);
    await this.check(ctx, 'write'); await this.options.authorizePerson(ctx, input.personId, 'write');
    const id = this.id(ctx, 'inbox-item', JSON.stringify([input.personId, input.idempotencyKey]));
    return this.serial.run(id, async () => {
      const existing = await InboxItem.selectAll().where(p => this.scope(p, ctx).and(p.equals({id}))).one().exec(this.binding.dataset);
      if (existing) assertStoredScope(ctx, existing);
      if (existing) { if (existing.recipientId !== input.personId || existing.bodyReference !== input.bodyReference) throw new Error('Inbox item identity conflict'); return {id}; }
      await InboxItem.create({...scopeFields(ctx), recipientId: input.personId, bodyReference: input.bodyReference,
        idempotencyKey: input.idempotencyKey, createdAt: this.now(), readAt: new Date(0),
      }).withId(id).exec(this.binding.dataset);
      return {id};
    });
  }
  async inbox(context: RuntimeContext, personId: string): Promise<Array<{id: string; createdAt: string; read: boolean}>> {
    const ctx = snapshotNotificationContext(context); identifier(personId); await this.check(ctx, 'read'); await this.options.authorizePerson(ctx, personId, 'read');
    const rows = await InboxItem.selectAll().where(p => this.scope(p, ctx).and(p.recipientId.equals(personId))).exec(this.binding.dataset);
    rows.forEach(row => assertStoredScope(ctx, row));
    return rows.map(row => ({id: row.id, createdAt: row.createdAt.toISOString(), read: !!row.readAt && row.readAt.getTime() > 0}));
  }
  async readInboxBody(context: RuntimeContext, id: string, readBody: (ctx: RuntimeContext, reference: string) => Promise<{title: string; text: string}>): Promise<{title: string; text: string} | null> {
    const ctx = snapshotNotificationContext(context); await this.check(ctx, 'read'); identifier(id);
    const row = await InboxItem.selectAll().where(p => this.scope(p, ctx).and(p.equals({id}))).one().exec(this.binding.dataset);
    if (row) assertStoredScope(ctx, row);
    if (!row) return null; await this.options.authorizePerson(ctx, row.recipientId, 'read');
    return readBody(ctx, row.bodyReference);
  }
  async markRead(context: RuntimeContext, id: string): Promise<void> {
    const ctx = snapshotNotificationContext(context); await this.check(ctx, 'write'); identifier(id);
    const row = await InboxItem.selectAll().where(p => this.scope(p, ctx).and(p.equals({id}))).one().exec(this.binding.dataset);
    if (row) assertStoredScope(ctx, row);
    if (!row) throw new Error('Inbox item unavailable'); await this.options.authorizePerson(ctx, row.recipientId, 'write');
    await InboxItem.update({readAt: this.now()}).where(p => this.scope(p, ctx).and(p.equals({id}))).exec(this.binding.dataset);
  }
}

/** Compute one independent semantic delivery per eligible device, without saved work. */
export async function pushDeviceInputs(ctx: RuntimeContext, input: DeliveryInput, repository: Pick<SimpleChannelRepository, 'pushDestinations'>): Promise<DeliveryInput[]> {
  assertRuntimeScope({...input.scope, actorId: ctx.actorId}, ctx);
  if (input.channel !== 'push') throw new TypeError('Push delivery input required');
  return (await repository.pushDestinations(ctx, input.recipientId)).map(destination => ({...input, destinationId: destination.id}));
}
