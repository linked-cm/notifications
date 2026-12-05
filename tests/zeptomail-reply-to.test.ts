import * as channelFixture from './fixtures/channel-delivery.js';
import {describe,expect,it,vi} from 'vitest';
import {ZeptoMailAdapter,NotificationNotSentError} from '../src/channels.js';
import type {ZeptoMailOptions,ChannelHttpRequest} from '../src/channels.js';

const {now,ref,data,fixture}=channelFixture;
const replyInvalid='ZeptoMail reply-to invalid';
const endpoint='https://api.zeptomail.com/v1.1/email';
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(accept=>{resolve=accept;});return {promise,resolve};}
function messageOf(adapter:ZeptoMailAdapter,destinationId:string):ReturnType<ZeptoMailAdapter['render']>{
  const rendered=adapter.render(ref,'en',data);
  return {...rendered,destinationId,content:{...rendered.content,operationId:'operation-a'}};
}
function legacyBody(message:ReturnType<typeof messageOf>){
  return {
    from:{address:'sender@example.test'},
    to:[{email_address:{address:'recipient@example.test'}}],
    subject:message.content.subject,
    htmlbody:message.content.html,
    textbody:message.content.text,
    client_reference:'operation-a',
    track_clicks:false,
    track_opens:false,
  };
}
describe('ZeptoMail reply_to',()=>{
  it('omits reply_to and keeps the complete legacy body when replyTo is undefined',async()=>{
    const f=fixture('email',{kind:'email',address:'recipient@example.test'}),http=vi.fn(async(_input:ChannelHttpRequest)=>({status:200,body:{message:'OK',request_id:'real-request-id'}}));
    const adapter=new ZeptoMailAdapter({...f.options,sender:{address:'sender@example.test'},endpoint,authorization:async()=>'synthetic-auth',http});
    const message=messageOf(adapter,f.destination.id);
    expect(await adapter.send(message,'logical-one')).toEqual({state:'accepted',acceptedAt:now,providerMessageId:'real-request-id'});
    expect(http.mock.calls[0]?.[0].body).toEqual(legacyBody(message));
    expect(http.mock.calls[0]?.[0].body).not.toHaveProperty('reply_to');
  });
  it('sends one or more plain reply_to entries and preserves a spaced name',async()=>{
    const f=fixture('email',{kind:'email',address:'recipient@example.test'}),http=vi.fn(async(_input:ChannelHttpRequest)=>({status:200,body:{message:'OK'}}));
    const single=new ZeptoMailAdapter({...f.options,sender:{address:'sender@example.test'},endpoint,authorization:async()=>'synthetic-auth',http,replyTo:[{address:'replies@example.test'}]});
    const once=messageOf(single,f.destination.id);
    expect((await single.send(once,'logical-one')).state).toBe('accepted');
    expect(http.mock.calls[0]?.[0].body).toEqual({...legacyBody(once),reply_to:[{address:'replies@example.test'}]});
    const named=[{address:'replies@example.test',name:'Reply Desk'},{address:'replies@example.test'}];
    const multiple=new ZeptoMailAdapter({...f.options,sender:{address:'sender@example.test'},endpoint,authorization:async()=>'synthetic-auth',http,replyTo:named});
    const again=messageOf(multiple,f.destination.id);
    expect((await multiple.send(again,'logical-two')).state).toBe('accepted');
    expect(http.mock.calls[1]?.[0].body).toEqual({...legacyBody(again),reply_to:[{address:'replies@example.test',name:'Reply Desk'},{address:'replies@example.test'}]});
  });
  it('keeps the captured reply_to while caller list, entry, and name change during held preparation',async()=>{
    const held=deferred<void>(),release=deferred<void>();
    const f=fixture('email',{kind:'email',address:'recipient@example.test'});
    f.resolver.privateValue.mockImplementation(async()=>{held.resolve();await release.promise;return {kind:'email',address:'recipient@example.test'};});
    const http=vi.fn(async(_input:ChannelHttpRequest)=>({status:200,body:{message:'OK'}}));
    const replyTo=[{address:'replies@example.test',name:'Reply Desk'}];
    const options:ZeptoMailOptions={...f.options,sender:{address:'sender@example.test'},endpoint,authorization:async()=>'synthetic-auth',http,replyTo};
    const adapter=new ZeptoMailAdapter(options),message=messageOf(adapter,f.destination.id),sending=adapter.send(message,'logical-one');
    await held.promise;replyTo.push({address:'replies@example.test',name:'Changed Desk'});replyTo[0]!.address='sender@example.test';replyTo[0]!.name='Changed Desk';release.resolve();
    expect((await sending).state).toBe('accepted');
    expect(http.mock.calls[0]?.[0].body).toEqual({...legacyBody(message),reply_to:[{address:'replies@example.test',name:'Reply Desk'}]});
  });
  it('keeps later sends on the captured reply_to after a host mutates the previous payload',async()=>{
    const f=fixture('email',{kind:'email',address:'recipient@example.test'});
    const captured:unknown[]=[];
    const http=vi.fn(async(input:ChannelHttpRequest)=>{
      captured.push(structuredClone(input.body));
      const reply=input.body.reply_to as Array<{address:string;name?:string}>;
      reply[0]!.address='sender@example.test';reply[0]!.name='Changed Desk';reply.push({address:'recipient@example.test'});
      return {status:200,body:{message:'OK'}};
    });
    const adapter=new ZeptoMailAdapter({...f.options,sender:{address:'sender@example.test'},endpoint,authorization:async()=>'synthetic-auth',http,replyTo:[{address:'replies@example.test',name:'Reply Desk'}]});
    const message=messageOf(adapter,f.destination.id);
    expect((await adapter.send(message,'logical-one')).state).toBe('accepted');
    expect((await adapter.send(message,'logical-two')).state).toBe('accepted');
    expect(captured[1]).toEqual({...legacyBody(message),reply_to:[{address:'replies@example.test',name:'Reply Desk'}]});
  });
  it('rejects an invalid replyTo at construction with one constant message and no HTTP',()=>{
    const cases:unknown[]=[
      [],
      Array(1),
      [undefined],
      null,
      'replies@example.test',
      [null],
      [{}],
      [{address:'replies'}],
      [{address:'replies@example.test@example.test'}],
      [{address:'replies @example.test'}],
      [{address:'replies@example.test\n'}],
      [{address:'replies@example.test\u0001'}],
      [{address:1}],
      [{name:'Reply Desk'}],
      [{address:'replies@example.test',name:''}],
      [{address:'replies@example.test',name:'   '}],
      [{address:'replies@example.test',name:'Reply\nDesk'}],
      [{address:'replies@example.test',name:1}],
    ];
    for(const replyTo of cases){
      const f=fixture('email',{kind:'email',address:'recipient@example.test'}),http=vi.fn(async(_input:ChannelHttpRequest)=>({status:200,body:{message:'OK'}})),authorization=vi.fn(async()=>'synthetic-auth');
      expect(()=>new ZeptoMailAdapter({...f.options,sender:{address:'sender@example.test'},endpoint,authorization,http,replyTo:replyTo as NonNullable<ZeptoMailOptions['replyTo']>})).toThrow(new TypeError(replyInvalid));
      try{new ZeptoMailAdapter({...f.options,sender:{address:'sender@example.test'},endpoint,authorization,http,replyTo:replyTo as NonNullable<ZeptoMailOptions['replyTo']>});}
      catch(error){expect(error).toBeInstanceOf(TypeError);expect((error as Error).message).toBe(replyInvalid);expect((error as Error).message).not.toContain('@');}
      expect(http).not.toHaveBeenCalled();expect(authorization).not.toHaveBeenCalled();expect(f.resolver.resolve).not.toHaveBeenCalled();expect(f.resolver.privateValue).not.toHaveBeenCalled();
    }
  });
  it('still accepts a nearby address and preserves spaces inside the reply name',async()=>{
    const f=fixture('email',{kind:'email',address:'recipient@example.test'}),http=vi.fn(async(_input:ChannelHttpRequest)=>({status:200,body:{message:'OK',request_id:'real-request-id'}}));
    const adapter=new ZeptoMailAdapter({...f.options,sender:{address:'sender@example.test'},endpoint,authorization:async()=>'synthetic-auth',http,replyTo:[{address:'replies@example.test',name:' Reply Desk '}]});
    const message=messageOf(adapter,f.destination.id);
    expect(await adapter.send(message,'logical-one')).toEqual({state:'accepted',acceptedAt:now,providerMessageId:'real-request-id'});
    expect(http.mock.calls[0]?.[0].body.reply_to).toEqual([{address:'replies@example.test',name:' Reply Desk '}]);
  });
  it('keeps abort and beforeSend from reaching HTTP',async()=>{
    const f=fixture('email',{kind:'email',address:'recipient@example.test'}),http=vi.fn(async(_input:ChannelHttpRequest)=>({status:200,body:{message:'OK',request_id:'real-request-id'}}));
    let release!:(value:string)=>void;const authorization=new Promise<string>(resolve=>{release=resolve;});
    const aborted=new ZeptoMailAdapter({...f.options,sender:{address:'sender@example.test'},endpoint,authorization:()=>authorization,http});
    const signal=new AbortController(),pending=aborted.send(messageOf(aborted,f.destination.id),'logical-one',signal.signal);
    signal.abort();release('synthetic-auth');
    expect((await pending).state).toBe('uncertain');expect(http).not.toHaveBeenCalled();
    let releaseGuard!:(value:string)=>void;const guardedAuth=new Promise<string>(resolve=>{releaseGuard=resolve;});
    const guarded=new ZeptoMailAdapter({...f.options,sender:{address:'sender@example.test'},endpoint,authorization:()=>guardedAuth,http,replyTo:[{address:'replies@example.test'}]});
    const guardSignal=new AbortController(),guardedSend=guarded.send(messageOf(guarded,f.destination.id),'logical-two',guardSignal.signal,async()=>{});
    guardSignal.abort();releaseGuard('synthetic-auth');
    await expect(guardedSend).rejects.toMatchObject({code:'notification-not-sent',reason:'aborted'});
    expect(http).not.toHaveBeenCalled();
    const beforeSend=vi.fn(async()=>{throw new NotificationNotSentError('ineligible');});
    const refused=new ZeptoMailAdapter({...f.options,sender:{address:'sender@example.test'},endpoint,authorization:async()=>'synthetic-auth',http});
    await expect(refused.send(messageOf(refused,f.destination.id),'logical-three',undefined,beforeSend)).rejects.toMatchObject({code:'notification-not-sent',reason:'ineligible'});
    expect(beforeSend).toHaveBeenCalledOnce();expect(http).not.toHaveBeenCalled();
    const allowed=vi.fn(async()=>{});
    expect((await refused.send(messageOf(refused,f.destination.id),'logical-four',undefined,allowed)).state).toBe('accepted');
    expect(allowed).toHaveBeenCalledOnce();expect(http).toHaveBeenCalledOnce();
  });
});
