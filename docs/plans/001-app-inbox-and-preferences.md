---
summary: What a second consuming app (Serve) needs from notifications — a fast paged inbox, richer and changeable items, grouping, per-kind preferences with one-click unsubscribe, a live badge signal, a recipient policy seam and quiet hours.
status: Proposal for review; nothing implemented
updated: 2026-12-05
---

# App inbox and preferences

Notifications was built for Linked Zoom and is meant to serve any project. This is
what Serve needs in order to move onto it, written as package features rather than
Serve features. Each item is generic: any app with people, events and requests
hits the same needs. Nothing here adds a Serve, Zoom or Create Now dependency.

Base: `main` at db17b39 (the core 3 import, which includes `readMany` and the
per-attempt mutation keys).

## Why

Serve today derives its in-app feed in the browser on every open: it reads whole
collections (every person, team, sign-up, post, invite, donation, mission, event,
impact record…) and keeps what concerns the viewer. On its staging server a cold
open takes 10–20 s and ~500 requests, and the cost grows with everything on the
site rather than with one person's notices. Its email goes through its own Zoho
sender. The package's stored-inbox model is the fix for the first and already has
a ZeptoMail adapter for the second.

The package's own speed fix replaced one-query-per-key history reads and
a single global lock with batched `readMany` and per-attempt keys. The inbox read
still has the per-item shape — item 1 below applies the same fix there.

## Current inbox, as it stands

- `SimpleChannelRepository.inbox(ctx, personId)` returns every item ever written
  for the person (`{id, createdAt, read}`), unordered, unpaged, no count.
- The body (`title`, `text`) is a separate `readInboxBody(ctx, id, readBody)` per
  item: a list of 50 is 51 reads plus 50 private-store lookups.
- `InboxItem` holds `recipientId`, `bodyReference`, `idempotencyKey`, `createdAt`,
  `readAt`. It is written once (`putInbox` refuses a changed body) and never changes
  except `markRead`.
- `setPreference` is one switch per person × channel.
- `DeliveryInput.expiresAt` exists for dispatch but is not carried onto the item.

## Proposals

Ordered by what unblocks a consuming app first. Each lists the change and how a
reviewer can tell it works.

### 1. A paged inbox read with its content, and an unread count

- `inboxPage(ctx, personId, {before?: cursor, limit, kinds?})` → newest first,
  `{items: [{id, createdAt, readAt?, kind, title, text, actor?, link?, about?,
  state, actions?}], next?: cursor}`. Bodies resolved in batches (the `readMany`
  pattern: bounded `oneOf` chunks), never one call per item.
- `unreadCount(ctx, personId, {kinds?})` — a count query, no bodies, for a badge.
- `markReadThrough(ctx, personId, createdAt)` alongside `markRead(id)`: "everything
  up to what I've seen" in one write. Read state lives in the graph, so it follows
  the person across devices.
- Authorization unchanged: the recipient policy runs once per call, not per item.

Checks: 1 000 items for one person → first page of 30 in a fixed number of store
queries independent of 1 000 (assert the query count); cursor pages never repeat or
skip an item under concurrent writes; count matches the page reads; a person cannot
page another person's inbox.

### 2. Items that carry what a feed shows

Optional, typed fields on the item (from the template data at dispatch, stored with
the body reference, not in the public graph where they would leak):

- `kind` — an app-defined category string, for filters ("sign-ups", "your jobs").
- `actor` — an opaque person id; the host resolves name/picture at read time, so a
  renamed person is not frozen into old notices.
- `link` — an app route (validated against a host allowlist), never a raw URL with
  credentials.
- `about` — opaque ids of the subjects (event, task, campaign) so related notices
  can be found together (see 3 and 4).

Checks: an item without any of them still reads as today; a link outside the host's
allowlist is refused at write.

### 3. Items that change: actions, supersede, resolve, expire

Real notices are not immutable:

- **Actions** — an item may offer actions (`[{id, label}]`, e.g. approve/decline a
  request). The action goes to the host's handler; the package records the outcome.
- **Resolve** — `resolve(ctx, identity, outcome)`: answered here or anywhere else,
  the item shows the outcome instead of still asking.
- **Supersede** — a later notice with the same supersede key (e.g. "will be 15 min
  late" then "can make the whole time") replaces the earlier one in the feed; the
  earlier stays in history.
- **Expire / withdraw** — `expiresAt` carried onto the item; expired or withdrawn
  items drop out of the feed and the count.

Keyed by the stable business identity the package already computes (`deliveryKey`
inputs), so a host never stores item ids to change them later.

Checks: resolving from a second device updates the first's next page; a superseded
item never counts as unread; an expired request cannot be actioned (refused at the
handler boundary, not only hidden).

### 4. Grouping and digests

- **Group key** on the input: items with the same key inside a window read as one
  row with a count ("3 people signed up for Tideline crew"), expandable to members.
- **Digest delivery** per person and channel: immediate, daily or weekly, at the
  person's local time. A digest is its own delivery with its own identity, built
  from the undelivered inputs it covers; covered inputs are recorded as digested,
  never sent twice.

Checks: a digest after a restart does not resend items already in a previous
digest; ungrouping never loses an item.

### 5. Preferences per kind and subject, and one-click unsubscribe

- Preference = person × channel × (kind | subject | all), most specific wins. "Event
  reminders by email, campaign updates in-app only, nothing about this campaign."
- **One-click unsubscribe** (RFC 8058): email adapters accept a host-signed
  unsubscribe URL per message and set `List-Unsubscribe` and
  `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. A package helper verifies the
  signed token and turns the matching preference off. Required by the large mailbox
  providers for bulk senders; today each app would build its own.

Checks: the headers are present on bulk/marketing templates and absent where the
template is transactional; a forged or replayed token changes nothing; the
preference rechecked at `beforeSend` stops a message already in flight.

### 6. A live "your inbox changed" signal

A host-mountable signal (SSE route or a callback the host forwards) carrying only
`{personId, unread}` after a write, so badges update without each page polling.
No bodies on the wire.

Checks: no signal reaches anyone but the recipient's own sessions; a dropped stream
falls back to `unreadCount`.

### 7. A named recipient policy seam

`recipientPolicy(ctx, {personId, channel, kind, template})` → allow | deny | route
to another channel, checked when work is computed and again at `beforeSend`. For
example: a host that protects minors only allows messages to them on a monitored
channel, or sends a guardian copy. The existing `authorize` callbacks can carry
this, but naming it keeps each app from inventing its own and puts it where the
pre-send rechecks already run.

Checks: a deny at `beforeSend` after a policy change records a definite no-send,
not a failure to retry.

### 8. Quiet hours

Per person: a quiet window in their time zone. Non-urgent work due inside it is
held to the window's end (its `dueAt` moves, its identity does not); urgent kinds,
declared by the host, are not held.

Checks: a reminder due at 23:00 local is sent at 07:00 local; across a DST change
the window is honoured in local time.

## Not in scope

No message composition or chat. No change to the dispatch/receipt contracts beyond
the optional fields above. No migration of existing Zoom history: new fields are
optional and old items read as they do today.

## Questions for review

1. Should item fields (2) live with the private body or as graph literals? Body
   keeps them private; graph makes `kinds` filtering a query rather than a scan.
2. Is supersede (3) better as a key on the input, or as `resolve` with outcome
   "replaced"?
3. Does Zoom already need any of 3–8? If so, which first.
4. Where should the signed-unsubscribe secret come from — the host's secret service
   through a resolver, like the ZeptoMail authorization?
