import {portableJson} from '../src/backend/json.js';
import {afterEach, describe, expect, it, vi} from 'vitest';
import type {DeliveryInput} from '../src/contracts/dispatch.js';
import type {Destination} from '../src/contracts/channels.js';
import {SimpleNotificationDispatcher} from '../src/backend/simple/SimpleNotificationDispatcher.js';
import type {SimpleDispatcherOptions, SimpleDeliveryRequest} from '../src/backend/simple/SimpleNotificationDispatcher.js';
import type {RuntimeContext} from '../src/contracts/context.js';
import {SimpleNotificationWorker} from '../src/backend/simple/SimpleNotificationWorker.js';
import {ChannelRejectedError} from '../src/channels.js';
import {deliveryKey} from '../src/index.js';
import {FixtureHistory} from './fixtures/simple-runtime.js';

const ctx = {organizationId: 'org-a', applicationId: 'app-a', environmentId: 'test', branchId: 'main', actorId: 'automation-a'};
const now = '2026-11-06T10:00:00.000Z';
const input: DeliveryInput = {scope: ctx, source: {kind: 'occurrence', id: 'call-a'}, eventId: 'schedule-r1:reminder-10m',
  recipientId: 'person-a', channel: 'email', sourceRevision: 'projection-r1', template: {key: 'reminder', version: '1', data: {title: 'Call'}}, dueAt: now};
const destination: Destination = {id: 'dest-a', applicationId: ctx.applicationId, personId: 'person-a', channel: 'email', privateReference: 'opaque:a', enabled: true, permission: 'granted', locale: 'en'};
function fixture(overrides: Partial<SimpleDispatcherOptions> = {}, history = new FixtureHistory()) {
  let count = 0;
  const deliver = vi.fn(async (_ctx: RuntimeContext, _request: SimpleDeliveryRequest) => ({state: 'accepted' as const, acceptedAt: now, providerMessageId: 'provider-message-a'}));
  const options: SimpleDispatcherOptions = {scope: ctx, enabled: true, history, authorize: async () => {}, current: async (_ctx, previous) => previous,
    resolveDestination: async () => ({...destination}), provider: () => ({kind: 'fixture-provider', accountId: 'account-a'}),
    attemptId: (_ctx, operation) => 'https://data.example.test/attempt/'+operation, operationId: () => 'operation-'+(++count), clock: () => new Date(now), deliver, ...overrides};
  return {history, deliver, options, dispatcher: new SimpleNotificationDispatcher(options)};
}
afterEach(() => vi.useRealTimers());
describe('simple notification runtime', () => {
  it('default-off construction and single-start create no work until explicitly activated', async () => {
    vi.useFakeTimers();
    const f = fixture({enabled: false}), source = {read: vi.fn(async () => [input])}, onError = vi.fn();
    const disabled = new SimpleNotificationWorker({context: ctx, pollMs: 10, source, dispatcher: f.dispatcher, onError});
    expect(vi.getTimerCount()).toBe(0); await disabled.start(); await disabled.reconcileNow();
    expect(vi.getTimerCount()).toBe(0); expect(source.read).not.toHaveBeenCalled();
    expect(await f.dispatcher.dispatch(ctx, input)).toMatchObject({state: 'skipped', reason: 'ineligible'}); expect(f.deliver).not.toHaveBeenCalled();
    const {enabled: _enabled, ...withoutActivation} = f.options;
    expect(await new SimpleNotificationDispatcher(withoutActivation).dispatch(ctx, input)).toMatchObject({state: 'skipped', reason: 'ineligible'});
    const worker = new SimpleNotificationWorker({context: ctx, enabled: true, pollMs: 10, source, dispatcher: f.dispatcher, onError});
    await Promise.all([worker.start(), worker.start(), worker.start()]); expect(vi.getTimerCount()).toBe(1);
    await worker.stop(); expect(vi.getTimerCount()).toBe(0); await worker.start(); expect(vi.getTimerCount()).toBe(0);
  });
  it('no-overlap coalesces reconciles, and stop cancels owned work without later sends', async () => {
    vi.useFakeTimers(); let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; }); let active = 0, maximum = 0;
    const read = vi.fn(async () => { active++; maximum = Math.max(maximum, active); await ready; active--; return [input]; });
    const dispatch = vi.fn(async () => ({state: 'skipped' as const, key: 'key', reason: 'ineligible' as const}));
    const worker = new SimpleNotificationWorker({context: ctx, enabled: true, pollMs: 10, source: {read}, dispatcher: {dispatch}, onError: vi.fn()});
    await worker.start(); const first = worker.reconcileNow(), second = worker.reconcileNow(); expect(first).toBe(second);
    await vi.advanceTimersByTimeAsync(20); expect(read).toHaveBeenCalledOnce();
    const stopped = worker.stop(); release(); await Promise.all([first, stopped]);
    expect(maximum).toBe(1); expect(dispatch).not.toHaveBeenCalled(); await vi.advanceTimersByTimeAsync(100); expect(read).toHaveBeenCalledOnce();
  });
  it('bounds concurrent due work, refills an available slot, and stops before taking new inputs', async () => {
    vi.useFakeTimers();
    const releases = new Map<string, () => void>();
    const source = {read: vi.fn(async () => [
      {...input, eventId: 'future', dueAt: '2026-11-06T11:00:00.000Z'},
      ...['first', 'second', 'third', 'fourth'].map(eventId => ({...input, eventId})),
    ])};
    const dispatch = vi.fn(async (_ctx, value: DeliveryInput, signal?: AbortSignal) => {
      expect(signal?.aborted).toBe(false);
      await new Promise<void>(resolve => { releases.set(value.eventId, resolve); });
      return {state: 'skipped' as const, key: value.eventId, reason: 'ineligible' as const};
    });
    const worker = new SimpleNotificationWorker({context: ctx, enabled: true, pollMs: 10, concurrency: 2,
      clock: () => new Date(now), source, dispatcher: {dispatch}, onError: vi.fn()});
    await worker.start();
    const poll = worker.reconcileNow();
    expect(worker.reconcileNow()).toBe(poll);
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatch.mock.calls.map(([, value]) => value.eventId)).toEqual(['first', 'second']);
    releases.get('first')!();
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatch.mock.calls.map(([, value]) => value.eventId)).toEqual(['first', 'second', 'third']);
    const stopped = worker.stop();
    expect(dispatch.mock.calls.every(([, , signal]) => signal?.aborted)).toBe(true);
    for (const release of releases.values()) release();
    await Promise.all([poll, stopped]);
    await vi.advanceTimersByTimeAsync(100);
    expect(source.read).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls.map(([, value]) => value.eventId)).toEqual(['first', 'second', 'third']);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('reports parallel failures in input order after completing the independent peer', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const events = ['first', 'peer', 'last'];
    const seen: string[] = [];
    const worker = new SimpleNotificationWorker({context: ctx, enabled: true, pollMs: 10, concurrency: 2,
      source: {read: async () => events.map(eventId => ({...input, eventId}))}, onError: vi.fn(),
      dispatcher: {dispatch: async (_ctx, value) => {
        seen.push(value.eventId);
        if (value.eventId === 'first') await held;
        if (value.eventId !== 'peer') throw new Error(value.eventId);
        return {state: 'skipped', key: 'peer', reason: 'ineligible'};
      }},
    });
    await worker.start();
    const result = expect(worker.reconcileNow()).rejects.toMatchObject({errors: [new Error('first'), new Error('last')]});
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(events);
    release();
    await result;
    await worker.stop();
  });
  it.each([0, -1, 1.5, Infinity, NaN])('refuses invalid dispatch concurrency %s', concurrency => {
    expect(() => new SimpleNotificationWorker({context: ctx, pollMs: 10, concurrency,
      source: {read: async () => []}, dispatcher: fixture().dispatcher, onError: vi.fn()}))
      .toThrow('concurrency must be a positive integer');
  });
  it('rebuild suppresses accepted history across worker/dispatcher reconstruction and preference-only revision changes', async () => {
    const f = fixture(); expect(await f.dispatcher.dispatch(ctx, input)).toMatchObject({outcome: 'accepted'});
    const rebuilt = fixture({}, new FixtureHistory(f.history.state));
    expect(await rebuilt.dispatcher.dispatch(ctx, {...input, sourceRevision: 'preferences-r99'})).toMatchObject({state: 'skipped', reason: 'already-recorded'});
    expect(rebuilt.deliver).not.toHaveBeenCalled();
  });
  it('crash-window interrupted attempting and uncertain records are never blindly resent', async () => {
    for (const outcome of ['attempting', 'uncertain'] as const) {
      const f = fixture(); const key = deliveryKey(input);
      await f.history.begin(ctx, {key, attemptId: 'crashed', operationId: 'unknown-op', destinationId: destination.id, sourceRevision: input.sourceRevision,
        providerKind: 'fixture-provider', providerAccountId: 'account-a', attemptedAt: now});
      if (outcome === 'uncertain') await f.history.observe(ctx, 'crashed', {outcome, observedAt: now});
      expect(await fixture({}, new FixtureHistory(f.history.state)).dispatcher.dispatch(ctx, input)).toMatchObject({state: 'skipped', reason: 'already-recorded'});
      expect(f.deliver).not.toHaveBeenCalled();
    }
  });
  it('expired, future, declined, stale and foreign inputs send zero while a valid nearby input works', async () => {
    const f = fixture();
    expect(await f.dispatcher.dispatch(ctx, {...input, expiresAt: now})).toMatchObject({state: 'skipped', reason: 'expired'});
    expect(await f.dispatcher.dispatch(ctx, {...input, dueAt: '2026-11-06T11:00:00Z'})).toMatchObject({state: 'skipped', reason: 'not-due'});
    await expect(f.dispatcher.dispatch({...ctx, applicationId: 'foreign'}, input)).rejects.toThrow('access denied');
    expect(await fixture({current: async () => null}).dispatcher.dispatch(ctx, input)).toMatchObject({state: 'skipped', reason: 'ineligible'});
    expect(await fixture({resolveDestination: async () => ({...destination, permission: 'denied'})}).dispatcher.dispatch(ctx, input)).toMatchObject({state: 'skipped', reason: 'ineligible'});
    expect(f.deliver).not.toHaveBeenCalled(); expect(await f.dispatcher.dispatch(ctx, input)).toMatchObject({outcome: 'accepted'});
  });
  it('persist-failure causes zero transport calls and a visible rejected operation', async () => {
    const history = new FixtureHistory(); history.begin = vi.fn(async () => { throw new Error('persistence down'); });
    const f = fixture({}, history); await expect(f.dispatcher.dispatch(ctx, input)).rejects.toThrow('persistence down'); expect(f.deliver).not.toHaveBeenCalled();
  });
  it('mismatched persisted destination/provider readback is visible and cannot send', async () => {
    const history = new FixtureHistory(), begin = history.begin.bind(history);
    history.begin = async (ctx, value) => ({...await begin(ctx, value), providerAccountId: 'foreign-provider'});
    const f = fixture({}, history);
    await expect(f.dispatcher.dispatch(ctx, input)).rejects.toThrow('persistence changed the transport binding'); expect(f.deliver).not.toHaveBeenCalled();
    expect(await fixture().dispatcher.dispatch(ctx, input)).toMatchObject({outcome: 'accepted'});
  });
  it('source/read failures remain visible to callers and periodic error reporting without fake delivery', async () => {
    vi.useFakeTimers(); const onError = vi.fn(), dispatch = vi.fn();
    const worker = new SimpleNotificationWorker({context: ctx, enabled: true, pollMs: 10, source: {read: async () => {throw new Error('domain unavailable');}}, dispatcher: {dispatch}, onError});
    await worker.start(); await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledOnce(); expect(dispatch).not.toHaveBeenCalled();
    await expect(worker.reconcileNow()).rejects.toThrow('domain unavailable');
    await worker.stop(); expect(vi.getTimerCount()).toBe(0);
    const f = fixture({current: async () => {throw new Error('eligibility unavailable');}});
    await expect(f.dispatcher.dispatch(ctx, input)).rejects.toThrow('eligibility unavailable'); expect(f.deliver).not.toHaveBeenCalled();
  });
  it('ignores inputs due after one captured poll instant, including when they precede equal and invalid peers', async () => {
    const seen: string[] = [];
    const future = {...input, eventId: 'future', dueAt: '2026-11-06T11:00:00.000Z'};
    const invalid = {...input, eventId: 'invalid', recipientId: 'person-c', dueAt: 'tomorrow'};
    const equal = {...input, eventId: 'equal', recipientId: 'person-b'};
    const worker = new SimpleNotificationWorker({context: ctx, enabled: true, pollMs: 10, clock: () => new Date(now), onError: vi.fn(),
      source: {read: async (_ctx, instant) => { expect(instant).toBe(now); return [future, invalid, equal]; }},
      dispatcher: {dispatch: async (_ctx, value) => { seen.push(value.eventId); return {state: 'skipped', key: value.eventId, reason: 'ineligible'}; }},
    });
    await worker.start(); await expect(worker.reconcileNow()).rejects.toBeInstanceOf(AggregateError);
    expect(seen).toEqual(['equal']); await worker.stop();
  });
  it('one failed input does not prevent an independent peer input, while the caller still receives the error', async () => {
    vi.useFakeTimers(); const dispatched: string[] = [];
    const worker = new SimpleNotificationWorker({context: ctx, enabled: true, pollMs: 10,
      source: {read: async () => [input, {...input, recipientId: 'person-b'}]}, onError: vi.fn(),
      dispatcher: {dispatch: async (_ctx, value) => {dispatched.push(value.recipientId); if (value.recipientId === 'person-a') throw new Error('one persistence failure'); return {state: 'skipped', key: 'peer', reason: 'ineligible'};}},
    });
    await worker.start(); await expect(worker.reconcileNow()).rejects.toBeInstanceOf(AggregateError);
    expect(dispatched).toEqual(['person-a', 'person-b']); await worker.stop();
  });
  it('serializes concurrent dispatches of one semantic key and records provider/destination before transport', async () => {
    const history = new FixtureHistory(); const f = fixture({deliver: async (_ctx, request) => {
      const saved = await history.read(ctx, request.attempt.key);
      expect(saved).toHaveLength(1); expect(saved[0]).toMatchObject({outcome: 'attempting', destinationId: destination.id, providerKind: 'fixture-provider', providerAccountId: 'account-a'});
      return {state: 'accepted', acceptedAt: now};
    }}, history);
    const results = await Promise.all([f.dispatcher.dispatch(ctx, input), f.dispatcher.dispatch(ctx, input)]);
    expect(results).toEqual(expect.arrayContaining([expect.objectContaining({outcome: 'accepted'}), expect.objectContaining({state: 'skipped', reason: 'already-recorded'})]));
    expect(await history.read(ctx, deliveryKey(input))).toHaveLength(1);
  });
  it('rechecks current domain and destination after asynchronous checkpointing before external I/O', async () => {
    let eligible = true; const history = new FixtureHistory(), begin = history.begin.bind(history);
    history.begin = async (ctx, attempt) => { const result = await begin(ctx, attempt); eligible = false; return result; };
    const f = fixture({current: async (_ctx, value) => eligible ? value : null}, history);
    expect(await f.dispatcher.dispatch(ctx, input)).toMatchObject({outcome: 'failed'}); expect(f.deliver).not.toHaveBeenCalled();
    eligible = true; history.begin = begin;
    expect(await f.dispatcher.dispatch(ctx, input)).toMatchObject({outcome: 'accepted'}); expect(f.deliver).toHaveBeenCalledOnce();
  });
  it('consumes a prior no-send retry even if the next provider rejection is saved without acknowledgment', async () => {
    let projections = 0;
    const rejection = vi.fn(async () => { throw new ChannelRejectedError('fixture-provider', 400, false); });
    const f = fixture({
      current: async (_ctx, value) => ++projections === 2 ? null : value,
      deliver: rejection,
    });
    expect(await f.dispatcher.dispatch(ctx, input)).toMatchObject({outcome: 'failed'});
    expect(rejection).not.toHaveBeenCalled();
    const observed = f.history.observe.bind(f.history);
    vi.spyOn(f.history, 'observe').mockImplementationOnce(async (...args) => {
      await observed(...args);
      throw new Error('Synthetic receipt write acknowledgment lost');
    });
    await expect(f.dispatcher.dispatch(ctx, input)).rejects.toThrow('acknowledgment lost');
    expect(await f.history.read(ctx, deliveryKey(input))).toMatchObject([{outcome: 'failed'}, {outcome: 'failed'}]);
    expect(await f.dispatcher.dispatch(ctx, input)).toMatchObject({reason: 'already-recorded'});
    expect(rejection).toHaveBeenCalledOnce();
  });
  it('uses only actual provider backoff with explicit retry policy; unknown sends remain uncertain', async () => {
    let time = Date.parse(now), sends = 0;
    const f = fixture({clock: () => new Date(time), providerRetry: {maxAttempts: 2}, deliver: async () => {
      if (++sends === 1) throw new ChannelRejectedError('fixture-provider', 429, false, '2026-11-06T10:01:00Z');
      return {state: 'accepted', acceptedAt: new Date(time).toISOString()};
    }});
    expect(await f.dispatcher.dispatch(ctx, input)).toMatchObject({outcome: 'failed'});
    expect(await f.dispatcher.dispatch(ctx, input)).toMatchObject({state: 'skipped', reason: 'not-due'}); expect(sends).toBe(1);
    time += 60000; expect(await f.dispatcher.dispatch(ctx, input)).toMatchObject({outcome: 'accepted'}); expect(sends).toBe(2);
    const unknown = fixture({deliver: async () => { throw new Error('network outcome unknown'); }});
    expect(await unknown.dispatcher.dispatch(ctx, input)).toMatchObject({outcome: 'uncertain'});
    expect(await unknown.dispatcher.dispatch(ctx, input)).toMatchObject({state: 'skipped', reason: 'already-recorded'});
  });
  it('constructor configuration is snapshotted while current authorization can still follow live host policy', async () => {
    const denied = fixture({authorize: async () => {throw new Error('host denied');}});
    denied.options.authorize = async () => {};
    await expect(denied.dispatcher.dispatch(ctx, input)).rejects.toThrow('host denied'); expect(denied.deliver).not.toHaveBeenCalled();
    let allowed = false;
    const live = fixture({authorize: async () => {if (!allowed) throw new Error('host denied');}});
    await expect(live.dispatcher.dispatch(ctx, input)).rejects.toThrow('host denied'); allowed = true;
    expect(await live.dispatcher.dispatch(ctx, input)).toMatchObject({outcome: 'accepted'});
    let time = Date.parse(now), count = 0; const policy = {maxAttempts: 2};
    const retry = fixture({clock: () => new Date(time), providerRetry: policy, deliver: async () => {count++; throw new ChannelRejectedError('fixture-provider', 429, false, new Date(time+60000).toISOString());}});
    policy.maxAttempts = 99;
    expect(await retry.dispatcher.dispatch(ctx, input)).toMatchObject({outcome: 'failed'}); time += 60000;
    expect(await retry.dispatcher.dispatch(ctx, input)).toMatchObject({outcome: 'failed'}); time += 60000;
    expect(await retry.dispatcher.dispatch(ctx, input)).toMatchObject({state: 'skipped', reason: 'already-recorded'}); expect(count).toBe(2);
  });
  it('snapshots caller scope/data before awaiting authorization and refuses disabled devices independently', async () => {
    let release!: () => void; const pending = new Promise<void>(resolve => { release = resolve; });
    const original = structuredClone(input), context = {...ctx};
    const f = fixture({authorize: async () => pending}); const result = f.dispatcher.dispatch(context, original);
    context.applicationId = 'foreign'; (original.template.data as {title: string}).title = 'changed'; release();
    expect(await result).toMatchObject({outcome: 'accepted'});
    const request = f.deliver.mock.calls[0]?.[1];
    expect(request?.input.template.data.title).toBe('Call');
    expect(f.deliver.mock.calls[0]?.[0].applicationId).toBe(ctx.applicationId);
    expect(Object.isFrozen(f.deliver.mock.calls[0]?.[0])).toBe(true);
    const push = fixture({resolveDestination: async (_ctx, value) => ({...destination, id: value.destinationId!, channel: 'push', enabled: value.destinationId !== 'revoked'})});
    expect(await push.dispatcher.dispatch(ctx, {...input, channel: 'push', destinationId: 'revoked'})).toMatchObject({state: 'skipped', reason: 'ineligible'});
    expect(await push.dispatcher.dispatch(ctx, {...input, channel: 'push', destinationId: 'good'})).toMatchObject({outcome: 'accepted'});
  });
});

describe('preserved runtime business boundaries',()=>{
  it('accepts only portable versioned template data and redacts malformed values',()=>{
    expect(portableJson({messageKey:'session.changed',revision:2})).toBe('{"messageKey":"session.changed","revision":2}');
    for(const value of [{n:NaN},{value:undefined},{secret:()=>{}},{n:1n}]){
      expect(()=>portableJson(value)).toThrow('portable JSON');
    }
    const cycle:Record<string,unknown>={};cycle.self=cycle;
    expect(()=>portableJson(cycle)).toThrow('portable JSON');
  });

  it('definite 400 and malformed 429 refusals cannot acquire retry authority while a fresh peer can send',async()=>{
    for(const error of [new ChannelRejectedError('fixture-provider',400),new ChannelRejectedError('fixture-provider',429,false,'not-an-instant')]){
      const deliver=vi.fn(async()=>{throw error;}),f=fixture({deliver,providerRetry:{maxAttempts:2}});
      expect(await f.dispatcher.dispatch(ctx,input)).toMatchObject({outcome:'failed'});
      expect(await f.dispatcher.checkHistoryEligibility(ctx,input)).toMatchObject({reason:'already-recorded'});
      expect(await f.dispatcher.dispatch(ctx,input)).toMatchObject({reason:'already-recorded'});
      expect(deliver).toHaveBeenCalledOnce();
      expect(await fixture().dispatcher.dispatch(ctx,input)).toMatchObject({outcome:'accepted'});
    }
  });
  it('HTTP408/server/network ambiguity persists uncertainty and never becomes retryable after reconstruction',async()=>{
    for(const error of [new ChannelRejectedError('fixture-provider',408),new ChannelRejectedError('fixture-provider',503),new Error('unknown external result')]){
      const deliver=vi.fn(async()=>{throw error;}),f=fixture({deliver,providerRetry:{maxAttempts:2}});
      expect(await f.dispatcher.dispatch(ctx,input)).toMatchObject({outcome:'uncertain'});
      const rebuilt=fixture({operationId:()=> 'rebuilt-operation'},new FixtureHistory(f.history.state));
      expect(await rebuilt.dispatcher.dispatch(ctx,input)).toMatchObject({reason:'already-recorded'});
      expect(rebuilt.deliver).not.toHaveBeenCalled();expect(deliver).toHaveBeenCalledOnce();
      expect(await rebuilt.dispatcher.dispatch(ctx,{...input,eventId:'new-meaningful-event'})).toMatchObject({outcome:'accepted'});
    }
  });
});
