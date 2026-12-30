import { PLUGIN_CONTRACTS, PLUGIN_PRISMA_CLIENT, PLUGIN_REQUEST_CONTEXT } from '@hydrahost/plugin-sdk';
import { createManagedTestRequestContext } from '@hydrahost/plugin-sdk/nest';
import { BadRequestException, ForbiddenException, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DEVICE_MONITORING_ADAPTER, DeviceMonitoringService, LOOKBACK_DELTA_MS } from '../device-monitoring.service';
import { CONTROL_CHARACTER_SEPARATORS, SECOND_SELECTOR } from './fixtures/thanos-bypass-cases';

const ORG_ID = 'org-caller-1';
const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_DEVICE_ID = '22222222-2222-4222-8222-222222222222';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const INTERNAL_NAME = 'GPU-0001-aaaaa';
const LEGACY_NETBOX_ID = 123;
const LABEL_VALUES = `${DEVICE_ID}|${LEGACY_NETBOX_ID}|${INTERNAL_NAME}`;

async function makeService(
  aliasesByDevice: Record<string, string[]> = {},
  permissions: readonly string[] = ['device:read'],
) {
  const prisma = {
    device: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
    },
    deployment: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    $queryRaw: vi.fn().mockResolvedValue([]),
  };
  const context = createManagedTestRequestContext({ organizationId: ORG_ID, permissions: new Set(permissions) });
  const requirePermission = vi.spyOn(context, 'requirePermission');
  const adapter = {
    isConfigured: vi.fn().mockReturnValue(true),
    proxyPrometheusQuery: vi.fn().mockResolvedValue({ status: 'success', data: { resultType: 'vector', result: [] } }),
    getAvailableMetricsForDevice: vi.fn().mockResolvedValue([]),
  };

  const aliases = {
    resolveDevice: vi.fn((identifier: string) =>
      Promise.resolve(Object.entries(aliasesByDevice).find(([, values]) => values.includes(identifier))?.[0] ?? null),
    ),
    labelValues: vi.fn((deviceIds: readonly string[]) =>
      Promise.resolve(
        new Map(deviceIds.flatMap((id) => (aliasesByDevice[id] === undefined ? [] : [[id, aliasesByDevice[id]]]))),
      ),
    ),
  };
  const lender = { deviceIdsForOrganization: vi.fn().mockResolvedValue([]) };
  const contracts = {
    all: vi.fn().mockReturnValue([{ pluginId: 'netbox-identity-map', implementation: aliases }]),
    get: vi.fn((id: string) => (id === 'lender-device-associations/device-access/v1' ? lender : undefined)),
  };

  const moduleRef = await Test.createTestingModule({
    providers: [
      DeviceMonitoringService,
      { provide: DEVICE_MONITORING_ADAPTER, useValue: adapter },
      { provide: PLUGIN_PRISMA_CLIENT, useValue: prisma },
      { provide: PLUGIN_REQUEST_CONTEXT, useValue: context },
      { provide: PLUGIN_CONTRACTS, useValue: contracts },
    ],
  }).compile();
  const service = moduleRef.get(DeviceMonitoringService);

  return { service, prisma, adapter, aliases, contracts, lender, requirePermission };
}

describe('DeviceMonitoringService.listAvailableDevices (via hostname labels)', () => {
  let service: DeviceMonitoringService;
  let prisma: Awaited<ReturnType<typeof makeService>>['prisma'];
  let contracts: Awaited<ReturnType<typeof makeService>>['contracts'];
  let lender: Awaited<ReturnType<typeof makeService>>['lender'];

  beforeEach(async () => {
    ({ service, prisma, contracts, lender } = await makeService());
  });

  it('returns device UUIDs for the caller org and includes lender ids', async () => {
    lender.deviceIdsForOrganization.mockResolvedValue([DEVICE_ID]);
    prisma.device.findMany.mockResolvedValue([{ id: DEVICE_ID }]);

    const result = await service.proxyPrometheusQuery('/device-monitoring/prometheus/api/v1/label/hostname/values', {});

    expect(lender.deviceIdsForOrganization).toHaveBeenCalledWith(ORG_ID);
    expect(prisma.device.findMany).toHaveBeenCalledWith({
      where: {
        deletedAt: null,
        OR: [
          { supplierId: ORG_ID },
          { server: { deployments: { some: { customerId: ORG_ID, endDate: null } } } },
          { id: { in: [DEVICE_ID] } },
        ],
      },
      select: { id: true },
    });
    expect(result).toEqual({ status: 'success', data: [DEVICE_ID] });
  });

  it('returns an empty hostname list when the org has no accessible devices', async () => {
    prisma.device.findMany.mockResolvedValue([]);

    const result = await service.proxyPrometheusQuery('/device-monitoring/prometheus/api/v1/label/hostname/values', {});

    expect(result).toEqual({ status: 'success', data: [] });
  });

  it('treats a missing lender provider as no lender associations', async () => {
    contracts.get.mockReturnValue(undefined);
    prisma.device.findMany.mockResolvedValue([]);

    const result = await service.proxyPrometheusQuery('/device-monitoring/prometheus/api/v1/label/hostname/values', {});

    expect(result).toEqual({ status: 'success', data: [] });
    expect(prisma.device.findMany).toHaveBeenCalledWith({
      where: {
        deletedAt: null,
        OR: [{ supplierId: ORG_ID }, { server: { deployments: { some: { customerId: ORG_ID, endDate: null } } } }],
      },
      select: { id: true },
    });
  });

  it('fails the request when the lender provider throws', async () => {
    lender.deviceIdsForOrganization.mockRejectedValue(new Error('connection refused'));
    prisma.device.findMany.mockResolvedValue([]);

    await expect(
      service.proxyPrometheusQuery('/device-monitoring/prometheus/api/v1/label/hostname/values', {}),
    ).rejects.toThrow('connection refused');
  });
});

describe('DeviceMonitoringService.proxyPrometheusQuery ACL and allowed paths', () => {
  const QUERY_URL = '/device-monitoring/prometheus/api/v1/query_range';
  const HOSTNAME_QUERY = `{hostname="${DEVICE_ID}"}`;
  const ORIGINAL_START = '1700000000';
  const ORIGINAL_END = '1700003600';

  let service: DeviceMonitoringService;
  let prisma: Awaited<ReturnType<typeof makeService>>['prisma'];
  let adapter: Awaited<ReturnType<typeof makeService>>['adapter'];
  let lender: Awaited<ReturnType<typeof makeService>>['lender'];

  beforeEach(async () => {
    ({ service, prisma, adapter, lender } = await makeService());
  });

  function allowlistDevices(
    devices: Array<{ id: string; supplierId: string; deploymentStarts?: Date[] }>,
    options: { lenderIds?: string[] } = {},
  ) {
    lender.deviceIdsForOrganization.mockResolvedValue(options.lenderIds ?? []);
    prisma.device.findMany.mockResolvedValue(
      devices.map((device) => ({
        id: device.id,
        supplierId: device.supplierId,
        server: { deployments: (device.deploymentStarts ?? []).map((startDate) => ({ startDate })) },
      })),
    );
  }

  it('rejects unrecognized Prometheus paths without forwarding', async () => {
    await expect(
      service.proxyPrometheusQuery('/device-monitoring/prometheus/api/v1/admin/delete', { query: HOSTNAME_QUERY }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });

  it('rejects /series with no match[] without forwarding', async () => {
    allowlistDevices([{ id: DEVICE_ID, supplierId: 'org-supplier' }]);
    await expect(
      service.proxyPrometheusQuery('/device-monitoring/prometheus/api/v1/series', {}),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });

  it('rejects a query targeting a hostname the caller does not own', async () => {
    allowlistDevices([{ id: DEVICE_ID, supplierId: 'org-supplier' }]);
    await expect(
      service.proxyPrometheusQuery(QUERY_URL, { query: `{hostname="${OTHER_DEVICE_ID}"}` }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });

  it.each(['/status/buildinfo', '/metadata'])(
    'rejects %s with BadRequestException and does not call the adapter',
    async (path) => {
      await expect(
        service.proxyPrometheusQuery(`/device-monitoring/prometheus/api/v1${path}`, {}),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
    },
  );

  it('reads the rental window from the caller own active deployment only', async () => {
    allowlistDevices([{ id: DEVICE_ID, supplierId: 'org-supplier' }]);

    await service.proxyPrometheusQuery(QUERY_URL, { query: HOSTNAME_QUERY });

    expect(prisma.device.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          server: {
            select: {
              deployments: {
                where: { customerId: ORG_ID, endDate: null },
                select: { startDate: true, nickname: true },
              },
            },
          },
        }),
      }),
    );
  });

  it('does not clamp start/end for a lender (not an active customer)', async () => {
    allowlistDevices([{ id: DEVICE_ID, supplierId: 'org-supplier' }], { lenderIds: [DEVICE_ID] });

    const queryParams = { query: HOSTNAME_QUERY, start: ORIGINAL_START, end: ORIGINAL_END };
    await service.proxyPrometheusQuery(QUERY_URL, queryParams);

    expect(lender.deviceIdsForOrganization).toHaveBeenCalledWith(ORG_ID);
    expect(queryParams.start).toBe(ORIGINAL_START);
    expect(queryParams.end).toBe(ORIGINAL_END);
    expect(adapter.proxyPrometheusQuery).toHaveBeenCalled();
  });

  it('does not clamp a lender org that also rents the device', async () => {
    allowlistDevices([{ id: DEVICE_ID, supplierId: 'org-supplier', deploymentStarts: [new Date()] }], {
      lenderIds: [DEVICE_ID],
    });

    const queryParams = { query: HOSTNAME_QUERY, start: ORIGINAL_START, end: ORIGINAL_END };
    await service.proxyPrometheusQuery(QUERY_URL, queryParams);

    expect(queryParams.start).toBe(ORIGINAL_START);
    expect(queryParams.end).toBe(ORIGINAL_END);
  });

  it('narrows start to the rental window and leaves the requested end alone', async () => {
    const now = Date.now();
    const rentalStart = new Date(now - 2 * HOUR_MS);
    allowlistDevices([{ id: DEVICE_ID, supplierId: 'org-supplier', deploymentStarts: [rentalStart] }]);

    const end = String(Math.floor(now / 1000));
    const queryParams = { query: HOSTNAME_QUERY, start: String(Math.floor((now - 3 * HOUR_MS) / 1000)), end };
    await service.proxyPrometheusQuery(QUERY_URL, queryParams);

    expect(queryParams.start).toBe(String(Math.ceil((rentalStart.getTime() + LOOKBACK_DELTA_MS) / 1000)));
    expect(queryParams.end).toBe(end);
  });

  it('leaves a start already inside the rental window untouched', async () => {
    const now = Date.now();
    const rentalStart = new Date(now - 10 * HOUR_MS);
    allowlistDevices([{ id: DEVICE_ID, supplierId: 'org-supplier', deploymentStarts: [rentalStart] }]);

    const start = String(Math.floor((now - 2 * HOUR_MS) / 1000));
    const queryParams = { query: HOSTNAME_QUERY, start, end: String(Math.floor(now / 1000)) };
    await service.proxyPrometheusQuery(QUERY_URL, queryParams);

    expect(queryParams.start).toBe(start);
  });

  it('clamps a scientific-notation window that exceeds 36 hours', async () => {
    allowlistDevices([{ id: DEVICE_ID, supplierId: 'org-supplier' }]);

    const end = 1.700144e9;
    const queryParams = { query: HOSTNAME_QUERY, start: '1.7e9', end: String(end) };
    await service.proxyPrometheusQuery(QUERY_URL, queryParams);

    expect(queryParams.start).toBe(String(Math.floor((end * 1000 - 36 * 60 * 60 * 1000) / 1000)));
  });

  it('does not apply the deployment-window clamp for the supplier org', async () => {
    allowlistDevices([{ id: DEVICE_ID, supplierId: ORG_ID, deploymentStarts: [new Date(Date.now() - 2 * HOUR_MS)] }]);

    const queryParams = { query: HOSTNAME_QUERY, start: ORIGINAL_START, end: ORIGINAL_END };
    await service.proxyPrometheusQuery(QUERY_URL, queryParams);

    expect(queryParams.start).toBe(ORIGINAL_START);
    expect(queryParams.end).toBe(ORIGINAL_END);
  });

  it('clamps a supplier query that exceeds 36 hours', async () => {
    allowlistDevices([{ id: DEVICE_ID, supplierId: ORG_ID }]);

    const end = 1.700144e9;
    const queryParams = { query: HOSTNAME_QUERY, start: '1.7e9', end: String(end) };
    await service.proxyPrometheusQuery(QUERY_URL, queryParams);

    expect(queryParams.start).toBe(String(Math.floor((end * 1000 - 36 * 60 * 60 * 1000) / 1000)));
  });
});

describe('DeviceMonitoringService.proxyPrometheusQuery canonical query text', () => {
  const BASE_URL = '/device-monitoring/prometheus/api/v1';
  const ALLOWED = `up{hostname="${DEVICE_ID}"}`;

  let service: DeviceMonitoringService;
  let prisma: Awaited<ReturnType<typeof makeService>>['prisma'];
  let adapter: Awaited<ReturnType<typeof makeService>>['adapter'];

  const forwarded = (): Record<string, unknown> => {
    const call = adapter.proxyPrometheusQuery.mock.calls.at(-1);
    if (!call) throw new Error('proxyPrometheusQuery was not called');
    return call[1];
  };

  beforeEach(async () => {
    ({ service, prisma, adapter } = await makeService());
    prisma.device.findMany.mockResolvedValue([
      { id: DEVICE_ID, supplierId: ORG_ID, internalName: null, server: { deployments: [] } },
    ]);
  });

  describe.each(CONTROL_CHARACTER_SEPARATORS)('with $name in the query', ({ separator }) => {
    const refused = `${ALLOWED} #${separator}${SECOND_SELECTOR}`;

    it.each(['query', 'query_range', 'query_exemplars', 'format_query'])(
      'refuses control characters on /%s',
      async (path) => {
        await expect(service.proxyPrometheusQuery(`${BASE_URL}/${path}`, { query: refused })).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
      },
    );

    it.each(['series', 'labels'])('refuses control characters in match[] on /%s', async (path) => {
      await expect(
        service.proxyPrometheusQuery(`${BASE_URL}/${path}`, { 'match[]': [ALLOWED, refused] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.proxyPrometheusQuery(`${BASE_URL}/${path}`, { 'match[]': refused }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
    });
  });

  it('refuses an unterminated string without forwarding', async () => {
    await expect(
      service.proxyPrometheusQuery(`${BASE_URL}/query`, { query: `${ALLOWED} + "tail` }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });

  it('forwards the canonical query text', async () => {
    await service.proxyPrometheusQuery(`${BASE_URL}/query`, { query: `${ALLOWED} # note\n` });
    expect(forwarded()['query']).toBe(ALLOWED);

    await service.proxyPrometheusQuery(`${BASE_URL}/query_range`, {
      query: `# lead\nsum(${ALLOWED}) # tail`,
      start: '1700000000',
      end: '1700003600',
    });
    expect(forwarded()['query']).toBe(`sum(${ALLOWED})`);
  });

  it('forwards a CRLF query as LF', async () => {
    await service.proxyPrometheusQuery(`${BASE_URL}/query`, { query: `sum(\r\n${ALLOWED}\r\n)` });
    expect(forwarded()['query']).toBe(`sum(\n${ALLOWED}\n)`);
  });

  it('forwards the canonical match[] text', async () => {
    await service.proxyPrometheusQuery(`${BASE_URL}/series`, { 'match[]': [`${ALLOWED} # a\n`, `# b\n${ALLOWED}`] });
    expect(forwarded()['match[]']).toEqual([ALLOWED, ALLOWED]);
  });

  describe('rental clamp with a commented range', () => {
    const rentedFor = (days: number) => {
      const startDate = new Date(Date.now() - days * DAY_MS);
      prisma.device.findMany.mockResolvedValue([
        {
          id: DEVICE_ID,
          supplierId: 'org-supplier',
          internalName: null,
          server: { deployments: [{ customerId: ORG_ID, endDate: null, startDate }] },
        },
      ]);
      return startDate;
    };
    const query = `sum_over_time(${ALLOWED}[7d]) # note\n`;

    it('narrows start by the range the comment sits next to', async () => {
      const deploymentStart = rentedFor(10);
      const earliestMs = deploymentStart.getTime() + 7 * DAY_MS;
      const queryParams = {
        query,
        start: String(Math.floor((earliestMs - 20 * HOUR_MS) / 1000)),
        end: String(Math.floor((earliestMs + 10 * HOUR_MS) / 1000)),
      };
      await service.proxyPrometheusQuery(`${BASE_URL}/query_range`, queryParams);

      expect(forwarded()['query']).toBe(`sum_over_time(${ALLOWED}[7d])`);
      expect(queryParams.start).toBe(String(Math.ceil(earliestMs / 1000)));
    });

    it('refuses a window that ends before the range fits the rental', async () => {
      rentedFor(1);
      await expect(
        service.proxyPrometheusQuery(`${BASE_URL}/query_range`, {
          query,
          start: String(Math.floor((Date.now() - DAY_MS) / 1000)),
          end: String(Math.floor(Date.now() / 1000)),
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
    });
  });
});

describe('DeviceMonitoringService.proxyPrometheusQuery device hostname aliases', () => {
  const QUERY_URL = '/device-monitoring/prometheus/api/v1/query_range';
  const SERIES_URL = '/device-monitoring/prometheus/api/v1/series';

  let service: DeviceMonitoringService;
  let prisma: Awaited<ReturnType<typeof makeService>>['prisma'];
  let adapter: Awaited<ReturnType<typeof makeService>>['adapter'];
  let aliases: Awaited<ReturnType<typeof makeService>>['aliases'];
  let contracts: Awaited<ReturnType<typeof makeService>>['contracts'];

  const accessible = {
    id: DEVICE_ID,
    supplierId: ORG_ID,
    internalName: INTERNAL_NAME,
    server: { deployments: [] },
  };
  const forwarded = (): Record<string, unknown> => {
    const call = adapter.proxyPrometheusQuery.mock.calls.at(-1);
    if (!call) throw new Error('proxyPrometheusQuery was not called');
    return call[1];
  };
  const series = (hostname: string) => ({ metric: { __name__: 'up', hostname }, values: [] });

  beforeEach(async () => {
    ({ service, prisma, adapter, aliases, contracts } = await makeService({
      [DEVICE_ID]: [String(LEGACY_NETBOX_ID)],
      'device-other-org': ['456'],
    }));
    prisma.device.findMany.mockResolvedValue([accessible]);
    prisma.device.findUnique.mockResolvedValue(accessible);
  });

  it('asks the device-alias providers for the label values of the devices the caller can see', async () => {
    await service.proxyPrometheusQuery(QUERY_URL, { query: `up{hostname="${LEGACY_NETBOX_ID}"}` });

    expect(contracts.all).toHaveBeenCalledWith('device-monitoring/device-aliases/v1');
    expect(aliases.labelValues).toHaveBeenCalledWith([DEVICE_ID]);
  });

  it('logs which provider resolved the alias a caller used', async () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

    await service.proxyPrometheusQuery(QUERY_URL, { query: `up{hostname="${LEGACY_NETBOX_ID}"}` });

    expect(log).toHaveBeenCalledWith(`Resolved netbox-identity-map aliases for org ${ORG_ID}: ${LEGACY_NETBOX_ID}`);
    log.mockRestore();
  });

  it('answers for the core names alone when no device-alias provider is installed', async () => {
    contracts.all.mockReturnValue([]);

    await expect(
      service.proxyPrometheusQuery(QUERY_URL, { query: `up{hostname="${LEGACY_NETBOX_ID}"}` }),
    ).rejects.toThrow(`You do not have access to device "${LEGACY_NETBOX_ID}".`);
    await service.proxyPrometheusQuery(QUERY_URL, { query: `up{hostname="${DEVICE_ID}"}` });
    expect(forwarded().query).toBe(`up{hostname=~"${DEVICE_ID}|${INTERNAL_NAME}"}`);
  });

  it('queries every label value of a legacy id and answers with that id', async () => {
    adapter.proxyPrometheusQuery.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [series('123'), series(DEVICE_ID), series(INTERNAL_NAME)] },
    });

    const result = await service.proxyPrometheusQuery(QUERY_URL, { query: 'up{hostname="123"}' });

    expect(forwarded().query).toBe(`up{hostname=~"${LABEL_VALUES}"}`);
    expect(result).toEqual({
      status: 'success',
      data: { resultType: 'matrix', result: [series('123'), series('123'), series('123')] },
    });
  });

  it('finds series still labelled with the NetBox id for a uuid query and relabels back to the uuid', async () => {
    adapter.proxyPrometheusQuery.mockResolvedValue({
      status: 'success',
      data: { resultType: 'vector', result: [{ metric: { hostname: '123' }, value: [1, '1'] }] },
    });

    const result = await service.proxyPrometheusQuery(QUERY_URL, { query: `up{hostname="${DEVICE_ID}"}` });

    expect(forwarded().query).toBe(`up{hostname=~"${LABEL_VALUES}"}`);
    expect(result).toEqual({
      status: 'success',
      data: { resultType: 'vector', result: [{ metric: { hostname: DEVICE_ID }, value: [1, '1'] }] },
    });
  });

  describe('active deployment nicknames', () => {
    const rented = (id: string, nickname: string | null) => ({
      id,
      supplierId: 'org-supplier',
      internalName: null,
      server: { deployments: nickname === null ? [] : [{ startDate: new Date(Date.now() - HOUR_MS), nickname }] },
    });

    it.each(['my-box', 'MY-BOX'])(
      'rewrites hostname="%s" to the device the caller rents under that name and relabels its series',
      async (alias) => {
        prisma.device.findMany.mockResolvedValue([rented(DEVICE_ID, 'my-box')]);
        adapter.proxyPrometheusQuery.mockResolvedValue({
          status: 'success',
          data: { resultType: 'matrix', result: [series(DEVICE_ID), series(String(LEGACY_NETBOX_ID))] },
        });

        const result = await service.proxyPrometheusQuery(QUERY_URL, { query: `{hostname="${alias}"}` });

        expect(forwarded().query).toBe(`{hostname=~"${DEVICE_ID}|${LEGACY_NETBOX_ID}"}`);
        expect(result).toEqual({
          status: 'success',
          data: { resultType: 'matrix', result: [series(alias), series(alias)] },
        });
      },
    );

    it('reads only the caller organization active deployments for nicknames', async () => {
      prisma.device.findMany.mockResolvedValue([rented(DEVICE_ID, 'my-box')]);

      await service.proxyPrometheusQuery(QUERY_URL, { query: '{hostname="my-box"}' });

      expect(prisma.device.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            server: {
              select: {
                deployments: {
                  where: { customerId: ORG_ID, endDate: null },
                  select: { startDate: true, nickname: true },
                },
              },
            },
          }),
        }),
      );
    });

    it('does not resolve a nickname another organization gave a device the caller can see', async () => {
      // The caller supplies OTHER_DEVICE_ID; another org rents it as my-box, so the org-scoped read returns no deployment.
      prisma.device.findMany.mockResolvedValue([
        rented(DEVICE_ID, 'my-box'),
        { ...rented(OTHER_DEVICE_ID, null), supplierId: ORG_ID },
      ]);

      await service.proxyPrometheusQuery(QUERY_URL, { query: '{hostname="my-box"}' });

      expect(forwarded().query).toBe(`{hostname=~"${DEVICE_ID}|${LEGACY_NETBOX_ID}"}`);
    });
  });

  it('rejects a legacy id mapped to another org device exactly like an unknown id', async () => {
    const mapped = service.proxyPrometheusQuery(QUERY_URL, { query: 'up{hostname="456"}' });
    await expect(mapped).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.proxyPrometheusQuery(QUERY_URL, { query: 'up{hostname="456"}' })).rejects.toThrow(
      'You do not have access to device "456".',
    );

    await expect(service.proxyPrometheusQuery(QUERY_URL, { query: 'up{hostname="999"}' })).rejects.toThrow(
      'You do not have access to device "999".',
    );
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });

  it('does not let an accessible legacy id carry an inaccessible one through a regex', async () => {
    await expect(service.proxyPrometheusQuery(QUERY_URL, { query: 'up{hostname=~"123|456"}' })).rejects.toThrow(
      'You do not have access to device "456".',
    );
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });

  it('resolves every match[] selector on match paths and relabels the series back', async () => {
    adapter.proxyPrometheusQuery.mockResolvedValue({
      status: 'success',
      data: [{ __name__: 'up', hostname: '123' }],
    });

    const result = await service.proxyPrometheusQuery(SERIES_URL, {
      'match[]': ['up{hostname="123"}', `node_load1{hostname="${DEVICE_ID}"}`],
    });

    expect(forwarded()['match[]']).toEqual([
      `up{hostname=~"${LABEL_VALUES}"}`,
      `node_load1{hostname=~"${LABEL_VALUES}"}`,
    ]);
    expect(result).toEqual({ status: 'success', data: [{ __name__: 'up', hostname: DEVICE_ID }] });
  });

  it('rejects a match[] legacy id of another org', async () => {
    await expect(service.proxyPrometheusQuery(SERIES_URL, { 'match[]': 'up{hostname="456"}' })).rejects.toThrow(
      'You do not have access to device "456".',
    );
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });

  it('applies the rental window to the resolved device whichever alias names it', async () => {
    const deploymentStart = new Date(Date.now() - 60 * 60 * 1000);
    const deployed = {
      ...accessible,
      supplierId: 'org-supplier',
      server: { deployments: [{ customerId: ORG_ID, endDate: null, startDate: deploymentStart }] },
    };
    prisma.device.findMany.mockResolvedValue([deployed]);

    const earliestStart = String(Math.ceil((deploymentStart.getTime() + LOOKBACK_DELTA_MS) / 1000));
    for (const hostname of ['123', DEVICE_ID, INTERNAL_NAME]) {
      const queryParams = {
        query: `up{hostname="${hostname}"}`,
        start: String(Math.floor(deploymentStart.getTime() / 1000) - 7200),
        end: String(Math.floor(Date.now() / 1000)),
      };
      await service.proxyPrometheusQuery(QUERY_URL, queryParams);

      expect(queryParams.start).toBe(earliestStart);
    }
  });

  it('skips a failing device-alias provider and logs it', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    aliases.labelValues.mockRejectedValue(new Error('relation does not exist'));

    const result = await service.proxyPrometheusQuery(QUERY_URL, { query: `up{hostname="${DEVICE_ID}"}` });

    expect(forwarded().query).toBe(`up{hostname=~"${DEVICE_ID}|${INTERNAL_NAME}"}`);
    expect(result).toEqual({ status: 'success', data: { resultType: 'vector', result: [] } });
    expect(warn).toHaveBeenCalledWith('Device alias provider netbox-identity-map failed: relation does not exist');
    warn.mockRestore();
  });

  it('lists available metrics across every label value of the device', async () => {
    const getAvailableMetricsForDevice = vi.fn().mockResolvedValue(['up']);
    Object.assign(adapter, { getAvailableMetricsForDevice });

    await expect(service.getAvailableMetricsForDevice(DEVICE_ID)).resolves.toEqual({ data: ['up'] });
    expect(getAvailableMetricsForDevice).toHaveBeenCalledWith([DEVICE_ID, '123', INTERNAL_NAME]);
  });
});

describe('DeviceMonitoringService device routes identifier lookup', () => {
  const UNKNOWN_NETBOX_ID = '999';

  let service: DeviceMonitoringService;
  let prisma: Awaited<ReturnType<typeof makeService>>['prisma'];
  let adapter: Awaited<ReturnType<typeof makeService>>['adapter'];
  let aliases: Awaited<ReturnType<typeof makeService>>['aliases'];

  const accessible = {
    id: DEVICE_ID,
    supplierId: ORG_ID,
    internalName: INTERNAL_NAME,
    server: { deployments: [] },
  };
  const forwarded = (): [string, Record<string, unknown>] => {
    const call = adapter.proxyPrometheusQuery.mock.calls.at(-1);
    if (!call) throw new Error('proxyPrometheusQuery was not called');
    return [call[0], call[1]];
  };

  beforeEach(async () => {
    ({ service, prisma, adapter, aliases } = await makeService({ [DEVICE_ID]: [String(LEGACY_NETBOX_ID)] }));
    prisma.device.findMany.mockResolvedValue([accessible]);
    prisma.$queryRaw.mockImplementation((query: TemplateStringsArray, ...values: unknown[]) => {
      const byInternalName =
        query.join('?').includes('lower("internalName")') &&
        typeof values[0] === 'string' &&
        values[0].toLowerCase() === INTERNAL_NAME.toLowerCase();
      return Promise.resolve(byInternalName ? [{ id: DEVICE_ID }] : []);
    });
  });

  it.each([DEVICE_ID, DEVICE_ID.toUpperCase(), String(LEGACY_NETBOX_ID), INTERNAL_NAME, INTERNAL_NAME.toLowerCase()])(
    'queries every label value of the device addressed as %s',
    async (deviceRef) => {
      await service.queryDeviceMetrics(deviceRef, {});

      expect(prisma.device.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            deletedAt: null,
            OR: [{ supplierId: ORG_ID }, { server: { deployments: { some: { customerId: ORG_ID, endDate: null } } } }],
            id: { in: [DEVICE_ID] },
          },
        }),
      );
      expect(forwarded()).toEqual(['/query', { query: `{hostname=~"${LABEL_VALUES}"}` }]);
    },
  );

  it.each([DEVICE_ID, String(LEGACY_NETBOX_ID), INTERNAL_NAME.toLowerCase()])(
    'labels every returned series with the identifier the caller sent (%s)',
    async (deviceRef) => {
      adapter.proxyPrometheusQuery.mockResolvedValue({
        status: 'success',
        data: {
          resultType: 'matrix',
          result: [
            { metric: { __name__: 'up', hostname: String(LEGACY_NETBOX_ID) }, values: [] },
            { metric: { __name__: 'up', hostname: INTERNAL_NAME }, values: [] },
            { metric: { __name__: 'up', hostname: DEVICE_ID }, values: [] },
          ],
        },
      });

      const response = await service.queryDeviceMetrics(deviceRef, {});

      expect(response.data).toEqual({
        resultType: 'matrix',
        result: [
          { metric: { __name__: 'up', hostname: deviceRef }, values: [] },
          { metric: { __name__: 'up', hostname: deviceRef }, values: [] },
          { metric: { __name__: 'up', hostname: deviceRef }, values: [] },
        ],
      });
    },
  );

  it('runs a range query filtered to the safe metric names', async () => {
    await service.queryDeviceMetrics(String(LEGACY_NETBOX_ID), {
      metricNames: ['ipmi_temp', 'bad-name'],
      startTime: '1700000000',
      endTime: '1700003600',
    });

    expect(forwarded()).toEqual([
      '/query_range',
      {
        query: `{hostname=~"${LABEL_VALUES}",__name__=~"ipmi_temp"}`,
        start: '1700000000',
        end: '1700003600',
        step: '60s',
      },
    ]);
  });

  it('applies the caller rental window to a device addressed by netbox id', async () => {
    const rentalStartMs = Date.now() - 2 * HOUR_MS;
    prisma.device.findMany.mockResolvedValue([
      { ...accessible, supplierId: 'org-supplier', server: { deployments: [{ startDate: new Date(rentalStartMs) }] } },
    ]);

    await service.queryDeviceMetrics(String(LEGACY_NETBOX_ID), {
      startTime: String(Math.floor((rentalStartMs - 4 * HOUR_MS) / 1000)),
      endTime: String(Math.floor(Date.now() / 1000)),
    });

    expect(forwarded()[1].start).toBe(String(Math.ceil((rentalStartMs + LOOKBACK_DELTA_MS) / 1000)));
  });

  it.each([UNKNOWN_NETBOX_ID, '99999999999', 'no-such-device', OTHER_DEVICE_ID])(
    'rejects the unknown identifier %s exactly like an inaccessible device',
    async (deviceRef) => {
      prisma.device.findMany.mockResolvedValue([]);

      const error = await service.queryDeviceMetrics(deviceRef, {}).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(ForbiddenException);
      expect(error).toHaveProperty('message', `You do not have access to device ${deviceRef}`);
      expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
    },
  );

  it('forbids a known device the caller cannot monitor', async () => {
    prisma.device.findMany.mockResolvedValue([]);

    await expect(service.queryDeviceMetrics(String(LEGACY_NETBOX_ID), {})).rejects.toThrow(
      `You do not have access to device ${LEGACY_NETBOX_ID}`,
    );
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });

  it('refuses an alias and logs why when its provider fails', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    aliases.resolveDevice.mockRejectedValue(new Error('schema does not exist'));

    await expect(service.queryDeviceMetrics(String(LEGACY_NETBOX_ID), {})).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.device.findMany).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('Device alias provider netbox-identity-map failed: schema does not exist');
    warn.mockRestore();
  });

  it('logs which provider resolved the identifier a caller sent', async () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

    await service.queryDeviceMetrics(String(LEGACY_NETBOX_ID), {});

    expect(aliases.resolveDevice).toHaveBeenCalledWith(String(LEGACY_NETBOX_ID));
    expect(log).toHaveBeenCalledWith(`Resolved netbox-identity-map aliases for org ${ORG_ID}: ${LEGACY_NETBOX_ID}`);
    log.mockRestore();
  });

  it.each(['Web Server 01', 'web-server-01', 'WEB-SERVER-01'])(
    'resolves the caller deployment named or hostnamed %s',
    async (deviceRef) => {
      prisma.deployment.findMany.mockResolvedValue([{ nickname: 'Web Server 01', server: { deviceId: DEVICE_ID } }]);
      adapter.proxyPrometheusQuery.mockResolvedValue({
        status: 'success',
        data: {
          resultType: 'vector',
          result: [{ metric: { __name__: 'up', hostname: INTERNAL_NAME }, value: [0, '1'] }],
        },
      });

      const response = await service.queryDeviceMetrics(deviceRef, {});

      expect(prisma.deployment.findMany).toHaveBeenCalledWith({
        where: { customerId: ORG_ID, endDate: null },
        select: { nickname: true, server: { select: { deviceId: true } } },
      });
      expect(forwarded()).toEqual(['/query', { query: `{hostname=~"${LABEL_VALUES}"}` }]);
      expect(response.data).toEqual({
        resultType: 'vector',
        result: [{ metric: { __name__: 'up', hostname: deviceRef }, value: [0, '1'] }],
      });
    },
  );

  it('prefers a netbox id over a deployment of the same name', async () => {
    prisma.deployment.findMany.mockResolvedValue([
      { nickname: String(LEGACY_NETBOX_ID), server: { deviceId: OTHER_DEVICE_ID } },
    ]);

    await service.queryDeviceMetrics(String(LEGACY_NETBOX_ID), {});

    expect(prisma.deployment.findMany).not.toHaveBeenCalled();
    expect(prisma.device.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { in: [DEVICE_ID] } }) }),
    );
  });

  it('falls back to a deployment whose name looks like a netbox id', async () => {
    prisma.deployment.findMany.mockResolvedValue([{ nickname: UNKNOWN_NETBOX_ID, server: { deviceId: DEVICE_ID } }]);

    await service.queryDeviceMetrics(UNKNOWN_NETBOX_ID, {});

    expect(forwarded()).toEqual(['/query', { query: `{hostname=~"${LABEL_VALUES}"}` }]);
  });

  it('rejects a name shared by several of the caller deployments', async () => {
    prisma.deployment.findMany.mockResolvedValue([
      { nickname: 'worker', server: { deviceId: DEVICE_ID } },
      { nickname: 'Worker', server: { deviceId: OTHER_DEVICE_ID } },
    ]);
    prisma.device.findMany.mockResolvedValue([accessible, { ...accessible, id: OTHER_DEVICE_ID, internalName: null }]);

    await expect(service.queryDeviceMetrics('worker', {})).rejects.toBeInstanceOf(BadRequestException);
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });

  it('rejects a slug that two differently named deployments share', async () => {
    prisma.deployment.findMany.mockResolvedValue([
      { nickname: 'My Box', server: { deviceId: DEVICE_ID } },
      { nickname: 'my_box', server: { deviceId: OTHER_DEVICE_ID } },
    ]);
    prisma.device.findMany.mockResolvedValue([accessible, { ...accessible, id: OTHER_DEVICE_ID, internalName: null }]);

    await expect(service.queryDeviceMetrics('my-box', {})).rejects.toBeInstanceOf(BadRequestException);
  });

  it('resolves a name held exactly by one deployment over a slug of another deployment name', async () => {
    prisma.deployment.findMany.mockResolvedValue([
      { nickname: 'My Box', server: { deviceId: OTHER_DEVICE_ID } },
      { nickname: 'my-box', server: { deviceId: DEVICE_ID } },
    ]);
    // Both devices accessible, so merging the exact and slug ranks would surface as a 400, not a false pass.
    prisma.device.findMany.mockResolvedValue([accessible, { ...accessible, id: OTHER_DEVICE_ID, internalName: null }]);

    await service.queryDeviceMetrics('my-box', {});

    expect(forwarded()).toEqual(['/query', { query: `{hostname=~"${LABEL_VALUES}"}` }]);
  });

  it('never resolves a uuid through deployment names', async () => {
    prisma.device.findMany.mockResolvedValue([]);
    prisma.deployment.findMany.mockResolvedValue([{ nickname: OTHER_DEVICE_ID, server: { deviceId: DEVICE_ID } }]);

    await expect(service.queryDeviceMetrics(OTHER_DEVICE_ID, {})).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.deployment.findMany).not.toHaveBeenCalled();
  });

  it('lists available metrics for a device addressed by netbox id across every label value', async () => {
    adapter.getAvailableMetricsForDevice.mockResolvedValue(['ipmi_temp', 'up']);

    await expect(service.getAvailableMetricsForDevice(String(LEGACY_NETBOX_ID))).resolves.toEqual({
      data: ['ipmi_temp', 'up'],
    });
    expect(adapter.getAvailableMetricsForDevice).toHaveBeenCalledWith([
      DEVICE_ID,
      String(LEGACY_NETBOX_ID),
      INTERNAL_NAME,
    ]);
  });

  it('forbids available metrics for an inaccessible device without asking Thanos', async () => {
    prisma.device.findMany.mockResolvedValue([]);

    await expect(service.getAvailableMetricsForDevice(INTERNAL_NAME)).rejects.toBeInstanceOf(ForbiddenException);
    expect(adapter.getAvailableMetricsForDevice).not.toHaveBeenCalled();
  });
});

describe('DeviceMonitoringService deployment and paginated metric routes', () => {
  const DEPLOYMENT_ID = '33333333-3333-4333-8333-333333333333';

  let service: DeviceMonitoringService;
  let prisma: Awaited<ReturnType<typeof makeService>>['prisma'];
  let adapter: Awaited<ReturnType<typeof makeService>>['adapter'];

  const accessible = {
    id: DEVICE_ID,
    supplierId: ORG_ID,
    internalName: INTERNAL_NAME,
    server: { deployments: [] },
  };
  const forwarded = (): [string, Record<string, unknown>] => {
    const call = adapter.proxyPrometheusQuery.mock.calls.at(-1);
    if (!call) throw new Error('proxyPrometheusQuery was not called');
    return [call[0], call[1]];
  };

  beforeEach(async () => {
    ({ service, prisma, adapter } = await makeService({ [DEVICE_ID]: [String(LEGACY_NETBOX_ID)] }));
    prisma.device.findMany.mockResolvedValue([accessible]);
    prisma.deployment.findUnique.mockResolvedValue({ server: { deviceId: DEVICE_ID } });
  });

  it('queries the device of an active deployment and labels its series with the device id', async () => {
    adapter.proxyPrometheusQuery.mockResolvedValue({
      status: 'success',
      data: {
        resultType: 'vector',
        result: [{ metric: { __name__: 'up', hostname: INTERNAL_NAME }, value: [0, '1'] }],
      },
    });

    const response = await service.queryDeploymentMetrics(DEPLOYMENT_ID.toUpperCase(), {});

    expect(prisma.deployment.findUnique).toHaveBeenCalledWith({
      where: { id: DEPLOYMENT_ID, endDate: null },
      select: { server: { select: { deviceId: true } } },
    });
    expect(prisma.device.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { in: [DEVICE_ID] } }) }),
    );
    expect(forwarded()).toEqual(['/query', { query: `{hostname=~"${LABEL_VALUES}"}` }]);
    expect(response.data).toEqual({
      resultType: 'vector',
      result: [{ metric: { __name__: 'up', hostname: DEVICE_ID }, value: [0, '1'] }],
    });
  });

  it('applies the caller rental window to a deployment query', async () => {
    const rentalStartMs = Date.now() - 2 * HOUR_MS;
    prisma.device.findMany.mockResolvedValue([
      { ...accessible, supplierId: 'org-supplier', server: { deployments: [{ startDate: new Date(rentalStartMs) }] } },
    ]);

    await service.queryDeploymentMetrics(DEPLOYMENT_ID, {
      startTime: String(Math.floor((rentalStartMs - 4 * HOUR_MS) / 1000)),
      endTime: String(Math.floor(Date.now() / 1000)),
    });

    expect(forwarded()[1].start).toBe(String(Math.ceil((rentalStartMs + LOOKBACK_DELTA_MS) / 1000)));
  });

  it('rejects an unknown or ended deployment without asking Thanos', async () => {
    prisma.deployment.findUnique.mockResolvedValue(null);

    await expect(service.queryDeploymentMetrics(DEPLOYMENT_ID, {})).rejects.toThrow(
      new ForbiddenException(`You do not have access to deployment ${DEPLOYMENT_ID}`),
    );
    expect(prisma.device.findMany).not.toHaveBeenCalled();
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });

  it('rejects a deployment whose device the caller cannot monitor', async () => {
    prisma.device.findMany.mockResolvedValue([]);

    await expect(service.queryDeploymentMetrics(DEPLOYMENT_ID, {})).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.listDeploymentMetricNames(DEPLOYMENT_ID, {})).rejects.toBeInstanceOf(ForbiddenException);
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
    expect(adapter.getAvailableMetricsForDevice).not.toHaveBeenCalled();
  });

  it('pages the metric names of a device addressed by netbox id', async () => {
    adapter.getAvailableMetricsForDevice.mockResolvedValue(['a', 'b', 'c']);

    await expect(service.listDeviceMetricNames(String(LEGACY_NETBOX_ID), { page: 2, pageSize: 2 })).resolves.toEqual({
      data: ['c'],
      meta: { page: 2, pageSize: 2, totalItems: 3, totalPages: 2 },
    });
    expect(adapter.getAvailableMetricsForDevice).toHaveBeenCalledWith([
      DEVICE_ID,
      String(LEGACY_NETBOX_ID),
      INTERNAL_NAME,
    ]);
  });

  it('pages the metric names of a deployment 100 at a time by default', async () => {
    const names = Array.from({ length: 150 }, (_, i) => `metric_${String(i).padStart(3, '0')}`);
    adapter.getAvailableMetricsForDevice.mockResolvedValue(names);

    const page = await service.listDeploymentMetricNames(DEPLOYMENT_ID, {});

    expect(page.data).toEqual(names.slice(0, 100));
    expect(page.meta).toEqual({ page: 1, pageSize: 100, totalItems: 150, totalPages: 2 });
  });
});

describe('DeviceMonitoringService.listMonitorableDevices', () => {
  let service: DeviceMonitoringService;
  let prisma: Awaited<ReturnType<typeof makeService>>['prisma'];

  beforeEach(async () => {
    ({ service, prisma } = await makeService());
  });

  it('returns accessible devices with display names', async () => {
    prisma.device.findMany.mockResolvedValue([{ id: DEVICE_ID, name: 'rack-1', nickname: 'GPU box' }]);

    await expect(service.listMonitorableDevices()).resolves.toEqual({
      data: [{ id: DEVICE_ID, name: 'rack-1', nickname: 'GPU box' }],
    });
    expect(prisma.device.findMany).toHaveBeenCalledWith({
      where: {
        deletedAt: null,
        OR: [{ supplierId: ORG_ID }, { server: { deployments: { some: { customerId: ORG_ID, endDate: null } } } }],
      },
      select: { id: true, name: true, nickname: true },
      orderBy: [{ nickname: 'asc' }, { name: 'asc' }],
    });
  });
});

describe('DeviceMonitoringService.listMonitorableDevicesPage', () => {
  let service: DeviceMonitoringService;
  let prisma: Awaited<ReturnType<typeof makeService>>['prisma'];

  beforeEach(async () => {
    ({ service, prisma } = await makeService());
  });

  it('pages and searches only the devices the caller can monitor', async () => {
    prisma.device.findMany.mockResolvedValue([{ id: DEVICE_ID, name: 'rack-1', nickname: 'GPU box' }]);
    prisma.device.count.mockResolvedValue(21);

    const page = await service.listMonitorableDevicesPage({ page: 2, pageSize: 20, search: 'gpu' });

    expect(page).toEqual({
      data: [{ id: DEVICE_ID, name: 'rack-1', nickname: 'GPU box' }],
      meta: { page: 2, pageSize: 20, totalItems: 21, totalPages: 2 },
    });
    const [args] = prisma.device.findMany.mock.calls[0] ?? [];
    expect(args).toMatchObject({
      select: { id: true, name: true, nickname: true },
      skip: 20,
      take: 20,
    });
    expect(JSON.stringify(args.where)).toContain(ORG_ID);
    expect(JSON.stringify(args.where)).toContain('"deletedAt":null');
    expect(JSON.stringify(args.where)).toContain('gpu');
    expect(prisma.device.count).toHaveBeenCalledWith({ where: args.where });
    expect(args.orderBy).toEqual([{ nickname: { sort: 'asc', nulls: 'last' } }, { name: 'asc' }, { id: 'asc' }]);
  });

  it('sorts by the requested column first, then the default columns and the id tiebreak', async () => {
    prisma.device.findMany.mockResolvedValue([]);
    prisma.device.count.mockResolvedValue(0);

    await service.listMonitorableDevicesPage({ page: 1, pageSize: 20, sort: 'name:desc' });

    const [args] = prisma.device.findMany.mock.calls[0] ?? [];
    expect(args.orderBy).toEqual([{ name: 'desc' }, { nickname: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }]);
  });
});

describe('DeviceMonitoringService.proxyPrometheusQuery rental window', () => {
  const RANGE_URL = '/device-monitoring/prometheus/api/v1/query_range';
  const INSTANT_URL = '/device-monitoring/prometheus/api/v1/query';
  const SERIES_URL = '/device-monitoring/prometheus/api/v1/series';

  let service: DeviceMonitoringService;
  let prisma: Awaited<ReturnType<typeof makeService>>['prisma'];
  let adapter: Awaited<ReturnType<typeof makeService>>['adapter'];

  beforeEach(async () => {
    ({ service, prisma, adapter } = await makeService());
  });

  function rent(devices: Array<{ id: string; rentalStartMs?: number; supplierId?: string }>) {
    prisma.device.findMany.mockResolvedValue(
      devices.map((device) => ({
        id: device.id,
        supplierId: device.supplierId ?? 'org-supplier',
        server: {
          deployments: device.rentalStartMs === undefined ? [] : [{ startDate: new Date(device.rentalStartMs) }],
        },
      })),
    );
  }

  function earliestEvalSeconds(rentalStartMs: number, lookbackMs: number): string {
    return String(Math.ceil((rentalStartMs + Math.max(lookbackMs, LOOKBACK_DELTA_MS)) / 1000));
  }

  it('clamps a multi-device selection to the newest rental among the devices it names', async () => {
    const now = Date.now();
    const olderRental = now - 10 * HOUR_MS;
    const newerRental = now - 3 * HOUR_MS;
    rent([
      { id: DEVICE_ID, rentalStartMs: olderRental },
      { id: OTHER_DEVICE_ID, rentalStartMs: newerRental },
    ]);

    const queryParams = {
      query: `metric{hostname=~"${DEVICE_ID}|${OTHER_DEVICE_ID}"}`,
      start: String(Math.floor((now - DAY_MS) / 1000)),
      end: String(Math.floor(now / 1000)),
    };
    await service.proxyPrometheusQuery(RANGE_URL, queryParams);

    expect(queryParams.start).toBe(earliestEvalSeconds(newerRental, 0));
  });

  it('clamps a query mixing a rented device with a supplied one to the rental start', async () => {
    const now = Date.now();
    const rentalStart = now - 3 * HOUR_MS;
    rent([
      { id: DEVICE_ID, rentalStartMs: rentalStart },
      { id: OTHER_DEVICE_ID, supplierId: ORG_ID },
    ]);

    const queryParams = {
      query: `metric{hostname=~"${DEVICE_ID}|${OTHER_DEVICE_ID}"}`,
      start: String(Math.floor((now - DAY_MS) / 1000)),
      end: String(Math.floor(now / 1000)),
    };
    await service.proxyPrometheusQuery(RANGE_URL, queryParams);

    expect(queryParams.start).toBe(earliestEvalSeconds(rentalStart, 0));
  });

  it('pushes start forward by an offset so the shifted window stays inside the rental', async () => {
    const now = Date.now();
    const rentalStart = now - 31 * DAY_MS;
    rent([{ id: DEVICE_ID, rentalStartMs: rentalStart }]);

    const queryParams = {
      query: `metric{hostname="${DEVICE_ID}"} offset 30d`,
      start: String(Math.floor(rentalStart / 1000)),
      end: String(Math.floor(now / 1000)),
    };
    await service.proxyPrometheusQuery(RANGE_URL, queryParams);

    expect(queryParams.start).toBe(earliestEvalSeconds(rentalStart, 30 * DAY_MS));
  });

  it('pushes start forward by a range-vector duration', async () => {
    const now = Date.now();
    const rentalStart = now - 31 * DAY_MS;
    rent([{ id: DEVICE_ID, rentalStartMs: rentalStart }]);

    const queryParams = {
      query: `max_over_time(metric{hostname="${DEVICE_ID}"}[30d])`,
      start: String(Math.floor(rentalStart / 1000)),
      end: String(Math.floor(now / 1000)),
    };
    await service.proxyPrometheusQuery(RANGE_URL, queryParams);

    expect(queryParams.start).toBe(earliestEvalSeconds(rentalStart, 30 * DAY_MS));
  });

  it('adds a subquery range to the inner range-vector range', async () => {
    const now = Date.now();
    const rentalStart = now - 31 * DAY_MS;
    rent([{ id: DEVICE_ID, rentalStartMs: rentalStart }]);

    const queryParams = {
      query: `max_over_time(rate(metric{hostname="${DEVICE_ID}"}[5m])[30d:1m])`,
      start: String(Math.floor(rentalStart / 1000)),
      end: String(Math.floor(now / 1000)),
    };
    await service.proxyPrometheusQuery(RANGE_URL, queryParams);

    expect(queryParams.start).toBe(earliestEvalSeconds(rentalStart, 30 * DAY_MS + 5 * 60 * 1000));
  });

  it('rejects the @ modifier on a rented device without forwarding', async () => {
    const now = Date.now();
    rent([{ id: DEVICE_ID, rentalStartMs: now - 2 * HOUR_MS }]);

    await expect(
      service.proxyPrometheusQuery(RANGE_URL, {
        query: `metric{hostname="${DEVICE_ID}"} @ 1600000000`,
        start: String(Math.floor((now - HOUR_MS) / 1000)),
        end: String(Math.floor(now / 1000)),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });

  it('allows the @ modifier on a device the caller supplies', async () => {
    const now = Date.now();
    rent([{ id: DEVICE_ID, supplierId: ORG_ID }]);

    await service.proxyPrometheusQuery(RANGE_URL, {
      query: `metric{hostname="${DEVICE_ID}"} @ 1600000000`,
      start: String(Math.floor((now - HOUR_MS) / 1000)),
      end: String(Math.floor(now / 1000)),
    });

    expect(adapter.proxyPrometheusQuery).toHaveBeenCalled();
  });

  it('clamps an instant query asking for a time before the rental started', async () => {
    const now = Date.now();
    const rentalStart = now - 2 * HOUR_MS;
    rent([{ id: DEVICE_ID, rentalStartMs: rentalStart }]);

    const queryParams = {
      query: `metric{hostname="${DEVICE_ID}"}`,
      time: String(Math.floor((now - 10 * HOUR_MS) / 1000)),
    };
    await service.proxyPrometheusQuery(INSTANT_URL, queryParams);

    expect(queryParams.time).toBe(earliestEvalSeconds(rentalStart, 0));
  });

  it('leaves an instant query time inside the rental untouched', async () => {
    const now = Date.now();
    rent([{ id: DEVICE_ID, rentalStartMs: now - 10 * HOUR_MS }]);

    const time = String(Math.floor((now - HOUR_MS) / 1000));
    const queryParams = { query: `metric{hostname="${DEVICE_ID}"}`, time };
    await service.proxyPrometheusQuery(INSTANT_URL, queryParams);

    expect(queryParams.time).toBe(time);
  });

  it('pins an instant query with no time when its range vector reaches past the rental start', async () => {
    const now = Date.now();
    const rentalStart = now - DAY_MS;
    rent([{ id: DEVICE_ID, rentalStartMs: rentalStart }]);

    const queryParams: { query: string; time?: string } = {
      query: `max_over_time(metric{hostname="${DEVICE_ID}"}[30d])`,
    };
    await service.proxyPrometheusQuery(INSTANT_URL, queryParams);

    expect(queryParams.time).toBe(earliestEvalSeconds(rentalStart, 30 * DAY_MS));
  });

  it('floors the start of a /series lookup at the rental start', async () => {
    const now = Date.now();
    const rentalStart = now - 2 * HOUR_MS;
    rent([{ id: DEVICE_ID, rentalStartMs: rentalStart }]);

    const queryParams = {
      'match[]': `{hostname="${DEVICE_ID}"}`,
      start: String(Math.floor((now - DAY_MS) / 1000)),
      end: String(Math.floor(now / 1000)),
    };
    await service.proxyPrometheusQuery(SERIES_URL, queryParams);

    expect(queryParams.start).toBe(String(Math.ceil(rentalStart / 1000)));
  });

  it('rejects a window that ends before the rental started', async () => {
    const now = Date.now();
    rent([{ id: DEVICE_ID, rentalStartMs: now - HOUR_MS }]);

    await expect(
      service.proxyPrometheusQuery(RANGE_URL, {
        query: `metric{hostname="${DEVICE_ID}"}`,
        start: '1700000000',
        end: '1700003600',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });

  it('rejects a range vector longer than the rental when the window cannot be narrowed', async () => {
    const now = Date.now();
    rent([{ id: DEVICE_ID, rentalStartMs: now - 2 * DAY_MS }]);

    await expect(
      service.proxyPrometheusQuery(RANGE_URL, {
        query: `max_over_time(metric{hostname="${DEVICE_ID}"}[30d])`,
        start: String(Math.floor((now - DAY_MS) / 1000)),
        end: String(Math.floor(now / 1000)),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });

  it('leaves an ISO-8601 start already inside the rental window untouched', async () => {
    const now = Date.now();
    const rentalStart = now - 10 * HOUR_MS;
    rent([{ id: DEVICE_ID, rentalStartMs: rentalStart }]);

    const start = new Date(now - 2 * HOUR_MS).toISOString();
    const queryParams = { query: `metric{hostname="${DEVICE_ID}"}`, start, end: new Date(now).toISOString() };
    await service.proxyPrometheusQuery(RANGE_URL, queryParams);

    expect(queryParams.start).toBe(start);
  });

  it('narrows an ISO-8601 start that predates the rental', async () => {
    const now = Date.now();
    const rentalStart = now - 2 * HOUR_MS;
    rent([{ id: DEVICE_ID, rentalStartMs: rentalStart }]);

    const queryParams = {
      query: `metric{hostname="${DEVICE_ID}"}`,
      start: new Date(now - DAY_MS).toISOString(),
      end: new Date(now).toISOString(),
    };
    await service.proxyPrometheusQuery(RANGE_URL, queryParams);

    expect(queryParams.start).toBe(earliestEvalSeconds(rentalStart, 0));
  });

  it('rejects an ISO-8601 window that ends before the rental started', async () => {
    const now = Date.now();
    rent([{ id: DEVICE_ID, rentalStartMs: now - HOUR_MS }]);

    await expect(
      service.proxyPrometheusQuery(RANGE_URL, {
        query: `metric{hostname="${DEVICE_ID}"}`,
        start: new Date(now - 3 * DAY_MS).toISOString(),
        end: new Date(now - 2 * DAY_MS).toISOString(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });

  it('clamps an ISO-8601 instant time that predates the rental', async () => {
    const now = Date.now();
    const rentalStart = now - 2 * HOUR_MS;
    rent([{ id: DEVICE_ID, rentalStartMs: rentalStart }]);

    const queryParams = {
      query: `metric{hostname="${DEVICE_ID}"}`,
      time: new Date(now - 10 * HOUR_MS).toISOString(),
    };
    await service.proxyPrometheusQuery(INSTANT_URL, queryParams);

    expect(queryParams.time).toBe(earliestEvalSeconds(rentalStart, 0));
  });

  it('caps an ISO-8601 window at 36 hours for a device the caller supplies', async () => {
    const now = Date.now();
    rent([{ id: DEVICE_ID, supplierId: ORG_ID }]);

    const end = new Date(now).toISOString();
    const queryParams = {
      query: `metric{hostname="${DEVICE_ID}"}`,
      start: new Date(now - 5 * DAY_MS).toISOString(),
      end,
    };
    await service.proxyPrometheusQuery(RANGE_URL, queryParams);

    expect(queryParams.start).toBe(String(Math.floor((Date.parse(end) - 36 * HOUR_MS) / 1000)));
  });

  it('sets a start a range query omitted rather than forwarding an unbounded window', async () => {
    const now = Date.now();
    const rentalStart = now - 2 * HOUR_MS;
    rent([{ id: DEVICE_ID, rentalStartMs: rentalStart }]);

    const queryParams: { query: string; start?: string; end: string } = {
      query: `metric{hostname="${DEVICE_ID}"}`,
      end: String(Math.floor(now / 1000)),
    };
    await service.proxyPrometheusQuery(RANGE_URL, queryParams);

    expect(queryParams.start).toBe(earliestEvalSeconds(rentalStart, 0));
  });
});

describe('DeviceMonitoringService per-device and per-deployment reads without device:read', () => {
  const DEPLOYMENT_ID = '33333333-3333-4333-8333-333333333333';
  const NO_PERMISSION = 'You do not have permission to perform this action';
  const PAGE = { page: 1, limit: 10 };

  const reads: Array<[string, (service: DeviceMonitoringService) => Promise<unknown>]> = [
    ['queryDeviceMetrics', (service) => service.queryDeviceMetrics(DEVICE_ID, {})],
    ['queryDeploymentMetrics', (service) => service.queryDeploymentMetrics(DEPLOYMENT_ID, {})],
    ['getAvailableMetricsForDevice', (service) => service.getAvailableMetricsForDevice(DEVICE_ID)],
    ['listDeviceMetricNames', (service) => service.listDeviceMetricNames(DEVICE_ID, PAGE)],
    ['listDeploymentMetricNames', (service) => service.listDeploymentMetricNames(DEPLOYMENT_ID, PAGE)],
  ];

  it.each(reads)('%s rejects a caller without device:read before any lookup', async (_name, read) => {
    const { service, prisma, adapter, contracts } = await makeService({}, ['dcim:read', 'deployment:read']);

    await expect(read(service)).rejects.toThrow(new ForbiddenException(NO_PERMISSION));

    expect(prisma.device.findUnique).not.toHaveBeenCalled();
    expect(prisma.device.findMany).not.toHaveBeenCalled();
    expect(prisma.deployment.findUnique).not.toHaveBeenCalled();
    expect(prisma.deployment.findMany).not.toHaveBeenCalled();
    expect(contracts.all).not.toHaveBeenCalled();
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
    expect(adapter.getAvailableMetricsForDevice).not.toHaveBeenCalled();
  });
});

describe('DeviceMonitoringService device read permission', () => {
  const PROXY_URL = '/device-monitoring/prometheus/api/v1/query';
  const reads = [
    ['listMonitorableDevices', (service: DeviceMonitoringService) => service.listMonitorableDevices()],
    [
      'listMonitorableDevicesPage',
      (service: DeviceMonitoringService) => service.listMonitorableDevicesPage({ page: 1, pageSize: 20 }),
    ],
    [
      'proxyPrometheusQuery',
      (service: DeviceMonitoringService) => service.proxyPrometheusQuery(PROXY_URL, { query: 'up' }),
    ],
    [
      'proxyPrometheusQuery with an unrecognized path',
      (service: DeviceMonitoringService) =>
        service.proxyPrometheusQuery('/device-monitoring/prometheus/api/v1/unknown', {}),
    ],
  ] as const;

  it.each(reads)('%s refuses a caller without device:read before reading anything', async (_name, read) => {
    const { service, prisma, adapter, requirePermission } = await makeService({}, ['ssh-key:read']);

    await expect(read(service)).rejects.toBeInstanceOf(ForbiddenException);

    expect(requirePermission).toHaveBeenCalledWith('device', 'read');
    expect(prisma.device.findMany).not.toHaveBeenCalled();
    expect(prisma.deployment.findMany).not.toHaveBeenCalled();
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });

  it('lists the monitorable devices for a caller that holds device:read', async () => {
    const { service, prisma, requirePermission } = await makeService();
    prisma.device.findMany.mockResolvedValue([{ id: DEVICE_ID, name: 'gpu-1', nickname: null }]);

    await expect(service.listMonitorableDevices()).resolves.toEqual({
      data: [{ id: DEVICE_ID, name: 'gpu-1', nickname: null }],
    });

    expect(requirePermission).toHaveBeenCalledWith('device', 'read');
  });

  it('forwards a proxy query for a caller that holds device:read', async () => {
    const { service, prisma, adapter, requirePermission } = await makeService();
    prisma.device.findMany.mockResolvedValue([
      { id: DEVICE_ID, supplierId: ORG_ID, server: { deployments: [] } },
    ]);

    await service.proxyPrometheusQuery(PROXY_URL, { query: `up{hostname="${DEVICE_ID}"}` });

    expect(requirePermission).toHaveBeenCalledWith('device', 'read');
    expect(adapter.proxyPrometheusQuery).toHaveBeenCalledTimes(1);
  });
});
