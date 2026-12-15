// Proves that the page on admin domain moves names files and symbols that exist, and keeps its two diagrams and the
// table of observable differences. It reads the page as text. The page is absent on the public mirror, so it skips there.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = join(__dirname, '../../../../..');
const pagePath = join(repoRoot, 'docs/architecture/admin-domain-move.md');
const aliasPagePath = join(repoRoot, 'docs/architecture/admin-path-aliases.md');

const REPO_PATH = /`((?:apps|packages|docs|nomad|devenv|scripts)\/[A-Za-z0-9_./-]+\.[a-z]+)`/g;

const SYMBOLS: [string, string][] = [
  ['PluginOperatorGuard', 'packages/plugins/analytics/backend/operator-analytics.controller.ts'],
  ['requireAnalyticsOperator', 'packages/plugins/analytics/backend/operator-access.ts'],
  ['requireOperatorPermission', 'packages/plugins/analytics/backend/operator-access.ts'],
  ['requireOperatorPermission', 'packages/plugin-sdk/src/operator-guard.ts'],
  ['buildApiKeyIdentityContext', 'apps/api/src/auth/api-key-identity.ts'],
  ['operatorScopeGranted', 'apps/api/src/auth/api-key-identity.ts'],
  ['listOperatorOrganizations', 'packages/api-client/src/contract/organizations.ts'],
  ['listForOperator', 'apps/api/src/organizations/organizations.service.ts'],
  ['useOperatorOrganizations', 'packages/domain-ui/src/hooks/use-operator-organizations.ts'],
  ['operatorExportRentalInvoicesCsv', 'packages/plugins/analytics/contract.ts'],
  ['exportRentalInvoicesCsv', 'packages/plugins/analytics/backend/analytics.service.ts'],
  ['adminOrganizationId', 'packages/plugins/analytics/schemas.ts'],
  ['pathAliases', 'packages/plugins/analytics/plugin.ts'],
  ["scope: 'operator'", 'packages/plugins/analytics/plugin.ts'],
  ['lazyPluginRoute', 'packages/plugins/analytics/frontend/routes.ts'],
  ['requiredPermission', 'packages/plugins/analytics/frontend/routes.ts'],
  ['validateSearch', 'packages/plugins/analytics/frontend/pages/operator.tsx'],
  ["view: 'operator'", 'packages/plugins/analytics/frontend/index.tsx'],
  ['composeAdminCatalog', 'apps/admin-api/src/permissions/permissions.constants.ts'],
  ['ADMIN_EXTENSION_PERMISSIONS', 'apps/admin-api/src/permissions/permissions.constants.ts'],
  ['PLUGIN_ADMIN_PERMISSIONS', 'apps/admin-api/src/permissions/permissions.constants.ts'],
  ['READ_ONLY_ADMIN_KEYS', 'apps/admin-api/src/common/bootstrap/seed-hydra-roles.ts'],
  ['HUB_STAFF_LEAVES', 'apps/admin-web/src/lib/admin-nav.ts'],
  ['withHubStaffLeaves', 'apps/admin-web/src/lib/admin-nav.ts'],
  ['STAFF_BASE_URL', 'nomad/admin.env.tpl'],
  ['STAFF_BASE_URL', 'apps/admin-api/docker-entrypoint.sh'],
  ['STAFF_BASE_URL', 'apps/admin-web/src/lib/env.ts'],
  ['VITE_STAFF_BASE_URL', 'devenv/modules/hub.nix'],
  ['staff_base_url', 'nomad/hub.hcl'],
  ['HostPluginRequestContext', 'apps/api/src/plugin-host/host-plugin-request-context.ts'],
  ['requireOperator', 'apps/api/src/plugin-host/host-plugin-request-context.ts'],
  ['applyPathAliases', 'apps/api/src/plugin-host/path-alias.middleware.ts'],
  ['moved_admin_domains', 'nomad/hub.hcl'],
  ['HYDRAOS_OPERATOR_ORG_ID', 'nomad/brokkr.env.tpl'],
  ['CLICKHOUSE_HOST', 'nomad/brokkr.env.tpl'],
  ['CLICKHOUSE_USER', 'nomad/brokkr.env.tpl'],
  ['CLICKHOUSE_PASSWORD', 'nomad/brokkr.env.tpl'],
  ['PluginOperatorGuard', 'packages/plugins/lender-device-associations/backend/associations/operator-associations.controller.ts'],
  ['PluginOperatorGuard', 'packages/plugins/bid-ask/backend/offers/operator-bid-ask.controller.ts'],
  ['requireLenderOperator', 'packages/plugins/lender-device-associations/backend/operator-access.ts'],
  ['requireBidAskOperator', 'packages/plugins/bid-ask/backend/operator-access.ts'],
  ['createLazyHubClient', 'apps/admin-api/src/common/hub-client.utils.ts'],
  ['ADMIN_HYDRAOS_URL', 'apps/admin-api/src/common/hub-client.utils.ts'],
  ['ADMIN_HYDRAOS_API_KEY', 'apps/admin-api/src/common/hub-client.utils.ts'],
  ['ADMIN_HYDRAOS_API_KEY', 'nomad/admin.env.tpl'],
  ['ADMIN_HYDRAOS_API_KEY', 'nomad/sandbox.env.tpl'],
  ['ADMIN_HYDRAOS_API_KEY', 'secretspec.toml'],
  ['plugin_api_token_path', 'nomad/hub.hcl'],
  ['HubLifecycleClient', 'apps/admin-api/src/lifecycle/hub-lifecycle.client.ts'],
  ['HubRepublishService', 'apps/admin-api/src/lifecycle/hub-republish.service.ts'],
  ['HubSealedSecretsClient', 'apps/admin-api/src/device-secrets/hub-sealed-secrets.client.ts'],
  ['HubHelpdeskClient', 'apps/admin-api/src/helpdesk/hub-helpdesk.client.ts'],
  ['NetplanService', 'apps/admin-api/src/servers/servers.service.ts'],
  ['HubNetplanRenderSource', 'apps/admin-api/src/zones/hub-netplan-render.source.ts'],
  ['HubNomadClient', 'apps/admin-api/src/zctrl-deploy/hub-nomad.client.ts'],
  ['HubNomadClient', 'apps/admin-api/src/zones/zone-nomad-variable-cleanup.service.ts'],
  ['ZoneNomadVariableCleanupService', 'apps/admin-api/src/organizations/organizations.service.ts'],
  ['HubZoneInitClient', 'apps/admin-api/src/zone-init/hub-zone-init.client.ts'],
  ['NetbirdHubClient', 'apps/admin-api/src/netbird/netbird-hub.client.ts'],
  ['RediscloudHubClient', 'apps/admin-api/src/rediscloud/rediscloud-hub.client.ts'],
  ['buildHubNetbirdSetupKeySource', 'apps/admin-api/src/zones/hub-netbird-setup-key.source.ts'],
  ['PluginOperatorGuard', 'packages/plugins/helpdesk-pylon/backend/operator-support.controller.ts'],
  ['requireHelpdeskOperator', 'packages/plugins/helpdesk-pylon/backend/operator-access.ts'],
  ['supportActor', 'packages/plugins/helpdesk-pylon/backend/operator-access.ts'],
  ['admin.helpdesk', 'packages/plugins/helpdesk-pylon/plugin.ts'],
  ['actorEmail', 'packages/plugins/helpdesk-pylon/schemas.ts'],
  ['actorEmail', 'apps/admin-api/src/helpdesk/helpdesk.service.ts'],
  [
    'OperatorLifecycleRequestsService',
    'packages/plugins/operator-lifecycle/backend/lifecycle-requests/operator-lifecycle-requests.service.ts',
  ],
  ['LifecycleRequestsService', 'apps/admin-api/src/lifecycle/lifecycle-requests.service.ts'],
  ['DeviceSecretAuditReadService', 'packages/plugins/operator-secrets/backend/device-secret-audit.service.ts'],
  ['DeviceSecretAccessService', 'apps/api/src/device-secret/device-secret-access.service.ts'],
  ['AdminDeviceSecretsService', 'apps/admin-api/src/device-secrets/device-secrets.service.ts'],
  ['admin.netplan', 'packages/plugins/operator-lifecycle/plugin.ts'],
  ['plugin_commerce', 'apps/admin-api/src/commerce/supplier-billing-onboarding.service.ts'],
  ['PluginOperatorGuard', 'packages/plugins/netbox-identity-map/backend/operator-legacy-identity.controller.ts'],
  ['requireLegacyIdentityOperator', 'packages/plugins/netbox-identity-map/backend/operator-access.ts'],
  ['admin.legacy-identity', 'packages/plugins/netbox-identity-map/plugin.ts'],
  ['QueryError', 'packages/domain-ui/src/components/query-error.tsx'],
  ['submitSafely', 'packages/domain-ui/src/hooks/submit-safely.ts'],
  ['submitSafely', 'apps/admin-web/src/lib/submit-safely.ts'],
  ['useSingleFlight', 'packages/domain-ui/src/hooks/use-single-flight.ts'],
  ['validateTableSearch', 'packages/domain-ui/src/hooks/table-search.ts'],
  ['operatorApi', 'packages/domain-ui/src/hooks/operator-api.ts'],
  ['OperatorOrganizationPicker', 'packages/domain-ui/src/components/operator-organization-picker.tsx'],
  ['useOperatorServers', 'packages/domain-ui/src/hooks/use-operator-servers.ts'],
  ['OperatorServerPicker', 'packages/domain-ui/src/components/operator-server-picker.tsx'],
  ['listOperatorServers', 'packages/api-client/src/contract/baremetal.ts'],
  ['/operator/servers', 'packages/api-client/src/contract/baremetal.ts'],
  ['listForOperator', 'apps/api/src/devices/baremetal.service.ts'],
  ['findOperatorServerPage', 'apps/api/src/devices/baremetal.record.ts'],
  ['composeAdminCatalog', 'apps/admin-api/src/common/bootstrap/__test__/seed-hydra-roles.spec.ts'],
  ['LoadingScreen', 'packages/plugins/lender-device-associations/frontend/pages/dashboard.tsx'],
  ['publicRoutes', 'packages/plugins/bid-ask/frontend/index.ts'],
  ['tableProblems', 'apps/web/src/plugin-host/compile-plugin-routes.tsx'],
  ['rootRedirect', 'apps/web/src/plugin-host/compile-plugin-routes.tsx'],
  ['publicRedirectFromPluginAppMount', 'apps/web/src/plugin-host/public-routes.ts'],
  ['publicPathOfPlugin', 'apps/web/src/plugin-host/public-routes.ts'],
  ['publicPathOfPlugin', 'apps/web/src/plugin-host/mount-plugin-routes.ts'],
  ['publicRedirectFromPluginAppMount', 'apps/web/src/plugin-host/plugin-route-dispatcher.tsx'],
  ['publicRedirectFromPluginAppMount', 'apps/web/src/routes/_app/route.tsx'],
  ['strictNullChecks', 'packages/typescript-config/nestjs.json'],
  ['optionalDependencies', 'apps/api/package.json'],
];

const OBSERVABLE: [string, 'Kept' | 'Gone'][] = [
  ['Stats, chart and table for one organization', 'Kept'],
  ['Organization picker', 'Kept'],
  ['CSV export, 50,000 row limit, `X-Truncated`', 'Kept'],
  ['`admin.analytics:read` and `:export` checks', 'Kept'],
  ['Export log line with the actor', 'Kept'],
  ['Old API paths for an API key', 'Kept'],
  ['502 for a hub error or a malformed row', 'Gone'],
  ['503 for a missing proxy setting', 'Gone'],
  ['Read and export split for an API key', 'Kept'],
  ['Check of an admin SSO link for the owner of a key', 'Gone'],
  ['Lender: list of associations with search, lender filter, unlink and bulk unlink', 'Kept'],
  ['Lender: link form with the organization picker and the server picker', 'Kept'],
  ['Lender: `admin.lender-associations:read`, `:create` and `:delete` checks', 'Kept'],
  ['Lender: four log lines with the actor', 'Kept'],
  ['Lender: old API paths for an API key', 'Kept'],
  ['Lender: nested `device` object on the old list path', 'Gone'],
  ['Lender: 502 for a hub error or a malformed body', 'Gone'],
  ['Lender: 503 for a missing proxy setting', 'Gone'],
  ['Lender: split by action for an API key', 'Kept'],
  ['Lender: check of an admin SSO link for the owner of a key', 'Gone'],
  ['Lender: place of the admin nav entry', 'Gone'],
  ['Bid-ask: list of offers with search, type filter and status filter', 'Kept'],
  ['Bid-ask: forms to create supply, create demand, edit and duplicate an offer', 'Kept'],
  ['Bid-ask: approve, archive and relist with the confirm dialog', 'Kept'],
  ['Bid-ask: `admin.bid-ask:read`, `:create`, `:update` and `:approve` checks', 'Kept'],
  ['Bid-ask: seven log lines with the actor', 'Kept'],
  ['Bid-ask: old API paths for an API key', 'Kept'],
  ['Bid-ask: 502 for a hub error or a malformed body', 'Gone'],
  ['Bid-ask: 503 for a missing proxy setting', 'Gone'],
  ['Bid-ask: split by action for an API key', 'Kept'],
  ['Bid-ask: check of an admin SSO link for the owner of a key', 'Gone'],
  ['Bid-ask: 400 for a contract term with `minNodes` above `maxNodes`', 'Kept'],
  ['Bid-ask: 400 for a negative `contractLengthWeeks` filter', 'Kept'],
  ['Bid-ask: error page for a `duplicateFrom` value that is not a UUID', 'Gone'],
  ['Bid-ask: `filters` field in the list request of the page', 'Gone'],
  ['Bid-ask: admin nav entry that opens in the same tab', 'Gone'],
  ['Legacy identity: NetBox ids of a zone, of its devices and of a device', 'Kept'],
  ['Legacy identity: answer for a soft-deleted zone or device', 'Kept'],
  ['Legacy identity: old API paths for an API key', 'Kept'],
  ['Legacy identity: `admin.zones:read` and `admin.devices:read` checks', 'Gone'],
  ['Legacy identity: 503 while the plugin is not installed', 'Gone'],
  ['Legacy identity: split by key for an API key', 'Gone'],
  ['Legacy identity: check of an admin SSO link for the owner of a key', 'Gone'],
  ['Helpdesk: support status, mute and support channel on the admin paths', 'Kept'],
  ['Helpdesk: `admin.servers` and `admin.organizations` checks for staff', 'Kept'],
  ['Helpdesk: 503 while the plugin is not installed', 'Gone'],
];

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

describe.skipIf(!existsSync(pagePath))('admin domain move docs', () => {
  const page = existsSync(pagePath) ? readFileSync(pagePath, 'utf8') : '';

  it('cites only repo files that exist', () => {
    const cited = [...new Set([...page.matchAll(REPO_PATH)].map(([, path]) => path))];

    expect(cited.length).toBeGreaterThan(15);
    expect(cited.filter((path) => !existsSync(join(repoRoot, path)))).toEqual([]);
  });

  it.each(SYMBOLS)('names %s, which %s holds', (symbol, file) => {
    expect(page).toContain(symbol);
    expect(readFileSync(join(repoRoot, file), 'utf8')).toContain(symbol);
  });

  it.each(OBSERVABLE)('lists the observable item "%s" as %s', (item, state) => {
    expect(page).toMatch(new RegExp(`^\\| ${escaped(item)} +\\| ${state} +\\|`, 'm'));
  });

  it('lists 46 observable items and no other', () => {
    expect(page.match(/^\| .+ \| (Kept|Gone) +\|/gm)).toHaveLength(OBSERVABLE.length);
  });

  it('keeps the picker out of the plugin: no picker route, no data access and no grant', () => {
    const read = (path: string) => readFileSync(join(repoRoot, path), 'utf8');

    expect(page).toContain('A moved domain adds no picker route');
    expect(read('packages/plugins/analytics/contract.ts')).not.toMatch(/operator\/organizations'/);
    expect(read('packages/plugins/analytics/plugin.ts')).not.toContain('dataAccess');
    expect(read('packages/managed-edition/src/hydraos-preset-boss.json')).not.toContain('"analytics"');
  });

  it('holds the diagram of the request path and the diagram of the order of a move', () => {
    expect(page.match(/^```mermaid$/gm)).toHaveLength(2);
    expect(page).toContain('subgraph Before');
    expect(page).toContain('subgraph After');
    expect(page).toContain('6. Cutover');
  });

  it('is linked from the rules of the alias page', () => {
    expect(readFileSync(aliasPagePath, 'utf8')).toContain('docs/architecture/admin-domain-move.md');
  });
});
