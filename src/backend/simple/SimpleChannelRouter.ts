import type {RuntimeContext} from '../../contracts/context.js';
import type {Destination, RenderedMessage, SendReceipt, Uncertain} from '../../contracts/channels.js';
import type {ChannelAdapterOptions, RoutedChannelAdapter,ChannelSendGuard} from '../channels/types.js';
import {NotificationNotSentError,prepareNotification} from '../channels/types.js';
import type {TemplateRender} from '../channels/templates.js';
import type {InboxBodyStore} from '../channels/inboxTypes.js';
import type {SimpleDeliveryRequest} from './SimpleNotificationDispatcher.js';
import {assertRuntimeScope} from '../../modelValues.js';
import {snapshotNotificationContext} from './SimpleNotificationDispatcher.js';
import type {SimpleChannelRepository} from './SimpleChannelRepository.js';

export interface SimpleChannelRouterOptions {context: RuntimeContext; adapters: readonly RoutedChannelAdapter[]}
/** The dispatcher has already persisted the exact destination/provider/operation before calling deliver. */
export class SimpleChannelRouter {
  private readonly adapters = new Map<string, RoutedChannelAdapter>();
  private readonly context: RuntimeContext;
  constructor(options: SimpleChannelRouterOptions) {
    this.context = snapshotNotificationContext(options.context);
    for (const adapter of options.adapters) {
      if (this.adapters.has(adapter.channel)) throw new TypeError('One configured adapter per notification channel required');
      this.adapters.set(adapter.channel,Object.freeze({channel:adapter.channel,providerKind:adapter.providerKind,providerAccountId:adapter.providerAccountId,
        canDeliverTo:adapter.canDeliverTo.bind(adapter),render:adapter.render.bind(adapter),send:adapter.send.bind(adapter)}));
    }
  }
  provider(destination: Destination): {kind: string; accountId: string} {
    const adapter = this.adapters.get(destination.channel);
    if (!adapter || !adapter.canDeliverTo(destination)) throw new Error('Notification channel unavailable');
    return {kind: adapter.providerKind, accountId: adapter.providerAccountId};
  }
  async deliver(ctx: RuntimeContext, request: SimpleDeliveryRequest): Promise<SendReceipt | Uncertain> {
    const {destination, input, attempt, signal} = request;
    const adapter = this.adapters.get(destination.channel);
    const prepared=await prepareNotification(true,async()=>{
      assertRuntimeScope(ctx,this.context);
      if (!adapter || !adapter.canDeliverTo(destination) || destination.personId !== input.recipientId ||
          destination.id !== attempt.destinationId || adapter.providerKind !== attempt.providerKind || adapter.providerAccountId !== attempt.providerAccountId)throw new NotificationNotSentError('binding-changed');
      const rendered=adapter.render(input.template,destination.locale,input.template.data);
      if(signal.aborted)throw new NotificationNotSentError('aborted');
      const message:RenderedMessage={...rendered,destinationId:destination.id,content:{...rendered.content,operationId:attempt.operationId}};
      return {adapter,message};
    });
    if(signal.aborted)throw new NotificationNotSentError('aborted');
    return prepared.adapter.send(prepared.message,attempt.key,signal,request.beforeSend);
  }
}
export class SimpleInboxAdapter implements RoutedChannelAdapter {
  readonly channel = 'in-app'; readonly providerKind = 'in-app'; readonly providerAccountId: string;
  private readonly context: RuntimeContext;
  private readonly renderMessage:ChannelAdapterOptions['templates']['message'];
  constructor(private readonly options: ChannelAdapterOptions & {repository: Pick<SimpleChannelRepository, 'putInbox'>; bodies: InboxBodyStore}) {
    if (!options.providerAccountId.trim()) throw new TypeError('Inbox provider account required');
    this.providerAccountId = options.providerAccountId; this.context = snapshotNotificationContext(options.context);
    const destinations=options.destinations,repository=options.repository,bodies=options.bodies;
    this.options=Object.freeze({...options,context:this.context,destinations:Object.freeze({resolve:destinations.resolve.bind(destinations),privateValue:destinations.privateValue.bind(destinations),
      ...(destinations.revokeInvalid?{revokeInvalid:destinations.revokeInvalid.bind(destinations)}:{})}),
      repository:Object.freeze({putInbox:repository.putInbox.bind(repository)}),bodies:Object.freeze({put:bodies.put.bind(bodies)})});
    this.renderMessage=options.templates.message.bind(options.templates);
  }
  canDeliverTo(destination: Destination): boolean { return destination.applicationId === this.context.applicationId && destination.channel === this.channel && destination.enabled && destination.permission === 'granted'; }
  render(ref: Parameters<RoutedChannelAdapter['render']>[0], locale: string, data: unknown): RenderedMessage { return this.renderMessage(ref,locale,data,this.channel); }
  async send(message: RenderedMessage, key: string, signal?: AbortSignal,beforeSend?:ChannelSendGuard): Promise<SendReceipt | Uncertain> {
    const uncertain: Uncertain = {state: 'uncertain', operationId: String(message.content.operationId ?? key)};
    const prepared=await prepareNotification(beforeSend!==undefined,async()=>{
      const destination=await this.options.destinations.resolve(this.context,message.destinationId);
      if(!destination||!this.canDeliverTo(destination))throw new NotificationNotSentError('ineligible');
      const content=message.content as unknown as TemplateRender;
      if(signal?.aborted&&beforeSend)throw new NotificationNotSentError('aborted');
      if(signal?.aborted)return null;
      const bodyReference=await this.options.bodies.put(this.context,key,{title:content.title,text:content.text});
      const latest=await this.options.destinations.resolve(this.context,message.destinationId);
      if(!latest||!this.canDeliverTo(latest)||latest.personId!==destination.personId)throw new NotificationNotSentError('ineligible');
      await beforeSend?.();
      return {latest,bodyReference};
    });
    if(!prepared)return uncertain;
    if(signal?.aborted){if(beforeSend)throw new NotificationNotSentError('aborted');return uncertain;}
    const item = await this.options.repository.putInbox(this.context, {personId: prepared.latest.personId, bodyReference:prepared.bodyReference, idempotencyKey: key});
    return {state: 'accepted', acceptedAt: (this.options.clock?.() ?? new Date()).toISOString(), providerMessageId: item.id};
  }
}
