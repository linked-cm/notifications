# @linked.cm/notifications

Reusable notification delivery contracts and runtime for Linked applications. The package has no dependency on Sessions or Zoom.

## Delivery runtime

Use the [delivery contracts](docs/operations/dispatch-contracts.md) and [runtime guide](docs/operations/simple-runtime.md) to wire the package into an application. The host supplies the work source, private delivery history, and transport. Starting the worker is explicit.

## Build and test

This branch targets Linked Core 3. Run after the matching Notifications ontology is published.

```sh
npm install
npm test
npm run typecheck
npm run build
```

[MIT License](LICENSE)
