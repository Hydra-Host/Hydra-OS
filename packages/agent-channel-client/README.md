# @repo/agent-channel-client

Agent (device) side of the zone-controller ↔ agent gRPC channel, extracted from
`apps/live-agent` so a private zone-controller-host agent can reuse the same
transport core.

## What lives here (mechanism)

- `config.ts` — `loadConfig`: reads `agent.yaml`, parses it with `AgentConfig`
  and checks that the CA bundle is readable. The `AgentConfig` schema, including
  the per-device bearer token model (`auth.token`) and `token_renew_interval_ms`,
  lives in `@repo/zctrl-agent-protocol`, shared with the zone controller that
  renders the file. `config.ts` re-exports it.
- `connection/` — transport pool (`createTransportPool` + TLS material
  loading), bearer-token client interceptor, `TokenRenewer` (sliding-TTL
  renewal via `RenewToken`), backoff, `deriveGrpcAddress`, `/etc/hosts`
  block writer (`writeZctrlHostsBlock`), and the proto ⇄ Zod envelope adapter.
- `gen/` — `buf generate` output for `proto/brokkr/agent/v1` (this package
  owns the generated code; consumers import via `@repo/agent-channel-client/gen/...`).
- `logger.ts`, `dispatch-context.ts` — the structured JSON logger and the
  AsyncLocalStorage dispatch context it shares.

## What lives outside this package (policy)

- Session orchestration (`session.ts`, `grpc-manager.ts`) lives in
  `@repo/agent-runtime` (`packages/agent-runtime/src/connection/`):
  registration, dispatch routing into operation handlers, log/trace shipping.
  These weave app concerns (operations registry, telemetry relay) through the
  stream loop.
- The consuming app keeps its operation handlers, plugin host and app hooks
  such as phone-home.

## Consumers

- `apps/live-agent` — the current device agent.
- a private zone-controller-host agent.
