import {describe, expect, it, vi} from 'vitest';
import type {IDataset} from '@_linked/core/interfaces/IDataset';
import type {DeliveryAttemptStart, DeliveryRecord} from '../src/contracts/dispatch.js';
import {GraphDeliveryHistory} from '../src/backend/simple/GraphDeliveryHistory.js';
import {advanceDelivery} from '../src/backend/simple/historyValues.js';
import {deliveryKey} from '../src/index.js';
import {FixtureHistory} from './fixtures/simple-runtime.js';

const ctx = {organizationId: 'org-a', applicationId: 'app-a', environmentId: 'test', branchId: 'main', actorId: 'worker-a'};
const instant = '2026-11-06T10:00:00.000Z';
const base: DeliveryRecord = {key: 'semantic-key', attemptId: 'attempt-a', operationId: 'operation-a', destinationId: 'device-a', sourceRevision: 'projection-r1',
  providerKind: 'fixture', providerAccountId: 'provider-a', attemptedAt: instant, outcome: 'attempting'};
const binding = (dataset: unknown, authorize = async () => {}) => ({dataset: dataset as IDataset, dataRoot: 'https://example.test/data', scope: ctx, authorize});
const stored = (key: string, id = 'attempt-a') => ({...ctx, id, idempotencyKey: key, destinationId: base.destinationId, sourceRevision: base.sourceRevision,
  operationId: base.operationId, providerKind: base.providerKind, providerAccountId: base.providerAccountId, startedAt: new Date(instant), state: 'attempting'});
describe('minimal delivery history', () => {
  it('accepted/delivered evidence survives reconstruction without preference-only key changes', async () => {
    const identity = {scope: ctx, source: {kind: 'call', id: 'call-a'}, eventId: 'schedule-r1:before-10m', recipientId: 'person-a', channel: 'push', destinationId: 'device-a'};
    const key = deliveryKey(identity), history = new FixtureHistory();
    await history.begin(ctx, {...base, key}); await history.observe(ctx, base.attemptId, {outcome: 'accepted', observedAt: instant, providerMessageId: 'message-a'});
    const restarted = new FixtureHistory(history.state);
    expect(await restarted.read(ctx, key)).toEqual([expect.objectContaining({outcome: 'accepted', providerMessageId: 'message-a'})]);
    await restarted.observe(ctx, base.attemptId, {outcome: 'delivered', observedAt: instant, providerMessageId: 'message-a'});
    expect((await new FixtureHistory(history.state).read(ctx, key))[0]?.outcome).toBe('delivered');
    expect(deliveryKey({...identity})).toBe(key); expect(deliveryKey({...identity, destinationId: 'device-b'})).not.toBe(key);
    expect(await restarted.read({...ctx, applicationId: 'foreign'}, key)).toEqual([]);
  });
  it('terminal callback evidence is not downgraded by late acceptance, uncertainty or older failure', () => {
    const delivered = advanceDelivery(base, {outcome: 'delivered', observedAt: instant, providerMessageId: 'message-a'});
    for (const outcome of ['accepted', 'uncertain', 'failed'] as const) {
      expect(advanceDelivery(delivered, {outcome, observedAt: '2026-11-06T10:01:00Z', providerMessageId: 'message-a'}).outcome).toBe('delivered');
    }
    const accepted = advanceDelivery(base, {outcome: 'accepted', observedAt: '2026-11-06T10:02:00Z'});
    expect(advanceDelivery(accepted, {outcome: 'delivered', observedAt: instant}).outcome).toBe('delivered');
    const failed = advanceDelivery(base, {outcome: 'failed', observedAt: instant});
    expect(advanceDelivery(failed, {outcome: 'delivered', observedAt: '2026-11-06T09:59:00Z'}).outcome).toBe('failed');
    expect(advanceDelivery(failed, {outcome: 'delivered', observedAt: instant}).outcome).toBe('delivered');
    expect(() => advanceDelivery(delivered, {outcome: 'accepted', observedAt: instant, providerMessageId: 'foreign-message'})).toThrow('identifier conflict');
  });
  it('graph begin persists only scoped business history with native Date and no queue/claim records', async () => {
    const readQuery = vi.fn(), createQuery = vi.fn(async (_query: unknown) => ({}));
    const history = new GraphDeliveryHistory(binding({readQuery, createQuery}));
    const attemptId = history.attemptId(ctx, base.operationId);
    const row = {...ctx, id: attemptId, idempotencyKey: base.key, destinationId: base.destinationId, sourceRevision: base.sourceRevision,
      operationId: base.operationId, providerKind: base.providerKind, providerAccountId: base.providerAccountId, startedAt: new Date(instant), state: 'attempting'};
    readQuery.mockResolvedValueOnce(null).mockResolvedValueOnce(row);
    expect(await history.begin(ctx, {...base, attemptId})).toMatchObject({attemptId, outcome: 'attempting', attemptedAt: instant});
    const query = JSON.stringify(createQuery.mock.calls[0]?.[0]);
    expect(JSON.parse(query).data).toMatchObject({actorId:ctx.actorId,destinationId:base.destinationId,providerKind:base.providerKind,providerAccountId:base.providerAccountId,operationId:base.operationId});
    for (const expected of ['org-a', 'app-a', 'test', 'main', 'idempotencyKey', 'destinationId', 'sourceRevision', 'attempting']) expect(query).toContain(expected);
    for (const forbidden of ['InitializationMarker', 'DeliveryJob', 'leaseUntil', 'ownerToken', 'deliveryEpoch']) expect(query).not.toContain(forbidden);
    expect(createQuery).toHaveBeenCalledOnce();
  });
  it('records only an exact receipt-free no-send attempt and preserves authoritative provider outcomes', async () => {
    const readQuery = vi.fn(), updateQuery = vi.fn(async (_query: unknown) => ({}));
    const history = new GraphDeliveryHistory(binding({readQuery, updateQuery}));
    const {outcome: _outcome, ...attempt} = base;
    const row = stored(attempt.key);
    await expect(history.observeNoSend(ctx, {attemptId: attempt.attemptId} as DeliveryAttemptStart, instant)).rejects.toThrow();
    expect(readQuery).not.toHaveBeenCalled();
    readQuery.mockResolvedValue(row);
    await expect(history.observeNoSend(ctx, {...attempt, operationId: 'different-operation'}, instant)).resolves.toBe(false);
    for (const state of ['accepted', 'delivered', 'uncertain']) {
      readQuery.mockResolvedValue({...row, state});
      await expect(history.observeNoSend(ctx, attempt, instant)).resolves.toBe(false);
    }
    readQuery.mockResolvedValue({...row, providerReceiptId: 'observed-provider-receipt'});
    await expect(history.observeNoSend(ctx, attempt, instant)).resolves.toBe(false);
    expect(updateQuery).not.toHaveBeenCalled();
    readQuery.mockResolvedValueOnce(row).mockResolvedValueOnce({...row, state: 'failed'});
    await expect(history.observeNoSend(ctx, attempt, instant)).resolves.toBe(true);
    expect(updateQuery).toHaveBeenCalledOnce();
    readQuery.mockResolvedValue({...row, state: 'failed'});
    await expect(history.observeNoSend(ctx, attempt, instant)).resolves.toBe(true);
    expect(updateQuery).toHaveBeenCalledOnce();
  });
  it('requires graph readback before treating a resolved no-send update as persisted', async () => {
    const row = stored(base.key);
    const readQuery = vi.fn().mockResolvedValue(row);
    const updateQuery = vi.fn(async () => ({}));
    const history = new GraphDeliveryHistory(binding({readQuery, updateQuery}));
    const {outcome: _outcome, ...attempt} = base;

    await expect(history.observeNoSend(ctx, attempt, instant)).rejects.toThrow('no-send persistence unconfirmed');
    expect(updateQuery).toHaveBeenCalledOnce();

    readQuery.mockResolvedValueOnce(row).mockResolvedValueOnce({...row, state: 'accepted'});
    await expect(history.observeNoSend(ctx, attempt, instant)).resolves.toBe(false);

    readQuery.mockResolvedValueOnce(row).mockResolvedValueOnce({...row, state: 'failed'});
    await expect(history.observeNoSend(ctx, attempt, instant)).resolves.toBe(true);
    expect(updateQuery).toHaveBeenCalledTimes(3);
  });
  it('graph read/find refuse foreign authority before I/O and match both callback IDs in the actual query', async () => {
    const readQuery = vi.fn(async (_query: unknown) => []), authorize = vi.fn(async () => {});
    const history = new GraphDeliveryHistory(binding({readQuery}, authorize));
    await expect(history.read({...ctx, applicationId: 'foreign'}, 'key')).rejects.toThrow('access denied');
    expect(readQuery).not.toHaveBeenCalled(); expect(authorize).not.toHaveBeenCalled();
    await history.find(ctx, {providerKind: 'fixture', providerAccountId: 'provider-a', operationId: 'operation-a', providerMessageId: 'message-a'});
    const query = JSON.stringify(readQuery.mock.calls[0]?.[0]);
    for (const expected of ['providerKind', 'providerAccountId', 'provider-a', 'operation-a', 'message-a', 'org-a', 'app-a', 'main']) expect(query).toContain(expected);
    expect(readQuery).toHaveBeenCalledOnce();
  });
  it('deduplicates advisory batch keys, scopes each graph query, and never drops keys beyond one batch', async () => {
    const keys = Array.from({length: 130}, (_, index) => 'key-' + index);
    const readQuery = vi.fn().mockResolvedValueOnce([stored(keys[0]!)]).mockResolvedValueOnce([stored(keys[129]!, 'attempt-last')]);
    const authorize = vi.fn(async () => {});
    const history = new GraphDeliveryHistory(binding({readQuery}, authorize));
    expect(await history.readMany(ctx, [...keys, keys[0]!])).toMatchObject([
      {attemptId: 'attempt-a', key: 'key-0'}, {attemptId: 'attempt-last', key: 'key-129'},
    ]);
    expect(readQuery.mock.calls.map(([query]) => query.toJSON().where)).toEqual(
      [keys.slice(0, 128), keys.slice(128)].map(chunk => ({and: [
        {and: [
          {and: [{organizationId: ctx.organizationId, applicationId: ctx.applicationId}, {environmentId: ctx.environmentId}]},
          {branchId: ctx.branchId},
        ]},
        {idempotencyKey: {oneOf: chunk}},
      ]})),
    );
    expect(await history.readMany(ctx, [])).toEqual([]);
    expect(readQuery).toHaveBeenCalledTimes(2);
    expect(authorize).toHaveBeenCalledTimes(4);
  });
  it('refuses unrequested, foreign-scope, and duplicate-attempt rows from a batch', async () => {
    const readQuery = vi.fn().mockResolvedValueOnce([stored('asked')])
      .mockResolvedValueOnce([stored('outside')])
      .mockResolvedValueOnce([{...stored('asked'), environmentId: 'outside'}])
      .mockResolvedValueOnce([stored('asked'), stored('asked')]);
    const history = new GraphDeliveryHistory(binding({readQuery}));
    await expect(history.readMany(ctx, ['asked', 'unseen'])).resolves.toMatchObject([{key: 'asked'}]);
    await expect(history.readMany(ctx, ['asked'])).rejects.toThrow('batch binding mismatch');
    await expect(history.readMany(ctx, ['asked'])).rejects.toThrow('stored scope mismatch');
    await expect(history.readMany(ctx, ['asked'])).rejects.toThrow('batch binding mismatch');
    await expect(history.readMany({...ctx, applicationId: 'foreign'}, ['asked'])).rejects.toThrow('access denied');
    expect(readQuery).toHaveBeenCalledTimes(4);
  });
  it('snapshots context before asynchronous graph authorization and refuses a foreign attempt subject without mutation', async () => {
    let release!: () => void; const permission = new Promise<void>(resolve => {release = resolve;});
    const readQuery = vi.fn(async (_query: unknown) => []), createQuery = vi.fn(), context = {...ctx};
    const history = new GraphDeliveryHistory(binding({readQuery, createQuery}, async () => permission));
    const reading = history.read(context, 'key'); context.applicationId = 'foreign'; release(); await reading;
    expect(JSON.stringify(readQuery.mock.calls[0]?.[0])).toContain('app-a'); expect(JSON.stringify(readQuery.mock.calls[0]?.[0])).not.toContain('foreign');
    await expect(history.begin(ctx, {...base, attemptId: 'https://foreign.example.test/attempt'})).rejects.toThrow('trusted binding');
    expect(createQuery).not.toHaveBeenCalled();
  });
  it('repeated graph initialization returns existing evidence without resetting outcome or timestamps', async () => {
    const readQuery = vi.fn(), createQuery = vi.fn(); const history = new GraphDeliveryHistory(binding({readQuery, createQuery}));
    const attemptId = history.attemptId(ctx, base.operationId);
    readQuery.mockResolvedValue({...ctx, id: attemptId, idempotencyKey: base.key, destinationId: base.destinationId, sourceRevision: base.sourceRevision,
      operationId: base.operationId, providerKind: base.providerKind, providerAccountId: base.providerAccountId, startedAt: new Date(instant), state: 'delivered',
      receiptObservedAt: new Date(instant), providerReceiptId: 'message-a'});
    expect(await history.begin(ctx, {...base, attemptId, attemptedAt: '2026-11-06T10:00:00Z'})).toMatchObject({outcome: 'delivered', providerMessageId: 'message-a'});
    expect(createQuery).not.toHaveBeenCalled();
    await expect(history.begin(ctx, {...base, attemptId, destinationId: 'foreign-device'})).rejects.toThrow('identity conflict');
    expect(createQuery).not.toHaveBeenCalled();
  });
  it('an inconclusive graph lookup is not treated as absence before creating evidence',async()=>{
    const readQuery=vi.fn(async()=>undefined),createQuery=vi.fn();
    const history=new GraphDeliveryHistory(binding({readQuery,createQuery}));
    await expect(history.begin(ctx,{...base,attemptId:history.attemptId(ctx,base.operationId)})).rejects.toThrow('read unconfirmed');
    expect(createQuery).not.toHaveBeenCalled();
  });
});
