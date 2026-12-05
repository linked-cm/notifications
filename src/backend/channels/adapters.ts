import {createHash,randomUUID} from 'node:crypto';
import type {Destination,TemplateRef,RenderedMessage,SendReceipt,Uncertain} from '../../contracts/channels.js';
import {ChannelRejectedError,NotificationNotSentError,prepareNotification,object} from './types.js';
import type {ChannelAdapterOptions,ChannelHttp,PrivateDestination,RoutedChannelAdapter,ChannelSendGuard} from './types.js';
import type {TemplateRender} from './templates.js';

function correlation(message:RenderedMessage,key:string):string {
  const op=message.content.operationId;
  return typeof op==='string'&&op.trim()?op:createHash('sha256').update(key).digest('hex');
}
function endpoint(value:string):string {
  const url=new URL(value);
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)throw new TypeError('Trusted HTTPS provider endpoint required');
  return url.href;
}
function retryAt(headers:Readonly<Record<string,string>>|undefined,clock:Date):string|undefined {
  const raw=Object.entries(headers??{}).find(([name])=>name.toLowerCase()==='retry-after')?.[1];
  const seconds=raw&&/^\d+(?:\.\d+)?$/.test(raw)?Number(raw):NaN;
  const target=Number.isFinite(seconds)?clock.getTime()+seconds*1000:raw?Date.parse(raw):NaN;
  if(!Number.isFinite(target)||target<=clock.getTime())return undefined;
  const result=new Date(target);
  return Number.isFinite(result.getTime())?result.toISOString():undefined;
}
abstract class ChannelAdapterBase implements RoutedChannelAdapter {
  abstract readonly channel:string;
  abstract readonly providerKind:string;
  readonly providerAccountId:string;
  protected readonly options:ChannelAdapterOptions;
  private readonly renderMessage:ChannelAdapterOptions['templates']['message'];
  constructor(options:ChannelAdapterOptions){
    if(!options.providerAccountId.trim())throw new TypeError('Provider account binding required');
    const destinations=options.destinations;
    this.options=Object.freeze({...options,context:Object.freeze({...options.context}),destinations:Object.freeze({
      resolve:destinations.resolve.bind(destinations),privateValue:destinations.privateValue.bind(destinations),
      ...(destinations.revokeInvalid?{revokeInvalid:destinations.revokeInvalid.bind(destinations)}:{}),
    })});this.providerAccountId=options.providerAccountId;
    this.renderMessage=options.templates.message.bind(options.templates);
  }
  canDeliverTo(destination:Destination):boolean {
    return destination.applicationId===this.options.context.applicationId&&destination.channel===this.channel&&destination.enabled&&destination.permission==='granted';
  }
  render(ref:TemplateRef,locale:string,data:unknown):RenderedMessage {return this.renderMessage(ref,locale,data,this.channel);}
  protected async recipient(message:RenderedMessage):Promise<{destination:Destination;value:PrivateDestination}> {
    const resolved=await this.options.destinations.resolve(this.options.context,message.destinationId);
    const destination=resolved?{...resolved}:null;
    if(!destination||!this.canDeliverTo(destination))throw new Error('Notification destination unavailable');
    return {destination,value:await this.options.destinations.privateValue(this.options.context,destination.privateReference)};
  }
  /** Permission may change while private values or provider credentials are resolving. */
  protected async stillEligible(message:RenderedMessage, initial:Destination):Promise<boolean> {
    const current=await this.options.destinations.resolve(this.options.context,message.destinationId);
    return !!current&&this.canDeliverTo(current)&&current.personId===initial.personId&&current.privateReference===initial.privateReference;
  }
  protected async preflight(message:RenderedMessage,destination:Destination,signal?:AbortSignal,beforeSend?:ChannelSendGuard):Promise<void>{
    if(!await this.stillEligible(message,destination)){
      if(beforeSend)throw new NotificationNotSentError('ineligible');
      throw new ChannelRejectedError(this.providerKind,403);
    }
    await beforeSend?.();
    if(signal?.aborted&&beforeSend)throw new NotificationNotSentError('aborted');
  }
  protected now():string {return (this.options.clock?.()??new Date()).toISOString();}
  protected unknown(message:RenderedMessage,key:string):Uncertain{return {state:'uncertain',operationId:correlation(message,key)};}
  abstract send(message:RenderedMessage,idempotencyKey:string,signal?:AbortSignal,beforeSend?:ChannelSendGuard):Promise<SendReceipt|Uncertain>;
}
export interface LinkedEmailOptions extends ChannelAdapterOptions {
  sender:{address:string;name:string};
  /** Structural match for current LinkedEmail.send / IEmailProvider.send (Promise<void>). */
  sendEmail(input:{from:{address:string;name:string};to:Array<{email_address:{address:string;name:string}}>;subject:string;htmlbody:string}):Promise<void>;
}
export class LinkedEmailAdapter extends ChannelAdapterBase {
  readonly channel='email';readonly providerKind='linked-email';
  constructor(private readonly email:LinkedEmailOptions){super(email);this.email=Object.freeze({...email,sender:Object.freeze({...email.sender})});}
  async send(message:RenderedMessage,key:string,signal?:AbortSignal,beforeSend?:ChannelSendGuard):Promise<SendReceipt|Uncertain>{
    const {value,subject,html}=await prepareNotification(beforeSend!==undefined,async()=>{
      const {destination,value}=await this.recipient(message);
      if(value.kind!=='email')throw new Error('Email destination required');
      const content=message.content as unknown as TemplateRender;
      if(!content.subject||!content.html)throw new Error('Email subject and HTML template required');
      await this.preflight(message,destination,signal,beforeSend);
      return {value,subject:content.subject,html:content.html};
    });
    if(signal?.aborted){if(beforeSend)throw new NotificationNotSentError('aborted');return this.unknown(message,key);}
    try{
      await this.email.sendEmail({from:{...this.email.sender},to:[{email_address:{address:value.address,name:value.name??''}}],subject,htmlbody:html});
      // Hook completion is accepted locally. No provider ID or delivered claim exists.
      return {state:'accepted',acceptedAt:this.now()};
    }catch{return this.unknown(message,key);}
  }
}
const zeptoReplyToInvalid='ZeptoMail reply-to invalid';
function zeptoReplyControl(value:string):boolean {
  for(let i=0;i<value.length;i++){const code=value.charCodeAt(i);if(code<=0x1f||code===0x7f||(code>=0x80&&code<=0x9f))return true;}
  return false;
}
function zeptoReplyTo(value:ReadonlyArray<Readonly<{address:string;name?:string}>>):ReadonlyArray<Readonly<{address:string;name?:string}>> {
  if(!Array.isArray(value)||value.length===0)throw new TypeError(zeptoReplyToInvalid);
  const copied=[];
  for(let index=0;index<value.length;index++){
    const entry=value[index];
    if(!entry||typeof entry!=='object'||Array.isArray(entry))throw new TypeError(zeptoReplyToInvalid);
    const address=(entry as {address?:unknown}).address,name=(entry as {name?:unknown}).name;
    const at=typeof address==='string'?address.indexOf('@'):-1;
    if(typeof address!=='string'||zeptoReplyControl(address)||/\s/u.test(address)||at<=0||at!==address.lastIndexOf('@')||at===address.length-1)throw new TypeError(zeptoReplyToInvalid);
    if(name!==undefined&&(typeof name!=='string'||name.trim()===''||zeptoReplyControl(name)))throw new TypeError(zeptoReplyToInvalid);
    copied.push(Object.freeze(name===undefined?{address}:{address,name}));
  }
  return Object.freeze(copied);
}
export interface ZeptoMailOptions extends ChannelAdapterOptions {
  endpoint:string;authorization:()=>Promise<string>;sender:{address:string;name?:string};http:ChannelHttp;
  replyTo?:ReadonlyArray<Readonly<{address:string;name?:string}>>;
}
export class ZeptoMailAdapter extends ChannelAdapterBase {
  readonly channel='email';readonly providerKind='zeptomail';
  private readonly url:string;
  constructor(private readonly email:ZeptoMailOptions){
    super(email);
    const replyTo=email.replyTo===undefined?undefined:zeptoReplyTo(email.replyTo);
    this.email=Object.freeze({...email,sender:Object.freeze({...email.sender}),...(replyTo?{replyTo}:{})});
    this.url=endpoint(this.email.endpoint);
  }
  async send(message:RenderedMessage,key:string,signal?:AbortSignal,beforeSend?:ChannelSendGuard):Promise<SendReceipt|Uncertain>{
    const {value,content,authorization}=await prepareNotification(beforeSend!==undefined,async()=>{
      const {destination,value}=await this.recipient(message);if(value.kind!=='email')throw new Error('Email destination required');
      const content=message.content as unknown as TemplateRender;
      if(!content.subject||!content.html)throw new Error('Email subject and HTML template required');
      const authorization=await this.email.authorization();
      await this.preflight(message,destination,signal,beforeSend);
      return {value,content,authorization};
    });
    if(signal?.aborted){if(beforeSend)throw new NotificationNotSentError('aborted');return this.unknown(message,key);}
    let response;
    try{response=await this.email.http({url:this.url,method:'POST',...(signal?{signal}:{}),headers:{Authorization:authorization,'Content-Type':'application/json'},body:{
      from:{...this.email.sender},to:[{email_address:{address:value.address,...(value.name?{name:value.name}:{})}}],...(this.email.replyTo?{reply_to:this.email.replyTo.map(entry=>({address:entry.address,...(entry.name!==undefined?{name:entry.name}:{})}))}:{}),subject:content.subject,
      htmlbody:content.html,textbody:content.text,client_reference:correlation(message,key),track_clicks:false,track_opens:false,
    }});}catch{return this.unknown(message,key);}
    if(response.status===408)return this.unknown(message,key);
    if(response.status>=400&&response.status<500)throw new ChannelRejectedError(this.providerKind,response.status,false,
      response.status===429?retryAt(response.headers,new Date(this.now())):undefined);
    const body=object(response.body);
    if(response.status<200||response.status>=300||body.message!=='OK')return this.unknown(message,key);
    // Each POST has one recipient. The receipt verifier's request-id mode matches this acknowledgement.
    const requestId=typeof body.request_id==='string'&&body.request_id?body.request_id:undefined;
    return {state:'accepted',acceptedAt:this.now(),...(requestId?{providerMessageId:requestId}:{})};
  }
}
export interface WhatsAppOptions extends ChannelAdapterOptions {
  endpoint:string;apiKey:()=>Promise<string>;http:ChannelHttp;
  /** Enable only after the chosen BSP confirms support and echoing in callbacks. */
  callbackDataSupported?:boolean;
}
export class WhatsAppUtilityAdapter extends ChannelAdapterBase {
  readonly channel='whatsapp';readonly providerKind='360dialog';
  private readonly url:string;
  constructor(private readonly whatsapp:WhatsAppOptions){super(whatsapp);this.whatsapp=Object.freeze({...whatsapp});this.url=endpoint(this.whatsapp.endpoint);}
  async send(message:RenderedMessage,key:string,signal?:AbortSignal,beforeSend?:ChannelSendGuard):Promise<SendReceipt|Uncertain>{
    const {value,content,template,apiKey}=await prepareNotification(beforeSend!==undefined,async()=>{
      const {destination,value}=await this.recipient(message);if(value.kind!=='whatsapp')throw new Error('WhatsApp destination required');
      const content=message.content as unknown as TemplateRender,template=content.whatsapp;
      if(!template||template.category!=='UTILITY'||template.approval!=='approved')throw new Error('Approved WhatsApp utility template required');
      const apiKey=await this.whatsapp.apiKey();
      await this.preflight(message,destination,signal,beforeSend);
      return {value,content,template,apiKey};
    });
    let response;
    if(signal?.aborted){if(beforeSend)throw new NotificationNotSentError('aborted');return this.unknown(message,key);}
    try{response=await this.whatsapp.http({url:this.url,method:'POST',...(signal?{signal}:{}),headers:{'D360-API-KEY':apiKey,'Content-Type':'application/json'},body:{
      messaging_product:'whatsapp',to:value.phone,type:'template',...(this.whatsapp.callbackDataSupported?{biz_opaque_callback_data:correlation(message,key)}:{}),
      template:{name:template.name,language:{code:template.languageCode},components:[{type:'body',parameters:template.bodyVariables.map(name=>({type:'text',text:content.variables[name]}))}]},
    }});}catch{return this.unknown(message,key);}
    if(response.status===408)return this.unknown(message,key);
    if(response.status>=400&&response.status<500)throw new ChannelRejectedError(this.providerKind,response.status,false,
      response.status===429?retryAt(response.headers,new Date(this.now())):undefined);
    const messages=object(response.body).messages;
    const first=Array.isArray(messages)?object(messages[0]):{};
    if(response.status<200||response.status>=300||typeof first.id!=='string'||!first.id)return this.unknown(message,key);
    return {state:'accepted',acceptedAt:this.now(),providerMessageId:first.id};
  }
}
export interface PushOptions extends ChannelAdapterOptions {
  /** A custom transport must honor beforeSend after its own asynchronous credential lookup. */
  transport(input:{platform:string;token:string;title:string;body:string;data:Readonly<Record<string,string>>;operationId:string;signal?:AbortSignal;beforeSend?:()=>Promise<boolean>}):Promise<{state:'accepted';providerMessageId?:string}|Uncertain>;
}
export class PushAdapter extends ChannelAdapterBase {
  readonly channel='push';readonly providerKind='push';
  constructor(private readonly push:PushOptions){super(push);this.push=Object.freeze({...push});}
  async send(message:RenderedMessage,key:string,signal?:AbortSignal,beforeSend?:ChannelSendGuard):Promise<SendReceipt|Uncertain>{
    const {destination,value,content}=await prepareNotification(beforeSend!==undefined,async()=>{
      const {destination,value}=await this.recipient(message);if(value.kind!=='push')throw new Error('Push device destination required');
      const content=message.content as unknown as TemplateRender;
      await this.preflight(message,destination,signal,beforeSend);
      return {destination,value,content};
    });
    if(signal?.aborted){if(beforeSend)throw new NotificationNotSentError('aborted');return this.unknown(message,key);}
    try{
      const response=await this.push.transport({platform:value.platform,token:value.token,title:content.title,body:content.text,
        data:{notificationOperationId:correlation(message,key)},operationId:correlation(message,key),beforeSend:async()=>{
          await prepareNotification(beforeSend!==undefined,()=>this.preflight(message,destination,signal,beforeSend));return true;
        },...(signal?{signal}:{})});
      if(response.state==='uncertain')return response;
      return {state:'accepted',acceptedAt:this.now(),...(response.providerMessageId?{providerMessageId:response.providerMessageId}:{})};
    }catch(error){if(error instanceof NotificationNotSentError){if(beforeSend)throw error;return this.unknown(message,key);}if(error instanceof ChannelRejectedError){
      if(error.invalidDestination)await this.options.destinations.revokeInvalid?.(this.options.context,message.destinationId);
      throw error;
    }return this.unknown(message,key);}
  }
}
/** Current FCM HTTP-v1 wire behind host-provided OAuth/HTTP and project binding. */
export function fcmTransport(options:{projectId:string;accessToken:()=>Promise<string>;http:ChannelHttp;clock?:()=>Date}) {
  const configuration=Object.freeze({...options});
  if(!/^[a-z][a-z0-9-]+$/.test(configuration.projectId))throw new TypeError('FCM project binding required');
  return async(value:Parameters<PushOptions['transport']>[0]):ReturnType<PushOptions['transport']>=>{
    const input=Object.freeze({...value,data:Object.freeze({...value.data})});
    if(input.platform!=='fcm')throw new Error('FCM device platform required');
    const token=await prepareNotification(input.beforeSend!==undefined,async()=>{
      const token=await configuration.accessToken();
      if(input.beforeSend&&!await input.beforeSend())throw new ChannelRejectedError('fcm',403);
      return token;
    });
    if(input.signal?.aborted){if(input.beforeSend)throw new NotificationNotSentError('aborted');return {state:'uncertain',operationId:input.operationId};}
    const response=await configuration.http({url:`https://fcm.googleapis.com/v1/projects/${configuration.projectId}/messages:send`,method:'POST',...(input.signal?{signal:input.signal}:{}),headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:{message:{token:input.token,notification:{title:input.title,body:input.body},data:input.data}}});
    if(response.status>=400&&response.status<500){
      if(response.status===408)return {state:'uncertain',operationId:input.operationId};
      const details=object(object(response.body).error).details;
      const invalid=Array.isArray(details)&&details.some(detail=>object(detail).errorCode==='UNREGISTERED');
      throw new ChannelRejectedError('fcm',response.status,invalid,response.status===429?retryAt(response.headers,configuration.clock?.()??new Date()):undefined);
    }
    const name=object(response.body).name;
    return response.status>=200&&response.status<300&&typeof name==='string'&&!!name?{state:'accepted',providerMessageId:name}:{state:'uncertain',operationId:input.operationId};
  };
}
/** APNs HTTP/2 and token signing stay host-owned; success still means accepted only. */
export function apnsTransport(options:{topic:string;authorization:()=>Promise<string>;clock?:()=>Date;request(input:{deviceToken:string;headers:Readonly<Record<string,string>>;body:Readonly<Record<string,unknown>>;signal?:AbortSignal}):Promise<{status:number;headers:Readonly<Record<string,string>>;body?:unknown}>}) {
  const configuration=Object.freeze({...options});
  if(!configuration.topic.trim())throw new TypeError('APNs topic binding required');
  return async(value:Parameters<PushOptions['transport']>[0]):ReturnType<PushOptions['transport']>=>{
    const input=Object.freeze({...value,data:Object.freeze({...value.data})});
    if(input.platform!=='apns')throw new Error('APNs device platform required');
    const id=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.operationId)?input.operationId:randomUUID();
    const authorization=await prepareNotification(input.beforeSend!==undefined,async()=>{
      const authorization=await configuration.authorization();
      if(input.beforeSend&&!await input.beforeSend())throw new ChannelRejectedError('apns',403);
      return authorization;
    });
    if(input.signal?.aborted){if(input.beforeSend)throw new NotificationNotSentError('aborted');return {state:'uncertain',operationId:input.operationId};}
    const response=await configuration.request({deviceToken:input.token,...(input.signal?{signal:input.signal}:{}),headers:{authorization:'bearer '+authorization,
      'apns-topic':configuration.topic,'apns-push-type':'alert','apns-id':id},body:{aps:{alert:{title:input.title,body:input.body}},...input.data}});
    if(response.status===408)return {state:'uncertain',operationId:input.operationId};
    if(response.status>=400&&response.status<500)throw new ChannelRejectedError('apns',response.status,
      ['Unregistered','BadDeviceToken','ExpiredToken'].includes(String(object(response.body).reason)),
      response.status===429?retryAt(response.headers,configuration.clock?.()??new Date()):undefined);
    if(response.status!==200)return {state:'uncertain',operationId:input.operationId};
    return {state:'accepted',...(response.headers['apns-id']?{providerMessageId:response.headers['apns-id']}:{})};
  };
}
