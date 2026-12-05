import {describe, expect, expectTypeOf, it} from 'vitest';
import {deliveryKey} from '../src/index.js';
import type {
  DeliveryIdentity, DeliveryInput, DeliveryRecord, DeliveryHistoryPort, DeliveryAttemptLookup,
  NotificationDispatcher, NotificationWorkerControl, RuntimeContext, SendReceipt, Uncertain,
} from '../src/index.js';

const ctx: RuntimeContext = {organizationId:'org-a',applicationId:'app-a',environmentId:'test-a',actorId:'actor-a'};
const identity = (): DeliveryIdentity => ({
  scope: {...ctx}, source: {kind:'session',id:'occ-1'}, eventId:'reminder-30m/schedule-1',
  recipientId:'person-a',channel:'email',
});

function outcome(result: SendReceipt | Uncertain): string {
  switch(result.state) {
    case 'accepted': return result.providerMessageId ?? 'accepted-without-receipt';
    case 'uncertain': return result.operationId;
    default: { const impossible: never = result; return impossible; }
  }
}

describe('notification business contracts', () => {
  it('semantic-key survives reconstruction and unrelated source revisions', () => {
    const first: DeliveryInput = {...identity(),sourceRevision:'projection-1',
      dueAt:'2026-11-06T18:00:00Z',template:{key:'sessions.reminder',version:'1',data:{}}};
    const later: DeliveryInput = JSON.parse(JSON.stringify({...first,sourceRevision:'projection-2'}));
    expect(deliveryKey(first)).toBe(deliveryKey(later));
    expect(deliveryKey({...later,eventId:'reminder-30m/schedule-2'})).not.toBe(deliveryKey(first));
  });

  it('semantic-key isolates every scope, recipient, source, event, channel and device', () => {
    const base=identity(),key=deliveryKey(base);
    const neighbors: DeliveryIdentity[]=[
      {...base,scope:{...base.scope,organizationId:'org-b'}},
      {...base,scope:{...base.scope,applicationId:'app-b'}},
      {...base,scope:{...base.scope,environmentId:'test-b'}},
      {...base,scope:{...base.scope,branchId:'main'}},
      {...base,source:{...base.source,kind:'training'}},
      {...base,source:{...base.source,id:'occ-2'}},
      {...base,eventId:'change/schedule-1'}, {...base,recipientId:'person-b'},
      {...base,channel:'push'}, {...base,destinationId:'device-1'},
    ];
    const keys=neighbors.map(deliveryKey);
    expect(keys).not.toContain(key);
    expect(new Set(keys).size).toBe(neighbors.length);
    expect(deliveryKey({...base,destinationId:'device-1'})).not.toBe(deliveryKey({...base,destinationId:'device-2'}));
  });

  it('encodes delimiter-like and prototype-looking IDs without collisions or normalization', () => {
    const base=identity();
    expect(deliveryKey({...base,eventId:'a|b',recipientId:'c'}))
      .not.toBe(deliveryKey({...base,eventId:'a',recipientId:'b|c'}));
    expect(deliveryKey({...base,recipientId:'__proto__'})).not.toBe(deliveryKey({...base,recipientId:'constructor'}));
    expect(deliveryKey({...base,recipientId:'Person-A'})).not.toBe(deliveryKey({...base,recipientId:'person-a'}));
    expect(deliveryKey({...base,recipientId:'person-a '})).not.toBe(deliveryKey(base));
  });

  it('returns a snapshot and never mutates caller records', () => {
    const scope={...ctx},source={kind:'session',id:'occ-1'};
    const input={...identity(),scope,source};
    const before=JSON.stringify(input),key=deliveryKey(input);
    expect(JSON.stringify(input)).toBe(before);
    scope.applicationId='app-b'; source.id='occ-2';
    expect(deliveryKey(input)).not.toBe(key);
    expect(key).toContain('app-a');
    expect(deliveryKey(Object.freeze({...identity(),scope:Object.freeze({...ctx}),source:Object.freeze({kind:'session',id:'occ-1'})}))).toBe(key);
  });

  it.each([
    null, [], 'identity', {},
    {...identity(),scope:null}, {...identity(),scope:[]},
    {...identity(),source:null}, {...identity(),source:[]},
    {...identity(),eventId:''}, {...identity(),eventId:'  '},
    {...identity(),recipientId:1}, {...identity(),channel:Symbol('email')},
    {...identity(),destinationId:''}, {...identity(),destinationId:null},
    {...identity(),scope:{...ctx,branchId:''}},
    {...identity(),scope:{...ctx,organizationId:undefined}},
    {...identity(),source:{kind:'session',id:Infinity}},
  ])('rejects malformed identity while preserving a valid neighbor (%#)', value => {
    const control=identity(),key=deliveryKey(control);
    expect(()=>deliveryKey(value as unknown as DeliveryIdentity)).toThrow(TypeError);
    expect(deliveryKey(control)).toBe(key);
  });

  it('history-not-job exposes business outcomes with explicit uncertainty', () => {
    const record: DeliveryRecord = {key:deliveryKey(identity()),attemptId:'attempt-1',operationId:'op-1',destinationId:'resolved-email-1',
      sourceRevision:'projection-1',providerKind:'email',providerAccountId:'sender-1',
      attemptedAt:'2026-11-06T18:00:00Z',outcome:'uncertain'};
    expect(record.outcome).toBe('uncertain');
    for (const field of ['leaseUntil','ownerToken','generation','epoch']) expect(record).not.toHaveProperty(field);
    expectTypeOf<Parameters<DeliveryHistoryPort['begin']>>().toEqualTypeOf<[RuntimeContext, Omit<DeliveryRecord,'outcome'|'observedAt'|'providerMessageId'>]>();
    expectTypeOf<Parameters<NotificationDispatcher['dispatch']>>().toEqualTypeOf<[RuntimeContext,DeliveryInput]>();
    expectTypeOf<ReturnType<NotificationWorkerControl['start']>>().toEqualTypeOf<Promise<void>>();
  });

  it('preserves resolved destination and restart-safe exact receipt lookup', () => {
    const operation: DeliveryAttemptLookup={providerKind:'email',providerAccountId:'sender-1',operationId:'op-1'};
    const message: DeliveryAttemptLookup={providerKind:'email',providerAccountId:'sender-1',providerMessageId:'message-1'};
    const both: DeliveryAttemptLookup={...operation,providerMessageId:'message-1'};
    expect(operation.operationId).toBe('op-1');
    expect(message.providerMessageId).toBe('message-1');
    expect(both.providerMessageId).toBe('message-1');
    expectTypeOf<{providerKind:string;providerAccountId:string}>().not.toMatchTypeOf<DeliveryAttemptLookup>();
    expectTypeOf<Omit<DeliveryRecord,'destinationId'>>().not.toMatchTypeOf<DeliveryRecord>();
    expectTypeOf<Parameters<DeliveryHistoryPort['find']>>().toEqualTypeOf<[RuntimeContext,DeliveryAttemptLookup]>();
  });

  it('unknown-send never confuses acceptance without a receipt with delivery', () => {
    expect(outcome({state:'accepted',acceptedAt:'2026-11-06T18:00:00Z'})).toBe('accepted-without-receipt');
    expect(outcome({state:'uncertain',operationId:'op-1'})).toBe('op-1');
    const record: DeliveryRecord={key:'opaque-key',attemptId:'a',operationId:'op',destinationId:'resolved-email-1',sourceRevision:'r',
      providerKind:'hook',providerAccountId:'sender',attemptedAt:'2026-11-06T18:00:00Z',outcome:'accepted'};
    expect(record.providerMessageId).toBeUndefined();
    expect(record.outcome).not.toBe('delivered');
  });
});
