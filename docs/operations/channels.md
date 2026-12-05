# Channel composition and activation

Backend entry: `@linked.cm/notifications/channels`. Keep it out of browser bundles.
The ordinary package root remains contracts-only. No channel import reads env
files, resolves credentials, starts a worker or sends a request. Constructing an
adapter also starts no work. Transports, credentials, runtime context and private
storage come from the consuming host; there is no Peace Game/Create Now dependency.

## Bindings and private destinations

Use the host-selected `ModelBinding` and real `authorize` callback. Construct
`SimpleChannelRepository` with `authorizePerson` for both the owning user and
authorized automation. It stores only opaque private-value references. The host's
`privateValue(ctx, reference)` must resolve its encrypted/private store with the
same authorization/scope. It must not accept arbitrary public references.

Register notification destinations independently of login methods. `opaqueId`
identifies a specific destination registration; existing registrations are
immutable. Token/contact rotation registers a new opaque identifier and revokes
the old one. Do not register a new random device on every launch, and do not revive
a revoked ID. P2 owns native token/installation collection and permission changes.
An explicit FCM UNREGISTERED or APNs invalid/expired token disables only the exact
application-scoped destination when the repository resolver is used. Auth/project
configuration failures do not revoke unrelated user accounts or credentials.

`setPreference` stores channel enablement, locale and permission evidence without
editing account credentials. Public destination/inbox lists omit private addresses,
tokens, references and bodies. Inbox body reads/mark-read require recipient policy.

For push, call `pushDeviceInputs` when rebuilding current domain work.
Each currently eligible device gets its own destination ID/idempotency key and
therefore its own minimal delivery-history attempt. Revoked/opted-out devices
get no eligible input and are rechecked at dispatch. Never send a retryable send-all
batch that could duplicate already-accepted devices.

## Templates and providers

Construct `NotificationTemplates` from the host's app-scoped catalog/CDN adapter.
English is required; canonical locale → base language → English selection is
channel-aware and keeps the same declared variable contract. A translated push
body without an approved WhatsApp variant falls back to approved English for
WhatsApp. Retain catalog versions referenced by current work and delivery history. Required variables cannot disappear in a
translation. HTML values are escaped. Supply safe application routes/reference
data, not raw provider join credentials, secret values or raw device tokens.

- `LinkedEmailAdapter` accepts the structural current LinkedEmail hook. Its
  Promise<void> completion records local acceptance only: no invented provider ID
  and no delivered claim.
- `ZeptoMailAdapter` requires an explicit trusted endpoint, sender and credential
  resolver. Current official ZeptoMail pages redirect to Zoho CPaaS; confirm the
  existing agent/region before choosing its endpoint. The addon does not silently
  migrate an existing application from `api.zeptomail.com` to CPaaS. The API request
  ID is retained as returned. Open/click tracking is disabled by this adapter.
  Its authorization resolver returns the complete `Zoho-enczapikey <Send API key>`
  header value; obtain the key from the host's secret service, not this document.
- `WhatsAppUtilityAdapter` requires a configured, actually approved utility
  template/language. Authentication/OTP templates are rejected. Missing locale
  uses the configured English utility variant. Confirm account/template approval,
  preferences and sender setup before activation. Opaque callback data is opt-in
  only after the chosen BSP confirms support; normal correlation uses the returned
  message ID. Provider pacing is provider behavior, not an application user cap.
  The API-key resolver returns the raw BSP key; the adapter sets D360-API-KEY.
- `PushAdapter` accepts a host transport. Included FCM HTTP-v1 and APNs payload
  helpers still require injected OAuth/JWT, HTTP/2 and app/project/topic bindings.
  They do not collect native tokens or implement a credential store. APNs/FCM API
  acceptance is not proof the device displayed/read the notification.
  FCM resolves a raw current OAuth access token (the helper adds Bearer). APNs
  resolves a raw signed provider JWT; its injected HTTP/2 transport owns the
  sandbox/production host, persistent connection and `/3/device/{token}` path.
  App topic/project/environment must come from trusted server configuration.
- `SimpleInboxAdapter` writes one idempotent inbox item using the host's private body
  store and graph recipient relationship. The body's `put` must return the same
  immutable reference for the same key. Stored is not the same as read.

Compose `SimpleChannelRouter` with the adapters and pass its `provider` and
`deliver` methods to SimpleNotificationDispatcher. The dispatcher persists the exact
attempt/operation/provider/account/destination before delivery. The router forwards
`beforeSend` through asynchronous adapter preparation so current eligibility is
checked immediately before the external effect. SimpleReceiptLedger shares the
same history and reconciles authenticated early receipts after observations.
HTTP and push helpers receive the worker abort signal. Lost responses, HTTP408 and
server failures remain uncertain; potentially accepted POSTs are never blindly
repeated. Definite 4xx are typed rejections. A valid provider 429 Retry-After can
authorize only a configured, bounded in-process retry. There is no persistent queue.

## Callback route and durable pending receipts

Derive runtime scope/provider account from trusted server route/configuration,
never from a callback body's application ID. Authenticate before processing.
Direct Meta signatures and current Zoho producer-signatures have helpers;
other BSPs must inject their real verified scheme, not pretend to use Meta's
signature. Keys are injected bytes, never files or browser data. Zoho signs the
decoded single form parameter; event arrays/plus signs are handled. The signing
algorithm is fixed and comparisons are timing-safe. Clock allowance is an
operator verification parameter, not a message/chat delay. Provider event IDs
are durably deduplicated; the Zoho timestamp header is not itself covered by its
documented payload MAC, so do not claim it is a cryptographic replay nonce.

The ledger stores only scoped provider/account/event IDs, opaque correlation IDs,
status and event time. No raw webhook bodies or recipient data are persisted.
Known attempts must match the app/account/operation; no recipient guessing.
Authenticated unmatched events are stored as `processingState=unmatched` and may
be acknowledged only after durable storage succeeds. API-ID acceptance triggers
reconciliation; also invoke `reconcilePending` from the host's existing backend recovery loop. Lost API responses without exact correlation remain unmatched until verified
provider recovery supplies the mapping. Do not guess from email/phone similarity.

If one provider account serves multiple applications, the dispatcher must use a
trusted connection-level inbox binding and explicit app grants; unmatched bodies
often contain no app ID. The ledger itself operates within one binding and does
not search other apps/datasets. The host must forward exact verified correlations
to the authorized consuming-app ledger. Final multi-app dispatcher integration is an I1 check.
Foreign route context/account/signature must not cause graph writes. Database
failures return a retryable non-2xx; do not acknowledge an event that was not stored.

Terminal callbacks order by provider event time, independently of the API response's
later local completion time. A stale accepted/failed event cannot overwrite a newer
delivered event; duplicate event IDs do not duplicate records. Preserve history
instead of interpreting API acceptance as delivery. FCM/APNs delivered/read updates
require an actual authenticated provider/device signal; an API 200 is insufficient.

Live approved email/WhatsApp samples, sender/account/region confirmation, callback
routes, private stores, real native devices and receipt behavior remain F3/I1.
No actual sender/template/device was activated during B6 implementation.
