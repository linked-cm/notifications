import type {DeliveryUpdate} from '../../contracts/channels.js';

export interface ProviderBinding {kind:string;accountId:string}
export interface ProviderReceiptEvent {
  eventId:string;operationId?:string;providerMessageId?:string;
  state:DeliveryUpdate['state'];observedAt:string;
}
export interface RawProviderCallback {
  body:string;
  /** Exact request bytes for providers that sign the HTTP body. */
  rawBody?:Uint8Array;
  headers:Readonly<Record<string,string|undefined>>;
}
export interface ReceiptVerifier {
  /** Built-in verifiers bind this to their configured provider account. */
  readonly providerAccountId?:string;
  /** Must authenticate the provider/route/account before returning normalized events. */
  verify(callback:RawProviderCallback):Promise<readonly ProviderReceiptEvent[]>;
}
