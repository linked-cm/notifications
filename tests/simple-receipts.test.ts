import {zohoReceiptVerifier} from '../src/channels.js';
import * as channelFixture from './fixtures/channel-delivery.js';
import {createHmac} from 'node:crypto';
import {describe, expect, it, vi} from 'vitest';
import type {IDataset} from '@_linked/core/interfaces/IDataset';
import type {CreateQuery} from '@_linked/core/queries/CreateQuery';
import type {DeliveryInput} from '../src/contracts/dispatch.js';
import type {ProviderReceiptEvent, ReceiptVerifier} from '../src/channels.js';
import {metaReceiptVerifier, CallbackAuthenticationError} from '../src/channels.js';
import {SimpleReceiptLedger, GraphDeliveryReceiptStore} from '../src/backend/simple/SimpleReceiptLedger.js';
import {SimpleNotificationDispatcher} from '../src/backend/simple/SimpleNotificationDispatcher.js';
import {FixtureHistory, FixtureReceipts} from './fixtures/simple-runtime.js';
import {deliveryKey} from '../src/index.js';

const ctx = {organizationId: 'org-a', applicationId: 'app-a', environmentId: 'test', branchId: 'main', actorId: 'automation-a'};
const now = '2026-11-06T10:00:00.000Z', provider = {kind: '360dialog', accountId: 'account-a'};
const attempt = {key: 'key-a', attemptId: 'attempt-a', operationId: 'operation-a', destinationId: 'dest-a', sourceRevision: 'r1', providerKind: provider.kind, providerAccountId: provider.accountId, attemptedAt: now};
const verified = (events: readonly ProviderReceiptEvent[]): ReceiptVerifier => ({providerAccountId: provider.accountId, verify: async () => events});
const event: ProviderReceiptEvent = {eventId: 'event-a', operationId: attempt.operationId, providerMessageId: 'message-a', state: 'delivered', observedAt: now};
const callback = {body: 'synthetic-provider-body', headers: {}};
function fixture() {
  const history = new FixtureHistory(), receipts = new FixtureReceipts(), authorize = vi.fn(async () => {});
  return {history, receipts, authorize, ledger: new SimpleReceiptLedger({scope: ctx, history, receipts, authorize})};
}
describe('simple authenticated receipt correlation', () => {
  it('preflights both forms of whole-batch association ambiguity independently of event order',async()=>{
    for(const form of ['operation','message'] as const)for(const reverse of [false,true]){
      const f=fixture();await f.history.begin(ctx,attempt);
      await f.history.begin(ctx,{...attempt,key:'key-b',attemptId:'attempt-b',operationId:'operation-b'});
      const events=[event,{...event,eventId:'event-b',...(form==='operation'?{providerMessageId:'message-b'}:{operationId:'operation-b'})}];
      const save=vi.spyOn(f.receipts,'save'),observe=vi.spyOn(f.history,'observe');
      await expect(f.ledger.handle(ctx,provider,verified(reverse?events.reverse():events),callback)).rejects.toThrow('association conflict');
      expect(save).not.toHaveBeenCalled();expect(observe).not.toHaveBeenCalled();expect(f.receipts.values.size).toBe(0);
      expect(await f.ledger.handle(ctx,provider,verified([event,{...event,eventId:'status-repeat',state:'accepted'}]),callback)).toMatchObject({stored:2,applied:2});
    }
  });
  it('retains ambiguous durable pending components after reconstruction while unrelated pairs still apply',async()=>{
    for(const form of ['operation','message'] as const)for(const reverse of [false,true]){
      const f=fixture();
      const events=[event,{...event,eventId:'event-b',...(form==='operation'?{providerMessageId:'message-b'}:{operationId:'operation-b'})}];
      for(const value of reverse?events.reverse():events)await f.receipts.save(ctx,provider,value);
      await f.receipts.save(ctx,provider,{...event,eventId:'event-c',operationId:'operation-c',providerMessageId:'message-c'});
      for(const suffix of ['a','b','c'])await f.history.begin(ctx,{...attempt,key:'key-'+suffix,attemptId:'attempt-'+suffix,operationId:'operation-'+suffix});
      const ledger=new SimpleReceiptLedger({scope:ctx,history:new FixtureHistory(f.history.state),receipts:f.receipts,authorize:async()=>{}});
      expect(await ledger.reconcilePending(ctx,provider)).toEqual({applied:1,unmatched:2});
      expect((await f.history.read(ctx,'key-a'))[0]?.providerMessageId).toBeUndefined();
      expect((await f.history.read(ctx,'key-b'))[0]?.providerMessageId).toBeUndefined();
      expect((await f.history.read(ctx,'key-c'))[0]).toMatchObject({outcome:'delivered',providerMessageId:'message-c'});
      expect(await ledger.reconcilePending(ctx,provider)).toEqual({applied:0,unmatched:2});
    }
  });
  it('preflights new associations against durable pending evidence and propagates pending-read failure before writes',async()=>{
    const f=fixture();await f.history.begin(ctx,attempt);await f.receipts.save(ctx,provider,event);
    const save=vi.spyOn(f.receipts,'save'),observe=vi.spyOn(f.history,'observe');
    await expect(f.ledger.handle(ctx,provider,verified([{...event,eventId:'different-message',providerMessageId:'other-message'}]),callback)).rejects.toThrow('association conflict');
    expect(save).not.toHaveBeenCalled();expect(observe).not.toHaveBeenCalled();
    const pending=f.receipts.pending.bind(f.receipts);f.receipts.pending=async()=>{throw new Error('pending unavailable');};
    await expect(f.ledger.handle(ctx,provider,verified([{...event,eventId:'unrelated',operationId:'unrelated',providerMessageId:'unrelated'}]),callback)).rejects.toThrow('pending unavailable');
    expect(save).not.toHaveBeenCalled();expect(observe).not.toHaveBeenCalled();f.receipts.pending=pending;
    expect(await f.ledger.reconcilePending(ctx,provider)).toEqual({applied:1,unmatched:0});
  });
  it('serializes pending association admission across ledger instances using one canonical receipt store',async()=>{
    const f=fixture(),peer=new SimpleReceiptLedger({scope:ctx,history:f.history,receipts:f.receipts,authorize:async()=>{}});
    const results=await Promise.allSettled([
      f.ledger.handle(ctx,provider,verified([event]),callback),
      peer.handle(ctx,provider,verified([{...event,eventId:'conflict',providerMessageId:'other-message'}]),callback),
    ]);
    expect(results.map(value=>value.status)).toEqual(['fulfilled','rejected']);expect(f.receipts.values.size).toBe(1);
    expect(await peer.reconcilePending(ctx,provider)).toEqual({applied:0,unmatched:1});
  });
  it('early authenticated both-ID receipt establishes an unbound message ID and survives reconstruction', async () => {
    const f = fixture(); await f.history.begin(ctx, attempt);
    expect(await f.ledger.handle(ctx, provider, verified([event]), callback)).toEqual({stored: 1, applied: 1, unmatched: 0});
    expect((await f.history.read(ctx, attempt.key))[0]).toMatchObject({outcome: 'delivered', providerMessageId: 'message-a'});
    await f.history.observe(ctx, attempt.attemptId, {outcome: 'accepted', observedAt: '2026-11-06T10:01:00Z', providerMessageId: 'message-a'});
    expect(await f.ledger.reconcilePending(ctx, provider)).toEqual({applied: 0, unmatched: 0});
    expect((await f.history.read(ctx, attempt.key))[0]?.outcome).toBe('delivered');
    expect(await f.ledger.reconcilePending(ctx, provider)).toEqual({applied: 0, unmatched: 0});
    const rebuilt = new SimpleReceiptLedger({scope: ctx, history: new FixtureHistory(f.history.state), receipts: f.receipts, authorize: async () => {}});
    expect(await rebuilt.handle(ctx, provider, verified([event]), callback)).toEqual({stored: 1, applied: 1, unmatched: 0});
    expect((await f.history.read(ctx, attempt.key))[0]?.outcome).toBe('delivered');
  });
  it('recovers exact both-ID delivery after a lost HTTP response without resending on reconstruction',async()=>{
    const f=fixture();let sends=0;
    const input:DeliveryInput={scope:ctx,source:{kind:'call',id:'call-a'},eventId:'reminder',recipientId:'person-a',channel:'whatsapp',sourceRevision:'r1',template:{key:'call',version:'1',data:{}},dueAt:now};
    const make=(history:FixtureHistory)=>new SimpleNotificationDispatcher({scope:ctx,enabled:true,history,authorize:async()=>{},current:async(_ctx,value)=>value,
      resolveDestination:async()=>({id:'dest-a',applicationId:ctx.applicationId,personId:'person-a',channel:'whatsapp',privateReference:'opaque',enabled:true,permission:'granted',locale:'en'}),
      provider:()=>provider,attemptId:()=>attempt.attemptId,operationId:()=>attempt.operationId,clock:()=>new Date(now),
      deliver:async()=>{sends++;await f.ledger.handle(ctx,provider,verified([event]),callback);throw new Error('HTTP response lost');}});
    expect(await make(f.history).dispatch(ctx,input)).toMatchObject({outcome:'delivered',providerMessageId:'message-a'});
    const rebuilt=new FixtureHistory(f.history.state),ledger=new SimpleReceiptLedger({scope:ctx,history:rebuilt,receipts:f.receipts,authorize:async()=>{}});
    expect(await ledger.reconcilePending(ctx,provider)).toEqual({applied:0,unmatched:0});
    expect(await make(rebuilt).dispatch(ctx,{...input,sourceRevision:'r2'})).toMatchObject({state:'skipped',reason:'already-recorded'});
    expect(sends).toBe(1);
  });
  it('reconciles durable both-ID evidence against a reconstructed uncertain attempt after the response is lost',async()=>{
    const f=fixture();await f.receipts.save(ctx,provider,event);
    expect(await f.ledger.reconcilePending(ctx,provider)).toEqual({applied:0,unmatched:1});
    await f.history.begin(ctx,attempt);await f.history.observe(ctx,attempt.attemptId,{outcome:'uncertain',observedAt:now});
    const rebuilt=new FixtureHistory(f.history.state),ledger=new SimpleReceiptLedger({scope:ctx,history:rebuilt,receipts:f.receipts,authorize:async()=>{}});
    expect(await ledger.reconcilePending(ctx,provider)).toEqual({applied:1,unmatched:0});
    expect((await rebuilt.read(ctx,attempt.key))[0]).toMatchObject({outcome:'delivered',providerMessageId:event.providerMessageId});
  });
  it('refuses unbound-operation ambiguity, competing message ownership and bound conflicts while exact neighbors settle',async()=>{
    for(const conflict of ['operation','bound-duplicate-operation','message','bound','foreign-operation','foreign-account'] as const){
      const f=fixture();await f.history.begin(ctx,attempt);
      if(conflict==='operation'||conflict==='bound-duplicate-operation')await f.history.begin(ctx,{...attempt,attemptId:'attempt-b',key:'key-b'});
      if(conflict==='bound-duplicate-operation')await f.history.observe(ctx,attempt.attemptId,{outcome:'accepted',observedAt:now,providerMessageId:'message-a'});
      if(conflict==='message'){
        await f.history.begin(ctx,{...attempt,operationId:'operation-b',attemptId:'attempt-b',key:'key-b'});
        await f.history.observe(ctx,'attempt-b',{outcome:'accepted',observedAt:now,providerMessageId:'message-a'});
      }
      if(conflict==='bound')await f.history.observe(ctx,attempt.attemptId,{outcome:'accepted',observedAt:now,providerMessageId:'different-message'});
      const observe=vi.spyOn(f.history,'observe');
      const value={...event,...(conflict==='foreign-operation'?{operationId:'foreign-operation'}:{})};
      const route=conflict==='foreign-account'?{...provider,accountId:'foreign-account'}:provider;
      const verifier={...verified([value]),providerAccountId:route.accountId};
      expect(await f.ledger.handle(ctx,route,verifier,callback)).toMatchObject({unmatched:1});expect(observe).not.toHaveBeenCalled();
      // A different legitimate operation/message remains independently usable.
      await f.history.begin(ctx,{...attempt,operationId:'operation-c',attemptId:'attempt-c',key:'key-c'});
      expect(await f.ledger.handle(ctx,provider,verified([{...event,eventId:'event-c',operationId:'operation-c',providerMessageId:'message-c'}]),callback)).toMatchObject({applied:1});
      expect(observe).toHaveBeenCalledOnce();
    }
  });
  it('serializes two exact operations competing for the same previously unbound message ID',async()=>{
    const f=fixture();await f.history.begin(ctx,attempt);
    await f.history.begin(ctx,{...attempt,key:'key-b',attemptId:'attempt-b',operationId:'operation-b'});
    const results=await Promise.all([
      f.ledger.handle(ctx,provider,verified([event]),callback),
      f.ledger.handle(ctx,provider,verified([{...event,eventId:'event-b',operationId:'operation-b'}]),callback),
    ]);
    expect(results.map(value=>value.applied)).toEqual([1,0]);
    expect((await f.history.read(ctx,'key-b'))[0]).toMatchObject({outcome:'attempting'});
    expect((await f.history.read(ctx,'key-b'))[0]?.providerMessageId).toBeUndefined();
    expect(await f.ledger.reconcilePending(ctx,provider)).toEqual({applied:0,unmatched:1});
  });
  it('never binds an unbound ID from a foreign scope or a failed ownership lookup',async()=>{
    const f=fixture();await f.history.begin({...ctx,applicationId:'other-app'},attempt);
    const observe=vi.spyOn(f.history,'observe');
    expect(await f.ledger.handle(ctx,provider,verified([event]),callback)).toMatchObject({unmatched:1});expect(observe).not.toHaveBeenCalled();
    await f.history.begin(ctx,{...attempt,attemptId:'local-attempt'});
    const find=f.history.find.bind(f.history);
    f.history.find=async(context,lookup)=>{if(lookup.providerMessageId)throw new Error('ownership lookup unavailable');return find(context,lookup);};
    await expect(f.ledger.reconcilePending(ctx,provider)).rejects.toThrow('ownership lookup unavailable');expect(observe).not.toHaveBeenCalled();
    f.history.find=find;
    expect(await f.ledger.reconcilePending(ctx,provider)).toMatchObject({applied:1});
  });
  it('dispatcher composition reconciles early receipts after the accepted provider response without a delivered invention', async () => {
    const f = fixture();
    const input: DeliveryInput = {scope: ctx, source: {kind: 'call', id: 'call-a'}, eventId: 'reminder-r1', recipientId: 'person-a', channel: 'whatsapp', sourceRevision: 'r1',
      template: {key: 'call', version: '1', data: {}}, dueAt: now};
    const dispatcher = new SimpleNotificationDispatcher({scope: ctx, enabled: true, history: f.history, authorize: async () => {}, current: async (_ctx, value) => value,
      resolveDestination: async () => ({id: 'dest-a', applicationId: ctx.applicationId, personId: 'person-a', channel: 'whatsapp', privateReference: 'opaque', enabled: true, permission: 'granted', locale: 'en'}),
      provider: () => ({kind: provider.kind, accountId: provider.accountId}), attemptId: () => 'attempt-a', operationId: () => 'operation-a', clock: () => new Date(now),
      deliver: async () => { await f.ledger.handle(ctx, provider, verified([event]), callback); return {state: 'accepted', acceptedAt: now, providerMessageId: 'message-a'}; },
      afterObservation: async () => { await f.ledger.reconcilePending(ctx, provider); },
    });
    expect(await dispatcher.dispatch(ctx, input)).toMatchObject({outcome: 'delivered', key: deliveryKey(input), providerMessageId: 'message-a'});
  });
  it('forgery, foreign app and mismatched provider account perform zero persistence/observations', async () => {
    const f = fixture(), save = vi.spyOn(f.receipts, 'save'), observe = vi.spyOn(f.history, 'observe');
    const verifier = metaReceiptVerifier({secret: Buffer.from('synthetic-secret'), accountId: provider.accountId});
    await expect(f.ledger.handle(ctx, provider, verifier, {body: '{}', headers: {}})).rejects.toBeInstanceOf(CallbackAuthenticationError);
    await expect(f.ledger.handle({...ctx, applicationId: 'foreign'}, provider, verified([event]), callback)).rejects.toThrow('access denied');
    await expect(f.ledger.handle(ctx, {...provider, accountId: 'foreign'}, verifier, callback)).rejects.toBeInstanceOf(CallbackAuthenticationError);
    expect(save).not.toHaveBeenCalled(); expect(observe).not.toHaveBeenCalled();
    const body = JSON.stringify({entry: [{id: provider.accountId, changes: [{value: {statuses: [{id: 'message-a', status: 'delivered', timestamp: String(Date.parse(now)/1000), biz_opaque_callback_data: 'operation-a'}]}}]}]});
    expect(await f.ledger.handle(ctx, provider, verifier, {body, headers: {'x-hub-signature-256': 'sha256='+createHmac('sha256', Buffer.from('synthetic-secret')).update(body).digest('hex')}})).toMatchObject({stored: 1, unmatched: 1});
    expect(save).toHaveBeenCalledOnce(); expect(JSON.stringify(save.mock.calls[0])).not.toContain('statuses');
  });
  it('a valid identifier cannot override another supplied identifier, and ambiguous matches are not guessed', async () => {
    const f = fixture(); await f.history.begin(ctx, attempt);
    await f.history.observe(ctx, attempt.attemptId, {outcome: 'accepted', observedAt: now, providerMessageId: 'message-a'});
    const observe = vi.spyOn(f.history, 'observe');
    expect(await f.ledger.handle(ctx, provider, verified([{...event, eventId: 'wrong-message', providerMessageId: 'foreign-message'}]), callback)).toMatchObject({unmatched: 1});
    expect(observe).not.toHaveBeenCalled();
    const exact = (await f.history.read(ctx, attempt.key))[0]!, isolated = fixture();
    const isolatedObserve=vi.spyOn(isolated.history,'observe');
    isolated.history.find = async () => [exact, {...exact, attemptId: 'ambiguous'}];
    expect(await isolated.ledger.handle(ctx, provider, verified([{...event, eventId: 'ambiguous'}]), callback)).toMatchObject({unmatched: 1}); expect(isolatedObserve).not.toHaveBeenCalled();
    isolated.history.find = async () => [{...exact, providerAccountId: 'foreign-provider'}];
    expect(await isolated.ledger.handle(ctx, provider, verified([{...event, eventId: 'foreign-provider'}]), callback)).toMatchObject({unmatched: 1}); expect(isolatedObserve).not.toHaveBeenCalled();
  });
  it('validates the complete normalized batch before saving any event and refuses malformed correlation', async () => {
    const f = fixture(), save = vi.spyOn(f.receipts, 'save');
    await expect(f.ledger.handle(ctx, provider, verified([event, {...event, eventId: 'other', observedAt: 'invalid'}]), callback)).rejects.toThrow('UTC');
    expect(save).not.toHaveBeenCalled();
    await expect(f.ledger.handle(ctx, provider, verified([{eventId: 'no-identifiers', state: 'delivered', observedAt: now}]), callback)).rejects.toThrow('correlation');
    expect(save).not.toHaveBeenCalled();
  });
  it('refuses internally contradictory event IDs before all writes and deduplicates identical facts idempotently',async()=>{
    const f=fixture();await f.history.begin(ctx,attempt);
    const delivered:ProviderReceiptEvent={eventId:'same-id',operationId:attempt.operationId,state:'delivered',observedAt:now};
    const save=vi.spyOn(f.receipts,'save'),observe=vi.spyOn(f.history,'observe');
    await expect(f.ledger.handle(ctx,provider,verified([delivered,{...delivered,state:'failed'}]),callback)).rejects.toThrow('identifier conflict');
    expect(save).not.toHaveBeenCalled();expect(observe).not.toHaveBeenCalled();expect(f.receipts.values.size).toBe(0);
    expect(await f.ledger.handle(ctx,provider,verified([delivered,{...delivered}]),callback)).toEqual({stored:1,applied:1,unmatched:0});
    expect(f.receipts.values.size).toBe(1);expect(observe).toHaveBeenCalledOnce();
    expect(await f.ledger.handle(ctx,provider,verified([delivered,{...delivered}]),callback)).toEqual({stored:1,applied:1,unmatched:0});
    expect(f.receipts.values.size).toBe(1);expect(observe).toHaveBeenCalledOnce();
  });
  it('preflights every existing ID before saving a distinct earlier item in the batch',async()=>{
    const f=fixture();await f.history.begin(ctx,attempt);
    const old:ProviderReceiptEvent={eventId:'existing',operationId:attempt.operationId,state:'failed',observedAt:now};
    await f.receipts.save(ctx,provider,old);const before=JSON.stringify([...f.receipts.values]),save=vi.spyOn(f.receipts,'save'),observe=vi.spyOn(f.history,'observe');
    const fresh:ProviderReceiptEvent={eventId:'new',operationId:attempt.operationId,state:'delivered',observedAt:now};
    await expect(f.ledger.handle(ctx,provider,verified([fresh,{...old,state:'delivered'}]),callback)).rejects.toThrow('identifier conflict');
    expect(save).not.toHaveBeenCalled();expect(observe).not.toHaveBeenCalled();expect(JSON.stringify([...f.receipts.values])).toBe(before);
  });
  it('serializes concurrent conflicting batches while legitimate distinct IDs continue to work',async()=>{
    const f=fixture();await f.history.begin(ctx,attempt);const observe=vi.spyOn(f.history,'observe');
    const delivered:ProviderReceiptEvent={eventId:'concurrent',operationId:attempt.operationId,state:'delivered',observedAt:now};
    const results=await Promise.allSettled([f.ledger.handle(ctx,provider,verified([delivered]),callback),f.ledger.handle(ctx,provider,verified([{...delivered,state:'failed'}]),callback)]);
    expect(results.map(value=>value.status).sort()).toEqual(['fulfilled','rejected']);expect(f.receipts.values.size).toBe(1);expect(observe).toHaveBeenCalledOnce();
    expect((await f.history.read(ctx,attempt.key))[0]?.outcome).toBe('delivered');
    const valid=await Promise.all([f.ledger.handle(ctx,provider,verified([{...delivered,eventId:'next-one'}]),callback),f.ledger.handle(ctx,provider,verified([{...delivered,eventId:'next-two'}]),callback)]);
    expect(valid).toHaveLength(2);expect(f.receipts.values.size).toBe(3);
  });
  it('an existing-ID lookup failure makes zero writes across the complete batch',async()=>{
    const f=fixture(),save=vi.spyOn(f.receipts,'save'),observe=vi.spyOn(f.history,'observe');
    f.receipts.find=async(_ctx,_provider,id)=>{if(id==='second')throw new Error('receipt read unavailable');return null;};
    await expect(f.ledger.handle(ctx,provider,verified([{...event,eventId:'first'},{...event,eventId:'second'}]),callback)).rejects.toThrow('receipt read unavailable');
    expect(save).not.toHaveBeenCalled();expect(observe).not.toHaveBeenCalled();
    f.receipts.find=async()=>undefined as unknown as null;
    await expect(f.ledger.handle(ctx,provider,verified([event]),callback)).rejects.toThrow();
    expect(save).not.toHaveBeenCalled();expect(observe).not.toHaveBeenCalled();
  });
  it('keeps the newest failed-terminal watermark before accepting a later or tied delivery',async()=>{
    const f=fixture();await f.history.begin(ctx,attempt);
    const observation=(eventId:string,state:ProviderReceiptEvent['state'],second:string):ProviderReceiptEvent=>({eventId,operationId:attempt.operationId,state,observedAt:'2026-11-06T10:00:'+second+'.000Z'});
    await f.ledger.handle(ctx,provider,verified([observation('failure-30','failed','30'),observation('failure-50','failed','50'),observation('delivery-40','delivered','40')]),callback);
    expect((await f.history.read(ctx,attempt.key))[0]).toMatchObject({outcome:'failed',observedAt:'2026-11-06T10:00:50.000Z'});
    await f.ledger.handle(ctx,provider,verified([observation('failure-20','failed','20')]),callback);
    expect((await f.history.read(ctx,attempt.key))[0]?.observedAt).toBe('2026-11-06T10:00:50.000Z');
    await f.ledger.handle(ctx,provider,verified([observation('delivery-50','delivered','50')]),callback);
    expect((await f.history.read(ctx,attempt.key))[0]).toMatchObject({outcome:'delivered',observedAt:'2026-11-06T10:00:50.000Z'});
    await f.history.observe(ctx,attempt.attemptId,{outcome:'accepted',observedAt:'2026-11-06T10:01:00Z'});
    expect((await f.history.read(ctx,attempt.key))[0]?.outcome).toBe('delivered');
  });
  it('graph receipt persistence contains only minimal authenticated facts, and foreign attempt linking writes zero', async () => {
    const readQuery = vi.fn(), createQuery = vi.fn(async (query: CreateQuery) => {row.id = String(query.toJSON().data.__id); return {};}), updateQuery = vi.fn();
    const store = new GraphDeliveryReceiptStore({dataset: {readQuery, createQuery, updateQuery} as unknown as IDataset, dataRoot: 'https://example.test/data', scope: ctx, authorize: async () => {}});
    const row = {...ctx, id: 'receipt-a', eventId: event.eventId, operationId: event.operationId, providerReceiptId: event.providerMessageId,
      state: event.state, observedAt: new Date(now), providerKind: provider.kind, providerAccountId: provider.accountId, processingState: 'unmatched'};
    readQuery.mockResolvedValueOnce(null).mockResolvedValueOnce(row);
    expect(await store.save(ctx, provider, event)).toMatchObject({event, applied: false});
    const query = JSON.stringify(createQuery.mock.calls[0]?.[0]);
    for (const expected of ['org-a', 'app-a', 'main', 'operation-a', 'message-a', 'providerKind', 'eventId']) expect(query).toContain(expected);
    for (const forbidden of ['synthetic-provider-body', 'InitializationMarker', 'leaseUntil', 'ownerToken', 'DeliveryJob']) expect(query).not.toContain(forbidden);
    readQuery.mockResolvedValueOnce(row).mockResolvedValueOnce(null);
    await expect(store.applied(ctx, 'receipt-a', 'foreign-attempt')).rejects.toThrow('correlation unavailable'); expect(updateQuery).not.toHaveBeenCalled();
  });
});

describe('preserved channel business behavior',()=>{
  const {ctx,now,definition,ref,data,fixture,signedMeta}=channelFixture;
  it('signed Meta callbacks require the exact provider account and reject forgery',async()=>{
    const verifier=metaReceiptVerifier({secret:Buffer.from('fixture-secret'),accountId:'waba-a',phoneNumberId:'phone-a'});
    expect((await verifier.verify(signedMeta()))[0]).toMatchObject({state:'delivered',operationId:'operation-a',providerMessageId:'wamid.one'});
    await expect(verifier.verify({body:signedMeta().body,headers:{'x-hub-signature-256':'sha256='+'0'.repeat(64)}})).rejects.toBeInstanceOf(CallbackAuthenticationError);
    expect(await verifier.verify(signedMeta('operation-a','foreign-waba'))).toEqual([]);
  });
  it('Zoho form-signature verification handles plus signs and actual array webhook structure',async()=>{
    const event={mailagent_key:'agent-a',webhook_request_id:'event-a',event_name:['hardbounce'],event_message:[{email_info:{client_reference:'op+a',email_reference:'mail-reference'},event_data:[{object:'hardbounce',details:[{time:now}]}]}]};
    const payload=JSON.stringify(event),body=new URLSearchParams({event:payload}).toString();
    const signature=encodeURIComponent(createHmac('sha256',Buffer.from('fixture-secret')).update(payload).digest('base64'));
    const headers={'producer-signature':`ts=${Date.parse(now)};s=${signature};s-algorithm=HmacSHA256`};
    const verifier=zohoReceiptVerifier({secret:Buffer.from('fixture-secret'),agentId:'agent-a',maxClockSkewMs:60000,clock:()=>new Date(now)});
    expect((await verifier.verify({body,headers}))[0]).toMatchObject({state:'failed',operationId:'op+a',observedAt:now});
    await expect(verifier.verify({body:body+'x',headers})).rejects.toBeInstanceOf(CallbackAuthenticationError);
  });

});
