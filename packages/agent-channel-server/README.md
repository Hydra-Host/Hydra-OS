# @repo/agent-channel-server

Server side of the zone controller ↔ agent gRPC channel, extracted from `apps/zctrl`
so a future hub-side server can terminate the same channel (DEB / zone-service
decoupling plan, Phase 3).

## What lives here (mechanism)

- `registry/` — in-memory session registry (`ConnectionRegistry`): one handle
  per live `OpenSession` stream, bounded per-session queues, cancel events.
- `dispatch/` — work dispatch plumbing: envelope build/parse, hand-rolled
  protobuf codec for the result path, dispatch tracing, typed dispatch errors,
  and the `Dispatcher` service.
- `gateway/` — the `AgentService` servicer (port-based; all I/O injected),
  bearer-token auth interceptor, gRPC server lifecycle service, transport
  factory (`@grpc/grpc-js` + proto-loader bindings), env config parsing, and
  peer-IP parsing. With `ReloadableTlsServerCredentials` the factory ends TLS
  itself (`alpn-split-listener.ts`): `h2` sockets go to grpc-js, other sockets
  to an `http.RequestListener` the app passes (404 for every request when it
  passes none). A certificate reload calls `setSecureContext` on that listener.
- `topology/` — wire types for zone-controller topology plus `buildEndpoints`.
- `agent-log/` — normalization of agent-shipped log entries.
- `logging.ts` — process-wide logger port. Defaults to `console`; the host app
  installs its structured logger via `setAgentChannelLogger` at bootstrap.

## What stays in the consuming app (policy)

- NestJS module wiring (`GatewayModule`, `DispatchModule`, ...): this package
  is framework-free; classes are constructed through factories.
- Redis-backed result publishing, token minting/verification, upgrade
  orchestration, topology polling/subnet matching (depends on the app's
  network policy), and the proto file location: packaged deployments must pass
  `protoPath`/`includeDirs` to the transport factory because `__dirname`-based
  defaults do not survive `pnpm deploy` layouts.

## Consumers

- `apps/zctrl` — the current zone controller server.
- a private admin-side server that runs the agent channel for zone-controller bootstrap setup jobs.
