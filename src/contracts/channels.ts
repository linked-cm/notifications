export type Channel = 'email' | 'whatsapp' | 'push' | 'in-app' | (string & {});
export interface Destination {
  id: string;
  applicationId: string;
  personId: string;
  channel: Channel;
  privateReference: string;
  enabled: boolean;
  locale: string;
  permission: 'granted' | 'denied' | 'unknown';
}
export interface TemplateRef { key: string; version: string }
export interface RenderedMessage {
  destinationId: string;
  template: TemplateRef;
  locale: string;
  /** Transport-ready content; private, not a browser DTO. */
  content: Readonly<Record<string, unknown>>;
}
export interface SendReceipt {
  state: 'accepted';
  acceptedAt: string;
  providerMessageId?: string;
}
export interface Uncertain { state: 'uncertain'; operationId: string }
export interface DeliveryUpdate {
  attemptId: string;
  state: 'accepted' | 'delivered' | 'failed' | 'uncertain';
  observedAt: string;
  providerMessageId?: string;
}
export interface NotificationChannelAdapter {
  readonly channel: Channel;
  canDeliverTo(destination: Destination): boolean;
  render(template: TemplateRef, locale: string, data: unknown): RenderedMessage;
  send(message: RenderedMessage, idempotencyKey: string): Promise<SendReceipt | Uncertain>;
  /** Callback authentication is completed before invoking this method. */
  parseReceipt?(verifiedCallback: unknown): DeliveryUpdate;
}
