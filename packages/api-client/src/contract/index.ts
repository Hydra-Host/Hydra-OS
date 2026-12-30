import { JobType } from '@repo/database/enums';
import { initContract } from '@ts-rest/core';
import { API_PREFIX } from '../version';
import { apiKeysRoutes } from './api-keys';
import { appRoutes } from './app';
import { asnRoutes } from './asn';
import { baremetalRoutes } from './baremetal';
import { bgpRoutes } from './bgp';
import { bmcRequestsRoutes } from './bmc-requests';
import { bootTrailRoutes } from './boot-trail';
import { bulkUpsertRoutes } from './bulk-upsert';
import { cduRoutes } from './cdus';
import { circuitsRoutes } from './circuits';
import { cloudInitTemplatesRoutes } from './cloud-init-templates';
import { commissioningRoutes } from './commissioning';
import { dcimRoutes } from './dcim';
import { dcimZctrlsRoutes } from './dcim-zctrls';
import { deploymentsRoutes } from './deployments';
import { deploymentsProjectsRoutes } from './deployments-projects';
import { deviceAgentRoutes } from './device-agent';
import { deviceModelsRoutes } from './device-models';
import { deviceSecretRoutes } from './device-secrets';
import { deviceTokensRoutes } from './device-tokens';
import { devicesNetplanRoutes } from './devices-netplan';
import { discoveryRunsRoutes } from './discovery-runs';
import { prefixDnsRoutes, zoneDnsRoutes } from './dns';
import { dnsRecordsRoutes } from './dns-records';
import { eventLogRoutes } from './event-log';
import { facilitiesRoutes } from './facilities';
import { gatewaysRoutes } from './gateways';
import { geocodingRoutes } from './geocoding';
import { healthChecksRoutes } from './health-checks';
import { interruptibleEvictionsRoutes } from './interruptible-evictions';
import { inventoryRoutes } from './inventory';
import { ipamRoutes } from './ipam';
import { ipamRolesRoutes } from './ipam-roles';
import { jobLogsRoutes } from './job-logs';
import { jobsRoutes } from './jobs';
import { RESCUE_MODE_MAINTENANCE_GATE, type MaintenanceGatedRouteMap } from './maintenance-gate';
import { manufacturersRoutes } from './manufacturers';
import { notificationsRoutes } from './notifications';
import { operatorMaintenanceRoutes } from './operator-maintenance';
import { organizationSsoRoutes } from './organization-sso';
import { organizationRoutes } from './organizations';
import { patchPanelRoutes } from './patch-panels';
import { pduRoutes } from './pdus';
import { pluginManagementRoutes } from './plugin-management';
import { pluginsRoutes } from './plugins';
import { rackAssignmentsRoutes } from './rack-assignments';
import { rackBrushRoutes } from './rack-brushes';
import { rackRolesRoutes } from './rack-roles';
import { regionsRoutes } from './regions';
import { reservationInvitesRoutes } from './reservation-invites';
import { routerRoutes } from './routers';
import { serviceUsersRoutes } from './service-users';
import { sshkeysRoutes } from './sshkeys';
import { stackRoutes } from './stack';
import { switchRoutes } from './switches';
import { tagsRoutes } from './tags';
import { telemetryRoutes } from './telemetry';
import { usersRoutes } from './users';
import { vlanGroupsRoutes } from './vlan-groups';
import { webhooksRoutes } from './webhooks';
import { zoneCryptoRoutes } from './zone-crypto';
import { zoneLiveOsRoutes } from './zone-live-os';
import { zoneServiceTuningRoutes } from './zone-service-tuning';
import { zoneTelemetrySettingsRoutes } from './zone-telemetry-settings';
import { zonesRoutes } from './zones';

const c = initContract();
const options = { pathPrefix: API_PREFIX, strictStatusCodes: true } as const;

const coreContract = c.router(
  {
    ...apiKeysRoutes,
    ...appRoutes,
    ...asnRoutes,
    ...baremetalRoutes,
    ...bmcRequestsRoutes,
    ...cloudInitTemplatesRoutes,
    ...devicesNetplanRoutes,
    ...bgpRoutes,
  },
  options,
);

const dcimContract = c.router(
  {
    ...dcimRoutes,
    ...dcimZctrlsRoutes,
    ...cduRoutes,
    ...pduRoutes,
    ...switchRoutes,
    ...routerRoutes,
    ...patchPanelRoutes,
    ...rackBrushRoutes,
  },
  options,
);

const infraContract = c.router(
  {
    ...deploymentsRoutes,
    ...deploymentsProjectsRoutes,
    ...deviceModelsRoutes,
    ...manufacturersRoutes,
    ...deviceTokensRoutes,
    ...gatewaysRoutes,
    ...interruptibleEvictionsRoutes,
    ...ipamRolesRoutes,
    ...ipamRoutes,
    ...prefixDnsRoutes,
    ...inventoryRoutes,
    ...commissioningRoutes,
    ...organizationRoutes,
    ...organizationSsoRoutes,
    ...serviceUsersRoutes,
  },
  options,
);

const platformContract = c.router(
  {
    ...zoneDnsRoutes,
    ...zoneLiveOsRoutes,
    ...zoneServiceTuningRoutes,
    ...zoneTelemetrySettingsRoutes,
    ...pluginsRoutes,
    ...pluginManagementRoutes,
    ...geocodingRoutes,
    ...rackRolesRoutes,
    ...rackAssignmentsRoutes,
    ...regionsRoutes,
    ...facilitiesRoutes,
    ...reservationInvitesRoutes,
    ...sshkeysRoutes,
    ...tagsRoutes,
    ...telemetryRoutes,
    ...usersRoutes,
    ...vlanGroupsRoutes,
    ...webhooksRoutes,
    ...eventLogRoutes,
    ...jobLogsRoutes,
    ...jobsRoutes,
    ...deviceSecretRoutes,
    ...notificationsRoutes,
    ...discoveryRunsRoutes,
    ...bootTrailRoutes,
    ...bulkUpsertRoutes,
    ...healthChecksRoutes,
    ...deviceAgentRoutes,
    ...dnsRecordsRoutes,
    ...zoneCryptoRoutes,
    ...zonesRoutes,
    ...operatorMaintenanceRoutes,
  },
  options,
);

const circuitsContract = c.router(circuitsRoutes, options);

const stackContract = c.router(stackRoutes, options);

export type AppContract = typeof coreContract &
  typeof dcimContract &
  typeof infraContract &
  typeof platformContract &
  typeof circuitsContract &
  typeof stackContract;

export const contract: AppContract = {
  ...coreContract,
  ...dcimContract,
  ...infraContract,
  ...platformContract,
  ...circuitsContract,
  ...stackContract,
};

/** Maintenance-gated routes (`maintenanceGatedErrorResponses`, or the named-deployment variant), with the gated actions each handler reaches. */
export const MAINTENANCE_GATED_ROUTES = {
  provisionDevice: [JobType.Provision],
  provisionBaremetalServer: [JobType.Provision],
  reprovisionDeployment: [JobType.Reprovision],
  rebootDeployment: [JobType.Reboot],
  powerCycleDeployment: [JobType.Reboot],
  powerControlDeployment: [JobType.PowerOn, JobType.PowerOff],
  powerServer: [JobType.PowerOn, JobType.PowerOff, JobType.Reboot],
  activateRescueMode: [RESCUE_MODE_MAINTENANCE_GATE],
  deactivateRescueMode: [RESCUE_MODE_MAINTENANCE_GATE],
} as const satisfies MaintenanceGatedRouteMap<keyof AppContract>;

/** The gated routes that also write a deployment name, so they spread `maintenanceGatedNamedDeploymentErrorResponses`. */
export const NAME_WRITING_MAINTENANCE_GATED_ROUTES: ReadonlySet<keyof typeof MAINTENANCE_GATED_ROUTES> = new Set([
  'provisionDevice',
  'provisionBaremetalServer',
  'reprovisionDeployment',
]);

export { commissioningRoutes } from './commissioning';
export type { RouteMetadata, RouteVisibility } from './metadata';
