# Changelog

All notable changes to `@hydrahost/plugin-netbird-zone-access` are documented in this file.

## [Unreleased]

### Added

- `NETBIRD_ROUTER_MASQUERADE` (`routerMasquerade`, `true` or `false`, default `true`) sets the
  `masquerade` flag of every zone router, and the reconcile corrects the flag on a ledgered or
  adopted router.
- `NETBIRD_MODE` (`mode`, `plan` or `apply`, default `apply`). In `plan` the reconcile routes, the
  nightly cron and the zone events compute every write and send none to NetBird or the ledger,
  returning them in `plan`; JIT grants and zone controller setup keys answer 503. The reconcile-all
  result carries `mode`.
- The support policy is read back after every save, and a group NetBird dropped fails the zone.
- A 429 is retried for every method, after `Retry-After` when NetBird sends one, else with a backoff
  capped at 10 s.
- `bridge_setup_keys` (migration `0003`): one row per zone controller setup key, by zone and zone
  controller. A teardown deletes the keys of every zone controller of the zone before any group, and
  the nightly sweep visits a soft-deleted zone that holds only zone controller keys.
- One converge or teardown of a zone at a time across the hub: the single-zone route, the zone
  events and each zone of the pass of every zone hold `run-lock:netbird-zone:<zoneId>`, and every
  group read-then-PUT holds `run-lock:netbird-group:<groupId>`. A caller waits up to a minute, then
  `POST /zones/:zoneId/reconcile` answers 409.

### Changed

- Only approved zones are mirrored into the NetBird account. A zone that is pending approval gets no objects, JIT grant or zone controller setup key, and the objects it already holds are removed by the next reconcile of every zone. The plugin reconciles a zone on `zone.registration-approved`.
- `NETBIRD_API_URL` defaults to `https://api.netbird.io`. A self-hosted NetBird must set it beside
  `NETBIRD_API_TOKEN`, or the token goes to NetBird's cloud API.
- The nightly reconcile runs at 02:17 UTC instead of 00:00, and logs one summary line per pass.
- **Breaking:** `POST /zones/:zoneId/bridge-setup-key` takes `{ bridgeId }`, the device id of a
  zone controller of the zone, instead of an optional `bridgeName`, and answers 404 for a device
  that is not a live zone controller of the zone. The response carries `bridgeId`. The key is
  one-off, valid for an hour instead of a day, and named after the zone controller device. A mint
  deletes only the older keys of the same zone controller, after the new key is recorded, where it
  deleted the one key of the zone.

- The routes no longer check `zone:read` and `zone:update`. The plugin declares `netbird:read`,
  `netbird:reconcile`, `netbird:mint-setup-key` and `netbird:request-grant`, and the routes check
  those. Owner, Admin and the Operator system role hold all four, and Member holds `netbird:read`
  through its derived `:read` keys.
- Custom roles and API keys scoped to `zone:update` for these routes need the matching keys:
  `zone:update` becomes `netbird:reconcile`, `netbird:mint-setup-key` and `netbird:request-grant`,
  and `zone:read` becomes `netbird:read`. Re-provision `BRIDGE_AGENT_NETBIRD_HUB_API_KEY` in
  admin-api if it was scoped explicitly, or use a key that inherits its owner's role.
- **Breaking:** every route needs an operator besides its `netbird:*` key: an instance operator, or
  a member of the admin organization, `adminOrganizationId` (`HYDRAOS_OPERATOR_ORG_ID`, new). No route
  checks who owns the zone. On the managed hub no organization is an instance operator, so issue
  `BRIDGE_AGENT_NETBIRD_HUB_API_KEY` from the admin organization.
- Two schema descriptions now say zone controller: the setup key and the `bridgeId` field. Text only; no field
  name, route or value changed.
