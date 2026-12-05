import type {NotificationChannelAdapter, RenderedMessage, SendReceipt, Uncertain} from '../src/index.js';
export class FakeClock {
  constructor(private instant: number = Date.parse('2026-11-01T18:00:00Z')) {}
  now(): string { return new Date(this.instant).toISOString(); }
  advance(milliseconds: number): void { this.instant += milliseconds; }
}
export function fakeChannel(result: SendReceipt | Uncertain): {
  adapter: NotificationChannelAdapter; sent: RenderedMessage[];
} {
  const sent: RenderedMessage[] = [];
  return {sent, adapter:{
    channel:'email',
    canDeliverTo: d => d.enabled && d.permission === 'granted',
    render: (template,locale,data) => ({destinationId:'destination-fixture',template,locale,content:{data}}),
    send: async message => { sent.push(message); return result; },
  }};
}
