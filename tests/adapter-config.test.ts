import * as channelFixture from './fixtures/channel-delivery.js';
import {describe,expect,it,vi} from 'vitest';
import {LinkedEmailAdapter,ZeptoMailAdapter,WhatsAppUtilityAdapter,PushAdapter,NotificationTemplates,fcmTransport,apnsTransport} from '../src/channels.js';
import type {LinkedEmailOptions,ZeptoMailOptions,WhatsAppOptions,PushOptions,PrivateDestination,ChannelHttpRequest} from '../src/channels.js';

const ctx={organizationId:'org-a',applicationId:'app-a',environmentId:'test',actorId:'worker-a'};
const templates=new NotificationTemplates([{key:'call',version:'1',locales:{en:{title:'Call',subject:'Call',text:'Call',html:'<p>Call</p>',requiredVariables:[],whatsapp:{name:'registered_call',category:'UTILITY',approval:'approved',languageCode:'en_US',bodyVariables:[]}}}}]);
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(accept=>{resolve=accept;});return {promise,resolve};}
function common(channel:string,value:PrivateDestination){
  const ready=deferred<void>(),release=deferred<void>();
  const destination={id:'destination-a',applicationId:ctx.applicationId,personId:'person-a',channel,privateReference:'opaque-a',enabled:true,permission:'granted' as const,locale:'en'};
  const destinations={resolve:async()=>destination,privateValue:async()=>{ready.resolve();await release.promise;return value;}};
  return {ready,release,options:{context:ctx,templates,destinations,providerAccountId:'account-a'}};
}
describe('immutable configured adapter bindings',()=>{
  it('LinkedEmail preserves the configured hook/sender during private lookup; the hook itself can read live credentials',async()=>{
    const f=common('email',{kind:'email',address:'synthetic@example.test'}),sent:unknown[]=[],replacement=vi.fn();let hookState='rotated-a';
    const options:LinkedEmailOptions={...f.options,sender:{address:'sender-a@example.test',name:'Account A'},sendEmail:async value=>{sent.push({value,hookState});}};
    const adapter=new LinkedEmailAdapter(options),sending=adapter.send({...adapter.render({key:'call',version:'1'},'en',{}),destinationId:'destination-a'},'key');
    await f.ready.promise;options.sendEmail=async()=>{replacement();};options.sender.address='sender-b@example.test';options.providerAccountId='account-b';hookState='rotated-within-a';f.release.resolve();
    expect((await sending).state).toBe('accepted');expect(replacement).not.toHaveBeenCalled();expect(sent).toEqual([expect.objectContaining({hookState:'rotated-within-a',value:expect.objectContaining({from:{address:'sender-a@example.test',name:'Account A'}})})]);
    expect(adapter.providerAccountId).toBe('account-a');
  });
  it('ZeptoMail snapshots authorization/HTTP/sender and resolver method identities without losing live consent checks',async()=>{
    const f=common('email',{kind:'email',address:'synthetic@example.test'}),http=vi.fn(async(_request:ChannelHttpRequest)=>({status:200,body:{message:'OK'}})),replacement=vi.fn();
    const options:ZeptoMailOptions={...f.options,sender:{address:'sender-a@example.test'},endpoint:'https://account-a.example.test/send',authorization:async()=> 'synthetic-account-a',http};
    const adapter=new ZeptoMailAdapter(options),sending=adapter.send({...adapter.render({key:'call',version:'1'},'en',{}),destinationId:'destination-a'},'key');
    await f.ready.promise;options.authorization=async()=> 'synthetic-account-b';options.http=async()=>{replacement();return {status:200,body:{message:'OK'}};};options.sender.address='sender-b@example.test';
    options.destinations.resolve=async()=>null;f.release.resolve();
    expect((await sending).state).toBe('accepted');expect(replacement).not.toHaveBeenCalled();expect(http.mock.calls[0]?.[0]).toMatchObject({url:'https://account-a.example.test/send',headers:{Authorization:'synthetic-account-a'},body:{from:{address:'sender-a@example.test'}}});
    expect(adapter.providerAccountId).toBe('account-a');
  });
  it('WhatsApp snapshots key/HTTP/callback configuration while an independent live key hook still runs',async()=>{
    const f=common('whatsapp',{kind:'whatsapp',phone:'15555550123'}),http=vi.fn(async(_request:ChannelHttpRequest)=>({status:200,body:{messages:[{id:'message-a'}]}})),replacement=vi.fn();
    const options:WhatsAppOptions={...f.options,endpoint:'https://account-a.example.test/send',apiKey:async()=> 'synthetic-account-a',http,callbackDataSupported:true};
    const adapter=new WhatsAppUtilityAdapter(options),message={...adapter.render({key:'call',version:'1'},'en',{}),destinationId:'destination-a'},sending=adapter.send(message,'key');
    await f.ready.promise;options.apiKey=async()=> 'synthetic-account-b';options.http=async()=>{replacement();return {status:200,body:{messages:[{id:'message-b'}]}};};options.callbackDataSupported=false;f.release.resolve();
    expect((await sending).state).toBe('accepted');expect(replacement).not.toHaveBeenCalled();expect(http.mock.calls[0]?.[0].headers['D360-API-KEY']).toBe('synthetic-account-a');
    expect(http.mock.calls[0]?.[0].body).toHaveProperty('biz_opaque_callback_data');
  });
  it('PushAdapter preserves its configured transport despite replacement during private lookup',async()=>{
    const f=common('push',{kind:'push',platform:'fcm',token:'synthetic-device'}),transport=vi.fn(async()=>({state:'accepted' as const,providerMessageId:'message-a'})),replacement=vi.fn();
    const options:PushOptions={...f.options,transport};const adapter=new PushAdapter(options),sending=adapter.send({...adapter.render({key:'call',version:'1'},'en',{}),destinationId:'destination-a'},'key');
    await f.ready.promise;options.transport=async()=>{replacement();return {state:'accepted',providerMessageId:'message-b'};};f.release.resolve();
    expect(await sending).toMatchObject({state:'accepted',providerMessageId:'message-a'});expect(transport).toHaveBeenCalledOnce();expect(replacement).not.toHaveBeenCalled();
  });
  it('FCM factory preserves credential/HTTP/project and per-call target snapshots across awaits',async()=>{
    const ready=deferred<void>(),release=deferred<string>(),http=vi.fn(async(_request:ChannelHttpRequest)=>({status:200,body:{name:'message-a'}})),replacement=vi.fn();
    const options:Parameters<typeof fcmTransport>[0]={projectId:'project-a',accessToken:async()=>{ready.resolve();return release.promise;},http};const transport=fcmTransport(options);
    options.accessToken=async()=> 'synthetic-b';const input={platform:'fcm',token:'device-a',title:'Call',body:'Call',data:{notice:'a'},operationId:'operation-a'},sending=transport(input);
    await ready.promise;options.projectId='project-b';options.http=async()=>{replacement();return {status:200,body:{name:'message-b'}};};input.token='device-b';input.data.notice='b';release.resolve('synthetic-a');
    expect(await sending).toMatchObject({state:'accepted',providerMessageId:'message-a'});expect(replacement).not.toHaveBeenCalled();
    expect(http.mock.calls[0]?.[0]).toMatchObject({url:'https://fcm.googleapis.com/v1/projects/project-a/messages:send',headers:{Authorization:'Bearer synthetic-a'},body:{message:{token:'device-a',data:{notice:'a'}}}});
  });
  it('APNs factory preserves authorization/request/topic and per-call targets across awaits',async()=>{
    const ready=deferred<void>(),release=deferred<string>(),request=vi.fn(async(_value:{deviceToken:string;headers:Readonly<Record<string,string>>;body:Readonly<Record<string,unknown>>})=>({status:200,headers:{'apns-id':'message-a'}})),replacement=vi.fn();
    const options:Parameters<typeof apnsTransport>[0]={topic:'topic-a',authorization:async()=>{ready.resolve();return release.promise;},request};const transport=apnsTransport(options);
    options.authorization=async()=> 'synthetic-b';const input={platform:'apns',token:'device-a',title:'Call',body:'Call',data:{notice:'a'},operationId:'operation-a'},sending=transport(input);
    await ready.promise;options.topic='topic-b';options.request=async()=>{replacement();return {status:200,headers:{'apns-id':'message-b'}};};input.token='device-b';input.data.notice='b';release.resolve('synthetic-a');
    expect(await sending).toMatchObject({state:'accepted',providerMessageId:'message-a'});expect(replacement).not.toHaveBeenCalled();
    expect(request.mock.calls[0]?.[0]).toMatchObject({deviceToken:'device-a',headers:{authorization:'bearer synthetic-a','apns-topic':'topic-a'},body:{notice:'a'}});
  });
});

describe('preserved channel business behavior',()=>{
  const {ctx,now,definition,ref,data,fixture,signedMeta}=channelFixture;
  it('acceptedNotDelivered: a void LinkedEmail hook creates neither a provider ID nor delivered status',async()=>{
    const f=fixture('email',{kind:'email',address:'synthetic@example.test'}),sendEmail=vi.fn(async()=>{});
    const adapter=new LinkedEmailAdapter({...f.options,sender:{address:'sender@example.test',name:'Fixture'},sendEmail});
    const message={...adapter.render(ref,'en',data),destinationId:f.destination.id};
    const result=await adapter.send(message,'logical-one');
    expect(result).toEqual({state:'accepted',acceptedAt:now});expect(result).not.toHaveProperty('providerMessageId');
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });
  it('a lost email-hook response stays uncertain, not a false failure or acceptance',async()=>{
    const f=fixture('email',{kind:'email',address:'synthetic@example.test'});
    const adapter=new LinkedEmailAdapter({...f.options,sender:{address:'sender@example.test',name:'Fixture'},sendEmail:async()=>{throw new Error('private provider details');}});
    const result=await adapter.send({...adapter.render(ref,'en',data),destinationId:f.destination.id,content:{...adapter.render(ref,'en',data).content,operationId:'known-op'}},'logical-one');
    expect(result).toEqual({state:'uncertain',operationId:'known-op'});expect(JSON.stringify(result)).not.toContain('private');
  });
  it('disposal during credential resolution prevents a new provider POST',async()=>{
    const f=fixture('email',{kind:'email',address:'synthetic@example.test'}),http=vi.fn(async(_input:ChannelHttpRequest)=>({status:200,body:{message:'OK'}}));
    let release!:(value:string)=>void;const authorization=new Promise<string>(resolve=>{release=resolve;});
    const adapter=new ZeptoMailAdapter({...f.options,sender:{address:'sender@example.test'},endpoint:'https://api.zeptomail.com/v1.1/email',authorization:()=>authorization,http});
    const signal=new AbortController(),sending=adapter.send({...adapter.render(ref,'en',data),destinationId:f.destination.id},'one',signal.signal);
    signal.abort();release('synthetic-key');expect((await sending).state).toBe('uncertain');expect(http).not.toHaveBeenCalled();
  });
  it('ZeptoMail sends to the configured endpoint, returns real request ID, and does not retry unknown POSTs',async()=>{
    const f=fixture('email',{kind:'email',address:'synthetic@example.test'}),http=vi.fn(async(_input:ChannelHttpRequest)=>({status:200,body:{message:'OK',request_id:'real-request-id'}}));
    const adapter=new ZeptoMailAdapter({...f.options,sender:{address:'sender@example.test'},endpoint:'https://api.zeptomail.com/v1.1/email',authorization:async()=> 'fixture-auth',http});
    const message={...adapter.render(ref,'en',data),destinationId:f.destination.id,content:{...adapter.render(ref,'en',data).content,operationId:'operation-a'}};
    expect(await adapter.send(message,'logical-one')).toEqual({state:'accepted',acceptedAt:now,providerMessageId:'real-request-id'});
    expect(http.mock.calls[0]?.[0].body.client_reference).toBe('operation-a');
    expect(http.mock.calls[0]?.[0].body.track_opens).toBe(false);
    http.mockRejectedValueOnce(new Error('network unknown'));
    expect((await adapter.send(message,'logical-one')).state).toBe('uncertain');expect(http).toHaveBeenCalledTimes(2);
  });
  it('FCM and APNs transports expose acceptance only and keep tokens in backend requests',async()=>{
    const http=vi.fn(async(_input:ChannelHttpRequest)=>({status:200,body:{name:'projects/proof/messages/one'}}));
    const fcm=fcmTransport({projectId:'proof-project',accessToken:async()=> 'private-oauth-token',http});
    expect(await fcm({platform:'fcm',token:'private-device-token',title:'title',body:'body',data:{},operationId:'op-a'})).toEqual({state:'accepted',providerMessageId:'projects/proof/messages/one'});
    expect(http.mock.calls[0]?.[0].url).toBe('https://fcm.googleapis.com/v1/projects/proof-project/messages:send');
    const request=vi.fn(async()=>({status:200,headers:{'apns-id':'real-apns-id'}}));
    const apns=apnsTransport({topic:'test.example.app',authorization:async()=> 'private-apns-jwt',request});
    expect(await apns({platform:'apns',token:'private-device-token',title:'title',body:'body',data:{},operationId:'op-a'})).toEqual({state:'accepted',providerMessageId:'real-apns-id'});
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('explicit invalid FCM registration disables only that destination and never sends to it again',async()=>{
    const f=fixture('push',{kind:'push',platform:'fcm',token:'private-device-token'}),http=vi.fn(async(_input:ChannelHttpRequest)=>({status:404,body:{error:{details:[{errorCode:'UNREGISTERED'}]}}}));
    const revokeInvalid=vi.fn(async()=>{f.destination.enabled=false;});
    const adapter=new PushAdapter({...f.options,destinations:{...f.resolver,revokeInvalid},transport:fcmTransport({projectId:'proof-project',accessToken:async()=> 'private-oauth',http})});
    const message={...adapter.render(ref,'en',data),destinationId:f.destination.id};
    await expect(adapter.send(message,'one')).rejects.toMatchObject({code:'channel-rejected',invalidDestination:true});
    expect(revokeInvalid).toHaveBeenCalledWith(ctx,f.destination.id);
    await expect(adapter.send(message,'two')).rejects.toThrow('destination unavailable');expect(http).toHaveBeenCalledTimes(1);
  });
  it('FCM provider quota rejection carries documented safe backoff while ambiguous HTTP timeout stays uncertain',async()=>{
    const input={platform:'fcm',token:'private-device-token',title:'title',body:'body',data:{},operationId:'op-a'};
    const transport=fcmTransport({projectId:'proof-project',accessToken:async()=> 'synthetic-key',clock:()=>new Date(now),http:async()=>({status:429,headers:{'Retry-After':'90'},body:{}})});
    await expect(transport(input)).rejects.toMatchObject({code:'channel-rejected',status:429,retryAt:'2026-10-29T10:01:30.000Z'});
    const timeout=fcmTransport({projectId:'proof-project',accessToken:async()=> 'synthetic-key',http:async()=>({status:408,body:{}})});
    expect(await timeout(input)).toEqual({state:'uncertain',operationId:'op-a'});
  });

});
