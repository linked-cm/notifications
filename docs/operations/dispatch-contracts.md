---
summary: Simple notification contracts for computed work, business delivery identity, private history and a single worker.
status: Contracts and simple runtime candidate implemented; independent N3 review pending
updated: 2026-11-06
---

# Simple delivery contracts

The package root exports `DeliveryIdentity`, `DeliveryInput`, `DeliveryRecord`,
`DeliveryHistoryPort`, `NotificationDispatcher`, `NotificationWorkSource`,
`NotificationWorkerControl`, and the pure `deliveryKey` encoder. These contracts
replace the supported root graph-job API. They do not start a worker or implement
delivery by themselves. Existing graph-worker code is transitional until N3/IS;
its types are available only through the backend runtime entry, not the root.

## Stable identity

Compute a notice from current domain state and explicit project policy:

```ts
const input: DeliveryInput = {
  scope: {organizationId, applicationId, environmentId},
  source: {kind: 'session', id: occurrenceId},
  eventId: `reminder-30m/${meaningfulScheduleVersion}`,
  recipientId,
  channel: 'email',
  sourceRevision: currentProjectionRevision,
  dueAt,
  expiresAt,
  template: {key: 'sessions.reminder', version: '1', data},
};
const key = deliveryKey(input);
```

The host constructs and authorizes scope. `eventId` is a meaningful domain event,
not an arbitrary projection counter. `sourceRevision` stays separate so changing
preferences or adding another person cannot replay a previously accepted notice.
A real schedule change supplies a new semantic event identity. Push fan-out uses
one destination/device per identity. Absence of destination/branch is distinct
from every provided nonempty identifier.

IDs remain exact strings; no case folding, trimming, URI heuristics or delimiter
concatenation. The versioned JSON tuple is unambiguous and independent of object
property order. Its fields are opaque IDs, never raw emails, phones, tokens or
personal join URLs. It is a stable key, not authentication or permission evidence.

## Private attempt history and callbacks

Before external I/O, persist a `DeliveryAttemptStart` with the actual resolved
`destinationId`, operation/attempt IDs, provider kind/account, source revision and
time. The identity input can omit a destination for channel-level resolution;
the persisted attempt cannot. No pending job, lease, claim marker or owner epoch
is part of the contract.

`read(ctx, key)` retrieves business history for restart/duplicate suppression.
After callback authentication, `find(ctx, lookup)` locates candidate attempts by
provider kind/account plus operation ID, provider message ID, or both. At least
one identifier is required. If both are present they must agree on the same
record. Apply an observation only after exact scope/provider matching yields one
attempt; never infer it from an email/phone or use an arbitrary first result.

`observe` records an already authenticated/correlated observation. Acceptance may
lack a provider message ID; it does not mean delivered. After restart, an unresolved
attempt is uncertain rather than an automatic retry. The new backend runtime
implements these state transitions, monotonic receipt updates and authenticated
early-callback correlation. See [simple runtime](simple-runtime.md) for concrete
composition and the evidence boundary: isolated real-store/process and current
consumer certification still belong to IS/IC, followed by a configured live pilot.

## Worker lifecycle

`NotificationWorkSource.read(ctx, now)` rebuilds computed work from domain state.
`NotificationWorkerControl` exposes explicit async `start`, `stop`, and
`reconcileNow`. One process owns scheduling; pages do not own it. Catch-up/expiry,
transport configuration and live-send enablement are supplied explicitly by the
host/project. Importing the package performs no fetch, timer or environment read.

No session/Zoom imports, account changes, participant caps or chat/safety policies
are introduced. Email/WhatsApp/push/inbox adapters retain their existing separate
channel contracts while the legacy runtime is replaced.
