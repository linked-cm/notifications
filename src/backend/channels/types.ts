import type {RuntimeContext} from '../../contracts/context.js';
import type {Destination,NotificationChannelAdapter} from '../../contracts/channels.js';
import type {NotificationTemplates} from './templates.js';

export type PrivateDestination=
  |{kind:'email';address:string;name?:string}
  |{kind:'whatsapp';phone:string}
  |{kind:'push';platform:string;token:string}
  |{kind:'in-app'};
export interface ChannelDestinationResolver {
  resolve(ctx:RuntimeContext,destinationId:string):Promise<Destination|null>;
  /** Implement with the host's encrypted/private store. No raw destination in graph DTOs. */
  privateValue(ctx:RuntimeContext,reference:string):Promise<PrivateDestination>;
  /** Disable only the exact app-scoped device after a provider's explicit invalid-token result. */
  revokeInvalid?(ctx:RuntimeContext,destinationId:string):Promise<void>;
}
export interface ChannelAdapterOptions {
  context:RuntimeContext;
  templates:NotificationTemplates;
  destinations:ChannelDestinationResolver;
  providerAccountId:string;
  clock?:()=>Date;
}
export interface RoutedChannelAdapter extends NotificationChannelAdapter {
  readonly providerKind:string;
  readonly providerAccountId:string;
  /** Invoke beforeSend after asynchronous preparation, immediately before the actual effect. */
  send(message:Parameters<NotificationChannelAdapter['send']>[0],idempotencyKey:string,signal?:AbortSignal,beforeSend?:ChannelSendGuard):ReturnType<NotificationChannelAdapter['send']>;
}
export type ChannelSendGuard=()=>Promise<void>;
/** Proven refusal before transport. This must never describe an unknown external outcome. */
export class NotificationNotSentError extends Error {
  readonly code='notification-not-sent';
  constructor(readonly reason:'ineligible'|'expired'|'aborted'|'binding-changed'|'check-failed',options?:ErrorOptions) {
    super('Notification was not sent',options);this.name='NotificationNotSentError';
  }
}
export async function prepareNotification<T>(guard:boolean,work:()=>Promise<T>):Promise<T> {
  try{return await work();}
  catch(error){
    if(!guard||error instanceof NotificationNotSentError)throw error;
    throw new NotificationNotSentError('check-failed',{cause:error});
  }
}
export interface ChannelHttpRequest {url:string;method:'POST';headers:Readonly<Record<string,string>>;body:Readonly<Record<string,unknown>>;signal?:AbortSignal}
export interface ChannelHttpResponse {status:number;body:unknown;headers?:Readonly<Record<string,string>>}
/** Host-owned HTTP implementation; adapters never retry a potentially accepted POST. */
export type ChannelHttp=(request:ChannelHttpRequest)=>Promise<ChannelHttpResponse>;
export class ChannelRejectedError extends Error {
  readonly code='channel-rejected';
  constructor(readonly providerKind:string,readonly status:number,readonly invalidDestination=false,readonly retryAt?:string){super('Notification provider rejected the request');this.name='ChannelRejectedError';}
}
export function object(value:unknown):Record<string,unknown> {
  return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
}
