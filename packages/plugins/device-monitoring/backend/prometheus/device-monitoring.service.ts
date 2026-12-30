import {
  PLUGIN_CONTRACTS,
  PLUGIN_PRISMA_CLIENT,
  PLUGIN_REQUEST_CONTEXT,
  type ContractImplementationEntry,
  type PluginContracts,
  type PluginRequestContext,
} from '@hydrahost/plugin-sdk';
import { BadRequestException, ForbiddenException, Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma, type Device, type PrismaClient } from '@repo/database';
import {
  createPaginationConfig,
  paginateArray,
  paginateQuery,
  type ModelFieldPaths,
  type PaginatedResult,
  type PaginationQuery,
} from '@repo/database/pagination';
import { getErrorMessage } from '@repo/utils';

import { DEVICE_ALIASES_CONTRACT } from '../../aliases';
import { LENDER_DEVICE_ACCESS_CONTRACT } from '../../lender-access';
import type {
  AvailableMetricsResponse,
  MonitorableDevice,
  MonitorableDevicesResponse,
  PrometheusResponse,
} from '../../schemas';
import { activeDeploymentNicknames, deploymentNicknameKeys, resolveNicknameKeys } from './device-display-names';
import type { DeviceMonitoringAdapter, PrometheusQueryParams } from './device-monitoring.types';
import {
  extractPrometheusPath,
  isAllowedPrometheusPath,
  isMatchParamPath,
  isQueryParamPath,
  parsePrometheusTimestampSeconds,
  queryWindowMode,
} from './device-monitoring.utils';
import { deviceLabelValues, HostnameIndex } from './hostname-aliases';
import {
  assertPromqlQueryAllowed,
  canonicalizePromql,
  extractHostnamesFromQuery,
  maxQueryLookbackMs,
  PromqlAccessError,
  type PromqlAccessPolicy,
} from './promql-access-validator';

const MAX_TIME_RANGE_HOURS = 36;
const MAX_TIME_RANGE_MS = MAX_TIME_RANGE_HOURS * 60 * 60 * 1000;
/** Prometheus' default `--query.lookback-delta`: an instant selector reads this far behind its evaluation time. */
const LOOKBACK_DELTA_MS = 5 * 60 * 1000;
const DEVICE_MONITORING_ADAPTER = 'DeviceMonitoringAdapter';
const SAFE_METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const METRIC_NAMES_PAGINATION = { searchableFields: [], defaultPageSize: 100 };
const MONITORABLE_DEVICES_PAGINATION = createPaginationConfig<ModelFieldPaths<Device>>({
  searchableFields: ['name', 'nickname'],
  sortableFields: { name: 'name', nickname: { field: 'nickname', nullsLast: true } },
  defaultSort: [
    { field: 'nickname', direction: 'asc' },
    { field: 'name', direction: 'asc' },
  ],
  defaultPageSize: 20,
});
const MONITORABLE_DEVICE_SELECT = { id: true, name: true, nickname: true };

interface ProxyAccessPolicy extends PromqlAccessPolicy {
  /** Start of the caller's own active deployment per `hostname` label value, for devices it reaches only by renting them. */
  rentalStartMsByHostname: ReadonlyMap<string, number>;
}

interface ProxyAccess {
  hostnames: HostnameIndex;
  policy: ProxyAccessPolicy;
}

interface DeviceCandidate {
  deviceId: string;
  source?: string;
}

interface DeviceMetricsOptions {
  metricNames?: string[];
  startTime?: string;
  endTime?: string;
  step?: string;
}

@Injectable()
export class DeviceMonitoringService {
  private readonly logger = new Logger(DeviceMonitoringService.name);

  constructor(
    @Inject(DEVICE_MONITORING_ADAPTER) private readonly adapter: DeviceMonitoringAdapter,
    @Inject(PLUGIN_PRISMA_CLIENT) private readonly db: PrismaClient,
    @Inject(PLUGIN_REQUEST_CONTEXT) private readonly ctx: PluginRequestContext,
    @Inject(PLUGIN_CONTRACTS) private readonly contracts: PluginContracts,
  ) {}

  async proxyPrometheusQuery(requestUrl: string, queryParams: PrometheusQueryParams): Promise<PrometheusResponse> {
    this.ctx.requirePermission('device', 'read');
    const prometheusPath = extractPrometheusPath(requestUrl);
    if (prometheusPath === null || !isAllowedPrometheusPath(prometheusPath)) {
      throw new BadRequestException('Unrecognized Prometheus path');
    }

    if (prometheusPath === '/label/hostname/values') {
      return this.listAvailableDevices();
    }

    return this.runQuery(prometheusPath, queryParams, await this.buildAccess());
  }

  async queryDeviceMetrics(deviceRef: string, options: DeviceMetricsOptions): Promise<PrometheusResponse> {
    this.ctx.requirePermission('device', 'read');
    const { deviceId, access } = await this.requireDevice(deviceRef);
    return this.queryResolvedDevice(deviceId, access, deviceRef, options);
  }

  async queryDeploymentMetrics(deploymentId: string, options: DeviceMetricsOptions): Promise<PrometheusResponse> {
    this.ctx.requirePermission('device', 'read');
    const { deviceId, access } = await this.requireDeployment(deploymentId);
    return this.queryResolvedDevice(deviceId, access, deviceId, options);
  }

  async getAvailableMetricsForDevice(deviceRef: string): Promise<AvailableMetricsResponse> {
    this.ctx.requirePermission('device', 'read');
    const { deviceId, access } = await this.requireDevice(deviceRef);
    const data = await this.adapter.getAvailableMetricsForDevice(access.hostnames.labelValuesOf(deviceId));
    return { data };
  }

  async listDeviceMetricNames(deviceRef: string, query: PaginationQuery): Promise<PaginatedResult<string>> {
    this.ctx.requirePermission('device', 'read');
    const { data } = await this.getAvailableMetricsForDevice(deviceRef);
    return paginateArray(data, query, METRIC_NAMES_PAGINATION);
  }

  async listDeploymentMetricNames(deploymentId: string, query: PaginationQuery): Promise<PaginatedResult<string>> {
    this.ctx.requirePermission('device', 'read');
    const { deviceId, access } = await this.requireDeployment(deploymentId);
    const data = await this.adapter.getAvailableMetricsForDevice(access.hostnames.labelValuesOf(deviceId));
    return paginateArray(data, query, METRIC_NAMES_PAGINATION);
  }

  private async queryResolvedDevice(
    deviceId: string,
    access: ProxyAccess,
    echo: string,
    options: DeviceMetricsOptions,
  ): Promise<PrometheusResponse> {
    const safeMetricNames = options.metricNames?.filter((n) => SAFE_METRIC_NAME.test(n));
    const prometheusQuery =
      safeMetricNames && safeMetricNames.length > 0
        ? `{hostname=~"${deviceId}",__name__=~"${safeMetricNames.join('|')}"}`
        : `{hostname=~"${deviceId}"}`;

    const queryParams: PrometheusQueryParams = { query: prometheusQuery };
    const isRange = Boolean(options.startTime && options.endTime);
    if (isRange) {
      queryParams.start = options.startTime;
      queryParams.end = options.endTime;
      queryParams.step = options.step || '60s';
    }

    return this.runQuery(isRange ? '/query_range' : '/query', queryParams, access, new Map([[deviceId, echo]]));
  }

  async listMonitorableDevices(): Promise<MonitorableDevicesResponse> {
    this.ctx.requirePermission('device', 'read');
    const devices = await this.db.device.findMany({
      where: await this.monitorableDevicesWhere(),
      select: MONITORABLE_DEVICE_SELECT,
      orderBy: [{ nickname: 'asc' }, { name: 'asc' }],
    });
    return { data: devices };
  }

  async listMonitorableDevicesPage(query: PaginationQuery): Promise<PaginatedResult<MonitorableDevice>> {
    this.ctx.requirePermission('device', 'read');
    return paginateQuery<MonitorableDevice>(this.db.device, query, MONITORABLE_DEVICES_PAGINATION, {
      where: await this.monitorableDevicesWhere(),
      select: MONITORABLE_DEVICE_SELECT,
    });
  }

  private async monitorableDevicesWhere() {
    const organizationId = this.ctx.organizationId;
    return accessibleDevicesWhere(organizationId, await this.lenderDeviceIds(organizationId));
  }

  private async runQuery(
    prometheusPath: string,
    queryParams: PrometheusQueryParams,
    { hostnames, policy }: ProxyAccess,
    echo: ReadonlyMap<string, string> = new Map(),
  ): Promise<PrometheusResponse> {
    const aliasByDeviceId = new Map<string, string>();

    if (isMatchParamPath(prometheusPath)) {
      const raw = queryParams['match[]'];
      const selectors: string[] = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
      if (selectors.length === 0) {
        throw new BadRequestException('no match[] parameter provided');
      }
      const canonicalSelectors = selectors.map((selector) => this.runAccessCheck(() => canonicalizePromql(selector)));
      const resolved = canonicalSelectors.map((selector) => hostnames.resolve(selector));
      const resolvedSelectors = resolved.map((r) => r.selector);
      queryParams['match[]'] = Array.isArray(raw) ? resolvedSelectors : resolvedSelectors[0];
      for (const { selector, aliasByDeviceId: aliases } of resolved) {
        this.runAccessCheck(() => assertPromqlQueryAllowed(selector, policy));
        for (const [deviceId, alias] of aliases) aliasByDeviceId.set(deviceId, alias);
      }
      this.logProvidedAliases(resolved.flatMap((r) => [...r.providedAliases]));

      const queried = resolvedSelectors.flatMap((selector) =>
        extractHostnamesFromQuery(selector, policy.hostnameLabel),
      );
      const rentalStartMs = rentalFloorMs(queried, policy);
      if (rentalStartMs !== null) {
        this.applyRentalWindow(prometheusPath, queryParams, rentalStartMs);
      }
    } else if (isQueryParamPath(prometheusPath)) {
      const query = queryParams.query;
      if (query === undefined) {
        throw new BadRequestException('no query parameter provided');
      }
      if (Array.isArray(query)) {
        throw new BadRequestException('duplicate query parameter is not allowed');
      }

      const canonical = this.runAccessCheck(() => canonicalizePromql(query));
      const resolved = hostnames.resolve(canonical);
      queryParams.query = resolved.selector;
      this.runAccessCheck(() => assertPromqlQueryAllowed(resolved.selector, policy));
      this.logProvidedAliases([...resolved.providedAliases]);
      for (const [deviceId, alias] of resolved.aliasByDeviceId) aliasByDeviceId.set(deviceId, alias);

      const queried = extractHostnamesFromQuery(resolved.selector, policy.hostnameLabel);
      const rentalStartMs = rentalFloorMs(queried, policy);
      if (rentalStartMs !== null) {
        const lookbackMs = Math.max(
          this.runAccessCheck(() => maxQueryLookbackMs(resolved.selector)),
          LOOKBACK_DELTA_MS,
        );
        this.applyRentalWindow(prometheusPath, queryParams, rentalStartMs + lookbackMs);
      }
    }

    for (const [deviceId, alias] of echo) aliasByDeviceId.set(deviceId, alias);
    return this.forward(prometheusPath, queryParams, hostnames, aliasByDeviceId);
  }

  private async requireDevice(deviceRef: string): Promise<{ deviceId: string; access: ProxyAccess }> {
    const candidates = await this.resolveDeviceCandidates(deviceRef);
    if (candidates.length > 0) {
      const access = await this.buildAccess([...new Set(candidates.map((candidate) => candidate.deviceId))]);
      const match = candidates.find((candidate) => access.hostnames.has(candidate.deviceId));
      if (match !== undefined) {
        if (match.source !== undefined) this.logProvidedAliases([[deviceRef, match.source]]);
        return { deviceId: match.deviceId, access };
      }
    }

    if (!UUID.test(deviceRef)) {
      const named = await this.deviceIdsByDeploymentName(deviceRef);
      if (named.length > 0) {
        const access = await this.buildAccess(named);
        const accessible = named.filter((id) => access.hostnames.has(id));
        if (accessible.length > 1) {
          throw new BadRequestException(
            `"${deviceRef}" names ${accessible.length} of your deployments; address the device by its id instead`,
          );
        }
        const [namedId] = accessible;
        if (namedId !== undefined) return { deviceId: namedId, access };
      }
    }

    throw new ForbiddenException(`You do not have access to device ${deviceRef}`);
  }

  private async requireDeployment(deploymentId: string): Promise<{ deviceId: string; access: ProxyAccess }> {
    const deployment = await this.db.deployment.findUnique({
      where: { id: deploymentId.toLowerCase(), endDate: null },
      select: { server: { select: { deviceId: true } } },
    });
    if (deployment) {
      const { deviceId } = deployment.server;
      const access = await this.buildAccess([deviceId]);
      if (access.hostnames.has(deviceId)) return { deviceId, access };
    }
    throw new ForbiddenException(`You do not have access to deployment ${deploymentId}`);
  }

  private async resolveDeviceCandidates(deviceRef: string): Promise<DeviceCandidate[]> {
    if (UUID.test(deviceRef)) return [{ deviceId: deviceRef.toLowerCase() }];
    const [byInternalName, provided] = await Promise.all([
      this.deviceIdByInternalName(deviceRef),
      Promise.all(
        this.aliasProviders().map(async ({ pluginId, implementation }) => {
          const deviceId = await this.fromProvider(pluginId, () => implementation.resolveDevice(deviceRef), null);
          return deviceId === null ? [] : [{ deviceId, source: pluginId }];
        }),
      ),
    ]);
    return [...(byInternalName === null ? [] : [{ deviceId: byInternalName }]), ...provided.flat()];
  }

  private async deviceIdByInternalName(deviceRef: string): Promise<string | null> {
    const rows = await this.db.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "Device" WHERE lower("internalName") = lower(${deviceRef}::text) AND "deletedAt" IS NULL
    `;
    return rows[0]?.id ?? null;
  }

  private aliasProviders(): readonly ContractImplementationEntry<typeof DEVICE_ALIASES_CONTRACT>[] {
    return this.contracts.all(DEVICE_ALIASES_CONTRACT);
  }

  private async providedLabelValues(deviceIds: readonly string[]): Promise<Map<string, Map<string, string>>> {
    const sourcesByDevice = new Map<string, Map<string, string>>();
    if (deviceIds.length === 0) return sourcesByDevice;
    const results = await Promise.all(
      this.aliasProviders().map(async ({ pluginId, implementation }) => ({
        pluginId,
        values: await this.fromProvider(pluginId, () => implementation.labelValues(deviceIds), new Map()),
      })),
    );
    for (const { pluginId, values } of results) {
      for (const [deviceId, aliases] of values) {
        const sources = sourcesByDevice.get(deviceId) ?? new Map<string, string>();
        for (const alias of aliases) if (!sources.has(alias)) sources.set(alias, pluginId);
        sourcesByDevice.set(deviceId, sources);
      }
    }
    return sourcesByDevice;
  }

  private async fromProvider<T>(pluginId: string, read: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await read();
    } catch (error) {
      this.logger.warn(`Device alias provider ${pluginId} failed: ${getErrorMessage(error)}`);
      return fallback;
    }
  }

  private async deviceIdsByDeploymentName(deviceRef: string): Promise<string[]> {
    const name = deviceRef.trim().toLowerCase();
    const deployments = await this.db.deployment.findMany({
      where: { customerId: this.ctx.organizationId, endDate: null },
      select: { nickname: true, server: { select: { deviceId: true } } },
    });
    const owners = deployments.map((deployment) => {
      const keys = deploymentNicknameKeys(deployment.nickname);
      return {
        deviceId: deployment.server.deviceId,
        exact: keys ? [keys.exact] : [],
        slugs: keys?.slug ? [keys.slug] : [],
      };
    });
    // The same resolver as the PromQL HostnameIndex, so both paths rank exact names above slugs identically.
    return [...(resolveNicknameKeys(owners).devicesByKey.get(name) ?? [])];
  }

  private async buildAccess(deviceIds?: readonly string[]): Promise<ProxyAccess> {
    const organizationId = this.ctx.organizationId;
    const lenderIds = await this.lenderDeviceIds(organizationId);
    const lenderIdSet = new Set(lenderIds);
    const accessible = accessibleDevicesWhere(organizationId, lenderIds);
    const devices = await this.db.device.findMany({
      where: deviceIds === undefined ? accessible : { ...accessible, id: { in: [...deviceIds] } },
      select: {
        id: true,
        internalName: true,
        supplierId: true,
        server: {
          select: {
            deployments: {
              where: { customerId: organizationId, endDate: null },
              select: { startDate: true, nickname: true },
            },
          },
        },
      },
    });
    const provided = await this.providedLabelValues(devices.map((device) => device.id));

    const rentalStartMsByHostname = new Map<string, number>();
    const hostnames = new HostnameIndex(
      devices.map((device) => {
        const aliasSources = provided.get(device.id) ?? new Map<string, string>();
        const labelValues = deviceLabelValues(device.id, device.internalName, [...aliasSources.keys()]);

        // A lender association is operator-granted and carries supplier-level telemetry visibility,
        // so it outranks a rental the caller happens to hold on the same device.
        if (device.supplierId !== organizationId && !lenderIdSet.has(device.id)) {
          const startTimes = (device.server?.deployments ?? []).map((d) => new Date(d.startDate).getTime());
          if (startTimes.length > 0) {
            const rentalStartMs = Math.max(...startTimes);
            // The rental bound must hold under every name the device is addressed by.
            for (const value of labelValues) rentalStartMsByHostname.set(value, rentalStartMs);
          }
        }

        const nicknames = activeDeploymentNicknames(device.server?.deployments ?? []);
        return { deviceId: device.id, labelValues, nicknames, aliasSources };
      }),
    );

    return { hostnames, policy: { allowedHostnames: hostnames.labelValues, rentalStartMsByHostname } };
  }

  private async forward(
    prometheusPath: string,
    queryParams: PrometheusQueryParams,
    hostnames: HostnameIndex,
    aliasByDeviceId: ReadonlyMap<string, string>,
  ): Promise<PrometheusResponse> {
    this.clampTimeRange(queryParams);
    const response = await this.adapter.proxyPrometheusQuery(prometheusPath, queryParams);
    hostnames.relabel(response, aliasByDeviceId);
    return response;
  }

  private logProvidedAliases(aliases: Iterable<readonly [string, string]>): void {
    const byProvider = new Map<string, Set<string>>();
    for (const [alias, pluginId] of aliases) {
      const set = byProvider.get(pluginId) ?? new Set<string>();
      set.add(alias);
      byProvider.set(pluginId, set);
    }
    for (const [pluginId, values] of byProvider) {
      this.logger.log(`Resolved ${pluginId} aliases for org ${this.ctx.organizationId}: ${[...values].join(', ')}`);
    }
  }

  private runAccessCheck<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (err instanceof PromqlAccessError) {
        throw new BadRequestException(err.message);
      }
      throw err;
    }
  }

  /** Narrows the request so its earliest evaluation timestamp is at or after `earliestEvalMs`. */
  private applyRentalWindow(prometheusPath: string, queryParams: PrometheusQueryParams, earliestEvalMs: number): void {
    const mode = queryWindowMode(prometheusPath);
    if (mode === null) return;
    const earliestEvalSeconds = Math.ceil(earliestEvalMs / 1000);

    if (mode === 'instant') {
      const time =
        queryParams.time === undefined ? Date.now() / 1000 : parsePrometheusTimestampSeconds(queryParams.time);
      if (time !== null && time >= earliestEvalSeconds) return;
      queryParams.time = earliestEvalSeconds.toString();
      return;
    }

    const start = parsePrometheusTimestampSeconds(queryParams.start);
    if (start !== null && start >= earliestEvalSeconds) return;
    const end = parsePrometheusTimestampSeconds(queryParams.end);
    if (end !== null && end < earliestEvalSeconds) {
      throw new BadRequestException('Requested window predates your rental of the devices it selects');
    }
    queryParams.start = earliestEvalSeconds.toString();
  }

  private clampTimeRange(queryParams: PrometheusQueryParams): void {
    const startSeconds = parsePrometheusTimestampSeconds(queryParams.start);
    const endSeconds = parsePrometheusTimestampSeconds(queryParams.end);
    if (startSeconds === null || endSeconds === null) return;
    const endMs = endSeconds * 1000;
    if (endMs - startSeconds * 1000 > MAX_TIME_RANGE_MS) {
      queryParams.start = Math.floor((endMs - MAX_TIME_RANGE_MS) / 1000).toString();
    }
  }

  private async listAvailableDevices(): Promise<{ status: 'success'; data: string[] }> {
    const organizationId = this.ctx.organizationId;
    const lenderIds = await this.lenderDeviceIds(organizationId);
    const devices = await this.db.device.findMany({
      where: accessibleDevicesWhere(organizationId, lenderIds),
      select: { id: true },
    });
    return { status: 'success', data: devices.map((d) => d.id) };
  }

  private async lenderDeviceIds(organizationId: string): Promise<string[]> {
    const lender = this.contracts.get(LENDER_DEVICE_ACCESS_CONTRACT);
    return lender ? [...(await lender.deviceIdsForOrganization(organizationId))] : [];
  }
}

function accessibleDevicesWhere(organizationId: string, lenderIds: string[]): Prisma.DeviceWhereInput {
  return {
    deletedAt: null,
    OR: [
      { supplierId: organizationId },
      { server: { deployments: { some: { customerId: organizationId, endDate: null } } } },
      ...(lenderIds.length > 0 ? [{ id: { in: lenderIds } }] : []),
    ],
  };
}

/** Latest rental start among the selected devices the caller merely rents, or null when it rents none of them. */
function rentalFloorMs(hostnames: string[], policy: ProxyAccessPolicy): number | null {
  let floor: number | null = null;
  for (const hostname of hostnames) {
    const startMs = policy.rentalStartMsByHostname.get(hostname);
    if (startMs === undefined) continue;
    if (floor === null || startMs > floor) floor = startMs;
  }
  return floor;
}

export { DEVICE_MONITORING_ADAPTER, LOOKBACK_DELTA_MS };
