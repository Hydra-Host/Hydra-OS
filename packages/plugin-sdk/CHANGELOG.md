# Changelog

All notable changes to `@hydrahost/plugin-sdk` are documented here. From 1.0.0
this package follows semver. A minor release can add exports, optional manifest
fields and slots, and the `ExtensionSlot` union can gain members. A minor release
can mark an export deprecated, and only a later major release removes it. Exports
tagged `@experimental` are the exception: a minor release can change or remove
them, and lists each such change under **Experimental**.
A minor release can raise the floor of an optional peer to the version that the hub ships.

The first version heading in this file is the version in `package.json`. After that version is on npm, a change
to the source, to this file, to a runtime field of the manifest or to the list of shipped files needs a new
version and a new heading: `check:pack` fails without them. It does not compare the content of `dist`, so a
change to the build alone needs the new version too, and no check asks for it.

## 2.0.0

### Breaking

- `PluginActivateRescueModeRequest` and `PluginDeactivateRescueModeRequest` now carry the fields of
  `PluginLifecycleActor`: `userId` and `source` are required, and `triggeredByEmail` is optional. The host runs each
  rescue toggle as a `Reboot` lifecycle job, which needs its actor, and rejects the request with 409 while another
  lifecycle job is in flight for the device. To migrate, pass `userId` and `source` from the plugin request context
  to `requestActivateRescueMode` and `requestDeactivateRescueMode`.
- A plugin must widen its `@hydrahost/plugin-sdk` peer range to `^2.0.0`. A caret range on 1.x excludes this
  release, and the hub refuses to load the plugin.

## 1.6.0

### Added

- `PLUGIN_EMAIL_ADDRESS_POLICY`, `PluginEmailAddressPolicy` and `EMAIL_ADDRESS_NOT_ALLOWED_MESSAGE`: the host
  token that tells a plugin whether the hub's email address policy accepts an address, and the refusal wording that
  the hub uses. The host counts and logs each refusal. A plugin injects the token with `@Optional()`, because a
  host may not provide it.
- `assertEmailAddressAllowed(policy, email)` (`@hydrahost/plugin-sdk/nest`): throws a 400 with the refusal wording
  when the policy refuses the address, and accepts every address when the host provides no policy.
- Optional `expectedDeploymentId` on `PluginDeprovisionRequest` (a deployment id) and on
  `PluginLifecycleDeprovisionRequest` (`null`: no active deployment). The host compares it with the active deployment
  while it holds the device, before it creates the job, and rejects a difference with a 409. A refused request changes
  nothing. A request without the field behaves as before. A hub that predates the field ignores it, so a plugin that
  relies on the check needs a hub whose SDK has it.

### Changed

- `PluginLifecycleDeprovisionRequest` is an interface that extends `PluginLifecycleActor`, not an alias of it.

### Experimental

- `PluginRequestEvidence` (`@experimental`) gains the optional `method` and `path` fields: the HTTP method and path of
  the request. The hub fills them. A host that predates this version leaves them out.

### Deprecated

The next major release, 2.0.0, removes these three. A plugin cannot move ahead of the hub: the hub shares one copy
of `zod` and of the contract library with its plugins, so the change comes with the hub that ships SDK 2.0.0. The
2.0.0 entry will list each step.

- The `zod` `^3` peer. 2.0.0 needs Zod 4, and a Zod 3 schema and a Zod 4 schema do not mix, so a plugin moves all
  its schemas in one change.
- The `@ts-rest/core` peer and the hub's copy of `@ts-rest/core`, `@ts-rest/nest`, `@ts-rest/react-query` and
  `@ts-rest/open-api`. ts-rest is no longer maintained. From 2.0.0 a plugin builds its `contract` with
  `@hydrahost/contract`, which keeps the names of ts-rest (`initContract`, `c.router`, `TsRestHandler`,
  `tsRestHandler`, `initClient`), and a plugin that imports `@ts-rest/*` fails to load.
- `.default(envDefault('NAME'))` and `.default(envParsed(...))` in a settings schema. Zod 4 returns the value of
  `.default()` without parsing it, so from 2.0.0 a computed default is `.prefault(envDefault('NAME'))`, and the hub
  refuses a plugin that keeps the old form.

## 1.5.0

### Changed

- `hydraosPackageMetaSchema` rejects the plugin ids `enabled`, `host-context` and `status`. The hub serves its own
  routes under `/api/v1/plugins/<id>` for these three, where the routes of a plugin with that id would be.
- `hydraosPackageMetaSchema` rejects the plugin id `management`. The hub serves its own routes under
  `/api/v1/plugins/management`, where the routes of a plugin with that id would be.

### Experimental

- `secretSetting(schema)` and `isSecretSetting(schema)` (`@experimental`): mark a settings field as secret. The hub
  leaves the value of a marked top-level field, and of a field that holds a marked one, out of the settings that
  it serves. A field with a schema that the reader cannot look into, such as `z.lazy` or `z.unknown`, counts as
  secret.
- `settingSchemaSteps(schema)` and `SettingSchemaStep` (`@experimental`): the schemas one step inside a settings
  schema, each with its place (an object key, a record value, a list item). `isSecretSetting` and the host's check
  of settings key names read the same walk.

## 1.4.0

### Experimental

- The `entity-detail-tabs` helpers that the hub uses to list the tabs of its server and zone pages, so a plugin page
  that hosts these tabs lists them the same way: `entityDetailTabs` lists the contributions of one entity that the
  member may see as `EntityDetailTab` rows (`segment` is `plugin/<pluginId>/<segment>`), `findEntityDetailTab` finds
  the contribution of one tab path, `entityDetailTabAppliesKey` returns the cache key of a tab's `applies` answer
  under `ENTITY_DETAIL_TAB_APPLIES_QUERY_KEY`, `readEntityDetailTabApplies` asks a tab's `applies` (a tab with none applies), and
  `applicableEntityDetailTabs` keeps a tab that asks only after a yes. The page builds its own query from the key and
  `readEntityDetailTabApplies`, so the SDK exposes no query-library shape.
- `contributionAllowed`: the permission gate of a contribution with a `requiredPermission`.
- `isSlotComponent`: whether a value is a component a slot can render, a function or a non-array object with `$$typeof`.
  The `entity-detail-tabs` helpers use it, and they reject an array as a contribution.

## 1.3.0

### Experimental

- `PLUGIN_SERVER_DIAGNOSTICS` and `PluginServerDiagnostics` (`@experimental`), with the four request types: the zone
  Redis reads behind a server's diagnostics. The host provides the token to each plugin. The plugin gates its own
  callers.
- `readBootTrail`, `readHealthSnapshot`, `readJobLogs` and `readJobSolLogs` return SDK-owned plain interfaces, with no
  dependency on the hub contracts: `PluginDeviceBootTrail` (with `PluginBootTrail`, `PluginBootHandoff` and
  `PluginBootExpected`), `PluginDeviceHealthSnapshot` (or null), `PluginJobLogsPage` (with `PluginJobLogEntry`) and
  `PluginJobSolLogsPage` (with `PluginJobSolLogEntry`). They follow what the hub reads from the zone Redis, and the
  plugin still validates each answer.

## 1.2.0

### Added

- Optional `rank` and `sectionRank` (numbers) on `SidebarNavContribution`, lowest first. `rank` orders an item inside
  its section. A section sorts by the lowest `sectionRank` among its items. An item or section without a rank sorts after every ranked one, in plugin order, so a plugin that sets
  neither renders as before.
- `markModelDirty` and `deleteModel` on `PluginDeviceTelemetry`: `markModelDirty` rebuilds the `device:{id}:telemetry`
  atoms of the devices of an updated device model, and `deleteModel` snapshots the model's device ids before the delete
  callback runs and marks them dirty once it succeeds. A hub that predates a method lacks the member, so a plugin that
  calls it needs a hub whose SDK has it. An implementer or typed test double of `PluginDeviceTelemetry` must add each
  member.
- `republishDeviceModel(input)` on `PluginLiveOsSettings`, with the new type `PluginRepublishDeviceModelRequest`: it
  queues a background republish of the `device:{id}:device_record` atoms of the devices of a device model, one device
  at a time, and calls for one model inside 30 seconds run one sweep. It never rejects. An implementer or typed test
  double of `PluginLiveOsSettings` must add the member, and a plugin that calls it needs a hub whose SDK has it. The
  member is required, so this minor release breaks an implementer outside this repo until it adds the member.

### Experimental

- `PluginSecretActor` gains the optional `ip`, `userAgent` and `assertedBy`. `PluginRequestDeviceSecretRevealRequest` gains the optional `grantId`. New type `PluginSecretActorAssertion`.
- `PluginSealedSecrets` gains the required `withdrawDeletedZoneAtoms(input)`, with the new type
  `PluginWithdrawDeletedZoneAtomsRequest`: it deletes the sealed atoms that a soft-deleted zone left in its Redis
  keyspace (404 for a live or unknown zone) and returns `{ withdrawn }`. An implementer or a test double of
  `PluginSealedSecrets` must add the member, and a plugin that calls it needs a hub that has it.

## 1.1.0

### Added

- Optional `details` (`readonly PluginNotificationDetail[]`, `{ label, value }`) on `PluginNotificationPublishInput`:
  renders a key-value summary block in the outbound notification email. A plugin that omits it is unaffected.
- Optional `alertSeverity` (`PluginNotificationAlertSeverity`: `'error'` or `'warning'`) on
  `PluginNotificationPublishInput`: attaches a live alert payload to the notification SSE ping when a visible
  in-app row is newly created, and sets the outbound email accent. A plugin that omits it is unaffected.
- `formatAuditActor(audit)` (`@experimental`): the actor text of a log line, `actor=<email> (<user id>)`, from a
  `PluginAuditPayload`.
- `logPluginMutation(logger, ctx, message)` from `@hydrahost/plugin-sdk/nest`: one audit line per mutation, `<message> | actor=<email> (<user id>)`.
- `requireOperatorPermission(ctx, resource, action, adminOrganizationId?)` from `@hydrahost/plugin-sdk/nest`:
  `requireOperator`, then `requirePermission`, for a session and for an API key. An API key of the staff
  organization now holds the operator-scope keys that its owner holds, so the permission limits a key of
  the admin organization that `requireOperator` alone passes with any role.
- `createManagedTestRequestContext(overrides?)` from `@hydrahost/plugin-sdk/nest` (`@experimental`): the spec context of
  `createTestRequestContext` with the hub rules of `requireOperator` under a bound staff policy and of
  `requirePermission`. It refuses a session outside the operator audience, an API key of another organization and a
  caller without the permission, each with the `ForbiddenException` of the hub. It is in the `nest` entry because
  the `testing` entry loads without the optional peers.
- `PluginRenderNetplanResult.noPlan`, an optional flag. The renderer sets it to `true` when the device is a
  zone controller with no enabled interface with a MAC address and no operator override. `yaml` is then only the catch-all
  fallback, not a plan to deliver.
- `EMAIL_SEND_TIMEOUT_MS` (15000): the time limit of one send, for an email transport to give its client.
- `PermanentEmailSendError`: an email transport throws it for a send that a retry cannot fix. The hub then fails
  the queued email without another try.
- Optional `applies` on an `entity-detail-tabs` contribution, with `EntityDetailTabAppliesInput`: whether the tab
  belongs on the page of this entity. The host lists the tab only after a `true`. A contribution that omits it gets
  the tab on each entity. `ENTITY_DETAIL_TAB_APPLIES_QUERY_KEY` is the query key prefix of the cached answers, for a
  plugin to invalidate when its answer changes.

### Changed

- `PluginFrontendModule` accepts `rootRoute` and `routes` beside `publicRoutes`. The mount root
  `/plugins/<id>` of such a plugin goes to its first public path for each viewer, so its
  authenticated pages live at deeper paths and its table cannot declare `/`. A module that compiled
  before compiles unchanged.
- The host honours `pendingReason` from `ClusterNetworkProvider.attach` of an SDN provider (`hydraos/sdn-provider/v1`),
  not only from the east-west fabric provider. It parks the provision and emits `lifecycle.deferred` (`cause: 'fabric'`),
  and the provider resumes it with `PLUGIN_LIFECYCLE.resumeDeferred` or aborts it with `abortDeferred`, after which the
  host calls `detach`. A resume calls `attach` again: while it still reports `pendingReason` the job parks again,
  `lifecycle.deferred` fires again and `resumeDeferred` returns `false`. A provider that never sets `pendingReason` is
  unaffected.

### Experimental

- `PluginRequestEvidence` and an optional `requestEvidence()` on `PluginRequestContext`: the caller IP, user
  agent and acting API key of the request, for an evidence row. A host that predates the method omits it.
- `PLUGIN_API_KEY_MINT` and `PluginApiKeyMint` (`@experimental`), with `PluginCreateApiKeyBody` and
  `PluginMintedApiKey`: mint and revoke an API key through the host auth client. `PluginAuthClient` stays
  verify-only. The host provides the mint token per plugin, and only when that plugin holds `db:full`.
- `usePluginPermissions`, `PluginPermissionsContext`, `PluginPermissions` and `PluginActionGate` from
  `@hydrahost/plugin-sdk/react`: a plugin page reads the permissions of the caller, in the organization
  that gates the plugin routes, to hide a control the caller cannot use. Outside a host provider the
  hook denies each permission. The hub still checks each request.
- `PLUGIN_DEVICE_TELEMETRY`, `PluginDeviceTelemetry` and `PluginDeviceTelemetryMarkOptions`: `markDirty` and
  `markManufacturerDirty` rebuild the `device:{id}:telemetry` atoms of the devices that a plugin changed, so the
  zone controllers monitor them. `markDirty` takes the device ids and the zone the devices left. The host
  provides the token per plugin, and only when that plugin holds `db:full`. A hub that predates `markDirty`
  lacks the member, so a plugin that calls it needs a hub whose SDK has it. An implementer or typed test
  double of `PluginDeviceTelemetry` must add the member.
- `PLUGIN_ZONE_REDIS_CREDENTIAL_RECORD`: a host token for the zone's Redis credential record. A plugin that mints a
  zone's Redis credential calls `writeIfEmpty` before it uses the credential, and `read` to resume after a crash. The
  host encrypts and stores it; the key never reaches the plugin.
  `writeIfEmpty` answers `not_configured` when the host has no key to encrypt with (the feature is off or the key is
  not set); the plugin then keeps its own behaviour without the record.
- `PluginFirewallRenderer.renderApplyPayloadForDevice`, with `PluginRenderFirewallApplyPayloadRequest`,
  `PluginRenderFirewallApplyPayloadResult`, `PluginFirewallApplyPayload`, `PluginFirewallApplyRule`,
  `PluginFirewallApplyMissingInput` and `PluginFirewallApplyMissingCode`. It returns the typed firewall
  ruleset that a zone controller applies for a zone controller, or the inputs that block it when the plan of the
  device is incomplete. It rejects with a 400 `HttpException` for a device that is not a zone controller or has no
  zone, and with a 404 for an unknown device. The host checks no permission, so the plugin must gate its callers. An implementer or test
  double of `PluginFirewallRenderer` must add the method, and a caller needs a hub whose SDK has it.
- `DeviceFacts` is an empty interface, like `HydraOsEventMap`: the hub declares its fields, and a plugin declares
  the fields it reads. The fields that 1.0.0 declared on the SDK type are gone from it.
- The hub does not boot when the backend of a plugin without `dataAccess: 'full'` injects the host `PrismaClient`
  class. The error names the plugin and the provider.

### Deprecated

- The hub's copy of `@nestjs/axios`, `@nestjs/microservices`, `@nestjs/serve-static`, `@nestjs/swagger` and
  `@nestjs/throttler`. The hub no longer uses these five packages and ships them only for the plugins of an
  operator root, until a later major release takes them off the shared packages. Call `fetch` in place of
  `HttpService`, and throw an `HttpException` with status 429 in place of `ThrottlerException`.

## 1.0.0

### Stability

- The package follows semver from this release. The preamble above states what a
  minor release can change.
- `@experimental` exports. A minor release can change or remove them:
  - `InventoryVisibilityFilterRegistry`, `OverlayNetworkRangeRegistry`
  - `PLUGIN_ENABLED_IDS`, `PluginEnabledIds`
  - `contract` on `PluginManifest` and `PluginFrontendManifest`
  - `PLUGIN_SEALED_SECRETS`, `PluginSealedSecrets`, `PluginSecretActor`,
    `PluginSecretVersion`, `PluginSecretRevealStatus`,
    `PluginWriteDeviceSecretRequest`, `PluginRequestDeviceSecretRevealRequest`,
    `PluginDeviceSecretRevealStatusRequest`, `PluginWriteZoneSecretRequest`
  - `defineManifest`, `PluginManifestBase`, and `operatorOnly` on `PluginManifest`
  - `PluginSlotContributions`, `SlotContributions`, `SlotId`, `SlotKind`,
    `SlotDefinition`, `defineSlot`, `SlotContributionEntry`, `SlotContributionsReader`,
    `NavItemSlotContribution`, `PageSlotContribution`, `BlockSlotContribution`,
    `ActionSlotContribution`, `ProviderSlotContribution`, `BannerSlotContribution`,
    `pluginPath`, and `SlotContributionsContext` and `useSlotContributions` from
    `@hydrahost/plugin-sdk/react`
  - `PluginRouteDef`, `PluginDeclaredRouteProps`, `PluginRawSearch`, `PluginRouteTable`,
    `defineRoutes`, and `routes` on `PluginFrontendModule`
  - `hydraosFrontendSlotsSchema`, `HydraosFrontendSlots`
  - `CORE_SLOTS`, `CoreSlotId`
  - `CORE_SLOT_REPLACEABLE`, `SlotRegionProps`, and `regions` on `PluginFrontendModule`
  - `PluginDocument`, `PluginDocumentHeaders`, and `documents` on `PluginManifest`
  - `ContractCardinality`, `ContractDefinition`, `defineContract`,
    `ContractImplementationMap`, `PluginContractImplementations`,
    `ContractImplementations`, `ContractId`, `ProvidedContract`,
    `ContractDeclarations`, `CORE_CONTRACTS`, `getContractToken`,
    `provideContract`, `PLUGIN_CONTRACTS`, `PluginContracts`,
    `ContractImplementationEntry`, `ContractChoice`, and `defines`, `provides`,
    `requires` and `optional` on `PluginManifest` and `PluginManifestBase`
  - `customerNotified` on `AbortDeferredOptions`
  - `GeocoderSearchRequest`, `GeocoderSuggestion`, `GeocoderResolveRequest`, `GeocoderProvider`,
    `CrmVisitorContext`, `CrmDemandRequest`, `CrmProvider`, `InstanceOperatorCandidate`,
    `InstanceOperatorPolicy`, `OrgTypePolicy`, `SupplyTenancyPolicy` and `CoreContractId`
  - `collectEnvSources`, and `source` on `EnvDefault`
- The root entry point names types from `@nestjs/common` and `react`. A consumer
  that type-checks with `skipLibCheck: false` needs `@nestjs/common`, `react` and
  `@types/react` installed.

### Added

- `@experimental` `customerNotified` on `AbortDeferredOptions`: a plugin that
  already told the customer why it aborted a deferred job passes `true`, and
  the host sends no failure notice for that job.

- `@experimental` `documents` on `PluginManifest`, with `PluginDocument` and
  `PluginDocumentHeaders`: pages that the hub serves with their own
  Cross-Origin-Opener-Policy, Cross-Origin-Embedder-Policy and CSP while the
  plugin is enabled. The hub checks each declaration at boot. It refuses a path
  outside `/<plugin id>`, a first path segment of `api`, `assets` or `plugins`,
  a header or header value outside the allowlist, and a file that is not an
  `.html` file of the web bundle.

- The core contracts in `CORE_CONTRACTS`, keyed by `CoreContractId` (`@experimental`):
  `hydraos/geocoder/v1` (`GeocoderProvider`), `hydraos/lead-capture/v1` (web, groups the
  `inventory-page-extras`, `inventory-item-cta` and `inventory-device-provision` slots),
  `hydraos/crm/v1` (`CrmProvider`), `hydraos/email-transport/v1` (`EmailSender`),
  `hydraos/east-west-fabric/v1` (`ClusterNetworkProvider`, one per key `ROCE`, `ETHERNET` or
  `INFINIBAND`), `hydraos/sdn-provider/v1` (`ClusterNetworkProvider`, many),
  `hydraos/operator-policy/v1` (`InstanceOperatorPolicy`), `hydraos/org-type-policy/v1`
  (`OrgTypePolicy`), `hydraos/supply-tenancy-policy/v1` (`SupplyTenancyPolicy`), and the presence
  contracts `hydraos/provision-approval/v1` and `hydraos/billing/v1`. The three policy contracts
  bind only through `bind`. The contract ids and the east-west keys are final.

- `@experimental` contracts. `defineContract` defines a contract with an id of
  the form `<owner>/<name>/v<major>`, a cardinality (`one`, `one-per-key` or
  `many`) and `runsOn` (`hub` or `web`). A plugin lists `defines`, `provides`,
  `requires` and `optional` once in `manifest.ts` (`ContractDeclarations`, which
  `PluginManifest` and `PluginManifestBase` extend), and its backend module gives
  the hub each implementation with `provideContract`. A plugin reads bindings
  through the `PLUGIN_CONTRACTS` token (`PluginContracts`).

- `@experimental` replacement of a core slot as a whole.
  `CORE_SLOT_REPLACEABLE` marks `dashboard-widget`.
  A plugin lists a marked slot under `frontend.slots.replaces` in its `hydraos`
  key and exports a renderer for it under `regions`, typed by `SlotRegionProps`.
  The renderer gets the host props of the slot and the contributions of the
  other plugins. The hub refuses to boot when two enabled plugins replace one
  slot.

- `@experimental` `CORE_SLOTS` and `CoreSlotId`: one definition per core slot
  id, with its kind and a description.

- `frontend.slots.defines` in the `hydraos` package key, read through the
  `@experimental` `hydraosFrontendSlotsSchema` and typed as the `@experimental`
  `HydraosFrontendSlots`. A plugin lists the `<plugin-id>/<name>` slots that it defines.
  The host accepts a contribution to such a slot only while the defining plugin is enabled.

- `@experimental` declared routes: `PluginRouteDef`, `PluginDeclaredRouteProps`, `PluginRawSearch`,
  `PluginRouteTable`, `defineRoutes` and the optional `routes` field of `defineFrontendModule`. The
  host matches `routes` in order under `/plugins/<id>/` and falls back to `rootRoute`.
- `@tanstack/react-router` (`^1.158.0`) is an optional peer dependency. A plugin that imports the
  router uses the single copy that the host provides.

- `@experimental` open slot registry. A plugin augments `PluginSlotContributions` to define
  slots under its `<plugin-id>/` prefix. `SlotContributions` and `SlotId` merge those slots with
  the core slots, so the `slots` map of `defineFrontendModule` accepts them. `defineSlot`,
  `SlotDefinition`, `SlotKind` and the six kind shapes (`NavItemSlotContribution`,
  `PageSlotContribution`, `BlockSlotContribution`, `ActionSlotContribution`,
  `ProviderSlotContribution` and `BannerSlotContribution`) describe a slot.
- `@experimental` `pluginPath(pluginId, path, params)` returns the URL of a plugin page.
- `@experimental` `@hydrahost/plugin-sdk/react` entry point with `useSlotContributions` and
  `SlotContributionsContext`, which read the `SlotContributionsReader` that the host provides.
  It is the only entry point that imports `react` at runtime.

- `defineManifest` and `PluginManifestBase` (`@experimental`). One `manifest.ts` holds the `id`,
  `version` and `operatorOnly` of a plugin, and both `definePlugin` and `defineFrontendPlugin`
  spread it, so the two halves cannot disagree.
- `@experimental` `PluginManifest.operatorOnly`: an optional mirror of
  `PluginFrontendManifest.operatorOnly`. The hub reports it in `GET /api/v1/plugins/enabled`. It
  gates no backend route.

- The `hydraos` package key refuses the plugin id `hydraos`. Core contracts own
  the `hydraos/` id prefix, so no plugin can take it.

- Optional `brand` field in the `hydraos` package key (`{ name, entry, icons? }`,
  type `HydraosBrandMeta`) and `defineBrand` with the `BrandModule` type. A brand
  plugin declares the product name, wordmark, mark and ASCII art the web app shows.
  Hubs on an older SDK reject the key, so a brand plugin needs a peer range that
  starts at the first release with this field.

- Optional `docs` field in the `hydraos` package key (`{ dir, label? }`): the MDX pages an
  enabled plugin contributes to the docs site. Hubs on an older SDK reject the key, so a plugin
  using it needs a peer range that starts at the first release with this field.

- `PLUGIN_SEALED_SECRETS` host token (`PluginSealedSecrets`). `writeDeviceSecret`
  seals operator-entered material to the device's zone and records the write
  against the `PluginSecretActor` the plugin passes, not the calling key. The host
  checks no permission, so the plugin must gate its callers.
  `listDeviceSecretVersions`, `requestDeviceSecretReveal` and
  `getDeviceSecretRevealStatus` expose the async reveal: request, then poll until
  `ready`. Only the requesting actor can read a reveal. `writeZoneSecret` seals
  zone-scoped secrets (`ZoneSecretPurpose`), with `ifAbsent` for get-or-create;
  `listZoneSecretVersions`, `requestZoneSecretReveal` and `getZoneSecretRevealStatus`
  mirror the device reveal for zones.
- `PLUGIN_FIREWALL_RENDERER` host token (`PluginFirewallRenderer`). Renders a
  device's firewall ruleset as ordered ufw or iptables command blocks. The host
  checks no permission, so the plugin must gate its callers.
- `PLUGIN_NETPLAN_PUBLISHER` host token (`PluginNetplanPublisher`). `refreshForDevice`
  re-renders a device's netplan and rewrites its live atom, plus the deploy atom on
  VPC zones, in the zone Redis. The host checks no permission, so the plugin must
  gate its callers.
- `PluginRenderNetplanRequest.ignoreOverride`, which renders the generated config
  even when an operator override is stored.
- Optional `text` on `EmailMessage`: the plain-text part of an outbound email. A transport or caller that omits it is
  unaffected.
- Optional `threadKey` on `PluginNotificationPublishInput`: a later notification with the same key for the same
  user replaces the earlier one in the inbox, and an unread earlier one is marked read. A plugin that omits it is
  unaffected.
- `provisionThreadKey(deploymentId)`: the thread key of a deployment's provisioning notifications, so a plugin's
  notification about that deployment lands in the same inbox row as the hub's.
- `PLUGIN_COMMISSIONING_REQUESTS`: a host token that runs a route of the hub's commissioning
  contract in any zone, as that zone's org. The plugin gates its own callers.
- Optional `roleGrants` on the plugin manifest: system role slug (`member`, `reader`, `operator`,
  `billing`) to the keys of the plugin's own `permissions` that role receives. Owner and Admin
  always receive every key. A grant of a key the plugin does not declare, or to another slug,
  fails boot. `collectPluginRoleGrants` is the exported collector the host uses.
- Optional `view` (`NavView`: `'tenant'` or `'operator'`, default `'tenant'`) on `SidebarNavContribution`.
  The shell shows one view at a time, and an instance operator who has an operator item gets a switch
  in the header. The tenant view is the nav of earlier releases.
- Core slot `app-header-actions` (kind `action`): a component in the app header actions group, before the
  notifications bell. It gets `view` (`NavView`) and `organizationId`.
- Core slot `entity-detail-tabs` (kind `page`): a tab on the server page (`entity: 'device'`) or the zone
  page (`entity: 'zone'`), with an optional `requiredPermission`. The tab opens at
  `<page>/plugin/<pluginId>/<segment>`, after the host tabs.
- Core slot `app-search` (kind `source`): a plugin gives a `load(query, { signal })` function that returns
  `AppSearchResult` rows (`label`, `group`, `to`, optional `description`). The header search calls it for a
  query of two characters or more and shows the results in groups after the pages. A result with an
  external `to` is dropped, and a provider that rejects shows one disabled row.
- Zone controller names for the exports that carried the earlier names. Tokens: `ZONE_CONTROLLER_AGENT_DISPATCH`,
  `ZONE_CONTROLLER_PLUGIN_KV`, `ZONE_CONTROLLER_PLUGIN_SAGAS`, `PLUGIN_ZONE_CONTROLLER_SAGAS`,
  `PLUGIN_ZONE_CONTROLLER_RESULTS`. Types: `ZoneControllerAgentDispatch`, `ZoneControllerAgentDispatchOptions`,
  `ZoneControllerPluginKv`, `ZoneControllerPluginSagaContext`, `ZoneControllerPluginSagaDef`,
  `ZoneControllerPluginSagaStep`, `ZoneControllerPluginSagas`, `PluginZoneControllerSagas`,
  `PluginZoneControllerSagaEnqueueRequest`, `PluginZoneControllerSagaEnqueueResult`,
  `PluginZoneControllerSagaStepResult`, `PluginZoneControllerSagaCompletedResult`, `PluginZoneControllerSagaResult`,
  `PluginZoneControllerResultHandler`, `PluginZoneControllerResults`. Class: `ZoneControllerPluginSagaStepError`.
  The five `Symbol.for('@hydrahost/plugin-sdk/<deprecated token name>')` registry keys
  and the `bridge.*` event names do not change, so a plugin built on the earlier SDK
  resolves the same providers.
- Hydra OS names for the event and gate types: `HydraOsEventMap`, `HydraOsEventName`, `HydraOsEventHandler`,
  `HydraOsGateMap`, `HydraOsGateName`, `HydraOsGateHandler`. Augment `HydraOsEventMap` and `HydraOsGateMap`
  to declare events and gates. The event names and gate names do not change.
- `setPrefixVrrpVip` (`PluginSetPrefixVrrpVipInput`, with `PluginVrrpBinding`) and `clearPrefixVrrpVip`
  (`PluginClearPrefixVrrpVipInput`) on `PluginIpamProvisioning`: assign or clear a prefix's VRRP VIP
  and its zone controller bindings. The host implements `PLUGIN_IPAM_PROVISIONING`, so a plugin that calls the
  token is unaffected; only code that implements the interface must add the two methods.

### Experimental

- `OverlayNetworkRangeRegistry` (`OverlayNetworkRangeProvider`). A plugin
  registers a named provider of its overlay VPN's peer range. No host code reads
  a registered provider today; the firewall renderer admits NetBird traffic by
  interface instead, which needs no peer range.

- `PluginRedisClient.setIfAbsent(key, value, ttlSeconds)` and `PluginRedisClient.del(key)`.
  `setIfAbsent` writes the key only when it is absent and resolves `true` when this
  call wrote it, so a plugin `@Cron` job can take a lock that one hub replica holds
  per tick. Test doubles typed as `PluginRedisClient` must add both methods.

- `inventory-device-provision` extension slot: the primary call to action on the
  authenticated inventory device provision page. While an enabled plugin
  contributes to it, the contribution renders in place of the default Provision
  submit. Slot props include server-derived `knownAccount` and `hasActiveInvite`.

- `PluginDeviceOpsRequests.requestRunGpuValidation` enqueues the `gpu_validation`
  saga, which runs the gpuval suite on a device in inventory and stores one report.
  `GPU_VALIDATION_PROFILES` and `GPU_VALIDATION_TIERS` list the accepted values.
- `PLUGIN_DEVICE_FACTS`, `PluginDeviceFacts` and `DeviceFacts`: the hub reads the device an event
  names for a plugin with no database access. `read` gives null for a missing device and throws
  when the read fails.
- Optional `pathAliases` on the plugin manifest (`PluginPathAlias`, `PATH_ALIAS_METHODS`): old paths
  below `/api/v1/admin/` or at or below `/api/v1/<domain>` that the host rewrites to a route of the plugin until `endsOn`, with
  `Deprecation` and `Sunset` headers before that day and a 410 answer from it. A wrong entry stops
  the boot with a `PA` rule.
- Optional `audience` (`'tenant'`, `'operator'` or `'staff'`, default `'tenant'`) on `PluginFrontendManifest`.
  The web host checks it before it loads the frontend module, so a viewer outside the audience downloads
  no code of the plugin. It is UI-only, and the backend must still gate each route.
- Removed `contract` from `PluginFrontendManifest`. The web host never read it. A frontend
  manifest that sets it fails to compile, and the fix is to delete the `contract` line. The
  backend `PluginManifest` keeps its `contract`.
- `SourceSlotContribution` and the slot kind `source`, for slots whose contribution is a function that the
  host calls instead of a component that it mounts.
- `createTestRequestContext` from `@hydrahost/plugin-sdk/testing` returns a complete
  `PluginRequestContext` for plugin specs. Pass overrides to change any field.
- Optional `scope` (`PluginPermissionScope`: `'tenant'` or `'operator'`, default `'tenant'`) on
  `PluginPermissionDefinition`. Another value fails boot, and so does a `roleGrants` entry that gives an
  operator-scope key to a system role.
- The core contract `hydraos/staff-policy/v1` (`StaffPolicy`, with `StaffCandidate`), bound only
  through `bind`, with the core fallback `core-no-staff` (no user is staff).
- `organizationSsoProviderId(organizationId)`: the id of the SSO provider that the hub creates for an
  organization. A staff policy compares it with `StaffCandidate.sessionProviderId`.
- `requestId`, `isStaff`, `isOperatorAudience`, `permissions`, `hasPermission`, `requireStaff` and
  `buildAuditPayload` (`PluginAuditPayload`) on `PluginRequestContext`. `buildAuditPayload` puts caller
  data under `extra`. `requireOperator` passes the operator audience: an instance operator, or staff.
  `PluginRequestContext` stays stable, but the seven members are required, so code that implements the
  interface, such as a test double, must add them. `createTestRequestContext` has them.
- `PLUGIN_AUDIT` (`PluginAudit`, with `PluginAuditEntry` and `PluginAuditJsonValue`): `record(entry)` writes one
  row to the hub event log under `plugin.<pluginId>.<action>`, with the plugin id that the hub binds. The
  `action` is dot-separated lower-case words. A failed write rejects.
- The core contract `hydraos/zone-telemetry-policy/v1` (`ZoneTelemetryPolicy`), bound only
  through `bind`, with the core fallback `core-hub-telemetry` (hub zone Telemetry tab on).
- Three `ZoneSecretPurpose` literals on `PluginWriteZoneSecretRequest` and the zone-secret
  reveal routes were renamed to `SNMP_DEFAULT`, `NETRIS_CREDENTIALS` and `THANOS_CREDENTIALS`.
  The hub API now rejects their old literals with 400; plugins sending them must switch to
  the new names.
- `SecretResponse()` and `SECRET_RESPONSE` in `@hydrahost/plugin-sdk/nest`. The decorator marks a
  handler whose body is a secret and sets
  `Cache-Control: private, no-store, no-cache, must-revalidate`. The hub honors the `SECRET_RESPONSE`
  marker: it sends no `ETag` and never answers 304.
- `dataAccess` on `PluginManifest`. `'full'` asks for the unrestricted host client. A plugin
  without it gets `PLUGIN_SCHEMA_DB` only.
- `CAPABILITY_KINDS`, `CAPABILITY_ITEM_PATTERN`, `CapabilityKind`, `CapabilityItem`, `CapabilitySource`,
  `isCapabilityItem` and `declaredCapabilities`: the capability grammar (`gate:`, `csp:` and `db:` items) and the flat
  list of what a manifest asks for.
- `routePolicy` on `PluginManifest` gives each backend route an audience. Each entry of its `public` list is
  the capability item `route:public:<route id>`, and the hub does not boot until a config layer grants it.
  `CAPABILITY_KINDS` gains `route`.
- The hub enforces the `operator` and `staff` audiences of `routePolicy`. `default` and `overrides` take
  them, and each other caller gets a 403 before the handler runs. `operator` passes the operator audience:
  an instance operator, or staff. `staff` passes staff only. On an instance with no instance operator
  organization and no bound staff policy, each `operator` route answers 403. A plugin that declares an
  operator-scope permission and no `routePolicy` does not boot. A `default` or an `overrides` value that is
  not `tenant`, `operator` or `staff` does not boot either: a route is public only through the `public` list
  and its grant.
- `staffCsp` on `PluginManifest` lists the CSP sources that the plugin needs on the staff hostname of a hub.
  Each source is the capability item `csp-staff:<source>`, and the hub does not boot until a config layer
  grants it. A `csp:` grant does not cover it. `CAPABILITY_KINDS` gains `csp-staff`, and `CapabilitySource`
  gains `staffCsp`.
- `PLUGIN_SCHEMA_DB`, `PluginSchemaDb`, `PluginSchemaTransactionalDb` and
  `PluginTransactionOptions`: a client pinned to the plugin's own schema, with tagged `$queryRaw`,
  `$executeRaw` and `$transaction` only.
- `extendIfValue`, `deleteIfValue` and `expire` on `PluginRedisClient`: extend or delete a key only
  while it still holds the caller's token, and set the TTL of a key. `PluginRedisClient` stays stable,
  but the three members are required, so code that implements the interface, such as a test double,
  must add them.
- Changed `routes` on `PluginFrontendModule` from a flat table to nested routes. `PluginRouteDef`,
  `PluginRouteTable` and `defineRoutes` keep their names and get the new shape: an entry has a path below
  `/plugins/<id>`, and its options are `staticData`, `validateSearch`, `beforeLoad`, `loader`, the four
  components and `requiredPermission`. `/users/$userId` is the layout of `/users/$userId/keys`, and a
  trailing `/` is the index. `PluginLazyRoute` is an entry whose page module loads on the first match.
  The new entry point `@hydrahost/plugin-sdk/router` has `createPluginRoutes`, which builds the entries
  and gives each one `useParams`, `useSearch`, `useLoaderData` and `useNavigate`, and
  `createPluginLinks`, which gives `Link`, `useNavigate` and `redirect` with a `to` that is checked
  against the table. `@tanstack/react-query` (`^5.90.20`) is a new optional peer, for the type of the
  query client that a loader gets. A table of the old shape fails to compile. Two checks carry over or
  are new: a search type that names a key still needs `validateSearch`, and a path with no leading `/`
  is a type error. `pluginHref` takes only an href below a declared path, typed by `PluginHrefPath`.
- Removed `PluginDeclaredRouteProps`. A page reads its params, search and loader data from the hooks
  of its route, not from props.

### Removed

- **Breaking:** `DEFERRED_ABORT_CAUSE_OPERATOR_APPROVAL_REJECTED`,
  `DeferredAbortCause` and the `cause` option of `abortDeferred`. A plugin that
  already told the customer why the job ended passes
  `{ customerNotified: true }` instead.

- **Breaking:** the `address-autocomplete` slot, with `AddressAutocompleteSlotProps`
  and `AddressAutocompleteContribution`. The host renders its own address search
  and asks the hub for suggestions. A geocoder plugin provides the
  `hydraos/geocoder/v1` contract and implements `GeocoderProvider` instead.
  `ResolvedAddress` stays as the geocoder result type.

- **Breaking:** `PluginDeviceOpsRequests.requestRunBenchmarks` and
  `requestRunInferenceBenchmarks`, with their request and result types. Their
  sagas no longer exist; call `requestRunGpuValidation` instead.

- **Breaking:** `EXTENSION_SLOTS`. The stable `ExtensionSlot` union names the same
  slots, and the `@experimental` `CORE_SLOTS` adds each slot's kind and description.

### Changed

- `csp` on `PluginManifest` reaches the app policy only: the policy of every
  response that no plugin document claims. A plugin document gets the `csp` of
  its own `documents` entry and no plugin's `csp`. The hub refuses a CSP source
  that is empty or holds a space, `;` or `,`, and a directive that
  `PLUGIN_CSP_DIRECTIVES` does not name.

- Gate handlers with the same `priority` run in plugin id order, compared by
  UTF-16 code unit. They ran in registration order before.

- `provision.authorize` now runs **before** reservation/deployment create, so
  `payload.deploymentId` is always `''` at gate time. Handlers that previously
  looked up the deployment must use `deviceId` / `organizationId` instead — the
  real deployment ID is not available until after authorization. A new
  `manualBilling: boolean` field is required on the same payload.
- The peer dependencies are bounded to their current majors: `@nestjs/common`
  `^11`, `@ts-rest/core` `^3.51`, `react` `^19` and `zod` `^3.24`. An install
  that resolves a newer major of a peer now fails peer resolution.

### Deprecated

- The earlier names of the zone controller exports. Use the new name in each pair; the old name stays and is
  the same value, so nothing breaks until a later major release removes it.
  - Tokens: `BRIDGE_AGENT_DISPATCH` (use `ZONE_CONTROLLER_AGENT_DISPATCH`), `BRIDGE_PLUGIN_KV`
    (use `ZONE_CONTROLLER_PLUGIN_KV`), `BRIDGE_PLUGIN_SAGAS` (use `ZONE_CONTROLLER_PLUGIN_SAGAS`),
    `PLUGIN_BRIDGE_SAGAS` (use `PLUGIN_ZONE_CONTROLLER_SAGAS`), `PLUGIN_BRIDGE_RESULTS`
    (use `PLUGIN_ZONE_CONTROLLER_RESULTS`).
  - Types: `BridgeAgentDispatch` (use `ZoneControllerAgentDispatch`), `BridgeAgentDispatchOptions`
    (use `ZoneControllerAgentDispatchOptions`), `BridgePluginKv` (use `ZoneControllerPluginKv`),
    `BridgePluginSagaContext` (use `ZoneControllerPluginSagaContext`), `BridgePluginSagaDef`
    (use `ZoneControllerPluginSagaDef`), `BridgePluginSagaStep` (use `ZoneControllerPluginSagaStep`),
    `BridgePluginSagas` (use `ZoneControllerPluginSagas`), `PluginBridgeSagas` (use `PluginZoneControllerSagas`),
    `PluginBridgeSagaEnqueueRequest` (use `PluginZoneControllerSagaEnqueueRequest`),
    `PluginBridgeSagaEnqueueResult` (use `PluginZoneControllerSagaEnqueueResult`),
    `PluginBridgeSagaStepResult` (use `PluginZoneControllerSagaStepResult`), `PluginBridgeSagaCompletedResult`
    (use `PluginZoneControllerSagaCompletedResult`), `PluginBridgeSagaResult` (use `PluginZoneControllerSagaResult`),
    `PluginBridgeResultHandler` (use `PluginZoneControllerResultHandler`), `PluginBridgeResults`
    (use `PluginZoneControllerResults`).
  - Class: `BridgePluginSagaStepError` (use `ZoneControllerPluginSagaStepError`). The step error keeps the
    runtime name `BridgePluginSagaStepError`, so a plugin that compares `error.name` still matches.
- `adminOrganizationId` on `PluginOperatorPolicy` and the `PLUGIN_OPERATOR_ADMIN_ORG` token. The hub
  ignores them for a session when a staff policy is bound, and the operator audience applies. An API
  key of the admin organization keeps the grant.
- `operatorOnly` on `PluginFrontendManifest` and on `PluginManifestBase`, where `defineManifest` takes it.
  It is the same as `audience: 'operator'` on the frontend manifest.

## 0.2.0

### Added

- `PluginRateLimit` / `PluginRateLimitGuard` and the host-provided `PLUGIN_RATE_LIMITER` for atomic, plugin-scoped Redis limits.
- `PublicRoute` from `@hydrahost/plugin-sdk/nest` for controllers that intentionally bypass host authentication.
- `PluginOperatorGuard` and `PLUGIN_OPERATOR_ADMIN_ORG` from `@hydrahost/plugin-sdk/nest` for operator HTTP handlers.
- `SidebarNavContribution.popup?: boolean` — when set, the host opens the entry's
  `to` target in a popup window and never re-navigates a window that is still
  open, so its document state is preserved across clicks. Backward compatible:
  existing contributions omit it and behave exactly as before.

### Changed

- Invalid or colliding public frontend routes now disable only the affected plugins; unaffected plugins continue loading.

## 0.1.0

- Initial plugin SDK: `definePlugin` / `defineFrontendPlugin`, plugin manifests,
  UI extension slots, route metadata, plugin DB/config-token helpers.
