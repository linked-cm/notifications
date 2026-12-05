# Routed host bindings

`ModelBinding.graphRouting` defaults to `package`: the package installs its
named-graph routes on the selected dataset. A host that owns routing must use
`host` and validate the actual route; the provider then leaves shared routing
unchanged. The binding captures trusted scope, data root and explicit authorization.
Scope metadata alone is not authorization and never redirects a query into main.

For the selected sessions host, use one explicitly supplied backend-only IDataset
and one canonical history/receipt-store per physical binding/scope. Keep private
records out of generic aliases/catalog/default routes. IS-S2 owns proof of the
actual storage and host boundary; a mocked dataset cannot establish isolation.

SimpleNotificationDispatcher and SimpleNotificationWorker are disabled unless
explicitly enabled by host configuration. Imports, constructors, copied domain
records and organizer pages activate nothing. There is no graph delivery owner,
lease or epoch protocol. Stop/drain an old sender before activating its replacement,
and retain accepted/uncertain history during cutover and rollback.

Source files are included because development exports reference them. Unit,
packed-entry and current-Core consumer checks do not certify deployed rights,
real process restart or live provider delivery. No secret or runtime-data files
belong in the package archive.
