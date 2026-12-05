---
summary: Explicit single-process notification worker, current computed inputs and private business delivery history.
status: N3 revised candidate; independent rereview pending
updated: 2026-11-06
---

# Simple notification runtime

Use `SimpleNotificationDispatcher`, `SimpleNotificationWorker`,
`GraphDeliveryHistory`, `GraphDeliveryReceiptStore` and `SimpleReceiptLedger` from
the backend `runtime` entry. Use `SimpleChannelRepository`, `pushDeviceInputs`,
`SimpleChannelRouter` and `SimpleInboxAdapter` from `channels`. The package root
remains portable types plus the pure semantic-key encoder.

The consuming backend supplies a trusted context, an explicitly private dataset
binding and current host/person authorization. A binding is private only when the
host excludes its records from generic browser queries, raw/whole-graph access
and catalogs. Exposing a broadly writable second binding to the same underlying
store does not isolate it. The package's scope predicates and injected authorization
remain required; metadata and a context type cannot authenticate a caller.

## Composition

The following uses host-owned ports; it does not configure credentials or start a
service on import:

```ts
const history = new GraphDeliveryHistory(privateBinding);
const receipts = new GraphDeliveryReceiptStore(privateBinding);
const ledger = new SimpleReceiptLedger({
  scope: context,
  history,
  receipts,
  authorize: authorizeCallbackAutomation,
});
const router = new SimpleChannelRouter({context, adapters});
const dispatcher = new SimpleNotificationDispatcher({
  scope: context,
  enabled: sendActivation === true,
  history,
  authorize: authorizeDeliveryAutomation,
  current: rebuildCurrentEligibleInput,
  resolveDestination,
  provider: destination => router.provider(destination),
  attemptId: (ctx, operationId) => history.attemptId(ctx, operationId),
  deliver: (ctx, request) => router.deliver(ctx, request),
  afterObservation: async (ctx, record) => {
    await ledger.reconcilePending(ctx, {
      kind: record.providerKind,
      accountId: record.providerAccountId,
    });
  },
});
const worker = new SimpleNotificationWorker({
  context,
  enabled: sendActivation === true,
  pollMs: projectPollInterval,
  source: domainWorkSource,
  dispatcher,
  onError: reportSafeOperationalError,
});
await worker.start();
// During shutdown/cutover:
await worker.stop();
```

`current` rebuilds from authoritative source, registration, policy and preference
facts. It returns null when the input is obsolete/ineligible. It is rechecked after
destination lookup and again after the awaited durable checkpoint. The source
revision must still agree before transport invocation. A semantic-key change never
silently reuses the old input. Destination/person/channel/app/permission/device
bindings are checked independently. Existing mail/WhatsApp/push adapters also
recheck their destination after private-value/provider-credential lookup. The dispatcher-owned `SimpleDeliveryRequest.beforeSend` guard also refetches current authorization/source/registration/policy/expiry and validates the exact transport binding at that final boundary. `SimpleChannelRouter` threads it through each owned adapter; FCM/APNs invoke it after their own credential awaits. Custom delivery ports/adapters/transports must honor this guard before their actual effect, after asynchronous preparation.

The worker defaults off, starts one immediate reconciliation then the explicitly
configured interval, coalesces concurrent reconciliations, and has no overlapping
source/dispatch loop. Stop aborts owned requests, clears its timer and awaits the
current run. It is disposable; a new instance is used to resume. A void mail hook
cannot be forcibly interrupted after it has been invoked, so stop may await it.
Errors remain visible to direct callers or the required periodic `onError` port;
telemetry failure cannot start another sender or turn failure into sent status.

Run one designated worker process. Stop the previous sender before enabling its
replacement. Scope-bound deployment activation and cohort ownership are operator
configuration, independent of the Create Now management resource. No graph lease,
owner epoch, claim marker, pending intent/job, outbox or external queue is used by
this composition. Multiple simultaneously active processes are unsupported.

## History, retries and uncertainty

The dispatcher uses the N1 business key. Unrelated projection/preference revisions
do not resend to existing recipients; another device has its own identity.
Before transport, history persists and reads back the actual operation, destination,
provider/account, source revision, timestamp and key. Changed/unconfirmed persistence
is an error and sends zero. The attempt ID is derived from the trusted binding and
random operation ID; a foreign subject cannot overwrite another app's record.

Accepted means locally/provider accepted, never delivered. A Linked email hook that
returns void has no invented provider message ID. Unknown transport outcomes become
uncertain. After reconstruction, accepted/delivered/attempting/uncertain evidence
suppresses automatic replay; an interrupted attempting record is treated as uncertain
for retry decisions. A proven pre-send refusal records failed/no transport rather than uncertainty or acceptance; preparation-check failures remain visible to callers. In-process no-send evidence may permit a later current eligible input to try again. Once an external request is invoked, loss of its response still means uncertainty. Persisted evidence is kept as observed rather than rewriting
every interrupted record merely because another process started.

In-process retry is optional and requires an explicit `providerRetry.maxAttempts`.
It is allowed only after definite provider rejection (429), a valid future provider
Retry-After and the policy's remaining attempts. Missing, malformed, zero or expired headers provide no retry authority; FCM no longer supplies a synthetic minimum in their absence. No delay or catch-up window is invented. Current facts/expiry/permissions are rechecked before each retry. Retry
tickets are transient. After restart a failed record has no automatic retry authority;
operator repair remains explicit. A process that definitively skipped transport
after checkpointing may try again when a later current projection becomes eligible.
No participant, invitation, chat or safety-action limit is introduced.

All graph dates use native Date and transport DTOs use UTC ISO strings. History
reuses existing domain IRIs: idempotencyKey, sourceRevision, destinationId, startedAt,
operationId, providerKind/account, state, providerReceiptId and receiptObservedAt.
It stores no rendered body, raw address/token, provider payload or private join URL.

## Provider callbacks and inbox

Route a raw callback to `ledger.handle` with a trusted provider binding and its
actual authenticated verifier. The verifier must declare the exact account it
verifies. Existing Meta and Zoho verifier implementations remain available; a BSP
must use its supported route/signature rather than pretending it is another producer.
Forged, wrong-app/account and malformed batches write zero. Normalized event-ID contradictions within a batch, conflicts against existing immutable receipts, and preflight lookup failures are detected before any receipt/history write. Identical duplicates are processed once. One in-process scoped-provider batch serializer covers preflight and apply, including concurrent/repeated batches; no graph claim is introduced. This is preflight refusal atomicity, not a cross-store transaction guarantee for unrelated storage failures. `DeliveryReceiptStore.find(ctx, provider, eventId)` supplies the required existing-fact lookup.

Incoming associations are preflighted together with durable pending evidence. One
operation cannot name two message IDs, and one message ID cannot name two
operations within the same scope/provider/account. A contradictory incoming batch
is refused before writes; ambiguous durable pending components remain unapplied,
while unrelated exact pairs still settle. Repeated statuses for the same pair are
valid. Ledger instances sharing the canonical receipt-store object share their
batch coordinator. Use one canonical receipt store for a physical private binding.

Verified callbacks persist only minimal domain observations. Operation-only,
message-only or both-ID lookups must identify exactly one app/provider/account-bound
attempt; both supplied IDs must agree. An authenticated both-ID callback can bind
a previously unknown provider message ID to one unique exact operation, after a
second scoped provider/account lookup proves that no other attempt owns that ID.
This settles delivery even when the HTTP response is permanently lost. An existing
conflicting ID, ambiguous operation or competing message owner remains unmatched;
lookup failures propagate without changing delivery history. Evidence that arrives
before its attempt exists stays unmatched until `afterObservation` or periodic
receipt reconciliation proves the binding. Recipient email/phone is never matching evidence.

The actual `GraphDeliveryHistory.observe` boundary also validates unique operation
and message ownership under a shared in-process scope coordinator. Normal HTTP
acceptance and authenticated callbacks use that same boundary; a stale preliminary
lookup cannot authorize a second owner. `begin` and `observe` across history
instances sharing the canonical dataset object and normalized data root participate
in it. No lock spans provider transport. For wrappers or separate dataset objects
that reach one physical private binding, the host must reuse one canonical history
instance instead; independent wrappers, separate module copies or processes do not
share this coordination. IS must verify this composition invariant. This is not a
distributed graph transaction or a multi-process exactly-once guarantee.
Delivered is not downgraded by late acceptance, uncertainty or failed observations;
terminal event time orders failed-to-delivered correction, with delivery winning ties. Repeated failed observations advance the terminal timestamp watermark, so a delivery older than the newest failure cannot revive it.
Adapter/factory configuration is snapshotted at construction, including credential/HTTP function identities, sender fields, provider account and target project/topic. Live credential rotation remains inside the originally configured trusted hook; replacing the caller's options object cannot switch accounts mid-flight. Per-call push targets are snapshotted across awaits. Conflicting provider message IDs are refused. Duplicate immutable receipt IDs cannot
be reused for different authenticated facts.

The new channel repository keeps preferences, immutable opaque destination
references, template references and recipient-owned inbox records. It writes no
initialization marker or notification intent. `SimpleInboxAdapter` uses a stable
host-encrypted body reference and ordinary recipient authorization. Push projection
is one computed input per current eligible device; revoking a device leaves its
valid peers independent.

## Compatibility and remaining evidence

The obsolete graph-job worker, desired-intent runtime, channel bridge/repository
and graph-job receipt ledger are removed from all source and emitted entries.
The root exports current business contracts; runtime retains the pure portableJson
helper. Receipt verifiers and shared business types live in internal leaf modules,
without an alternate published legacy entry. Model/ontology vocabulary remains
registered to preserve stored records and IRIs; no data/schema migration occurs.

Unit fixtures prove local behavior and query construction, not durable storage,
generic-query denial, exact current consumer compatibility or live provider behavior.
Those gates remain IS/IC and a separately configured live pilot. This phase starts
no app/service, reads no credential files, sends no message and changes no account,
team, issuer, domain/MX setting or framework code.
