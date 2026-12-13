import type {RuntimeContext, RuntimeScope} from './context.js';
import type {Channel, TemplateRef} from './channels.js';

/** Business identity of a notice, independent of projection/preference revisions. */
export interface DeliveryIdentity {
  readonly scope: Readonly<RuntimeScope>;
  readonly source: {readonly kind: string; readonly id: string};
  /** Stable domain event, e.g. a schedule change or a reminder at a chosen offset. */
  readonly eventId: string;
  readonly recipientId: string;
  readonly channel: Channel;
  /** One identity per device when push fans out. No raw address or device token. */
  readonly destinationId?: string;
}

/** Computed work for this run; it is not a persisted intent/job queue. */
export interface DeliveryInput extends DeliveryIdentity {
  readonly sourceRevision: string;
  readonly template: TemplateRef & {readonly data: Readonly<Record<string, unknown>>};
  readonly dueAt: string;
  /** Supplied by project policy; the runtime must not invent a catch-up window. */
  readonly expiresAt?: string;
}

export type DeliveryOutcome = 'attempting' | 'accepted' | 'delivered' | 'failed' | 'uncertain';

/** Persisted before external I/O. An unfinished attempt is uncertain after restart. */
export interface DeliveryAttemptStart {
  readonly key: string;
  readonly attemptId: string;
  readonly operationId: string;
  /** The actual opaque destination resolved before sending, even for channel-level input. */
  readonly destinationId: string;
  readonly sourceRevision: string;
  readonly providerKind: string;
  readonly providerAccountId: string;
  readonly attemptedAt: string;
}

/** Minimal private delivery history, not scheduling, claim or ownership state. */
export interface DeliveryRecord extends DeliveryAttemptStart {
  readonly outcome: DeliveryOutcome;
  readonly observedAt?: string;
  readonly providerMessageId?: string;
}

/** Already authenticated and correlated to the exact provider/account/attempt. */
export interface DeliveryObservation {
  readonly outcome: Exclude<DeliveryOutcome, 'attempting'>;
  readonly observedAt: string;
  readonly providerMessageId?: string;
}

/** Authenticated receipt correlation. At least one provider identifier is required. */
export type DeliveryAttemptLookup = {
  readonly providerKind: string;
  readonly providerAccountId: string;
} & (
  | {readonly operationId: string; readonly providerMessageId?: string}
  | {readonly operationId?: string; readonly providerMessageId: string}
);

/** Backend-only port. Implementations authorize the supplied trusted context. */
export interface DeliveryHistoryPort {
  read(ctx: RuntimeContext, key: string): Promise<readonly DeliveryRecord[]>;
  /**
   * Scoped lookup after callback authentication. Match both identifiers when both
   * are supplied; the caller may apply an observation only to one exact result.
   * Ambiguous or unbound receipts must never be guessed from an email/phone.
   */
  find(ctx: RuntimeContext, receipt: DeliveryAttemptLookup): Promise<readonly DeliveryRecord[]>;
  begin(ctx: RuntimeContext, attempt: DeliveryAttemptStart): Promise<DeliveryRecord>;
  observe(ctx: RuntimeContext, attemptId: string, observation: DeliveryObservation): Promise<void>;
  /** Record a known pre-handoff failure only if the same attempt has no contrary provider evidence. */
  observeNoSend?(ctx: RuntimeContext, attempt: DeliveryAttemptStart, observedAt: string): Promise<boolean>;
}

export interface DeliverySuppression {
  readonly state: 'skipped';
  readonly key: string;
  readonly reason: 'already-recorded' | 'not-due' | 'expired' | 'ineligible';
}

/** Owns current eligibility checks and channel dispatch, not caller authority. */
export interface NotificationDispatcher {
  dispatch(ctx: RuntimeContext, input: DeliveryInput): Promise<DeliveryRecord | DeliverySuppression>;
}

/** Rebuilds desired work from current domain data and explicit project policy. */
export interface NotificationWorkSource {
  read(ctx: RuntimeContext, now: string): Promise<readonly DeliveryInput[]>;
}

/** One explicitly started, disposable process; imports never start it. */
export interface NotificationWorkerControl {
  start(): Promise<void>;
  stop(): Promise<void>;
  reconcileNow(): Promise<void>;
}
