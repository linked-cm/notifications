# Backend runtime composition

Use the [supported single-process runtime](simple-runtime.md) from
`@linked.cm/notifications/runtime`. Construct one SimpleNotificationDispatcher,
one SimpleNotificationWorker, a GraphDeliveryHistory and a SimpleReceiptLedger
with one canonical private binding/history/receipt store. Import and construction
start no worker. Enable delivery explicitly in host configuration, then start,
drain and stop the one supervised process through its supported lifecycle.

Derive work from current domain facts and preferences. Record attempting history
before external I/O; recheck eligibility immediately before sending. Accepted,
delivered, attempting and uncertain evidence prevents automatic duplicate sends
after reconstruction. Only the current process can retain proven no-send or
explicit provider-backoff retry authority. Read-only history preview uses that
same dispatcher instance and neither grants nor consumes retry authority.

Obsolete graph queue, lease/owner and desired-intent execution APIs have been
removed. Stable schema/model definitions remain for stored-history compatibility;
registration of those shapes does not execute a queue or migrate data. Historical
reports remain historical evidence, not instructions to compose an old worker.

The host owns permissions, private storage, credentials, shutdown and operator
cutover. Stop the old sender before enabling a replacement. No notification
import reads credential files, starts services or sends a provider request.
Real private-store/process/restart qualification is owned by sessions IS-S2.
The graph/runtime/channel proof commands report that pending gate explicitly;
unit tests and preflight are not a substitute for real qualification.
