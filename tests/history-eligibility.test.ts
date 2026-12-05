import {describe,expect,expectTypeOf,it,vi} from 'vitest';
import type {DeliveryInput,DeliverySuppression,DeliveryOutcome} from '../src/contracts/dispatch.js';
import type {RuntimeContext} from '../src/contracts/context.js';
import {deliveryKey} from '../src/index.js';
import {SimpleNotificationDispatcher,type SimpleDispatcherOptions} from '../src/backend/simple/SimpleNotificationDispatcher.js';
import {ChannelRejectedError,NotificationNotSentError} from '../src/backend/channels/types.js';
import {FixtureHistory} from './fixtures/simple-runtime.js';

const ctx={organizationId:'org',applicationId:'app',environmentId:'test',branchId:'main',actorId:'worker'};
const start='2026-11-06T10:00:00.000Z';
const input:DeliveryInput={scope:ctx,source:{kind:'call',id:'call-a'},eventId:'reminder-10m',recipientId:'person-a',channel:'email',sourceRevision:'r1',
  template:{key:'reminder',version:'1',data:{title:'Call'}},dueAt:start};
function fixture(overrides:Partial<SimpleDispatcherOptions>={},history=new FixtureHistory()){
  let time=Date.parse(start),operation=0;
  const current=vi.fn(async(_ctx:RuntimeContext,previous:DeliveryInput)=>previous);
  const resolveDestination=vi.fn(async()=>({id:'dest',applicationId:'app',personId:'person-a',channel:'email',privateReference:'private',enabled:true,permission:'granted' as const,locale:'en'}));
  const deliver=vi.fn(async()=>({state:'accepted' as const,acceptedAt:new Date(time).toISOString()}));
  const options:SimpleDispatcherOptions={scope:ctx,enabled:true,history,authorize:async()=>{},current,resolveDestination,provider:()=>({kind:'provider',accountId:'account'}),
    attemptId:(_ctx,op)=>'attempt-'+op,operationId:()=>String(++operation),clock:()=>new Date(time),deliver,...overrides};
  return {history,options,current,resolveDestination,deliver,dispatcher:new SimpleNotificationDispatcher(options),setTime:(value:number)=>{time=value;}};
}
async function seed(history:FixtureHistory,outcome:DeliveryOutcome,value=input){
  await history.begin(ctx,{key:deliveryKey(value),attemptId:'existing',operationId:'existing',destinationId:'dest',sourceRevision:value.sourceRevision,
    providerKind:'provider',providerAccountId:'account',attemptedAt:start});
  if(outcome!=='attempting')await history.observe(ctx,'existing',{outcome,observedAt:start});
}
const snapshot=(history:FixtureHistory)=>JSON.stringify([...history.state.attempts]);
describe('read-only dispatcher history eligibility',()=>{
  it('exposes the existing suppression type without changing the root dispatcher contract',()=>{
    expectTypeOf<SimpleNotificationDispatcher['checkHistoryEligibility']>().toEqualTypeOf<(ctx:RuntimeContext,input:DeliveryInput)=>Promise<DeliverySuppression|null>>();
  });
  it('suppresses every persisted outcome after reconstruction, including terminal failure, with no write or send',async()=>{
    for(const outcome of ['attempting','accepted','delivered','uncertain','failed'] as const){
      const stored=new FixtureHistory();await seed(stored,outcome);
      const f=fixture({},new FixtureHistory(stored.state)),before=snapshot(f.history);
      const begin=vi.spyOn(f.history,'begin'),observe=vi.spyOn(f.history,'observe');
      const suppression={state:'skipped',key:deliveryKey(input),reason:'already-recorded'};
      expect(await f.dispatcher.checkHistoryEligibility(ctx,{...input,sourceRevision:'preferences-r2'})).toEqual(suppression);
      expect(await f.dispatcher.dispatch(ctx,input)).toEqual(suppression);
      expect(snapshot(f.history)).toBe(before);expect(begin).not.toHaveBeenCalled();expect(observe).not.toHaveBeenCalled();
      expect(f.current).not.toHaveBeenCalled();expect(f.resolveDestination).not.toHaveBeenCalled();expect(f.deliver).not.toHaveBeenCalled();
      expect(await f.dispatcher.checkHistoryEligibility(ctx,{...input,recipientId:'new-person'})).toBeNull();
    }
  });
  it('does not run general timing/current/destination/activation checks or reserve eligible work',async()=>{
    const f=fixture({enabled:false,current:async()=>{throw new Error('must not project');},resolveDestination:async()=>{throw new Error('must not resolve');}});
    const value={...input,dueAt:'2026-11-06T11:00:00Z',expiresAt:'2026-11-06T09:00:00Z'};
    expect(await f.dispatcher.checkHistoryEligibility(ctx,value)).toBeNull();expect(await f.dispatcher.checkHistoryEligibility(ctx,value)).toBeNull();
    expect(snapshot(f.history)).toBe('[]');expect(f.deliver).not.toHaveBeenCalled();
    expect(await f.dispatcher.dispatch(ctx,value)).toMatchObject({reason:'ineligible'});
    const good=fixture();expect(await good.dispatcher.checkHistoryEligibility(ctx,input)).toBeNull();
    expect(await good.dispatcher.dispatch(ctx,input)).toMatchObject({outcome:'accepted'});
    expect(await good.dispatcher.checkHistoryEligibility(ctx,input)).toMatchObject({reason:'already-recorded'});
  });
  it('leaves a live definite-no-send retry untouched while a rebuilt dispatcher suppresses the same failure',async()=>{
    let calls=0;const f=fixture({deliver:async()=>{if(++calls===1)throw new NotificationNotSentError('ineligible');return {state:'accepted',acceptedAt:start};}});
    expect(await f.dispatcher.dispatch(ctx,input)).toMatchObject({outcome:'failed'});
    const before=snapshot(f.history),begin=vi.spyOn(f.history,'begin'),observe=vi.spyOn(f.history,'observe');
    for(let n=0;n<4;n++)expect(await f.dispatcher.checkHistoryEligibility(ctx,input)).toBeNull();
    const rebuilt=new SimpleNotificationDispatcher(f.options);
    expect(await rebuilt.checkHistoryEligibility(ctx,input)).toMatchObject({reason:'already-recorded'});
    expect(snapshot(f.history)).toBe(before);expect(begin).not.toHaveBeenCalled();expect(observe).not.toHaveBeenCalled();expect(calls).toBe(1);
    expect(await f.dispatcher.dispatch(ctx,input)).toMatchObject({outcome:'accepted'});expect(calls).toBe(2);
  });
  it('matches dispatch before/at actual backoff without consuming the retry time or attempt budget',async()=>{
    let time=Date.parse(start),calls=0;
    const f=fixture({clock:()=>new Date(time),providerRetry:{maxAttempts:3},deliver:async()=>{calls++;throw new ChannelRejectedError('provider',429,false,new Date(time+60000).toISOString());}});
    expect(await f.dispatcher.dispatch(ctx,input)).toMatchObject({outcome:'failed'});
    for(const next of [time,time+59999]){
      time=next;const before=snapshot(f.history);
      for(let n=0;n<3;n++)expect(await f.dispatcher.checkHistoryEligibility(ctx,input)).toMatchObject({reason:'not-due'});
      expect(await f.dispatcher.dispatch(ctx,input)).toMatchObject({reason:'not-due'});expect(snapshot(f.history)).toBe(before);expect(calls).toBe(1);
    }
    time=Date.parse(start)+60000;
    for(let n=0;n<4;n++)expect(await f.dispatcher.checkHistoryEligibility(ctx,input)).toBeNull();
    expect(await f.dispatcher.dispatch(ctx,input)).toMatchObject({outcome:'failed'});expect(calls).toBe(2);
    time+=60000;expect(await f.dispatcher.checkHistoryEligibility(ctx,input)).toBeNull();
    expect(await f.dispatcher.dispatch(ctx,input)).toMatchObject({outcome:'failed'});expect(calls).toBe(3);
    time+=60000;expect(await f.dispatcher.checkHistoryEligibility(ctx,input)).toMatchObject({reason:'already-recorded'});
    expect(await f.dispatcher.dispatch(ctx,input)).toMatchObject({reason:'already-recorded'});expect(calls).toBe(3);
  });
  it('cannot turn an unknown send or a rejection without retry authority into eligible work',async()=>{
    for(const failure of [new Error('unknown external result'),new ChannelRejectedError('provider',400),new ChannelRejectedError('provider',429)] ){
      let sends=0;const f=fixture({providerRetry:{maxAttempts:3},deliver:async()=>{sends++;throw failure;}});
      await f.dispatcher.dispatch(ctx,input);
      for(let n=0;n<3;n++)expect(await f.dispatcher.checkHistoryEligibility(ctx,input)).toMatchObject({reason:'already-recorded'});
      expect(await f.dispatcher.dispatch(ctx,input)).toMatchObject({reason:'already-recorded'});expect(sends).toBe(1);
    }
  });
  it('snapshots caller scope and semantic identity before asynchronous authorization',async()=>{
    let release!:()=>void;const pending=new Promise<void>(resolve=>{release=resolve;});
    const f=fixture({authorize:async()=>pending});await seed(f.history,'accepted');
    const context={...ctx},value=structuredClone(input),checking=f.dispatcher.checkHistoryEligibility(context,value);
    context.applicationId='foreign';(value.scope as {applicationId:string}).applicationId='foreign';(value.source as {id:string}).id='different';
    release();expect(await checking).toEqual({state:'skipped',key:deliveryKey(input),reason:'already-recorded'});expect(f.deliver).not.toHaveBeenCalled();
  });
  it('refuses foreign/denied authority before reads and propagates history failure without mutating evidence',async()=>{
    const f=fixture(),read=vi.spyOn(f.history,'read');
    await expect(f.dispatcher.checkHistoryEligibility({...ctx,applicationId:'foreign'},input)).rejects.toThrow('access denied');
    await expect(f.dispatcher.checkHistoryEligibility(ctx,{...input,scope:{...ctx,branchId:'draft'}})).rejects.toThrow('access denied');
    expect(read).not.toHaveBeenCalled();
    const denied=fixture({authorize:async()=>{throw new Error('permission denied');}},f.history);
    await expect(denied.dispatcher.checkHistoryEligibility(ctx,input)).rejects.toThrow('permission denied');expect(read).not.toHaveBeenCalled();
    read.mockRejectedValueOnce(new Error('history unavailable'));
    await expect(f.dispatcher.checkHistoryEligibility(ctx,input)).rejects.toThrow('history unavailable');expect(snapshot(f.history)).toBe('[]');
    expect(await f.dispatcher.checkHistoryEligibility(ctx,input)).toBeNull();expect(await f.dispatcher.dispatch(ctx,input)).toMatchObject({outcome:'accepted'});
  });
});
