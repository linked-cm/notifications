import {createHmac} from 'node:crypto';
import {describe,expect,it,vi} from 'vitest';
import {CallbackAuthenticationError,metaReceiptVerifier,zohoReceiptVerifier,ChannelRejectedError,NotificationNotSentError} from '../src/channels.js';
import * as verifiers from '../src/backend/channels/receiptVerifiers.js';
import * as errors from '../src/backend/channels/types.js';
import {SimpleReceiptLedger} from '../src/backend/simple/SimpleReceiptLedger.js';
import {FixtureHistory,FixtureReceipts} from './fixtures/simple-runtime.js';

const ctx={organizationId:'org',applicationId:'app',environmentId:'test',actorId:'service'};
const secret=Buffer.from('fixture-secret'),instant='2026-11-06T10:00:00.000Z';
describe('shared channel business leaves',()=>{
  it('public exports retain one verifier and error constructor identity',()=>{
    expect(CallbackAuthenticationError).toBe(verifiers.CallbackAuthenticationError);
    expect(metaReceiptVerifier).toBe(verifiers.metaReceiptVerifier);
    expect(zohoReceiptVerifier).toBe(verifiers.zohoReceiptVerifier);
    expect(ChannelRejectedError).toBe(errors.ChannelRejectedError);
    expect(NotificationNotSentError).toBe(errors.NotificationNotSentError);
    expect(new CallbackAuthenticationError()).toMatchObject({name:'CallbackAuthenticationError',message:'Notification callback authentication failed'});
  });
  it('the supported ledger refuses mismatched verifier accounts with the public error before verification or writes',async()=>{
    const receipts=new FixtureReceipts(),history=new FixtureHistory(),verify=vi.fn(async()=>[]);
    const current=new SimpleReceiptLedger({scope:ctx,history,receipts,authorize:async()=>{}});
    await expect(current.handle(ctx,{kind:'meta',accountId:'a'},
      {providerAccountId:'b',verify},{body:'unused',headers:{}})).rejects.toBeInstanceOf(CallbackAuthenticationError);
    expect(verify).not.toHaveBeenCalled();expect(receipts.values.size).toBe(0);
    expect(await current.handle(ctx,{kind:'meta',accountId:'a'},{providerAccountId:'a',verify},{body:'unused',headers:{}})).toEqual({stored:0,applied:0,unmatched:0});
    expect(verify).toHaveBeenCalledTimes(1);
  });
  it('Zoho authenticates decoded form bytes at the exact clock boundary and refuses stale or forged neighbors',async()=>{
    const event=JSON.stringify({mailagent_key:'agent',webhook_request_id:'event',event_message:[{
      email_info:{client_reference:'operation+a',email_reference:'message'},event_data:[{object:'delivered',details:[{time:instant}]}]}]});
    const body=new URLSearchParams({event}).toString();
    const signed=(stamp:number,payload=event)=>({'producer-signature':`ts=${stamp};s=${encodeURIComponent(createHmac('sha256',secret).update(payload).digest('base64'))};s-algorithm=HmacSHA256`});
    const verifier=zohoReceiptVerifier({secret,agentId:'agent',maxClockSkewMs:1000,clock:()=>new Date(instant)}),stamp=Date.parse(instant);
    expect(await verifier.verify({body,headers:signed(stamp-1000)})).toEqual([{eventId:'event:0:0:0',operationId:'operation+a',providerMessageId:'message',state:'delivered',observedAt:instant}]);
    await expect(verifier.verify({body,headers:signed(stamp-1001)})).rejects.toBeInstanceOf(CallbackAuthenticationError);
    await expect(verifier.verify({body,headers:signed(stamp,'forged')})).rejects.toBeInstanceOf(CallbackAuthenticationError);
    expect(await verifier.verify({body,headers:signed(stamp+1000)})).toHaveLength(1);
  });
});
