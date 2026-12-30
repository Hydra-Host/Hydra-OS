# @hydrahost/plugin-sdk

Contract types and helpers for Hydra OS plugins. A plugin builds against this SDK, and the Hydra OS hub supplies the copy that the plugin runs with.

## Install

Add the SDK as a peer dependency of your plugin:

```bash
pnpm add --save-peer @hydrahost/plugin-sdk
```

The SDK needs `zod` (`^3.24`) and `@ts-rest/core` (`^3.51`). A plugin with a NestJS backend also needs `@nestjs/common` (`^11`), and a plugin with a UI also needs `react` (`^19`). A plugin UI that navigates with the host router or declares routes also needs `@tanstack/react-router` (`^1.158`). The loader of a route gets the query client of the host, which has its type from `@tanstack/react-query` (`^5.90.20`).

The root entry point names types from `@nestjs/common`, `react` and `@tanstack/react-query`. A plugin that type-checks its dependencies (`skipLibCheck: false`) needs `@nestjs/common`, `react`, `@types/react` and `@tanstack/react-query` installed, even when it has no backend or no UI. With `skipLibCheck: true`, it needs only the peers that its own code imports.

## Entry points

| Import                          | Contents                                                                                                                                               |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@hydrahost/plugin-sdk`         | `definePlugin`, `defineFrontendPlugin`, `defineBrand`, the manifest and slot types, host service tokens                                                |
| `@hydrahost/plugin-sdk/nest`    | NestJS helpers: `PublicRoute`, `PluginRateLimit`, `PluginOperatorGuard`, `requireOperatorPermission`, `logPluginMutation`, `assertEmailAddressAllowed` |
| `@hydrahost/plugin-sdk/react`   | `useSlotContributions` and `usePluginPermissions` for plugin UI, with the contexts the host provides                                                   |
| `@hydrahost/plugin-sdk/router`  | `createPluginRoutes` and `createPluginLinks` for the nested routes of a plugin UI                                                                      |
| `@hydrahost/plugin-sdk/testing` | Helpers for plugin specs only                                                                                                                          |

## Example

```ts
import { definePlugin } from '@hydrahost/plugin-sdk';
import { z } from 'zod';

export const greeterManifest = definePlugin({
  id: 'greeter',
  version: '1.0.0',
  configSchema: z.object({ greeting: z.string().default('hello') }),
  // full host client access through PLUGIN_PRISMA_CLIENT; needs the db:full grant in the hub's config
  dataAccess: 'full',
});
export default greeterManifest;
```

A plugin without `dataAccess` gets `PLUGIN_SCHEMA_DB` only: a client pinned to its own `schemaName`, with tagged `$queryRaw` and `$executeRaw`. Every gate in `allowedGates`, every CSP source in `csp` and `documents`, and `dataAccess: 'full'` is a capability item that the operator grants before the hub boots. `declaredCapabilities(manifest)` returns that list.

## Stability

The SDK follows semver from 1.0.0. A minor release can add exports, optional manifest fields and slots, and the `ExtensionSlot` union can gain members. A minor release can mark an export deprecated, and only a later major release removes it.

These exports are `@experimental`. A minor release can change or remove them, and the changelog lists each such change under **Experimental**:

- `InventoryVisibilityFilterRegistry` and `OverlayNetworkRangeRegistry`
- `PLUGIN_ENABLED_IDS` and `PluginEnabledIds`
- `contract` on `PluginManifest`
- `PLUGIN_SEALED_SECRETS`, `PluginSealedSecrets`, `PluginSecretActor`, `PluginSecretActorAssertion`, `PluginSecretVersion`, `PluginSecretRevealStatus`, `PluginWriteDeviceSecretRequest`, `PluginRequestDeviceSecretRevealRequest`, `PluginDeviceSecretRevealStatusRequest`, `PluginWriteZoneSecretRequest` and `PluginWithdrawDeletedZoneAtomsRequest`
- `PLUGIN_ZONE_REDIS_CREDENTIAL_RECORD`, `PluginZoneRedisCredentialRecord`, `PluginZoneRedisCredential` and `PluginZoneRedisCredentialWriteOutcome`
- `PluginManifestBase`, `defineManifest`, and `operatorOnly` on `PluginManifest`
- `audience` on `PluginFrontendManifest`
- `PluginSlotContributions`, `SlotContributions`, `SlotId`, `SlotKind`, `SlotDefinition`, `defineSlot`, `SlotContributionEntry` and `SlotContributionsReader`
- `NavItemSlotContribution`, `PageSlotContribution`, `BlockSlotContribution`, `ActionSlotContribution`, `ProviderSlotContribution`, `BannerSlotContribution` and `SourceSlotContribution`
- `SECRET_RESPONSE` and `SecretResponse` from `@hydrahost/plugin-sdk/nest`
- `pluginPath`
- `useSlotContributions` and `SlotContributionsContext` from `@hydrahost/plugin-sdk/react`
- `usePluginPermissions`, `PluginPermissionsContext`, `PluginPermissions` and `PluginActionGate` from `@hydrahost/plugin-sdk/react`
- `routes` on `PluginFrontendModule`, `defineRoutes`, `PluginRouteTable`, `PluginRouteEntry`, `PluginRouteDef`, `PluginLazyRoute`, `PluginRouteHandle`, `PluginRouteOptions`, `PluginRouteLoadArgs`, `PluginRouteContext`, `PluginRouteLocation`, `PluginRouteStaticData`, `PluginBreadcrumbItem`, `PluginRouteErrorProps`, `PluginPathParams` and `PluginRawSearch`. `PluginDeclaredRouteProps` is removed: a page reads its params, search and loader data from the hooks of its route
- `createPluginRoutes` and `createPluginLinks` from `@hydrahost/plugin-sdk/router`, with `PluginLinkPath`, `PluginHrefPath`, `PluginLinkTarget`, `PluginLinkProps`, `PluginNavigateTarget` and `PluginRedirectTarget`
- `hydraosFrontendSlotsSchema` and `HydraosFrontendSlots`, the `slots` field of the `hydraos` key frontend
- `CORE_SLOTS` and `CoreSlotId`
- `CORE_SLOT_REPLACEABLE`, `SlotRegionProps`, and `regions` on `PluginFrontendModule`
- `PluginDocument`, `PluginDocumentHeaders` and `documents` on `PluginManifest`
- `defineContract`, `ContractDefinition`, `ContractCardinality`, `ContractId`, `ProvidedContract` and `ContractDeclarations`
- `ContractImplementationMap`, `PluginContractImplementations`, `ContractImplementations` and `CORE_CONTRACTS`
- `getContractToken`, `provideContract`, `PLUGIN_CONTRACTS`, `PluginContracts`, `ContractImplementationEntry` and `ContractChoice`
- `defines`, `provides`, `requires` and `optional` on `PluginManifest` and `PluginManifestBase`. `PluginManifest` is stable, and these four fields come from the `@experimental` `ContractDeclarations`
- `customerNotified` on `AbortDeferredOptions`
- `GeocoderSearchRequest`, `GeocoderSuggestion`, `GeocoderResolveRequest` and `GeocoderProvider`
- `CrmVisitorContext`, `CrmDemandRequest` and `CrmProvider`
- `InstanceOperatorCandidate`, `InstanceOperatorPolicy`, `OrgTypePolicy`, `SupplyTenancyPolicy`, `ZoneTelemetryPolicy` and `CoreContractId`
- `collectEnvSources`, and `source` on `EnvDefault`. `EnvDefault` is stable, and `source` is `@experimental`
- `secretSetting`, `isSecretSetting` and `settingSchemaSteps` (with `SettingSchemaStep`)
- `extendIfValue`, `deleteIfValue` and `expire` on `PluginRedisClient`. `PluginRedisClient` is stable, and these three members are `@experimental`
- `PLUGIN_API_KEY_MINT`, `PluginApiKeyMint`, `PluginCreateApiKeyBody` and `PluginMintedApiKey`. `PluginAuthClient` stays verify-only
- `dataAccess` on `PluginManifest`
- `staffCsp` on `PluginManifest`
- `CAPABILITY_KINDS`, `CAPABILITY_ITEM_PATTERN`, `CapabilityKind`, `CapabilityItem`, `CapabilitySource`, `isCapabilityItem` and `declaredCapabilities`
- `routePolicy` on `PluginManifest`, `RouteAudience`, `GatedRouteAudience` and `PluginRoutePolicy`
- `pathAliases` on `PluginManifest`, `PATH_ALIAS_METHODS`, `PathAliasMethod` and `PluginPathAlias`
- `PLUGIN_SCHEMA_DB`, `PluginSchemaDb`, `PluginSchemaTransactionalDb` and `PluginTransactionOptions`
- `createTestRequestContext` from `@hydrahost/plugin-sdk/testing`
- `createManagedTestRequestContext` from `@hydrahost/plugin-sdk/nest`
- `PluginPermissionScope`, and `scope` on `PluginPermissionDefinition`. `PluginPermissionDefinition` is stable, and `scope` is `@experimental`
- `StaffCandidate`, `StaffPolicy` and `organizationSsoProviderId`
- `PluginAuditPayload`, `PluginRequestEvidence`, `formatAuditActor`, and `requestId`, `isStaff`, `isOperatorAudience`, `permissions`, `hasPermission`, `requireStaff`, `buildAuditPayload` and the optional `requestEvidence` on `PluginRequestContext`. `PluginRequestContext` is stable, and these eight members are `@experimental`
- `PLUGIN_AUDIT`, `PluginAudit`, `PluginAuditEntry` and `PluginAuditJsonValue`
- `PLUGIN_DEVICE_TELEMETRY`, `PluginDeviceTelemetry` and `PluginDeviceTelemetryMarkOptions`: `markDirty` marks devices whose telemetry atom changed, `markManufacturerDirty` marks the devices of a renamed manufacturer, and `markModelDirty` / `deleteModel` mark the devices of an updated or deleted device model. An implementer or test double must add the member, and a caller needs a hub whose SDK has it
- `PLUGIN_DEVICE_FACTS`, `PluginDeviceFacts` and `DeviceFacts`: read the device an event names. `DeviceFacts` is empty: a plugin declares the fields it reads, as for `HydraOsEventMap`
- `entityDetailTabs`, `findEntityDetailTab`, `entityDetailTabAppliesKey`, `readEntityDetailTabApplies`, `applicableEntityDetailTabs` and `EntityDetailTab`: list the `entity-detail-tabs` of a server or zone page the way the hub lists them, for a plugin page that hosts these tabs. The page builds its own query from the key and `readEntityDetailTabApplies`
- `contributionAllowed`: the permission gate of a contribution with a `requiredPermission`
- `isSlotComponent`: whether a value is a component that a slot can render
- `PluginRenderFirewallApplyPayloadRequest`, `PluginFirewallApplyRule`, `PluginFirewallApplyPayload`, `PluginFirewallApplyMissingCode`, `PluginFirewallApplyMissingInput` and `PluginRenderFirewallApplyPayloadResult`, and `renderApplyPayloadForDevice` on `PluginFirewallRenderer`. `PluginFirewallRenderer` is stable, and this member is `@experimental`. An implementer or test double must add the member, and a caller needs a hub whose SDK has it. The payload mirrors the `setup.applyFirewall` input of the zone controller agent protocol without a dependency on it. A rule action `pass` returns to the host chains and is not an accept. `apply` is `false` in the rendered payload, and the caller sets it with `trial_timeout_s`. `protected_interface` is the interface that the agent probes during the trial, and the rules do not exempt it. `renderApplyPayloadForDevice` rejects with a 400 `HttpException` for a device that is not a zone controller or has no zone, and with a 404 for an unknown device. The host checks no permission, so the plugin must gate its callers
- `PLUGIN_SERVER_DIAGNOSTICS`, `PluginServerDiagnostics`, `PluginReadBootTrailRequest`, `PluginReadHealthSnapshotRequest`, `PluginReadJobLogsRequest` and `PluginReadJobSolLogsRequest`: the zone Redis reads behind a server's diagnostics (`readBootTrail`, `readHealthSnapshot`, `readJobLogs`, `readJobSolLogs`). Each returns an SDK-owned type (`PluginDeviceBootTrail`, `PluginDeviceHealthSnapshot` or null, `PluginJobLogsPage`, `PluginJobSolLogsPage`, with `PluginBootTrail`, `PluginBootHandoff`, `PluginBootExpected`, `PluginJobLogEntry` and `PluginJobSolLogEntry`), which the plugin still validates. The host checks no permission, so the plugin must gate its callers

## Documentation

- [Writing a plugin](https://brokkr.hydrahost.com/docs/extend/writing-a-plugin)
- [Events, gates and host services](https://brokkr.hydrahost.com/docs/extend/events-gates-and-host-services)
- [Installing plugins](https://brokkr.hydrahost.com/docs/extend/installing-plugins)

## License

Apache-2.0
