import {describe,expect,it,vi} from 'vitest';
import type {RuntimeContext} from '../src/contracts/context.js';
import type {DeliveryInput} from '../src/contracts/dispatch.js';
import type {Destination} from '../src/contracts/channels.js';
import {NotificationTemplates,LinkedEmailAdapter,ZeptoMailAdapter,WhatsAppUtilityAdapter,PushAdapter,fcmTransport,apnsTransport} from '../src/channels.js';
import type {RoutedChannelAdapter,PrivateDestination,ChannelHttpRequest} from '../src/channels.js';
import {SimpleChannelRouter,SimpleInboxAdapter} from '../src/backend/simple/SimpleChannelRouter.js';
import {SimpleNotificationDispatcher} from '../src/backend/simple/SimpleNotificationDispatcher.js';
import {FixtureHistory} from './fixtures/simple-runtime.js';

const ctx={organizationId:'org-a',applicationId:'app-a',environmentId:'test',branchId:'main',actorId:'worker-a'};
const now='2026-11-06T10:00:00.000Z';
const templates=new NotificationTemplates([{key:'call',version:'1',locales:{en:{title:'Call',subject:'Call',text:'Call',html:'<p>Call</p>',requiredVariables:[],
  whatsapp:{name:'registered_call',category:'UTILITY',approval:'approved',languageCode:'en_US',bodyVariables:[]}}}}]);
type Kind='linked'|'zepto'|'whatsapp'|'fcm'|'apns'|'inbox';
function deferred<T>(){
  let resolve!:(value:T)=>void;const promise=new Promise<T>(accept=>{resolve=accept;});return {promise,resolve};
}
function fixture(kind:Kind,combineProjection=false){
  const ready=deferred<void>(),release=deferred<void>(),history=new FixtureHistory(),external=vi.fn();
  let eligible=true,time=Date.parse(now),revision='r1';
  const clock=()=>new Date(time),pause=async()=>{ready.resolve();await release.promise;};
  const channel=kind==='linked'||kind==='zepto'?'email':kind==='whatsapp'?'whatsapp':kind==='inbox'?'in-app':'push';
  const destination:Destination={id:'destination-a',applicationId:ctx.applicationId,personId:'person-a',channel,privateReference:'opaque-a',enabled:true,permission:'granted',locale:'en'};
  const value:PrivateDestination=channel==='email'?{kind:'email',address:'synthetic@example.test'}:channel==='whatsapp'?{kind:'whatsapp',phone:'15555550123'}:channel==='push'?{kind:'push',platform:kind,token:'synthetic-device-token'}:{kind:'in-app'};
  const destinations={resolve:async()=>({...destination}),privateValue:async()=>{if(kind==='linked')await pause();return value;}};
  const common={context:ctx,templates,destinations,providerAccountId:'provider-a',clock};
  let adapter:RoutedChannelAdapter;
  if(kind==='linked')adapter=new LinkedEmailAdapter({...common,sender:{address:'sender@example.test',name:'Fixture'},sendEmail:async()=>{external();}});
  else if(kind==='zepto')adapter=new ZeptoMailAdapter({...common,sender:{address:'sender@example.test'},endpoint:'https://mail.example.test/send',authorization:async()=>{await pause();return 'synthetic-key';},http:async()=>{external();return {status:200,body:{message:'OK'}};}});
  else if(kind==='whatsapp')adapter=new WhatsAppUtilityAdapter({...common,endpoint:'https://waba.example.test/messages',apiKey:async()=>{await pause();return 'synthetic-key';},http:async()=>{external();return {status:200,body:{messages:[{id:'message-a'}]}};}});
  else if(kind==='fcm')adapter=new PushAdapter({...common,transport:fcmTransport({projectId:'proof-project',accessToken:async()=>{await pause();return 'synthetic-key';},http:async()=>{external();return {status:200,body:{name:'message-a'}};}})});
  else if(kind==='apns')adapter=new PushAdapter({...common,transport:apnsTransport({topic:'test.example',authorization:async()=>{await pause();return 'synthetic-key';},request:async()=>{external();return {status:200,headers:{'apns-id':'message-a'}};}})});
  else adapter=new SimpleInboxAdapter({...common,bodies:{put:async()=>{await pause();return 'encrypted-body';}},repository:{putInbox:async()=>{external();return {id:'inbox-a'};}}});
  const router=new SimpleChannelRouter({context:ctx,adapters:[adapter]});let operation=0;
  const current=vi.fn(async(_ctx:RuntimeContext,previous:DeliveryInput)=>eligible?{...previous,sourceRevision:revision}:null);
  const resolveDestination=vi.fn(async()=>({...destination}));
  const currentAndDestination=vi.fn(async(_ctx:RuntimeContext,previous:DeliveryInput)=>eligible
    ?{input:{...previous,sourceRevision:revision},destination:{...destination}}:null);
  const dispatcher=new SimpleNotificationDispatcher({scope:ctx,enabled:true,history,authorize:async()=>{},current,
    resolveDestination,...(combineProjection?{currentAndDestination}:{}),
    provider:value=>router.provider(value),attemptId:(_ctx,id)=>'attempt-'+id,operationId:()=>String(++operation),clock,
    deliver:(ctx,request)=>router.deliver(ctx,request)});
  const input:DeliveryInput={scope:ctx,source:{kind:'call',id:'call-a'},eventId:'schedule-r1:reminder',recipientId:'person-a',channel,sourceRevision:'r1',dueAt:now,
    expiresAt:'2026-11-06T10:00:01.000Z',template:{key:'call',version:'1',data:{}}};
  return {dispatcher,input,history,external,ready,release,current,resolveDestination,currentAndDestination,change:(reason:'cancelled'|'expired'|'revision')=>{if(reason==='cancelled')eligible=false;else if(reason==='expired')time+=2000;else revision='r2';}};
}

describe('actual last pre-send boundary',()=>{
  for(const kind of ['linked','zepto','whatsapp','fcm','apns','inbox'] as const){
    it(kind+' rechecks source/policy/expiry after asynchronous preparation, paired with a valid send',async()=>{
      for(const reason of ['cancelled','expired','revision'] as const){
        const f=fixture(kind),sending=f.dispatcher.dispatch(ctx,f.input);
        await f.ready.promise;f.change(reason);f.release.resolve();
        const result=await sending;
        expect(result).toMatchObject({outcome:'failed'});expect(result).not.toMatchObject({outcome:'uncertain'});
        expect(f.external).not.toHaveBeenCalled();
      }
      const good=fixture(kind),sending=good.dispatcher.dispatch(ctx,good.input);
      await good.ready.promise;good.release.resolve();
      expect(await sending).toMatchObject({outcome:'accepted'});expect(good.external).toHaveBeenCalledOnce();
    });
  }
  it('reprojects the combined route after email preparation and never falls back on lost eligibility',async()=>{
    for(const cancelled of [true,false]){
      const f=fixture('zepto',true),sending=f.dispatcher.dispatch(ctx,f.input);
      await f.ready.promise;
      expect(f.currentAndDestination).toHaveBeenCalledTimes(3);
      if(cancelled)f.change('cancelled');
      f.release.resolve();
      expect(await sending).toMatchObject({outcome:cancelled?'failed':'accepted'});
      expect(f.currentAndDestination).toHaveBeenCalledTimes(4);
      expect(f.current).not.toHaveBeenCalled();
      expect(f.resolveDestination).not.toHaveBeenCalled();
      expect(f.external).toHaveBeenCalledTimes(cancelled?0:1);
    }
  });
  it('abort during credentials is a known no-send, while a post-request network failure remains uncertain',async()=>{
    const f=fixture('zepto'),controller=new AbortController(),sending=f.dispatcher.dispatch(ctx,f.input,controller.signal);
    await f.ready.promise;controller.abort();f.release.resolve();
    expect(await sending).toMatchObject({outcome:'failed'});expect(f.external).not.toHaveBeenCalled();
    const history=new FixtureHistory();
    const dispatcher=new SimpleNotificationDispatcher({scope:ctx,enabled:true,history,authorize:async()=>{},current:async(_ctx,value)=>value,
      resolveDestination:async()=>({id:'dest-a',applicationId:ctx.applicationId,personId:'person-a',channel:'email',privateReference:'opaque',enabled:true,permission:'granted',locale:'en'}),
      provider:()=>({kind:'fixture',accountId:'provider-a'}),attemptId:()=> 'attempt-a',operationId:()=> 'operation-a',clock:()=>new Date(now),deliver:async()=>{throw new Error('request response lost');}});
    expect(await dispatcher.dispatch(ctx,{...f.input,expiresAt:'2026-11-06T11:00:00Z'})).toMatchObject({outcome:'uncertain'});
  });
  it.each(['combined', 'separate', 'combined with unavailable history'] as const)(
    '%s projection failure after attempt creation can retry only with the original dispatcher',
    async mode => {
      const history = new FixtureHistory();
      const interrupted = new Error('Synthetic graph read interrupted');
      const unavailableHistory = new Error('Synthetic graph write interrupted');
      const clock = () => new Date(now);
      const destination: Destination = {
        id: 'dest-a', applicationId: ctx.applicationId, personId: 'person-a', channel: 'email',
        privateReference: 'opaque', enabled: true, permission: 'granted', locale: 'en',
      };
      const input: DeliveryInput = {
        scope: ctx, source: {kind: 'call', id: 'call-a'}, eventId: 'reminder', recipientId: destination.personId,
        channel: 'email', sourceRevision: 'r1', dueAt: now, expiresAt: '2026-11-06T11:00:00Z',
        template: {key: 'call', version: '1', data: {}},
      };
      let operation = 0;
      let reads = 0;
      const project = async (value: DeliveryInput) => {
        if (++reads === 2) throw interrupted;
        return {input: value, destination};
      };
      const deliver = vi.fn(async () => ({
        state: 'accepted' as const, acceptedAt: now, providerMessageId: 'fixture-receipt',
      }));
      const options: ConstructorParameters<typeof SimpleNotificationDispatcher>[0] = {
        scope: ctx, enabled: true, history, authorize: async () => {},
        current: async (_ctx, value) => mode === 'separate' ? (await project(value)).input : value,
        resolveDestination: async () => destination,
        ...(mode !== 'separate' ? {currentAndDestination: (_ctx, value) => project(value)} : {}),
        provider: () => ({kind: 'fixture', accountId: 'provider-a'}),
        attemptId: (_ctx, id) => 'attempt-' + id,
        operationId: () => String(++operation),
        clock,
        deliver: async (_ctx, request) => {
          await request.beforeSend();
          return deliver();
        },
      };
      if (mode === 'combined with unavailable history') vi.spyOn(history, 'observe').mockRejectedValueOnce(unavailableHistory);
      const owner = new SimpleNotificationDispatcher(options);
      const first = owner.dispatch(ctx, input);
      if (mode === 'combined with unavailable history') {
        await expect(first).rejects.toMatchObject({errors: [interrupted, unavailableHistory]});
      } else {
        await expect(first).rejects.toBe(interrupted);
      }
      expect(deliver).not.toHaveBeenCalled();
      expect([...history.state.attempts.values()].map(row => row.record.outcome))
        .toEqual([mode === 'combined with unavailable history' ? 'attempting' : 'failed']);
      await expect(new SimpleNotificationDispatcher(options).dispatch(ctx, input))
        .resolves.toMatchObject({reason: 'already-recorded'});
      const attempts = await Promise.all([owner.dispatch(ctx, input), owner.dispatch(ctx, input)]);
      expect(attempts).toMatchObject([{outcome: 'accepted'}, {reason: 'already-recorded'}]);
      expect(deliver).toHaveBeenCalledTimes(1);
      expect([...history.state.attempts.values()].map(row => row.record.outcome)).toEqual(['failed', 'accepted']);
    },
  );
  it('pre-send source read failure remains visible and records no external effect',async()=>{
    const ready=deferred<void>(),release=deferred<void>(),history=new FixtureHistory(),http=vi.fn(async()=>({status:200,body:{message:'OK'}}));let failed=false;
    const destination={id:'dest-a',applicationId:ctx.applicationId,personId:'person-a',channel:'email',privateReference:'opaque',enabled:true,permission:'granted' as const,locale:'en'};
    const adapter=new ZeptoMailAdapter({context:ctx,templates,providerAccountId:'provider-a',clock:()=>new Date(now),destinations:{resolve:async()=>destination,privateValue:async()=>({kind:'email',address:'synthetic@example.test'})},
      sender:{address:'sender@example.test'},endpoint:'https://mail.example.test/send',authorization:async()=>{ready.resolve();await release.promise;return 'synthetic-key';},http});
    const router=new SimpleChannelRouter({context:ctx,adapters:[adapter]}),f=fixture('zepto');
    const dispatcher=new SimpleNotificationDispatcher({scope:ctx,enabled:true,history,authorize:async()=>{},current:async(_ctx,value)=>{if(failed)throw new Error('source read unavailable');return value;},
      resolveDestination:async()=>destination,provider:value=>router.provider(value),attemptId:()=> 'attempt-a',operationId:()=> 'operation-a',clock:()=>new Date(now),deliver:(ctx,request)=>router.deliver(ctx,request)});
    const sending=dispatcher.dispatch(ctx,f.input);await ready.promise;failed=true;release.resolve();
    await expect(sending).rejects.toMatchObject({code:'notification-not-sent',reason:'check-failed'});
    expect(http).not.toHaveBeenCalled();expect([...history.state.attempts.values()][0]?.record.outcome).toBe('failed');
  });
  it('FCM retries only an actual future header, never a missing/malformed/expired backoff',async()=>{
    for(const header of [undefined,'invalid','0','-1','Fri, 06 Nov 2026 09:00:00 GMT','60']){
      let time=Date.parse(now),operation=0;const history=new FixtureHistory(),http=vi.fn(async(_request:ChannelHttpRequest)=>({status:429,headers:header===undefined?{}:{'Retry-After':header},body:{}}));
      const destination={id:'device-a',applicationId:ctx.applicationId,personId:'person-a',channel:'push',privateReference:'opaque-device',enabled:true,permission:'granted' as const,locale:'en'};
      const adapter=new PushAdapter({context:ctx,templates,providerAccountId:'push-a',clock:()=>new Date(time),destinations:{resolve:async()=>destination,privateValue:async()=>({kind:'push',platform:'fcm',token:'synthetic-device'})},
        transport:fcmTransport({projectId:'proof-project',accessToken:async()=> 'synthetic-key',http,clock:()=>new Date(time)})});
      const router=new SimpleChannelRouter({context:ctx,adapters:[adapter]});
      const dispatcher=new SimpleNotificationDispatcher({scope:ctx,enabled:true,history,authorize:async()=>{},current:async(_ctx,value)=>value,resolveDestination:async()=>destination,
        provider:value=>router.provider(value),attemptId:(_ctx,id)=>'attempt-'+id,operationId:()=>String(++operation),clock:()=>new Date(time),providerRetry:{maxAttempts:2},deliver:(ctx,request)=>router.deliver(ctx,request)});
      const input:DeliveryInput={scope:ctx,source:{kind:'call',id:'call-a'},eventId:'reminder',recipientId:'person-a',channel:'push',destinationId:'device-a',sourceRevision:'r1',dueAt:now,template:{key:'call',version:'1',data:{}}};
      expect(await dispatcher.dispatch(ctx,input)).toMatchObject({outcome:'failed'});time+=60000;await dispatcher.dispatch(ctx,input);
      expect(http).toHaveBeenCalledTimes(header==='60'?2:1);
    }
  });
});
