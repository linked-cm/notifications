/** Backend channel entry only: imports neither connect nor send nor read process.env. */
export {SimpleChannelRepository,pushDeviceInputs} from './backend/simple/SimpleChannelRepository.js';
export {SimpleChannelRouter,SimpleInboxAdapter} from './backend/simple/SimpleChannelRouter.js';
export type {SimpleChannelRouterOptions} from './backend/simple/SimpleChannelRouter.js';
export {NotificationTemplates} from './backend/channels/templates.js';
export type {NotificationTemplateDefinition,LocalizedNotificationTemplate,UtilityTemplate,TemplateRender} from './backend/channels/templates.js';
export {LinkedEmailAdapter,ZeptoMailAdapter,WhatsAppUtilityAdapter,PushAdapter,fcmTransport,apnsTransport} from './backend/channels/adapters.js';
export type {LinkedEmailOptions,ZeptoMailOptions,WhatsAppOptions,PushOptions} from './backend/channels/adapters.js';
export type {ChannelRepositoryOptions,DestinationSummary,RegisterDestination} from './backend/channels/repositoryTypes.js';
export {metaReceiptVerifier,zohoReceiptVerifier,CallbackAuthenticationError} from './backend/channels/receiptVerifiers.js';
export type {ProviderBinding,ProviderReceiptEvent,RawProviderCallback,ReceiptVerifier} from './backend/channels/receiptTypes.js';
export type {InboxBodyStore} from './backend/channels/inboxTypes.js';
export {ChannelRejectedError,NotificationNotSentError} from './backend/channels/types.js';
export type {ChannelAdapterOptions,ChannelDestinationResolver,PrivateDestination,RoutedChannelAdapter,ChannelHttp,ChannelHttpRequest,ChannelHttpResponse,ChannelSendGuard} from './backend/channels/types.js';
