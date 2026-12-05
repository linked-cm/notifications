import {businessRepository} from './fixtures/business-repository.js';
import {WhatsAppUtilityAdapter} from '../src/channels.js';
import type {ChannelHttpRequest} from '../src/channels.js';
import * as channelFixture from './fixtures/channel-delivery.js';
import {describe, expect, it, vi} from 'vitest';
import type {IDataset} from '@_linked/core/interfaces/IDataset';
import type {Destination} from '../src/contracts/channels.js';
import type {DeliveryInput} from '../src/contracts/dispatch.js';
import {deliveryKey} from '../src/index.js';
import {NotificationTemplates, LinkedEmailAdapter, ZeptoMailAdapter, PushAdapter, fcmTransport, apnsTransport} from '../src/channels.js';
import type {LinkedEmailOptions} from '../src/channels.js';
import {SimpleChannelRepository, pushDeviceInputs} from '../src/backend/simple/SimpleChannelRepository.js';
import {SimpleChannelRouter, SimpleInboxAdapter} from '../src/backend/simple/SimpleChannelRouter.js';
import {SimpleNotificationDispatcher} from '../src/backend/simple/SimpleNotificationDispatcher.js';
import type {SimpleDeliveryRequest} from '../src/backend/simple/SimpleNotificationDispatcher.js';
import {FixtureHistory} from './fixtures/simple-runtime.js';

const ctx = {organizationId: 'org-a', applicationId: 'app-a', environmentId: 'test', branchId: 'main', actorId: 'automation-a'}, now = '2026-11-06T10:00:00.000Z';
const templates = new NotificationTemplates([{key: 'call', version: '1', locales: {en: {title: '{{title}}', subject: '{{title}}', text: '{{title}}', html: '<p>{{title}}</p>', requiredVariables: ['title'],
  whatsapp: {name: 'call_reminder', category: 'UTILITY', approval: 'approved', languageCode: 'en_US', bodyVariables: ['title']}}}}]);
const input: DeliveryInput = {scope: ctx, source: {kind: 'call', id: 'call-a'}, eventId: 'schedule-r1:reminder', recipientId: 'person-a', channel: 'email', sourceRevision: 'r1', dueAt: now,
  template: {key: 'call', version: '1', data: {title: 'A & B'}}};
const destination: Destination = {id: 'dest-a', applicationId: ctx.applicationId, personId: input.recipientId, channel: 'email', privateReference: 'opaque-email', enabled: true, permission: 'granted', locale: 'hi'};
const attempt = {key: deliveryKey(input), attemptId: 'attempt-a', operationId: 'operation-a', destinationId: destination.id, sourceRevision: 'r1', providerKind: 'linked-email', providerAccountId: 'provider-a', attemptedAt: now, outcome: 'attempting' as const};
describe('simple channel composition', () => {
  it('router uses an already persisted exact binding and carries operation correlation without an intent/job', async () => {
    const sendEmail = vi.fn(async (_input: Parameters<LinkedEmailOptions['sendEmail']>[0]) => {}), destinations = {resolve: async () => destination, privateValue: async () => ({kind: 'email' as const, address: 'synthetic@example.test'})};
    const adapter = new LinkedEmailAdapter({context: ctx, templates, destinations, providerAccountId: 'provider-a', sender: {address: 'sender@example.test', name: 'Fixture'}, sendEmail, clock: () => new Date(now)});
    const router = new SimpleChannelRouter({context: ctx, adapters: [adapter]});
    const request: SimpleDeliveryRequest = {input, destination, attempt, signal: new AbortController().signal,beforeSend:async()=>{}};
    await expect(router.deliver(ctx, {...request, attempt: {...attempt, providerAccountId: 'foreign'}})).rejects.toMatchObject({code:'notification-not-sent',reason:'binding-changed'}); expect(sendEmail).not.toHaveBeenCalled();
    expect(await router.deliver(ctx, request)).toEqual({state: 'accepted', acceptedAt: now});
    expect(sendEmail).toHaveBeenCalledOnce(); expect(sendEmail.mock.calls[0]?.[0].htmlbody).toBe('<p>A &amp; B</p>');
  });
  it('late opt-out during private destination or provider credential lookup makes zero sends', async () => {
    let enabled = true, release!: () => void; const ready = new Promise<void>(resolve => {release = resolve;});
    const sendEmail = vi.fn(async () => {}), destinations = {resolve: async () => ({...destination, enabled}), privateValue: async () => {await ready; return {kind: 'email' as const, address: 'synthetic@example.test'};}};
    const options = {context: ctx, templates, destinations, providerAccountId: 'provider-a', clock: () => new Date(now)};
    const email = new LinkedEmailAdapter({...options, sender: {address: 'sender@example.test', name: 'Fixture'}, sendEmail});
    const message = {...email.render(input.template, 'en', input.template.data), destinationId: destination.id};
    const sending = email.send(message, attempt.key); enabled = false; release();
    await expect(sending).rejects.toMatchObject({code: 'channel-rejected', status: 403}); expect(sendEmail).not.toHaveBeenCalled();
    enabled = true; expect((await email.send(message, attempt.key)).state).toBe('accepted'); expect(sendEmail).toHaveBeenCalledOnce();
    let releaseCredential!: (value: string) => void; const credential = new Promise<string>(resolve => {releaseCredential = resolve;});
    const http = vi.fn(async () => ({status: 200, body: {message: 'OK'}}));
    const zepto = new ZeptoMailAdapter({...options, sender: {address: 'sender@example.test'}, endpoint: 'https://api.zeptomail.com/v1.1/email', authorization: () => credential, http});
    const pending = zepto.send(message, attempt.key); enabled = false; releaseCredential('synthetic-token');
    await expect(pending).rejects.toMatchObject({code: 'channel-rejected', status: 403}); expect(http).not.toHaveBeenCalled();
  });
  it('new per-device inputs keep separate identities and do not carry private tokens', async () => {
    const push: DeliveryInput = {...input, channel: 'push'};
    const desired = await pushDeviceInputs(ctx, push, {pushDestinations: async () => [{...destination, channel: 'push', id: 'device-a'}, {...destination, channel: 'push', id: 'device-b'}]});
    expect(desired.map(value => value.destinationId)).toEqual(['device-a', 'device-b']);
    expect(new Set(desired.map(deliveryKey)).size).toBe(2);
    expect(await pushDeviceInputs(ctx, push, {pushDestinations: async () => []})).toEqual([]);
    await expect(pushDeviceInputs({...ctx, applicationId: 'foreign'}, push, {pushDestinations: async () => []})).rejects.toThrow('access denied');
  });
  it('owned push transports honor eligibility after their asynchronous credentials resolve', async () => {
    let release!: (value: string) => void, allowed = true;
    const token = new Promise<string>(resolve => {release = resolve;}), http = vi.fn(async () => ({status: 200, body: {name: 'message-a'}}));
    const transport = fcmTransport({projectId: 'proof-project', accessToken: () => token, http});
    const input = {platform: 'fcm', token: 'synthetic-device-token', title: 'Call', body: 'Call', data: {}, operationId: 'operation-a', beforeSend: async () => allowed};
    const sending = transport(input); allowed = false; release('synthetic-oauth-token');
    await expect(sending).rejects.toMatchObject({code: 'notification-not-sent'}); expect(http).not.toHaveBeenCalled();
    allowed = true; expect(await transport(input)).toMatchObject({state: 'accepted'}); expect(http).toHaveBeenCalledOnce();
    const request = vi.fn(async () => ({status: 200, headers: {'apns-id': 'message-a'}}));
    const apns = apnsTransport({topic: 'example.test', authorization: async () => 'synthetic-auth', request});
    await expect(apns({...input, platform: 'apns', beforeSend: async () => false})).rejects.toMatchObject({code: 'notification-not-sent'}); expect(request).not.toHaveBeenCalled();
    expect(await apns({...input, platform: 'apns'})).toMatchObject({state: 'accepted'}); expect(request).toHaveBeenCalledOnce();
  });
  it('an invalid push device is revoked independently while its valid peer still receives its own delivery', async () => {
    const history = new FixtureHistory(), devices = new Map(['bad', 'good'].map(id => [id, {...destination, id, channel: 'push', privateReference: id}]));
    const resolve = async (_ctx: unknown, id: string) => devices.get(id) ?? null;
    const http = vi.fn(async (request: {body: Readonly<Record<string, unknown>>}) => {
      const message = request.body.message as {token: string};
      return message.token === 'bad-token' ? {status: 404, body: {error: {details: [{errorCode: 'UNREGISTERED'}]}}} : {status: 200, body: {name: 'real-message-good'}};
    });
    const adapter = new PushAdapter({context: ctx, templates, providerAccountId: 'push-project', clock: () => new Date(now), destinations: {resolve,
      privateValue: async (_ctx, reference) => ({kind: 'push', platform: 'fcm', token: reference+'-token'}), revokeInvalid: async (_ctx, id) => {devices.get(id)!.enabled = false;}},
      transport: fcmTransport({projectId: 'proof-project', accessToken: async () => 'synthetic-token', http})});
    const router = new SimpleChannelRouter({context: ctx, adapters: [adapter]}); let operation = 0;
    const dispatcher = new SimpleNotificationDispatcher({scope: ctx, enabled: true, history, authorize: async () => {}, current: async (_ctx, value) => value,
      resolveDestination: async (_ctx, value) => resolve(ctx, value.destinationId!), provider: value => router.provider(value),
      attemptId: (_ctx, value) => 'attempt-'+value, operationId: () => String(++operation), deliver: (ctx, request) => router.deliver(ctx, request), clock: () => new Date(now)});
    expect(await dispatcher.dispatch(ctx, {...input, channel: 'push', destinationId: 'bad'})).toMatchObject({outcome: 'failed'});
    expect(await dispatcher.dispatch(ctx, {...input, channel: 'push', destinationId: 'good'})).toMatchObject({outcome: 'accepted', providerMessageId: 'real-message-good'});
    expect(devices.get('bad')?.enabled).toBe(false); expect(devices.get('good')?.enabled).toBe(true); expect(http).toHaveBeenCalledTimes(2);
  });
  it('simple inbox delivery needs no intent, uses recipient authorization and records a stable body reference', async () => {
    const inboxDestination = {...destination, channel: 'in-app'}, putInbox = vi.fn(async (_ctx: unknown, _input: unknown) => ({id: 'inbox-item-a'}));
    const adapter = new SimpleInboxAdapter({context: ctx, templates, providerAccountId: 'inbox-a', clock: () => new Date(now),
      destinations: {resolve: async () => inboxDestination, privateValue: async () => ({kind: 'in-app'})}, repository: {putInbox}, bodies: {put: async () => 'encrypted-body-reference'}});
    const message = {...adapter.render(input.template, 'en', input.template.data), destinationId: destination.id};
    expect(await adapter.send(message, attempt.key)).toMatchObject({state: 'accepted', providerMessageId: 'inbox-item-a'});
    expect(putInbox.mock.calls[0]?.[1]).toEqual({personId: 'person-a', bodyReference: 'encrypted-body-reference', idempotencyKey: attempt.key});
    expect(JSON.stringify(putInbox.mock.calls)).not.toContain('intentId');
  });
  it('marker-free repository creates scoped preference/inbox domain records and refuses foreign contexts before I/O', async () => {
    const readQuery = vi.fn(async () => null), createQuery = vi.fn(async (_query: unknown) => ({})), authorizePerson = vi.fn(async () => {});
    const repository = new SimpleChannelRepository({binding: {dataset: {readQuery, createQuery} as unknown as IDataset, dataRoot: 'https://example.test/data', scope: ctx, authorize: async () => {}}, authorizePerson,
      privateValue: async () => ({kind: 'in-app'}), clock: () => new Date(now)});
    await expect(repository.setPreference({...ctx, applicationId: 'foreign'}, {personId: 'person-a', channel: 'email', enabled: true, locale: 'en', permissionReference: 'permission-a'})).rejects.toThrow('access denied');
    expect(createQuery).not.toHaveBeenCalled(); expect(authorizePerson).not.toHaveBeenCalled();
    await repository.setPreference(ctx, {personId: 'person-a', channel: 'email', enabled: true, locale: 'en', permissionReference: 'permission-a'});
    await repository.putInbox(ctx, {personId: 'person-a', bodyReference: 'encrypted-body-reference', idempotencyKey: 'inbox-key'});
    const statements = JSON.stringify(createQuery.mock.calls);
    for (const field of ['org-a', 'app-a', 'main', 'person-a', 'idempotencyKey', 'bodyReference']) expect(statements).toContain(field);
    for (const forbidden of ['InitializationMarker', 'initialized', 'DeliveryJob', 'leaseUntil', 'intentId']) expect(statements).not.toContain(forbidden);
    expect(createQuery).toHaveBeenCalledTimes(2);
  });
});

describe('preserved channel business behavior',()=>{
  const {ctx,now,definition,ref,data,fixture,signedMeta}=channelFixture;
  it('fallbackLocale uses English without losing required variables and escapes HTML values',()=>{
    const templates=new NotificationTemplates([definition]);
    const rendered=templates.render(ref,'hi-IN',data);
    expect(rendered.locale).toBe('en');expect(rendered.text).toContain('Test call');expect(rendered.text).toContain(data.url);
    expect(rendered.html).toContain('A &amp; B');expect(rendered.whatsapp?.languageCode).toBe('en_US');
    expect(templates.render(ref,'ES_mx',data).locale).toBe('es');
    expect(()=>templates.render(ref,'es',{title:'call'})).toThrow('Required notification variable');
    expect(()=>new NotificationTemplates([{...definition,locales:{...definition.locales,fr:{...definition.locales.en!,requiredVariables:['name']}}}])).toThrow('contract differs');
  });
  it('a partially translated locale falls back per channel when its approved WA/email variant is absent',()=>{
    const templates=new NotificationTemplates([{...definition,locales:{en:definition.locales.en!,fr:{title:'{{title}} bientôt',text:'Bonjour {{name}} {{title}} {{url}}',requiredVariables:['name','title','url']}}}]);
    expect(templates.render(ref,'fr',data,'push').locale).toBe('fr');
    expect(templates.render(ref,'fr',data,'whatsapp').locale).toBe('en');
    expect(templates.render(ref,'fr',data,'whatsapp').whatsapp?.languageCode).toBe('en_US');
    expect(templates.render(ref,'fr',data,'email').locale).toBe('en');
  });
  it('utilityTemplate uses configured approved utility name/language and opted-out recipients make no request',async()=>{
    const f=fixture('whatsapp',{kind:'whatsapp',phone:'15555550123'}),http=vi.fn(async(_input:ChannelHttpRequest)=>({status:200,body:{messages:[{id:'wamid.accepted'}]}}));
    const adapter=new WhatsAppUtilityAdapter({...f.options,endpoint:'https://waba-v2.360dialog.io/messages',apiKey:async()=> 'fixture-key',http});
    const message={...adapter.render(ref,'es-MX',data),destinationId:f.destination.id};
    expect((await adapter.send(message,'logical-one')).state).toBe('accepted');
    const template=http.mock.calls[0]?.[0].body.template as {name:string;language:{code:string}};
    expect(template.name).toBe('registered_call_reminder');expect(template.language.code).toBe('es');
    expect(http.mock.calls[0]?.[0].body).not.toHaveProperty('biz_opaque_callback_data');
    f.destination.enabled=false;
    await expect(adapter.send(message,'logical-two')).rejects.toThrow('destination unavailable');expect(http).toHaveBeenCalledTimes(1);
    expect(()=>new NotificationTemplates([{...definition,locales:{en:{...definition.locales.en!,whatsapp:{...definition.locales.en!.whatsapp!,category:'AUTHENTICATION' as never}}}}])).toThrow('utility template');
  });

});

describe('supported repository business assertions from channel proof',()=>{
  it('inbox is idempotent and private body/list/read state remain recipient-owned',async()=>{
    const f=businessRepository(ctx,now),value={personId:'person-a',bodyReference:'private-body:one',idempotencyKey:'key-a'};
    const [first,again]=await Promise.all([f.repository.putInbox(ctx,value),f.repository.putInbox(ctx,value)]);
    expect(first).toEqual(again);expect(f.dataset.createQuery).toHaveBeenCalledOnce();
    const list=await f.repository.inbox(ctx,'person-a');expect(list).toEqual([{id:first.id,createdAt:now,read:false}]);
    expect(JSON.stringify(list)).not.toContain('private-body');
    const read=vi.fn(async()=>({title:'Synthetic meeting',text:'Private content'}));
    f.allow(false);const writes=f.dataset.updateQuery.mock.calls.length;
    await expect(f.repository.readInboxBody(ctx,first.id,read)).rejects.toThrow('Person access denied');
    await expect(f.repository.markRead(ctx,first.id)).rejects.toThrow('Person access denied');
    expect(read).not.toHaveBeenCalled();expect(f.dataset.updateQuery).toHaveBeenCalledTimes(writes);
    f.allow(true);await expect(f.repository.inbox(ctx,'person-b')).rejects.toThrow('Person access denied');
    expect(await f.repository.readInboxBody(ctx,first.id,read)).toEqual({title:'Synthetic meeting',text:'Private content'});
    expect(read).toHaveBeenCalledWith(ctx,value.bodyReference);
    await f.repository.markRead(ctx,first.id);expect((await f.repository.inbox(ctx,'person-a'))[0]?.read).toBe(true);
    await expect(f.repository.putInbox(ctx,{...value,bodyReference:'private-body:conflict'})).rejects.toThrow('identity conflict');
    expect(f.dataset.createQuery).toHaveBeenCalledOnce();
  });
  it('revoked device and opt-out remove only eligible inputs while safe destination DTOs omit private references',async()=>{
    const f=businessRepository(ctx,now),base={personId:'person-a',channel:'push',verified:true,enabled:true,permission:'granted' as const,locale:'en',platform:'fcm'};
    const a=await f.repository.registerDestination(ctx,{...base,opaqueId:'a',privateReference:'private:a'});
    const b=await f.repository.registerDestination(ctx,{...base,opaqueId:'b',privateReference:'private:b'});
    await f.repository.revokeDestination(ctx,a.id);
    const projected=await pushDeviceInputs(ctx,{...input,channel:'push'},f.repository);
    expect(projected.map(value=>value.destinationId)).toEqual([b.id]);expect(JSON.stringify(projected)).not.toContain('private:');
    const list=await f.repository.listDestinations(ctx,'person-a');expect(list.find(value=>value.id===a.id)).toMatchObject({enabled:false,revoked:true});
    expect(JSON.stringify(list)).not.toContain('private:');
    await expect(f.repository.registerDestination(ctx,{...base,opaqueId:'a',privateReference:'private:a'})).rejects.toThrow('Revoked destination');
    await f.repository.setPreference(ctx,{personId:'person-a',channel:'push',enabled:false,locale:'en',permissionReference:'consent'});
    expect(await pushDeviceInputs(ctx,{...input,channel:'push'},f.repository)).toEqual([]);
    await f.repository.setPreference(ctx,{personId:'person-a',channel:'push',enabled:true,locale:'es',permissionReference:'consent'});
    expect((await f.repository.pushDestinations(ctx,'person-a')).map(value=>({id:value.id,locale:value.locale}))).toEqual([{id:b.id,locale:'es'}]);
  });
  it('stored preference change between projection and dispatch blocks transport until current consent returns',async()=>{
    const f=businessRepository(ctx,now),selected=await f.repository.registerDestination(ctx,{opaqueId:'email',personId:'person-a',channel:'email',privateReference:'private:email',verified:true,enabled:true,permission:'granted',locale:'en'});
    const deliver=vi.fn(async()=>({state:'accepted' as const,acceptedAt:now})),history=new FixtureHistory();
    const dispatcher=new SimpleNotificationDispatcher({scope:ctx,enabled:true,history,authorize:async()=>{},current:async(_ctx,value)=>value,
      resolveDestination:(context)=>f.repository.resolve(context,selected.id),provider:()=>({kind:'email',accountId:'account'}),attemptId:(_ctx,id)=>'attempt-'+id,deliver,clock:()=>new Date(now)});
    await f.repository.setPreference(ctx,{personId:'person-a',channel:'email',enabled:false,locale:'en',permissionReference:'consent'});
    expect(await dispatcher.dispatch(ctx,{...input,destinationId:selected.id})).toMatchObject({reason:'ineligible'});
    expect(deliver).not.toHaveBeenCalled();expect(history.state.attempts.size).toBe(0);
    await f.repository.setPreference(ctx,{personId:'person-a',channel:'email',enabled:true,locale:'en',permissionReference:'consent'});
    expect(await dispatcher.dispatch(ctx,{...input,destinationId:selected.id})).toMatchObject({outcome:'accepted'});expect(deliver).toHaveBeenCalledOnce();
  });
});
