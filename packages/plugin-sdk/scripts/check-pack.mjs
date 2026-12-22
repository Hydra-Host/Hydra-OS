import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import {
  changelogHeadingFailure,
  latestPublishedVersion,
  manifestFieldFailure,
  publishedTarballUrl,
  releaseDrift,
  releaseFingerprint,
  versionStepFailure,
} from './published-release.mjs';
import { stableApiReport } from './stable-api.mjs';

const PACKAGE_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const fromPackage = createRequire(join(PACKAGE_DIR, 'package.json'));
const TSC6 = fromPackage.resolve('typescript/bin/tsc6');
const REPOSITORY_URL = 'git+https://github.com/Hydra-Host/Hydra-OS.git';
const REPOSITORY_DIRECTORY = 'packages/plugin-sdk';
const SOURCE_MANIFEST = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8'));
const EXPORT_KEYS = Object.keys(SOURCE_MANIFEST.exports);
const SUBPATHS = EXPORT_KEYS.filter((key) => key !== './package.json');
const TYPES_VERSIONS_KEYS = SUBPATHS.filter((subpath) => subpath !== '.').map((subpath) => subpath.slice(2));
const REQUIRED_FILES = ['LICENSE', 'README.md', 'CHANGELOG.md'];
const STABLE_API = join(PACKAGE_DIR, 'stable-api.txt');
const WRITE_STABLE_API = process.argv.includes('--write-stable-api');
// the exports a 1.x minor release can break, as `<declaration file>:<name>`; the README lists each name
const EXPERIMENTAL = [
  'contracts.d.ts:CORE_CONTRACTS',
  'contracts.d.ts:ContractCardinality',
  'contracts.d.ts:ContractDeclarations',
  'contracts.d.ts:ContractDefinition',
  'contracts.d.ts:ContractId',
  'contracts.d.ts:ContractImplementationMap',
  'contracts.d.ts:ContractImplementations',
  'contracts.d.ts:PluginContractImplementations',
  'contracts.d.ts:ProvidedContract',
  'contracts.d.ts:defineContract',
  'contracts.d.ts:getContractToken',
  'contracts.d.ts:provideContract',
  'define-manifest.d.ts:defineManifest',
  'core-slots.d.ts:CORE_SLOT_REPLACEABLE',
  'core-slots.d.ts:CORE_SLOTS',
  'core-slots.d.ts:CoreSlotId',
  'inventory-visibility-filter.d.ts:InventoryVisibilityFilterRegistry',
  'overlay-network-range.d.ts:OverlayNetworkRangeRegistry',
  'package-meta.d.ts:HydraosFrontendSlots',
  'package-meta.d.ts:hydraosFrontendSlotsSchema',
  'lifecycle-control.d.ts:customerNotified',
  'plugin-document.d.ts:PluginDocument',
  'plugin-document.d.ts:PluginDocumentHeaders',
  'plugin-contracts.d.ts:ContractChoice',
  'plugin-contracts.d.ts:ContractImplementationEntry',
  'plugin-contracts.d.ts:PLUGIN_CONTRACTS',
  'plugin-contracts.d.ts:PluginContracts',
  'plugin-enabled-ids.d.ts:PLUGIN_ENABLED_IDS',
  'plugin-enabled-ids.d.ts:PluginEnabledIds',
  'plugin-manifest.d.ts:contract',
  'plugin-manifest.d.ts:documents',
  'plugin-manifest.d.ts:PluginManifestBase',
  'plugin-manifest.d.ts:operatorOnly',
  'plugin-frontend-manifest.d.ts:audience',
  'nest.d.ts:SECRET_RESPONSE',
  'nest.d.ts:SecretResponse',
  'plugin-path.d.ts:pluginPath',
  'plugin-route.d.ts:PluginBreadcrumbItem',
  'plugin-route.d.ts:PluginHrefPath',
  'plugin-route.d.ts:PluginLazyRoute',
  'plugin-route.d.ts:PluginLinkPath',
  'plugin-route.d.ts:PluginLinkProps',
  'plugin-route.d.ts:PluginLinkTarget',
  'plugin-route.d.ts:PluginNavigateTarget',
  'plugin-route.d.ts:PluginPathParams',
  'plugin-route.d.ts:PluginRedirectTarget',
  'plugin-route.d.ts:PluginRouteContext',
  'plugin-route.d.ts:PluginRouteDef',
  'plugin-route.d.ts:PluginRouteEntry',
  'plugin-route.d.ts:PluginRouteErrorProps',
  'plugin-route.d.ts:PluginRouteHandle',
  'plugin-route.d.ts:PluginRouteLoadArgs',
  'plugin-route.d.ts:PluginRouteLocation',
  'plugin-route.d.ts:PluginRouteOptions',
  'plugin-route.d.ts:PluginRouteStaticData',
  'plugin-route.d.ts:PluginRouteTable',
  'plugin-route.d.ts:defineRoutes',
  'react.d.ts:PluginActionGate',
  'react.d.ts:PluginPermissions',
  'react.d.ts:PluginPermissionsContext',
  'react.d.ts:SlotContributionsContext',
  'react.d.ts:usePluginPermissions',
  'react.d.ts:useSlotContributions',
  'router.d.ts:createPluginLinks',
  'router.d.ts:createPluginRoutes',
  'test-request-context.d.ts:createTestRequestContext',
  'managed-test-request-context.d.ts:createManagedTestRequestContext',
  'sealed-secrets.d.ts:PLUGIN_SEALED_SECRETS',
  'sealed-secrets.d.ts:PluginDeviceSecretRevealStatusRequest',
  'sealed-secrets.d.ts:PluginRequestDeviceSecretRevealRequest',
  'sealed-secrets.d.ts:PluginSealedSecrets',
  'sealed-secrets.d.ts:PluginSecretActor',
  'sealed-secrets.d.ts:PluginSecretActorAssertion',
  'sealed-secrets.d.ts:PluginSecretRevealStatus',
  'sealed-secrets.d.ts:PluginSecretVersion',
  'sealed-secrets.d.ts:PluginWriteDeviceSecretRequest',
  'sealed-secrets.d.ts:PluginWriteZoneSecretRequest',
  'sealed-secrets.d.ts:PluginWithdrawDeletedZoneAtomsRequest',
  'zone-redis-credential-record.d.ts:PLUGIN_ZONE_REDIS_CREDENTIAL_RECORD',
  'zone-redis-credential-record.d.ts:PluginZoneRedisCredential',
  'zone-redis-credential-record.d.ts:PluginZoneRedisCredentialRecord',
  'zone-redis-credential-record.d.ts:PluginZoneRedisCredentialWriteOutcome',
  'slots.d.ts:ActionSlotContribution',
  'slots.d.ts:BannerSlotContribution',
  'slots.d.ts:BlockSlotContribution',
  'slots.d.ts:NavItemSlotContribution',
  'slots.d.ts:PageSlotContribution',
  'slots.d.ts:PluginSlotContributions',
  'slots.d.ts:ProviderSlotContribution',
  'slots.d.ts:SlotContributionEntry',
  'slots.d.ts:SlotContributions',
  'slots.d.ts:SlotContributionsReader',
  'slots.d.ts:SlotDefinition',
  'slots.d.ts:SlotId',
  'slots.d.ts:SlotKind',
  'slots.d.ts:SourceSlotContribution',
  'slots.d.ts:defineSlot',
  'slots.d.ts:PluginRawSearch',
  'slots.d.ts:routes',
  'slots.d.ts:SlotRegionProps',
  'slots.d.ts:regions',
  'contracts.d.ts:CoreContractId',
  'core-policies.d.ts:InstanceOperatorCandidate',
  'core-policies.d.ts:InstanceOperatorPolicy',
  'core-policies.d.ts:OrgTypePolicy',
  'core-policies.d.ts:SupplyTenancyPolicy',
  'core-policies.d.ts:ZoneTelemetryPolicy',
  'crm.d.ts:CrmDemandRequest',
  'crm.d.ts:CrmProvider',
  'crm.d.ts:CrmVisitorContext',
  'geocoder.d.ts:GeocoderProvider',
  'geocoder.d.ts:GeocoderResolveRequest',
  'geocoder.d.ts:GeocoderSearchRequest',
  'geocoder.d.ts:GeocoderSuggestion',
  'env-default.d.ts:collectEnvSources',
  'env-default.d.ts:source',
  'plugin-auth-client.d.ts:PLUGIN_API_KEY_MINT',
  'plugin-auth-client.d.ts:PluginApiKeyMint',
  'plugin-auth-client.d.ts:PluginCreateApiKeyBody',
  'plugin-auth-client.d.ts:PluginMintedApiKey',
  'plugin-redis.d.ts:deleteIfValue',
  'plugin-redis.d.ts:extendIfValue',
  'plugin-redis.d.ts:expire',
  'capabilities.d.ts:CAPABILITY_ITEM_PATTERN',
  'capabilities.d.ts:CAPABILITY_KINDS',
  'capabilities.d.ts:CapabilitySource',
  'capabilities.d.ts:CapabilityKind',
  'capabilities.d.ts:CapabilityItem',
  'capabilities.d.ts:isCapabilityItem',
  'capabilities.d.ts:declaredCapabilities',
  'plugin-schema-db.d.ts:PLUGIN_SCHEMA_DB',
  'plugin-schema-db.d.ts:PluginSchemaDb',
  'plugin-schema-db.d.ts:PluginSchemaTransactionalDb',
  'plugin-schema-db.d.ts:PluginTransactionOptions',
  'plugin-manifest.d.ts:dataAccess',
  'plugin-manifest.d.ts:staffCsp',
  'route-policy.d.ts:RouteAudience',
  'route-policy.d.ts:GatedRouteAudience',
  'route-policy.d.ts:PluginRoutePolicy',
  'plugin-manifest.d.ts:routePolicy',
  'path-alias.d.ts:PATH_ALIAS_METHODS',
  'path-alias.d.ts:PathAliasMethod',
  'path-alias.d.ts:PluginPathAlias',
  'plugin-manifest.d.ts:pathAliases',
  'plugin-permissions.d.ts:PluginPermissionScope',
  'plugin-permissions.d.ts:scope',
  'core-policies.d.ts:StaffCandidate',
  'core-policies.d.ts:StaffPolicy',
  'core-policies.d.ts:organizationSsoProviderId',
  'request-context.d.ts:PluginAuditPayload',
  'request-context.d.ts:formatAuditActor',
  'request-context.d.ts:requestId',
  'request-context.d.ts:isStaff',
  'request-context.d.ts:isOperatorAudience',
  'request-context.d.ts:permissions',
  'request-context.d.ts:hasPermission',
  'request-context.d.ts:requireStaff',
  'request-context.d.ts:buildAuditPayload',
  'request-context.d.ts:PluginRequestEvidence',
  'request-context.d.ts:requestEvidence',
  'plugin-audit.d.ts:PLUGIN_AUDIT',
  'plugin-audit.d.ts:PluginAuditJsonValue',
  'plugin-audit.d.ts:PluginAuditEntry',
  'plugin-audit.d.ts:PluginAudit',
  'plugin-device-telemetry.d.ts:PLUGIN_DEVICE_TELEMETRY',
  'plugin-device-telemetry.d.ts:PluginDeviceTelemetry',
  'plugin-device-telemetry.d.ts:PluginDeviceTelemetryMarkOptions',
  'firewall-renderer.d.ts:PluginRenderFirewallApplyPayloadRequest',
  'firewall-renderer.d.ts:PluginFirewallApplyRule',
  'firewall-renderer.d.ts:PluginFirewallApplyPayload',
  'firewall-renderer.d.ts:PluginFirewallApplyMissingCode',
  'firewall-renderer.d.ts:PluginFirewallApplyMissingInput',
  'firewall-renderer.d.ts:PluginRenderFirewallApplyPayloadResult',
  'firewall-renderer.d.ts:renderApplyPayloadForDevice',
  'device-facts.d.ts:PLUGIN_DEVICE_FACTS',
  'device-facts.d.ts:DeviceFacts',
  'device-facts.d.ts:PluginDeviceFacts',
  'server-diagnostics.d.ts:PLUGIN_SERVER_DIAGNOSTICS',
  'server-diagnostics.d.ts:PluginBootExpected',
  'server-diagnostics.d.ts:PluginBootHandoff',
  'server-diagnostics.d.ts:PluginBootTrail',
  'server-diagnostics.d.ts:PluginDeviceBootTrail',
  'server-diagnostics.d.ts:PluginDeviceHealthSnapshot',
  'server-diagnostics.d.ts:PluginJobLogEntry',
  'server-diagnostics.d.ts:PluginJobLogsPage',
  'server-diagnostics.d.ts:PluginJobSolLogEntry',
  'server-diagnostics.d.ts:PluginJobSolLogsPage',
  'server-diagnostics.d.ts:PluginReadBootTrailRequest',
  'server-diagnostics.d.ts:PluginReadHealthSnapshotRequest',
  'server-diagnostics.d.ts:PluginReadJobLogsRequest',
  'server-diagnostics.d.ts:PluginReadJobSolLogsRequest',
  'server-diagnostics.d.ts:PluginServerDiagnostics',
  'entity-detail-tabs.d.ts:EntityDetailTab',
  'entity-detail-tabs.d.ts:entityDetailTabs',
  'entity-detail-tabs.d.ts:findEntityDetailTab',
  'entity-detail-tabs.d.ts:entityDetailTabAppliesKey',
  'entity-detail-tabs.d.ts:readEntityDetailTabApplies',
  'entity-detail-tabs.d.ts:applicableEntityDetailTabs',
  'contribution-permission.d.ts:contributionAllowed',
  'slot-component.d.ts:isSlotComponent',
  'secret-setting.d.ts:secretSetting',
  'secret-setting.d.ts:isSecretSetting',
  'secret-setting.d.ts:SettingSchemaStep',
  'secret-setting.d.ts:settingSchemaSteps',
];
// a doc comment that holds the tag, then the name of the declaration or member it documents
const EXPERIMENTAL_DECLARATION =
  /\/\*\*(?:(?!\*\/)[\s\S])*@experimental(?:(?!\*\/)[\s\S])*\*\/\s*(?:export\s+)?(?:declare\s+)?(?:readonly\s+)?(?:class|const|type|interface|function)?\s*([A-Za-z_$][\w$]*)/g;
const PEER_RANGE = /^\^(\d+\.\d+\.\d+)$/;
// the types the consumers need, at the versions this workspace installed
const TYPE_PACKAGES = ['@types/node', '@types/react'];
const CONSUMERS = {
  'esm-nodenext': { type: 'module', module: 'nodenext', moduleResolution: 'nodenext' },
  'cjs-node16': { type: 'commonjs', module: 'node16', moduleResolution: 'node16' },
  // TypeScript 6 deprecates node10: typesVersions is in the manifest for the consumers that still set it
  'cjs-node10': { type: 'commonjs', module: 'commonjs', moduleResolution: 'node10', ignoreDeprecations: '6.0' },
  'esm-bundler': { type: 'module', module: 'esnext', moduleResolution: 'bundler' },
};
const CONSUMER_SOURCE = `import { definePlugin, defineRoutes, defineSlot, pluginPath } from '@hydrahost/plugin-sdk';
import type { BlockSlotContribution, PluginLinkPath, PluginRawSearch, PluginRouteTable, SlotContributionEntry, SlotContributionMap, SlotRegionProps } from '@hydrahost/plugin-sdk';
import { PublicRoute } from '@hydrahost/plugin-sdk/nest';
import { useSlotContributions } from '@hydrahost/plugin-sdk/react';
import { createPluginLinks, createPluginRoutes } from '@hydrahost/plugin-sdk/router';
import { resetInventoryVisibilityFiltersForTest } from '@hydrahost/plugin-sdk/testing';
import { defineFrontendModule } from '@hydrahost/plugin-sdk';
import { z } from 'zod';
import type { PluginDocumentHeaders } from '@hydrahost/plugin-sdk';
import * as contractSdk from '@hydrahost/plugin-sdk';
import type { PluginLifecycleControl } from '@hydrahost/plugin-sdk';
import { BRIDGE_AGENT_DISPATCH, BRIDGE_PLUGIN_KV, BRIDGE_PLUGIN_SAGAS, PLUGIN_BRIDGE_RESULTS, PLUGIN_BRIDGE_SAGAS } from '@hydrahost/plugin-sdk';

declare module '@hydrahost/plugin-sdk' {
  interface PluginSlotContributions {
    'consumer/panel': BlockSlotContribution<{ userId: string }>;
  }
}

const configSchema = z.object({ token: z.string() });
export const manifest = definePlugin({ id: 'consumer', version: '1.0.0', configSchema });
export const schema: z.ZodObject<{ token: z.ZodString }> | undefined = manifest.configSchema;
export const publicRoute = PublicRoute();
export const reset: () => void = resetInventoryVisibilityFiltersForTest;
export const panelSlot = defineSlot({ id: 'consumer/panel', kind: 'block', description: 'A consumer panel' });
export const frontendModule = defineFrontendModule({
  slots: {
    'dashboard-widget': [{ component: () => null }],
    'sidebar-nav': [{ label: 'Consumer', to: '/consumer', section: 'Consumer', rank: 10, sectionRank: 20 }],
    'consumer/panel': [{ component: (props: { userId: string }) => props.userId }],
  },
});
// @ts-expect-error a slot that no plugin defines is not a key of slots
export const unknownSlot = defineFrontendModule({ slots: { 'consumer/missing': [] } });
export const panelPath: string = pluginPath('consumer', 'users/$userId', { userId: '1' });
export function usePanelComponents(): BlockSlotContribution<{ userId: string }>['component'][] {
  return useSlotContributions('consumer/panel').map((entry) => entry.contribution.component);
}
export function useMissingSlot(): void {
  // @ts-expect-error the consumer defines no consumer/missing slot
  useSlotContributions('consumer/missing');
}
// @ts-expect-error the consumer declares no consumer/missing slot
export const missingSlot = defineSlot({ id: 'consumer/missing', kind: 'block', description: 'No key' });
// @ts-expect-error a plugin slot id needs a <plugin-id>/ prefix
export const bareSlot = defineSlot({ id: 'made-up', kind: 'block', description: 'No prefix' });
const consumerRoutes = createPluginRoutes('consumer');
export const usersRoute = consumerRoutes.definePluginRoute('/users/$userId')({ validateSearch: (search: PluginRawSearch) => ({ page: Number(search.page ?? 1) }), loader: ({ params }) => params.userId });
export const keysRoute = consumerRoutes.lazyPluginRoute('/users/$userId/keys', async () => ({ Route: consumerRoutes.definePluginRoute('/users/$userId/keys')({}) }), { requiredPermission: { resource: 'api-key', action: 'read' } });
export const routes = consumerRoutes.defineRoutes([consumerRoutes.definePluginRoute('/')({}), usersRoute, keysRoute]);
export const sameRoutes: PluginRouteTable = defineRoutes(routes);
// @ts-expect-error a route path starts with /
export const relativeRoute = consumerRoutes.definePluginRoute('users/$userId')({});
// @ts-expect-error a lazy route path starts with /
export const relativeLazyRoute = consumerRoutes.lazyPluginRoute('users/$userId/keys', () => Promise.reject(new Error('no page')));
// @ts-expect-error a route whose search type names a key declares validateSearch
export const unvalidated = consumerRoutes.definePluginRoute('/pages')<{ page: number }>({});
// @ts-expect-error an optional key is not in the raw search either
export const unvalidatedOptional = consumerRoutes.definePluginRoute('/tabs')<{ tab?: string }>({});
export const routedModule = defineFrontendModule({ rootRoute: { component: () => null, label: 'Consumer' }, routes });
export const publicRootedModule = defineFrontendModule({
  rootRoute: { component: () => null, label: 'Consumer' },
  publicRoutes: [{ component: () => null, path: '/ext/consumer', layout: 'navbar' }],
  routes,
});
export function useUsersPage(): { userId: string; page: number; loaded: string } {
  return { userId: usersRoute.useParams().userId, page: usersRoute.useSearch().page, loaded: usersRoute.useLoaderData() };
}
export const consumerLinks = createPluginLinks<PluginLinkPath<typeof routes>>('consumer');
export function linkTargets(): void {
  consumerLinks.Link({ to: '/users/$userId', params: { userId: '1' } });
  consumerLinks.Link({ to: '/' });
  // @ts-expect-error the consumer declares no such route
  consumerLinks.Link({ to: '/users/$userId/nope', params: { userId: '1' } });
  // @ts-expect-error the param name is wrong
  consumerLinks.Link({ to: '/users/$userId', params: { id: '1' } });
  // @ts-expect-error the param is missing
  consumerLinks.Link({ to: '/users/$userId' });
  // @ts-expect-error a redirect target is a declared route or an href
  consumerLinks.redirect({ to: '/devices/$deviceId', params: { deviceId: '1' } });
}
export const userHref: string = consumerLinks.pluginHref('/users/1');
// @ts-expect-error an href is below a declared route
export const deviceHref: string = consumerLinks.pluginHref('/devices/1');
export function otherRegionEntries<K extends keyof SlotContributionMap>(props: SlotRegionProps<K>): readonly SlotContributionEntry<K>[] {
  return props.contributions;
}
export const documented = definePlugin({
  id: 'consumer-docs',
  version: '1.0.0',
  documents: [
    {
      paths: ['/consumer-docs', '/consumer-docs.html'],
      file: '/consumer-docs.html',
      headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
      csp: { scriptSrc: ['https://cdn.consumer.example'] },
    },
  ],
});
// @ts-expect-error a document sets only Cross-Origin-Embedder-Policy and Cross-Origin-Opener-Policy
export const framedHeaders: PluginDocumentHeaders = { 'X-Frame-Options': 'DENY' };
// @ts-expect-error a document header value only adds isolation
export const openOpener: PluginDocumentHeaders = { 'Cross-Origin-Opener-Policy': 'unsafe-none' };
export const aliased = definePlugin({
  id: 'consumer-aliases',
  version: '1.0.0',
  pathAliases: [
    {
      domain: 'servers',
      method: 'GET',
      from: '/api/v1/admin/servers/:id/jobs',
      to: '/api/v1/plugins/consumer-aliases/servers/:id/jobs',
      since: '2026-01-01',
      endsOn: '2027-01-01',
    },
  ],
});
// @ts-expect-error a path alias names GET, POST, PUT, PATCH or DELETE
export const headAliased = definePlugin({ id: 'consumer-aliases', version: '1.0.0', pathAliases: [{ domain: 'servers', method: 'HEAD', from: '/api/v1/admin/servers', to: '/api/v1/plugins/consumer-aliases/servers', since: '2026-01-01', endsOn: '2027-01-01' }] });
// the deprecated tokens stay unique symbols, so a plugin may still key a type by them
export interface ByDeprecatedToken {
  [BRIDGE_AGENT_DISPATCH]: string;
  [BRIDGE_PLUGIN_KV]: string;
  [BRIDGE_PLUGIN_SAGAS]: string;
  [PLUGIN_BRIDGE_RESULTS]: string;
  [PLUGIN_BRIDGE_SAGAS]: string;
}

declare module '@hydrahost/plugin-sdk' {
  interface PluginContractImplementations {
    'consumer/greeter/v1': { greet(name: string): string };
    'consumer/banner/v1': never;
  }
}

export const contractGreeter = contractSdk.defineContract({ id: 'consumer/greeter/v1', cardinality: 'one', runsOn: 'hub' });
export const contractBanner = contractSdk.defineContract({ id: 'consumer/banner/v1', cardinality: 'one', runsOn: 'web' });
// @ts-expect-error a contract id has three segments
export const contractShort = contractSdk.defineContract({ id: 'consumer/greeter', cardinality: 'one', runsOn: 'hub' });
export class ContractGreeter {
  greet(name: string): string {
    return name;
  }
}
export class ContractWave {
  wave(): string {
    return 'wave';
  }
}
export const contractManifest = contractSdk.defineManifest({
  id: 'consumer',
  version: '1.0.0',
  defines: [contractGreeter, contractBanner],
  provides: ['consumer/greeter/v1'],
});
export const contractBackend: contractSdk.PluginManifest = { ...contractManifest };
export const contractFrontend = contractSdk.defineFrontendPlugin({ ...contractManifest, frontend: async () => ({}) });
export const audienceFrontend = contractSdk.defineFrontendPlugin({ id: 'consumer', version: '1.0.0', audience: 'staff', frontend: async () => ({}) });
// @ts-expect-error a frontend audience is tenant, operator or staff
export const publicFrontend = contractSdk.defineFrontendPlugin({ id: 'consumer', version: '1.0.0', audience: 'public', frontend: async () => ({}) });
export const contractProvider = contractSdk.provideContract('consumer/greeter/v1', ContractGreeter);
// @ts-expect-error the class does not implement the greeter contract
export const contractWaveProvider = contractSdk.provideContract('consumer/greeter/v1', ContractWave);
// @ts-expect-error a web contract takes no hub implementation
export const contractBannerProvider = contractSdk.provideContract('consumer/banner/v1', ContractGreeter);
export const contractMadeUp: contractSdk.ContractDeclarations = {
  // @ts-expect-error a plugin provides only contract ids that a definition declares
  provides: ['made-up/x/v1'],
};
export function contractGreet(contracts: contractSdk.PluginContracts): string | undefined {
  return contracts.get('consumer/greeter/v1')?.greet('consumer');
}
export function abortNotified(control: PluginLifecycleControl): Promise<boolean> {
  return control.abortDeferred('job-1', 'declined', { customerNotified: true });
}
export function abortWithCause(control: PluginLifecycleControl): Promise<boolean> {
  // @ts-expect-error abortDeferred takes no cause option
  return control.abortDeferred('job-1', 'declined', { cause: 'declined' });
}
import * as coreContractsSdk from '@hydrahost/plugin-sdk';

class ConsumerGeocoder implements coreContractsSdk.GeocoderProvider {
  async search(request: coreContractsSdk.GeocoderSearchRequest): Promise<readonly coreContractsSdk.GeocoderSuggestion[]> {
    return [{ id: request.query, label: request.query }];
  }
  async resolve(): Promise<coreContractsSdk.ResolvedAddress> {
    return {};
  }
}
class ConsumerOperatorPolicy implements coreContractsSdk.InstanceOperatorPolicy {
  isInstanceOperator(org: coreContractsSdk.InstanceOperatorCandidate): boolean {
    return org.isInstanceOperator;
  }
}
export const geocoderContract = coreContractsSdk.provideContract('hydraos/geocoder/v1', ConsumerGeocoder);
export const operatorPolicyContract = coreContractsSdk.provideContract('hydraos/operator-policy/v1', ConsumerOperatorPolicy);
type TakesNoImplementation<T> = [T] extends [never] ? true : false;
export const billingTakesNoImplementation: TakesNoImplementation<coreContractsSdk.ContractImplementations['hydraos/billing/v1']> = true;
export const provisionApprovalTakesNoImplementation: TakesNoImplementation<coreContractsSdk.ContractImplementations['hydraos/provision-approval/v1']> = true;
export const leadCaptureTakesNoImplementation: TakesNoImplementation<coreContractsSdk.ContractImplementations['hydraos/lead-capture/v1']> = true;
// @ts-expect-error a keyed contract needs its key
export const unkeyedFabric: coreContractsSdk.ContractDeclarations = { provides: [{ contract: 'hydraos/east-west-fabric/v1' }] };
export const keyedFabric: coreContractsSdk.ContractDeclarations = { provides: [{ contract: 'hydraos/east-west-fabric/v1', key: 'INFINIBAND' }] };
export const coreGeocoderId: coreContractsSdk.CoreContractId = 'hydraos/geocoder/v1';
// @ts-expect-error helpdesk is not a core contract in 1.0.0
export const coreHelpdeskId: coreContractsSdk.CoreContractId = 'hydraos/helpdesk/v1';
`;
// proves the consumer config is strict: this file must hold the only error
const CONTROL_SOURCE = 'export const control: string = null;\n';
// a workspace plugin compiles the router entry as source under its own options, with strictNullChecks off, so
// this consumer maps the entry to src. Its last line is an error unless the option is off
const SOURCE_ROUTER = '../node_modules/@hydrahost/plugin-sdk/src/router.ts';
const SOURCE_CONSUMER_SOURCE = `import { createPluginLinks, createPluginRoutes } from '@hydrahost/plugin-sdk/router';
const { definePluginRoute, defineRoutes } = createPluginRoutes('consumer');
export const userRoute = definePluginRoute('/users/$userId')({ loader: ({ params }) => params.userId });
export const routes = defineRoutes([definePluginRoute('/')({}), userRoute]);
export const links = createPluginLinks<'/' | '/users/$userId'>('consumer');
export const toUser: unknown = links.redirect({ to: '/users/$userId', params: { userId: '1' } });
export const control: string = null;
`;
const RUNTIME_ESM = `import { definePlugin, pluginPath } from '@hydrahost/plugin-sdk';
import { PublicRoute } from '@hydrahost/plugin-sdk/nest';
import { useSlotContributions } from '@hydrahost/plugin-sdk/react';
import { createPluginLinks, createPluginRoutes } from '@hydrahost/plugin-sdk/router';
import { resetInventoryVisibilityFiltersForTest, createTestRequestContext } from '@hydrahost/plugin-sdk/testing';
for (const value of [definePlugin, pluginPath, PublicRoute, useSlotContributions, createPluginLinks, createPluginRoutes, resetInventoryVisibilityFiltersForTest, createTestRequestContext]) {
  if (typeof value !== 'function') throw new Error('an ESM named import is not a function');
}
`;
const RUNTIME_CJS = `for (const [path, name] of [['@hydrahost/plugin-sdk', 'definePlugin'], ['@hydrahost/plugin-sdk', 'pluginPath'], ['@hydrahost/plugin-sdk/nest', 'PublicRoute'], ['@hydrahost/plugin-sdk/react', 'useSlotContributions'], ['@hydrahost/plugin-sdk/router', 'createPluginLinks'], ['@hydrahost/plugin-sdk/router', 'createPluginRoutes'], ['@hydrahost/plugin-sdk/testing', 'resetInventoryVisibilityFiltersForTest'], ['@hydrahost/plugin-sdk/testing', 'createTestRequestContext']]) {
  if (typeof require(path)[name] !== 'function') throw new Error(path + ' has no ' + name);
}
`;
// a backend-only plugin installs no optional peer, so the root and testing entries must load without one
const OPTIONAL_PEERS = Object.entries(SOURCE_MANIFEST.peerDependenciesMeta ?? {})
  .filter(([, meta]) => meta.optional === true)
  .map(([name]) => name);
const RUNTIME_BACKEND_ONLY = `const { registerHooks } = require('node:module');
const blocked = ${JSON.stringify(OPTIONAL_PEERS)};
registerHooks({
  resolve(specifier, context, next) {
    if (blocked.some((name) => specifier === name || specifier.startsWith(name + '/'))) {
      throw new Error('imports the optional peer ' + specifier);
    }
    return next(specifier, context);
  },
});
for (const path of ['@hydrahost/plugin-sdk', '@hydrahost/plugin-sdk/testing']) require(path);
`;

const failures = [];

function expect(ok, message) {
  if (!ok) failures.push(message);
}

function sameKeys(actual, expected) {
  return actual.length === expected.length && actual.every((key) => expected.includes(key));
}

function run(command, args, cwd) {
  return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function typeErrors(dir) {
  try {
    run(process.execPath, [TSC6, '-p', dir], dir);
    return [];
  } catch (error) {
    return String(error.stdout)
      .split('\n')
      .filter((line) => / error TS\d+:/.test(line));
  }
}

// every peer, optional ones included, at the lowest version its range allows
function peerFloors() {
  return Object.entries(SOURCE_MANIFEST.peerDependencies).flatMap(([name, range]) => {
    const floor = PEER_RANGE.exec(range)?.[1];
    expect(floor !== undefined, `peerDependencies["${name}"] is ${range}, not a ^x.y.z range`);
    return floor === undefined ? [] : [[name, floor]];
  });
}

function checkFiles(files) {
  expect(!files.some((path) => path.includes('__test__')), 'the tarball holds test files');
  expect(!files.some((path) => path.endsWith('.tsbuildinfo')), 'the tarball holds a tsbuildinfo file');
  for (const path of REQUIRED_FILES) expect(files.includes(path), `the tarball has no ${path}`);
}

function checkCatalog() {
  const typesVersionsKeys = Object.keys(SOURCE_MANIFEST.typesVersions?.['*'] ?? {});
  expect(
    sameKeys(typesVersionsKeys, TYPES_VERSIONS_KEYS),
    `the source typesVersions["*"] keys are ${typesVersionsKeys.join(', ')}, not ${TYPES_VERSIONS_KEYS.join(', ')}`,
  );
  for (const subpath of SUBPATHS) {
    const specifier = `${SOURCE_MANIFEST.name}${subpath.slice(1)}`;
    expect(
      CONSUMER_SOURCE.includes(`from '${specifier}'`),
      `the consumer source does not import exports["${subpath}"] as ${specifier}`,
    );
  }
}

// the README states each peer range as `name` (`^x.y`), so a peerDependencies change must update it
function checkReadmePeers(floors) {
  const readme = readFileSync(join(PACKAGE_DIR, 'README.md'), 'utf8');
  for (const [name, floor] of floors) {
    const range = `^${floor.replace(/(\.0)+$/, '')}`;
    expect(readme.includes(`\`${name}\` (\`${range}\`)`), `the README does not state ${name} as ${range}`);
  }
}

function checkManifest(text, files) {
  expect(!text.includes('workspace:'), 'the packed package.json holds a workspace: range');
  expect(!text.includes('@repo/'), 'the packed package.json names an @repo/ package');
  const manifest = JSON.parse(text);
  expect(manifest.repository?.url === REPOSITORY_URL, `the packed repository url is not ${REPOSITORY_URL}`);
  expect(
    manifest.repository?.directory === REPOSITORY_DIRECTORY,
    `repository.directory is ${manifest.repository?.directory}, not ${REPOSITORY_DIRECTORY}`,
  );
  expect(
    manifest.publishConfig?.access === 'public',
    `publishConfig.access is ${manifest.publishConfig?.access}, not public`,
  );
  expect(
    typeof manifest.types === 'string' && manifest.types.startsWith('./dist/'),
    `types is ${manifest.types}, not a dist file`,
  );
  const exportKeys = Object.keys(manifest.exports ?? {});
  expect(
    sameKeys(exportKeys, EXPORT_KEYS),
    `exports keys are ${exportKeys.join(', ')}, not the source ${EXPORT_KEYS.join(', ')}`,
  );
  for (const subpath of SUBPATHS) {
    const types = manifest.exports?.[subpath]?.types;
    expect(
      typeof types === 'string' && types.startsWith('./dist/'),
      `exports["${subpath}"].types is ${types}, not a dist file`,
    );
  }
  const typesVersions = manifest.typesVersions?.['*'] ?? {};
  const typesVersionsKeys = Object.keys(typesVersions);
  expect(
    sameKeys(typesVersionsKeys, TYPES_VERSIONS_KEYS),
    `typesVersions["*"] keys are ${typesVersionsKeys.join(', ')}, not ${TYPES_VERSIONS_KEYS.join(', ')}`,
  );
  const typesVersionsTargets = Object.entries(typesVersions).flatMap(([name, targets]) =>
    [targets].flat().map((target) => [`typesVersions["*"].${name}`, target]),
  );
  for (const [field, target] of typesVersionsTargets) {
    expect(typeof target === 'string' && target.startsWith('dist/'), `${field} names ${target}, not a dist file`);
  }
  const named = [
    ['types', manifest.types],
    ['main', manifest.main],
    ...SUBPATHS.flatMap((subpath) =>
      Object.entries(manifest.exports?.[subpath] ?? {}).map(([condition, target]) => [
        `exports["${subpath}"].${condition}`,
        target,
      ]),
    ),
    ...typesVersionsTargets,
  ];
  for (const [field, target] of named) {
    expect(
      typeof target === 'string' && files.includes(target.replace(/^\.\//, '')),
      `${field} is ${target}, which the tarball does not hold`,
    );
  }
}

function checkConsumer(root, name, options) {
  const dir = join(root, name);
  mkdirSync(dir);
  const { type, ...compilerOptions } = options;
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `consumer-${name}`, private: true, type }));
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        ...compilerOptions,
        target: 'es2022',
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        types: ['node'],
      },
      files: ['consumer.ts', 'control.ts'],
    }),
  );
  writeFileSync(join(dir, 'consumer.ts'), CONSUMER_SOURCE);
  writeFileSync(join(dir, 'control.ts'), CONTROL_SOURCE);
  const errors = typeErrors(dir);
  expect(
    errors.length === 1 && errors[0].startsWith('control.ts('),
    `${name}: expected one error, in control.ts; tsc printed:\n${errors.join('\n')}`,
  );
}

// not a CONSUMERS entry: those compile the declarations in strict mode and expect the control error
function checkSourceConsumer(root) {
  const dir = join(root, 'source-router');
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'consumer-source-router', private: true }));
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'esnext',
        moduleResolution: 'bundler',
        target: 'es2022',
        strict: true,
        strictNullChecks: false,
        skipLibCheck: true,
        noEmit: true,
        paths: { '@hydrahost/plugin-sdk/router': [SOURCE_ROUTER] },
      },
      files: ['consumer.ts'],
    }),
  );
  writeFileSync(join(dir, 'consumer.ts'), SOURCE_CONSUMER_SOURCE);
  const program = run(process.execPath, [TSC6, '-p', dir, '--listFilesOnly'], dir);
  expect(
    program.split('\n').some((file) => file.endsWith('/plugin-sdk/src/router.ts')),
    'source-router: the program does not hold src/router.ts, so the consumer compiled no router source',
  );
  const errors = typeErrors(dir);
  expect(errors.length === 0, `source-router: expected no error; tsc printed:\n${errors.join('\n')}`);
}

function checkRuntime(root) {
  for (const [args, label] of [
    [['--input-type=module', '-e', RUNTIME_ESM], 'ESM'],
    [['--input-type=commonjs', '-e', RUNTIME_CJS], 'CommonJS'],
    [['--input-type=commonjs', '-e', RUNTIME_BACKEND_ONLY], 'backend-only'],
  ]) {
    try {
      run(process.execPath, args, root);
    } catch (error) {
      failures.push(`a ${label} consumer cannot load the SDK:\n${String(error.stderr).trim()}`);
    }
  }
}

function checkExperimental(installed, files) {
  const found = files
    .filter((path) => path.startsWith('dist/') && path.endsWith('.d.ts'))
    .flatMap((path) =>
      [...readFileSync(join(installed, path), 'utf8').matchAll(EXPERIMENTAL_DECLARATION)].map(
        (match) => `${path.slice('dist/'.length)}:${match[1]}`,
      ),
    )
    .sort();
  expect(
    found.join() === [...EXPERIMENTAL].sort().join(),
    `the @experimental declarations are [${found.join(', ')}], not [${EXPERIMENTAL.join(', ')}]`,
  );
  const readme = readFileSync(join(installed, 'README.md'), 'utf8');
  for (const name of new Set(EXPERIMENTAL.map((entry) => entry.split(':')[1]))) {
    expect(readme.includes(`\`${name}\``), `the README does not list the @experimental ${name}`);
  }
}

// every untagged declaration of the packed .d.ts files, against the committed stable-api.txt
function checkStableApi(installed, manifest) {
  const entries = Object.fromEntries(
    SUBPATHS.flatMap((subpath) => {
      const types = manifest.exports?.[subpath]?.types;
      return typeof types === 'string' ? [[subpath, join(installed, types)]] : [];
    }),
  );
  const report = stableApiReport(installed, join(installed, 'dist'), entries);
  if (WRITE_STABLE_API) {
    writeFileSync(STABLE_API, report);
    console.info('wrote stable-api.txt');
    return;
  }
  const regenerate = 'review the change, then run `pnpm --filter @hydrahost/plugin-sdk run stable-api:write`';
  if (!existsSync(STABLE_API)) {
    failures.push(`stable-api.txt is missing: ${regenerate}`);
    return;
  }
  const committed = readFileSync(STABLE_API, 'utf8');
  if (report === committed) return;
  const [want, got] = [committed.split('\n'), report.split('\n')];
  const index = got.findIndex((text, at) => text !== want[at]);
  const line = index === -1 ? got.length : index;
  failures.push(
    `the stable api differs from stable-api.txt at line ${line + 1}: the file has ${JSON.stringify(want[line] ?? '<end>')}, the build has ${JSON.stringify(got[line] ?? '<end>')}; ${regenerate}`,
  );
}

async function checkPublished(installed, work) {
  const { name, version } = SOURCE_MANIFEST;
  const url = await publishedTarballUrl(name, version);
  if (url === undefined) {
    const latest = await latestPublishedVersion(name);
    const stepFailure = latest && versionStepFailure(version, latest);
    if (stepFailure) failures.push(stepFailure);
    return `${version} is not on npm`;
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${url} answered status ${response.status}`);
  const published = join(work, 'published');
  mkdirSync(published);
  writeFileSync(join(work, 'published.tgz'), new Uint8Array(await response.arrayBuffer()));
  run('tar', ['-xzf', join(work, 'published.tgz'), '-C', published], work);
  const drift = releaseDrift(releaseFingerprint(join(published, 'package')), releaseFingerprint(installed));
  if (drift.length === 0) return `${version} is on npm with the same content`;
  const more = drift.length > 10 ? `, and ${drift.length - 10} more` : '';
  failures.push(
    `${name} ${version} is on npm with other content (${drift.slice(0, 10).join(', ')}${more}): set a new version in package.json and open its heading in CHANGELOG.md. One merge request with the new version repairs each branch, also one that does not change the package`,
  );
  return `${version} is on npm with other content`;
}

checkCatalog();
const changelogFailure = changelogHeadingFailure(
  readFileSync(join(PACKAGE_DIR, 'CHANGELOG.md'), 'utf8'),
  SOURCE_MANIFEST.version,
);
if (changelogFailure) failures.push(changelogFailure);
// here too, because the npm comparison reads the manifest only after the version is on npm
const fieldFailure = manifestFieldFailure(SOURCE_MANIFEST);
if (fieldFailure) failures.push(fieldFailure);
let published = 'the npm comparison did not run';
const floors = peerFloors();
checkReadmePeers(floors);
// realpath, so tsc prints paths relative to the consumer and not through the macOS /var symlink
const work = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-sdk-pack-')));
try {
  const packed = JSON.parse(run('pnpm', ['pack', '--json', '--pack-destination', work], PACKAGE_DIR));
  const files = packed.files.map((file) => file.path);
  checkFiles(files);
  const root = join(work, 'consumer');
  mkdirSync(root);
  const dependencies = Object.fromEntries([
    ...floors,
    ...TYPE_PACKAGES.map((name) => [name, fromPackage(`${name}/package.json`).version]),
  ]);
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'plugin-sdk-consumer',
      private: true,
      dependencies: { '@hydrahost/plugin-sdk': `file:${packed.filename}`, ...dependencies },
    }),
  );
  // its own workspace root, so pnpm never adopts a workspace above the temp dir
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages: []\n');
  run('pnpm', ['install', '--prefer-offline', '--ignore-scripts'], root);
  const installed = join(root, 'node_modules', '@hydrahost', 'plugin-sdk');
  const manifestText = readFileSync(join(installed, 'package.json'), 'utf8');
  checkManifest(manifestText, files);
  checkExperimental(installed, files);
  checkStableApi(realpathSync(installed), JSON.parse(manifestText));
  published = await checkPublished(realpathSync(installed), work);
  for (const [name, options] of Object.entries(CONSUMERS)) checkConsumer(root, name, options);
  checkSourceConsumer(root);
  checkRuntime(root);
} catch (error) {
  failures.push(`the check stopped: ${error instanceof Error ? error.message.trim() : String(error)}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`plugin-sdk pack check failed:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.info(
  `plugin-sdk pack check passed: ${Object.keys(CONSUMERS).length} strict consumers, 1 router source consumer without strictNullChecks, CommonJS and ESM runtime, ${published}`,
);
