import {createHmac} from 'node:crypto';
import {describe,expect,it,vi} from 'vitest';
import {CallbackAuthenticationError,ZeptoMailAdapter,zohoReceiptVerifier} from '../src/channels.js';
import type {DeliveryInput} from '../src/contracts/dispatch.js';
import {SimpleNotificationDispatcher} from '../src/backend/simple/SimpleNotificationDispatcher.js';
import {SimpleReceiptLedger} from '../src/backend/simple/SimpleReceiptLedger.js';
import {deliveryKey} from '../src/index.js';
import {FixtureHistory,FixtureReceipts} from './fixtures/simple-runtime.js';
import {ctx,fixture,now,ref,data} from './fixtures/channel-delivery.js';

const secret=Buffer.from('test-signing-key');
const provider={kind:'zeptomail',accountId:'provider-a'};
const requestId='synthetic-provider-request';
const operationId='synthetic-operation';
const recipientReference='synthetic-recipient-reference';

function event(request:string|null=requestId,kind='email_delivered',account=provider.accountId,eventId='callback-1'){
  return JSON.stringify({mailagent_key:account,webhook_request_id:eventId,event_message:[{
    ...(request===null?{}:{request_id:request}),
    email_info:{client_reference:operationId,email_reference:recipientReference,subject:'PRIVATE synthetic subject é'},
    event_data:[{object:kind,details:[{time:now}]}],
  }]});
}
function signed(payload:string,format:'raw-json'|'raw-form'|'decoded-form'='raw-json'){
  const text=format==='raw-json'?payload:new URLSearchParams({event:payload}).toString();
  const rawBody=Buffer.from(text);
  const signature=encodeURIComponent(createHmac('sha256',secret).update(format==='decoded-form'?payload:rawBody).digest('base64'));
  return {body:text,rawBody,headers:{
    'content-type':format==='raw-json'?'application/json; charset=utf-8':'application/x-www-form-urlencoded',
    'producer-signature':`ts=${Date.parse(now)};s=${signature};s-algorithm=HmacSHA256`,
  }};
}
function verifier(format:'raw-json'|'raw-form'|'decoded-form'='raw-json'){
  return zohoReceiptVerifier({secret,agentId:provider.accountId,maxClockSkewMs:1000,clock:()=>new Date(now),signatureFormat:format});
}
function setup(){
  const channel=fixture('email',{kind:'email',address:'recipient@example.test'});
  const history=new FixtureHistory(),receipts=new FixtureReceipts();
  const ledger=new SimpleReceiptLedger({scope:ctx,history,receipts,authorize:async()=>{}});
  const input:DeliveryInput={scope:ctx,source:{kind:'linked.session.occurrence',id:'occurrence-a'},eventId:'reminder-a',recipientId:'person-a',channel:'email',
    destinationId:'dest-a',sourceRevision:'revision-a',template:{key:ref.key,version:ref.version,data},dueAt:now};
  return {channel,history,receipts,ledger,input,key:deliveryKey(input)};
}
function sender(s:ReturnType<typeof setup>,onPost=async()=>{}){
  const http=vi.fn(async()=>{
    await onPost();
    return {status:200,body:{message:'OK',request_id:requestId}};
  });
  const adapter=new ZeptoMailAdapter({...s.channel.options,sender:{address:'sender@example.test'},endpoint:'https://mail.example.test/v1.1/email',
    authorization:async()=> 'synthetic-authorization',http});
  const dispatcher=new SimpleNotificationDispatcher({scope:ctx,enabled:true,history:s.history,authorize:async()=>{},
    current:async(_ctx,value)=>value,resolveDestination:async()=>s.channel.destination,provider:()=>provider,
    attemptId:()=> 'attempt-a',operationId:()=>operationId,clock:()=>new Date(now),
    deliver:async(_ctx,request)=>{
      const rendered=adapter.render(ref,'en',data);
      return adapter.send({...rendered,destinationId:request.destination.id,content:{...rendered.content,operationId:request.attempt.operationId}},
        request.attempt.key,request.signal,request.beforeSend);
    },
  });
  return {http,dispatch:()=>dispatcher.dispatch(ctx,s.input)};
}

describe('ZeptoMail receipt and acknowledgement binding',()=>{
  it('matches a signed delivery to the stored request across reconstruction and never retries it',async()=>{
    const s=setup(),mail=sender(s);
    expect(await mail.dispatch()).toMatchObject({outcome:'accepted',providerMessageId:requestId});
    const rebuilt=new SimpleReceiptLedger({scope:ctx,history:new FixtureHistory(s.history.state),receipts:s.receipts,authorize:async()=>{}});
    expect(await rebuilt.handle(ctx,provider,verifier(),signed(event()))).toEqual({stored:1,applied:1,unmatched:0});
    expect(await rebuilt.handle(ctx,provider,verifier(),signed(event()))).toEqual({stored:1,applied:1,unmatched:0});
    expect((await s.history.read(ctx,s.key))[0]).toMatchObject({outcome:'delivered',providerMessageId:requestId});
    expect(await mail.dispatch()).toMatchObject({state:'skipped',reason:'already-recorded'});
    expect(mail.http).toHaveBeenCalledOnce();expect(s.receipts.values.size).toBe(1);
    expect(JSON.stringify([...s.receipts.values])).not.toMatch(/PRIVATE|recipient@example/);
  });

  it('reconciles an open attempt after restart without sending a replacement',async()=>{
    const s=setup();
    await s.history.begin(ctx,{key:s.key,attemptId:'attempt-a',operationId,destinationId:'dest-a',sourceRevision:'revision-a',
      providerKind:provider.kind,providerAccountId:provider.accountId,attemptedAt:now});
    const rebuiltHistory=new FixtureHistory(s.history.state);
    const rebuilt=new SimpleReceiptLedger({scope:ctx,history:rebuiltHistory,receipts:s.receipts,authorize:async()=>{}});
    const restarted=sender({...s,history:rebuiltHistory});
    expect(await restarted.dispatch()).toMatchObject({state:'skipped',reason:'already-recorded'});
    expect(await rebuilt.handle(ctx,provider,verifier(),signed(event()))).toMatchObject({applied:1});
    expect((await rebuiltHistory.read(ctx,s.key))[0]).toMatchObject({outcome:'delivered',providerMessageId:requestId});
    expect(await restarted.dispatch()).toMatchObject({state:'skipped',reason:'already-recorded'});
    expect(restarted.http).not.toHaveBeenCalled();
  });

  it.each(['request present','request missing'])('keeps early terminal bounce on later HTTP acceptance (%s)',async(form)=>{
    const s=setup();
    const payload=event(form==='request present'?requestId:null,'hardbounce');
    const mail=sender(s,async()=>{
      expect(await s.ledger.handle(ctx,provider,verifier(),signed(payload))).toEqual({stored:1,applied:1,unmatched:0});
      expect((await s.history.read(ctx,s.key))[0]).toMatchObject({outcome:'failed'});
    });
    expect(await mail.dispatch()).toMatchObject({outcome:'failed',providerMessageId:requestId});
    expect(await mail.dispatch()).toMatchObject({state:'skipped',reason:'already-recorded'});
    expect(mail.http).toHaveBeenCalledOnce();
  });

  it('keeps signed mismatched request correlations pending and never treats undelivered as delivered',async()=>{
    const s=setup();
    await sender(s).dispatch();
    expect(await s.ledger.handle(ctx,provider,verifier(),signed(event('another-request')))).toEqual({stored:1,applied:0,unmatched:1});
    expect((await s.history.read(ctx,s.key))[0]).toMatchObject({outcome:'accepted',providerMessageId:requestId});
    expect(await verifier().verify(signed(event(requestId,'undelivered')))).toEqual([]);
    expect(await verifier().verify(signed(event(requestId,'email_delivered','another-agent')))).toEqual([]);
  });

  it('keeps existing decoded-form correlations and can explicitly use request binding on a new form route',async()=>{
    const callback=signed(event(),'decoded-form');
    expect((await verifier('decoded-form').verify(callback))[0]).toMatchObject({providerMessageId:recipientReference});
    const nullLegacy=event().replace(`"email_reference":"${recipientReference}"`,'"email_reference":null');
    const [operationOnly]=await verifier('decoded-form').verify(signed(nullLegacy,'decoded-form'));
    expect(operationOnly).toMatchObject({operationId});
    expect(operationOnly).not.toHaveProperty('providerMessageId');
    const requestVerifier=zohoReceiptVerifier({secret,agentId:provider.accountId,clock:()=>new Date(now),maxClockSkewMs:1000,
      signatureFormat:'decoded-form',correlation:'request-id'});
    expect((await requestVerifier.verify(callback))[0]).toMatchObject({providerMessageId:requestId});
  });

  it.each(['raw-json','raw-form'] as const)('verifies exact %s bytes and rejects a mismatched body format',async(format)=>{
    const payload=event(),callback=signed(payload,format),check=verifier(format);
    expect((await check.verify(callback))[0]).toMatchObject({providerMessageId:requestId});
    const {rawBody,...withoutRaw}=callback;
    await expect(check.verify(withoutRaw)).rejects.toBeInstanceOf(CallbackAuthenticationError);
    await expect(check.verify({...callback,rawBody:Buffer.concat([rawBody,Buffer.from(' ')])})).rejects.toBeInstanceOf(CallbackAuthenticationError);
    if(format==='raw-form'){
      const decodedSignature=signed(payload,'decoded-form').headers['producer-signature'];
      await expect(check.verify({...callback,headers:{...callback.headers,'producer-signature':decodedSignature}}))
        .rejects.toBeInstanceOf(CallbackAuthenticationError);
    }
    const opposite=format==='raw-json'?'application/x-www-form-urlencoded':'application/json';
    await expect(check.verify({...callback,headers:{...callback.headers,'content-type':opposite}})).rejects.toBeInstanceOf(CallbackAuthenticationError);
    expect((await check.verify({...callback,body:event('unverified-string')}))[0]).toMatchObject({providerMessageId:requestId});
  });

  it('snapshots raw bytes before awaiting host admission and redacts malformed payloads',async()=>{
    const s=setup();
    await sender(s).dispatch();
    let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    const ledger=new SimpleReceiptLedger({scope:ctx,history:s.history,receipts:s.receipts,authorize:()=>gate});
    const callback=signed(event());
    const handling=ledger.handle(ctx,provider,verifier(),callback);
    callback.rawBody.fill(0);
    release();
    expect(await handling).toMatchObject({applied:1});
    await expect(verifier().verify(signed('{"PRIVATE malformed', 'raw-json')))
      .rejects.toThrow(/^Notification callback authentication failed$/);
  });
});
