# Changelog

All notable changes to `@hydrahost/plugin-rediscloud-zone-acl` are documented in this file.

## [Unreleased]

### Added

- The provisioner stores a zone's Redis credential in the zone setup record through the optional host port
  `PLUGIN_ZONE_REDIS_CREDENTIAL_RECORD` before it calls `createAclUser`, and a resume reads it from the record. The
  port keeps the key in the host. Without it (a host that does not provide it) the plugin works as before. The same holds when the host answers `not_configured` (no Redis credential key or the feature is off): the provisioner logs a
  warning and keeps the credential only in its ledger.
- `mode` (`REDISCLOUD_MODE`, `plan` or `apply`, default `apply`; any other value fails the settings). In `plan` the
  cron, the reconcile and provision routes and the zone events compute every provision, adoption, teardown and zone
  secret and send none of them to RedisCloud, the ledger or the zone secrets. The API client refuses every non-GET and
  the ledger refuses every write as a second wall. The result carries `mode`, and its zone id lists name the writes the
  pass would have made. Run `plan` while another hub holds the same RedisCloud key.
- `adminOrganizationId` (`HYDRAOS_OPERATOR_ORG_ID`, default empty). The organization whose API key admin-api calls the hub
  with on a managed hub, where `isInstanceOperator` is false for every organization. Empty keeps the instance-operator
  designation as the only grant.

### Security

- The zone rule covers only the zone's own keys and channels:
  `+@all -@admin -@dangerous +info resetchannels ~<zoneId>:* &<zoneId>:*`. It no longer grants `~results:*` or `KEYS`,
  and `resetchannels` closes the pub/sub channels that RedisCloud leaves open by default. A zone controller must run
  `hydra-os/1.11.0-patch1` or later, which publishes results to `<zoneId>:inbox`.
- Every apply-mode reconcile pass (the nightly run, "reconcile every zone", and a single-zone provision for its zone)
  rewrites an outdated rule with `PUT /acl/redisRules/{id}`, and `zone.registration-approved` and
  `organization.unsuspended` do so for the zone they provision. The rewrite comes before any user is created, adopted
  or given a password, and a failed rewrite stops that zone's provisioning. The result lists the rewritten zones in
  `ruleUpdatedZoneIds` (in plan mode, the zones it would have rewritten) and reports each outdated rule the pass handles
  as the drift kind `rule_outdated`, as found at the start of the pass.

### Changed

- A reconcile that stops because the progress callback threw now carries the original error as the `cause` of
  `ReconcileStoppedError`. The recorded failure message is unchanged.

- Every route except the credential reveal now accepts the instance operator or a member of `adminOrganizationId`,
  through the SDK's `PluginOperatorGuard`, as netbird-zone-access does. Each route still needs its `rediscloud`
  permission. The credential reveal stays instance-operator only, so the admin organization never reads a plaintext ACL
  password.
- The routes check the operator and the `rediscloud` permission in `ZoneAclOperatorService`, and the controller only
  passes each request through. A member of a customer organization, its Owner and Admin included, gets a 403 on every
  route, by session or API key. A reconcile logs its result with the caller.
- The sidebar entry moved to the operator view, under Operations, and shows only to a caller that holds
  `rediscloud:status`. The page takes the shared page header and title "RedisCloud", shows the hub's message when the
  status fails to load, and shows Reconcile, Provision, Cancel run and Credential only to a caller that holds
  `rediscloud:reconcile`, `rediscloud:provision`, `rediscloud:cancel` and `rediscloud:reveal-credential`.

- Role and user create/delete now wait for the target RedisCloud database to report `active`
  before changing it, up to 3 hours, and raise a dedicated error if it never does. A reconcile
  pass that hits this error marks every remaining zone in the pass `Skipped` without further
  RedisCloud calls. The resolved subscription/database target is cached for 10 minutes.
- The plugin declares `rediscloud:reconcile` and `rediscloud:reveal-credential`, granted to the
  Operator system role. The reconcile and credential routes require them on top of the
  instance-operator guard. A caller in the operator organization whose role is not Owner, Admin or
  Operator, such as a Member or a custom role, now gets a 403 unless it is granted the keys.
- The ledger gains a `pending` state, added by migration `0002`. Before the plugin creates a zone's
  RedisCloud user it stores the wrapped password and encryption key in a `pending` row, and it marks
  the row `active` once the user exists. A later pass that finds a `pending` row resets the user's
  password to the stored one, or creates the user with it, so a crash between the create and the
  ledger write no longer leaves a user whose password exists nowhere, and such a user is never
  adopted. A failed ledger write after the create no longer deletes the user. The credential route
  answers 404 for a `pending` zone, and teardown deletes the ACLs RedisCloud lists for a `pending`
  zone.

### Added

- The plugin ships an operator-only web console. The sidebar gains a `RedisCloud ACLs` entry under
  Networking for instance operators. `/plugins/rediscloud-zone-acl` lists every live zone with its
  ledger state, lets an operator filter to zones that are unprovisioned, adopted without a stored
  credential, or errored in the last run, provision a zone and reveal its spoke credential, and
  reconcile every zone, cancel the run in progress, and track its phase and progress live.
