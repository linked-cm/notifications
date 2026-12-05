import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import type {ProviderReceiptEvent,RawProviderCallback,ReceiptVerifier} from './receiptTypes.js';
import {object} from './types.js';

export class CallbackAuthenticationError extends Error {
  constructor(){super('Notification callback authentication failed');this.name='CallbackAuthenticationError';}
}
const hex=(value:string)=>createHash('sha256').update(value).digest('hex');
const same=(a:Buffer,b:Buffer)=>a.length===b.length&&timingSafeEqual(a,b);
const header=(headers:Readonly<Record<string,string|undefined>>,name:string)=>
  Object.entries(headers).find(([key])=>key.toLowerCase()===name)?.[1]??'';

/** Direct Meta Cloud API signatures; BSP routes must use their actual supported auth. */
export function metaReceiptVerifier(options:{secret:Uint8Array;accountId:string;phoneNumberId?:string}):ReceiptVerifier {
  const secret=Buffer.from(options.secret);if(!secret.length)throw new TypeError('Webhook signing key required');
  const accountId=options.accountId,phoneNumberId=options.phoneNumberId;
  return {providerAccountId:accountId,async verify(callback){
    const signature=header(callback.headers,'x-hub-signature-256');
    if(!/^sha256=[a-f0-9]{64}$/i.test(signature)||!same(Buffer.from(signature.slice(7),'hex'),createHmac('sha256',secret).update(callback.body).digest()))throw new CallbackAuthenticationError();
    const body=object(JSON.parse(callback.body)),events:ProviderReceiptEvent[]=[];
    for(const entryValue of Array.isArray(body.entry)?body.entry:[]){const entry=object(entryValue);if(entry.id!==accountId)continue;
      for(const changeValue of Array.isArray(entry.changes)?entry.changes:[]){const value=object(object(changeValue).value);
        if(phoneNumberId&&object(value.metadata).phone_number_id!==phoneNumberId)continue;
        for(const raw of Array.isArray(value.statuses)?value.statuses:[]){const status=object(raw);
          if(typeof status.id!=='string'||typeof status.timestamp!=='string')continue;
          const state=status.status==='read'||status.status==='delivered'?'delivered':status.status==='sent'?'accepted':status.status==='failed'?'failed':undefined;
          if(!state)continue;const millis=Number(status.timestamp)*1000;if(!Number.isFinite(millis))continue;
          events.push({eventId:hex(status.id+'\0'+status.status+'\0'+status.timestamp),providerMessageId:status.id,state,observedAt:new Date(millis).toISOString(),
            ...(typeof status.biz_opaque_callback_data==='string'?{operationId:status.biz_opaque_callback_data}:{})});
        }
      }
    }return events;
  }};
}

function singleFormEvent(body:string):string|undefined{
  const values=[...new URLSearchParams(body).values()];
  return values.length===1?values[0]:undefined;
}

function zohoSignature(callback:RawProviderCallback,clock:()=>Date,allowance:number):Buffer{
  const fields=new Map<string,string>();
  for(const part of header(callback.headers,'producer-signature').split(';')){
    if(!part.trim())continue;
    const at=part.indexOf('='),name=part.slice(0,at).trim();
    if(at<=0||!name||fields.has(name))throw new CallbackAuthenticationError();
    fields.set(name,part.slice(at+1).trim());
  }
  const timestamp=fields.get('ts')??'',stamp=Number(timestamp),now=clock().getTime();
  if(fields.get('s-algorithm')!=='HmacSHA256'||!/^\d+$/.test(timestamp)||!Number.isSafeInteger(stamp)||
    !Number.isFinite(now)||Math.abs(now-stamp)>allowance)throw new CallbackAuthenticationError();
  try{
    const base64=decodeURIComponent(fields.get('s')??'');
    if(!/^[A-Za-z0-9+/]{43}=?$/.test(base64))throw new Error();
    return Buffer.from(base64,'base64');
  }catch{throw new CallbackAuthenticationError();}
}

/** Select the format configured and verified with the Zoho agent. No format fallback. */
export function zohoReceiptVerifier(options:{
  secret:Uint8Array;agentId:string;maxClockSkewMs:number;clock?:()=>Date;
  signatureFormat?:'raw-json'|'raw-form'|'decoded-form';
  /** Choose request-id for the single-recipient ZeptoMailAdapter. */
  correlation?:'request-id'|'email-reference';
}):ReceiptVerifier {
  const secret=Buffer.from(options.secret);if(!secret.length||!Number.isFinite(options.maxClockSkewMs)||options.maxClockSkewMs<0)throw new TypeError('Webhook verification configuration required');
  const agentId=options.agentId,allowance=options.maxClockSkewMs,clock=options.clock??(()=>new Date());
  const format=options.signatureFormat??'decoded-form';
  if(format!=='decoded-form'&&format!=='raw-json'&&format!=='raw-form')throw new TypeError('Unsupported Zoho webhook signature format');
  const correlation=options.correlation??(format==='decoded-form'?'email-reference':'request-id');
  if(correlation!=='email-reference'&&correlation!=='request-id')throw new TypeError('Unsupported Zoho webhook correlation');
  return {providerAccountId:agentId,async verify(callback){
    const signature=zohoSignature(callback,clock,allowance);
    let decoded:string|undefined;
    if(format!=='decoded-form'){
      const raw=callback.rawBody;
      if(!(raw instanceof Uint8Array)||!same(signature,createHmac('sha256',secret).update(raw).digest()))throw new CallbackAuthenticationError();
      let body:string;
      try{body=new TextDecoder('utf-8',{fatal:true}).decode(raw);}catch{throw new CallbackAuthenticationError();}
      const mime=header(callback.headers,'content-type').split(';',1)[0]?.trim().toLowerCase();
      const expectedMime=format==='raw-json'?'application/json':'application/x-www-form-urlencoded';
      if(mime!==expectedMime)throw new CallbackAuthenticationError();
      decoded=format==='raw-json'?body:singleFormEvent(body);
    }else{
      decoded=singleFormEvent(callback.body);
      if(decoded===undefined)return [];
      if(!same(signature,createHmac('sha256',secret).update(decoded).digest()))throw new CallbackAuthenticationError();
    }
    if(decoded===undefined)return [];
    let body:Record<string,unknown>;
    try{body=object(JSON.parse(decoded));}catch{throw new CallbackAuthenticationError();}
    if(body.mailagent_key!==agentId||typeof body.webhook_request_id!=='string'||!body.webhook_request_id.trim())return [];
    const events:ProviderReceiptEvent[]=[],messages=Array.isArray(body.event_message)?body.event_message:[body.event_message];
    for(const [mi,rawMessage] of messages.entries()){
      const message=object(rawMessage),info=object(message.email_info);
      if(typeof info.client_reference!=='string'||!info.client_reference.trim())continue;
      // The single-recipient send acknowledgement stores request_id. Preserve
      // that same binding for signed callbacks, even if email_reference differs.
      const legacyReference=typeof info.email_reference==='string'?info.email_reference:undefined;
      const reference=correlation==='request-id'?message.request_id:legacyReference;
      if(reference!==undefined&&(typeof reference!=='string'||!reference.trim()))continue;
      const data=Array.isArray(message.event_data)?message.event_data:[message.event_data];
      for(const [di,rawData] of data.entries()){
        const datum=object(rawData),name=String(datum.object??'').toLowerCase();
        const state=name==='delivered'||name==='email_delivered'?'delivered':name==='hardbounce'||name==='softbounce'?'failed':undefined;
        if(!state)continue;
        const details=Array.isArray(datum.details)?datum.details:[datum.details];
        for(const [ei,rawDetail] of details.entries()){
          const time=object(rawDetail).time;if(typeof time!=='string'||!Number.isFinite(Date.parse(time)))continue;
          events.push({eventId:body.webhook_request_id+':'+mi+':'+di+':'+ei,operationId:info.client_reference,state,observedAt:new Date(time).toISOString(),
            ...(typeof reference==='string'?{providerMessageId:reference}:{})});
        }
      }
    }return events;
  }};
}
