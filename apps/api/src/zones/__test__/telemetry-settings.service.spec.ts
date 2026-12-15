import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  ZONE_TELEMETRY_AGENT_BOUNDS,
  ZONE_TELEMETRY_DEFAULT_REMOTE_WRITE,
  ZONE_TELEMETRY_REMOTE_WRITE_MODES,
  ZoneTelemetryDevicesQuerySchema,
  ZoneTelemetrySettingsSchema,
} from '@repo/api-client';
import {
  TELEGRAF_AGENT_SETTING_BOUNDS,
  TELEGRAF_DEFAULT_REMOTE_WRITE,
  TELEGRAF_REMOTE_WRITE_MODES,
  ZONE_MONITORING_DEFAULTS,
} from '@repo/monitoring-common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TelemetrySettingsService } from '../telemetry-settings.service';

const ZONE_ID = 'zone-1';
const ORG_ID = 'org-1';

const EMPTY_BODY = {
  icmpIntervalSeconds: null,
  chassisStatusIntervalSeconds: null,
  sensorsIntervalSeconds: null,
  healthIntervalSeconds: null,
  inventoryIntervalSeconds: null,
  pduSnmpIntervalSeconds: null,
  cduIntervalSeconds: null,
  scrapeTimeoutSeconds: null,
  snmpTimeoutSeconds: null,
  pingCount: null,
  activeDeviceRescanSeconds: null,
  unresolvedRetrySeconds: null,
  snmpProbeSeconds: null,
  stateRefreshSeconds: null,
  stateTtlSeconds: null,
  halfOpenCooldownSeconds: null,
  targetRefreshSeconds: null,
  degradeAfter: null,
  unauthorizedAfter: null,
  suspendAfter: null,
  recoverSuccesses: null,
  redfishHostConcurrency: null,
  ipmiHostConcurrency: null,
  probeTimeoutSeconds: null,
  agentIntervalSeconds: null,
  flushIntervalSeconds: null,
  metricBatchSize: null,
  metricBufferLimit: null,
  remoteWrite: null,
  ext: null,
  addendum: null,
  disabledSources: null,
};

const DEVICE_ROW = { id: 'dev-1', name: 'gpu-01', internalName: 'h100-01', role: 'Server', monitoringPaused: true };

function makeService(overrides: { requirePermission?: ReturnType<typeof vi.fn>; hubTab?: boolean } = {}) {
  const policy = { hubTabEnabled: () => overrides.hubTab ?? true };
  const context = {
    buildAuditPayload: vi.fn().mockReturnValue({ triggeredBy: 'u', triggeredByEmail: 'a@b' }),
    requirePermission: overrides.requirePermission ?? vi.fn(),
    organizationId: ORG_ID,
  };
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const prisma = {
    zone: { findUnique: vi.fn().mockResolvedValue({ id: ZONE_ID, organizationId: ORG_ID, deletedAt: null }) },
    zoneMonitoring: {
      findMany: vi.fn().mockResolvedValue([]),
      upsert: vi.fn().mockImplementation((args: unknown) => ({ op: 'upsert', args })),
      deleteMany: vi.fn().mockImplementation((args: unknown) => ({ op: 'deleteMany', args })),
    },
    device: {
      findMany: vi.fn().mockResolvedValue([DEVICE_ROW]),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findFirst: vi.fn().mockResolvedValue(DEVICE_ROW),
    },
    $transaction: vi.fn().mockResolvedValue([]),
  };
  const publisher = { publishZone: vi.fn().mockResolvedValue(undefined) };
  const redis = { mget: vi.fn().mockImplementation((keys: string[]) => Promise.resolve(keys.map(() => null))) };
  const service = new TelemetrySettingsService(
    prisma as never,
    context as never,
    publisher as never,
    redis as never,
    policy as never,
    logger as never,
  );
  return { service, prisma, publisher, redis, context };
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.restoreAllMocks());

describe('getZoneTelemetrySettings', () => {
  it('404s a zone of another organization rather than reading its settings', async () => {
    const { service, prisma } = makeService();
    prisma.zone.findUnique.mockResolvedValue({ id: ZONE_ID, organizationId: 'org-2', deletedAt: null });

    await expect(service.getZoneTelemetrySettings(ZONE_ID)).rejects.toThrow('Zone not found');
    expect(prisma.zoneMonitoring.findMany).not.toHaveBeenCalled();
  });

  it('scopes the read to the caller organization and maps rows onto the settings', async () => {
    const { service, prisma, context } = makeService();
    prisma.zoneMonitoring.findMany.mockResolvedValue([{ key: 'telegraf.interval_seconds.sensors', value: 120 }]);

    const result = await service.getZoneTelemetrySettings(ZONE_ID);

    expect(prisma.zone.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: ZONE_ID } }));
    expect(result.settings).toEqual({ ...EMPTY_BODY, sensorsIntervalSeconds: 120 });
    expect(result.defaults).toEqual(ZONE_MONITORING_DEFAULTS);
    expect(result.allowedAddendumInputs).toContain('snmp');
    expect(context.requirePermission).toHaveBeenCalledWith('zone', 'read');
  });

  it('publishes only defaults a save could set, so a panel prefilled with them never 400s', () => {
    expect(ZoneTelemetrySettingsSchema.safeParse({ ...ZONE_MONITORING_DEFAULTS, addendum: null }).success).toBe(true);
  });

  it('404s for a zone outside the organization without reading its rows', async () => {
    const { service, prisma } = makeService();
    prisma.zone.findUnique.mockResolvedValue(null);
    await expect(service.getZoneTelemetrySettings(ZONE_ID)).rejects.toThrow(NotFoundException);
    expect(prisma.zoneMonitoring.findMany).not.toHaveBeenCalled();
  });
});

describe('updateZoneTelemetrySettings', () => {
  it('requires zone update before touching the db', async () => {
    const requirePermission = vi.fn().mockImplementation(() => {
      throw new Error('Forbidden');
    });
    const { service, prisma } = makeService({ requirePermission });

    await expect(service.updateZoneTelemetrySettings(ZONE_ID, EMPTY_BODY)).rejects.toThrow('Forbidden');
    expect(requirePermission).toHaveBeenCalledWith('zone', 'update');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('upserts set fields, deletes cleared ones in one transaction, then republishes the zone atom', async () => {
    const { service, prisma, publisher } = makeService();

    await service.updateZoneTelemetrySettings(ZONE_ID, { ...EMPTY_BODY, sensorsIntervalSeconds: 120 });

    expect(prisma.zoneMonitoring.upsert).toHaveBeenCalledTimes(1);
    expect(prisma.zoneMonitoring.upsert).toHaveBeenCalledWith({
      where: { zoneId_key: { zoneId: ZONE_ID, key: 'telegraf.interval_seconds.sensors' } },
      create: { zoneId: ZONE_ID, key: 'telegraf.interval_seconds.sensors', value: 120 },
      update: { value: 120 },
    });
    const deleteArgs = prisma.zoneMonitoring.deleteMany.mock.calls[0]?.[0];
    expect(deleteArgs.where.zoneId).toBe(ZONE_ID);
    expect(deleteArgs.where.key.in).toHaveLength(Object.keys(EMPTY_BODY).length - 1);
    expect(deleteArgs.where.key.in).not.toContain('telegraf.interval_seconds.sensors');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(publisher.publishZone).toHaveBeenCalledWith(ZONE_ID);
  });

  it('rejects a state refresh at or above the state TTL, judged against the default TTL when unset', async () => {
    const { service, prisma } = makeService();

    const save = service.updateZoneTelemetrySettings(ZONE_ID, { ...EMPTY_BODY, stateRefreshSeconds: 900 });

    await expect(save).rejects.toThrow('stateRefreshSeconds (900) must be below stateTtlSeconds (900)');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects a scrape timeout at or above a server interval, judged against defaults for unset intervals', async () => {
    const { service, prisma, publisher } = makeService();

    const save = service.updateZoneTelemetrySettings(ZONE_ID, { ...EMPTY_BODY, chassisStatusIntervalSeconds: 60 });

    await expect(save).rejects.toThrow(BadRequestException);
    await expect(save).rejects.toThrow('scrapeTimeoutSeconds (90) must be below chassisStatusIntervalSeconds (60)');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(publisher.publishZone).not.toHaveBeenCalled();
  });

  it('rejects a probe timeout at or above the scrape timeout, since telegraf would abandon the scrape first', async () => {
    const { service } = makeService();
    await expect(
      service.updateZoneTelemetrySettings(ZONE_ID, { ...EMPTY_BODY, probeTimeoutSeconds: 90 }),
    ).rejects.toThrow('probeTimeoutSeconds (90) must be below scrapeTimeoutSeconds (90)');
  });

  it('rejects an snmp timeout at or above the pdu interval', async () => {
    const { service } = makeService();
    await expect(
      service.updateZoneTelemetrySettings(ZONE_ID, {
        ...EMPTY_BODY,
        snmpTimeoutSeconds: 30,
        pduSnmpIntervalSeconds: 30,
      }),
    ).rejects.toThrow('snmpTimeoutSeconds (30) must be below pduSnmpIntervalSeconds (30)');
  });

  it('rejects an addendum that fails validation and reports why', async () => {
    const { service, prisma } = makeService();

    await expect(
      service.updateZoneTelemetrySettings(ZONE_ID, { ...EMPTY_BODY, addendum: '[[inputs.exec]]\ncommands = ["id"]\n' }),
    ).rejects.toThrow('addendum: inputs.exec is not allowed');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('stores the operator text of a valid addendum and deletes the row for a blank one', async () => {
    const { service, prisma } = makeService();
    const addendum = '[[inputs.ping]]\n  urls = ["10.0.0.1"]\n';

    const saved = await service.updateZoneTelemetrySettings(ZONE_ID, { ...EMPTY_BODY, addendum });
    const cleared = await service.updateZoneTelemetrySettings(ZONE_ID, { ...EMPTY_BODY, addendum: '  \n' });

    expect(prisma.zoneMonitoring.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { value: addendum } }));
    expect(prisma.zoneMonitoring.deleteMany.mock.calls[1]?.[0].where.key.in).toContain('telegraf.addendum');
    expect([saved.settings.addendum, cleared.settings.addendum]).toEqual([addendum, null]);
  });

  it('404s for a zone outside the organization before writing rows', async () => {
    const { service, prisma } = makeService();
    prisma.zone.findUnique.mockResolvedValue(null);
    await expect(service.updateZoneTelemetrySettings(ZONE_ID, EMPTY_BODY)).rejects.toThrow(NotFoundException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('listZoneTelemetryDevices', () => {
  const row = (id: string, role: string, monitoringPaused = false) => ({
    ...DEVICE_ROW,
    id,
    name: id,
    role,
    monitoringPaused,
  });
  const state = (tier: string) => JSON.stringify({ tier, since: Date.UTC(2026, 9, 21, 10) });

  it('lists only collected roles in the zone and reports truncation past the page limit', async () => {
    const { service, prisma, context } = makeService();
    prisma.device.findMany.mockResolvedValue(Array.from({ length: 101 }, (_, i) => ({ ...DEVICE_ROW, id: `d${i}` })));

    const result = await service.listZoneTelemetryDevices(ZONE_ID, { search: 'h100' });

    expect(result.devices).toHaveLength(100);
    expect(result.truncated).toBe(true);
    expect(context.requirePermission).toHaveBeenCalledWith('zone', 'read');
    expect(result.counts).toEqual([{ role: 'Server', state: 'paused', count: 101 }]);
    expect(prisma.device.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          zoneId: ZONE_ID,
          deletedAt: null,
          role: { in: ['Server', 'PDU', 'CDU', 'Switch', 'NetworkSwitch'] },
        }),
      }),
    );
  });

  it('lists a legacy NetworkSwitch under Switch, so the one switch filter and count cover both roles', async () => {
    const { service, prisma, redis } = makeService();
    prisma.device.findMany.mockResolvedValue([row('new', 'Switch'), row('legacy', 'NetworkSwitch')]);
    redis.mget.mockResolvedValue([null, null]);

    const result = await service.listZoneTelemetryDevices(ZONE_ID, { role: 'Switch' });

    expect(result.devices.map((device) => [device.id, device.role])).toEqual([
      ['new', 'Switch'],
      ['legacy', 'Switch'],
    ]);
    expect(result.counts).toEqual([{ role: 'Switch', state: 'no_data', count: 2 }]);
  });

  it('still accepts the retired role filters a client may send, instead of 400ing them', async () => {
    const { service, prisma, redis } = makeService();
    prisma.device.findMany.mockResolvedValue([row('server', 'Server'), row('legacy', 'NetworkSwitch')]);
    redis.mget.mockResolvedValue([null, null]);

    const switches = await service.listZoneTelemetryDevices(
      ZONE_ID,
      ZoneTelemetryDevicesQuerySchema.parse({ role: 'NetworkSwitch' }),
    );
    const zctrls = await service.listZoneTelemetryDevices(
      ZONE_ID,
      ZoneTelemetryDevicesQuerySchema.parse({ role: 'Bridge' }),
    );

    expect(switches.devices.map((device) => device.id)).toEqual(['legacy']);
    expect(zctrls.devices).toEqual([]);
    expect(zctrls.counts).toHaveLength(2);
  });

  it('keeps legacy switches in one group with the rest instead of where their stored role sorts', async () => {
    const { service, prisma, redis } = makeService();
    prisma.device.findMany.mockResolvedValue([
      row('a-legacy', 'NetworkSwitch'),
      row('b-server', 'Server'),
      row('c-new', 'Switch'),
    ]);
    redis.mget.mockResolvedValue([null, null, null]);

    const result = await service.listZoneTelemetryDevices(ZONE_ID, {});

    expect(result.devices.map((device) => [device.id, device.role])).toEqual([
      ['b-server', 'Server'],
      ['a-legacy', 'Switch'],
      ['c-new', 'Switch'],
    ]);
  });

  it('maps the zone-controller-reported tier onto the operator-facing state', async () => {
    const { service, prisma, redis } = makeService();
    prisma.device.findMany.mockResolvedValue([
      row('ok', 'Server'),
      row('flaky', 'Server'),
      row('creds', 'Server'),
      row('down', 'CDU'),
      row('silent', 'Switch'),
      row('pdu', 'PDU'),
      row('held', 'Server', true),
      { ...row('off', 'Server'), server: { powerStatus: 'Off' } },
    ]);
    redis.mget.mockResolvedValue([
      state('full'),
      state('degraded'),
      state('unauthorized'),
      state('suspended'),
      null,
      null,
      state('suspended'),
      null,
    ]);

    const result = await service.listZoneTelemetryDevices(ZONE_ID, {});

    expect(redis.mget).toHaveBeenCalledWith(expect.arrayContaining([`${ZONE_ID}:device:ok:monitoring-state`]));
    expect(Object.fromEntries(result.devices.map((d) => [d.id, d.state]))).toEqual(
      Object.fromEntries([
        ['ok', 'ok'],
        ['flaky', 'degraded'],
        ['creds', 'credentials_rejected'],
        ['down', 'unreachable'],
        ['silent', 'no_data'],
        ['pdu', 'no_data'],
        ['held', 'paused'],
        ['off', 'powered_off'],
      ]),
    );
    expect(result.devices.find((d) => d.id === 'down')?.stateSince).toBe('2026-10-21T10:00:00.000Z');
  });

  it('counts every matching device before applying the role and state filters', async () => {
    const { service, prisma, redis } = makeService();
    prisma.device.findMany.mockResolvedValue([row('a', 'Server'), row('b', 'Server'), row('c', 'CDU')]);
    redis.mget.mockResolvedValue([state('suspended'), state('full'), state('suspended')]);

    const result = await service.listZoneTelemetryDevices(ZONE_ID, { role: 'Server', state: 'unreachable' });

    expect(result.devices.map((d) => d.id)).toEqual(['a']);
    expect(result.counts).toEqual([
      { role: 'Server', state: 'unreachable', count: 1 },
      { role: 'Server', state: 'ok', count: 1 },
      { role: 'CDU', state: 'unreachable', count: 1 },
    ]);
  });

  it('404s before listing when the zone is not the caller organization', async () => {
    const { service, prisma } = makeService();
    prisma.zone.findUnique.mockResolvedValue(null);
    await expect(service.listZoneTelemetryDevices(ZONE_ID, {})).rejects.toThrow(NotFoundException);
    expect(prisma.device.findMany).not.toHaveBeenCalled();
  });
});

describe('updateZoneTelemetryDevice', () => {
  it('only updates a device that lives in the zone, then republishes the paused set', async () => {
    const { service, prisma, publisher, context } = makeService();

    const device = await service.updateZoneTelemetryDevice(ZONE_ID, 'dev-1', { monitoringPaused: true });

    expect(prisma.device.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'dev-1',
        zoneId: ZONE_ID,
        deletedAt: null,
        role: { in: ['Server', 'PDU', 'CDU', 'Switch', 'NetworkSwitch'] },
      },
      data: { monitoringPaused: true },
    });
    expect(device).toMatchObject({ monitoringPaused: true, state: 'paused' });
    expect(context.requirePermission).toHaveBeenCalledWith('zone', 'update');
    expect(publisher.publishZone).toHaveBeenCalledWith(ZONE_ID);
  });

  it('404s for a device in another zone so a zone editor cannot pause foreign devices', async () => {
    const { service, prisma, publisher } = makeService();
    prisma.device.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.updateZoneTelemetryDevice(ZONE_ID, 'dev-9', { monitoringPaused: true })).rejects.toThrow(
      NotFoundException,
    );
    expect(publisher.publishZone).not.toHaveBeenCalled();
  });

  it('404s when the device leaves the zone between the write and the re-read, instead of returning a foreign device', async () => {
    const { service, prisma } = makeService();
    prisma.device.findFirst.mockResolvedValue(null);

    await expect(service.updateZoneTelemetryDevice(ZONE_ID, 'dev-1', { monitoringPaused: true })).rejects.toThrow(
      NotFoundException,
    );
    expect(prisma.device.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'dev-1', zoneId: ZONE_ID, deletedAt: null }) }),
    );
  });
});

describe('TelemetrySettingsService on a managed deployment', () => {
  it.each([
    ['getZoneTelemetrySettings', (s: TelemetrySettingsService) => s.getZoneTelemetrySettings(ZONE_ID)],
    [
      'updateZoneTelemetrySettings',
      (s: TelemetrySettingsService) => s.updateZoneTelemetrySettings(ZONE_ID, EMPTY_BODY),
    ],
    ['listZoneTelemetryDevices', (s: TelemetrySettingsService) => s.listZoneTelemetryDevices(ZONE_ID, {})],
    [
      'updateZoneTelemetryDevice',
      (s: TelemetrySettingsService) => s.updateZoneTelemetryDevice(ZONE_ID, 'dev-1', { monitoringPaused: true }),
    ],
  ])('404s %s, since telemetry lives in the admin app there, before touching the zone', async (_name, call) => {
    const { service, prisma, publisher } = makeService({ hubTab: false });

    await expect(call(service)).rejects.toThrow(NotFoundException);
    expect(prisma.zone.findUnique).not.toHaveBeenCalled();
    expect(publisher.publishZone).not.toHaveBeenCalled();
  });
});

describe('remote write modes', () => {
  it('offers in the contract the modes and the default the hub and telegraf-manager parse', () => {
    expect(ZONE_TELEMETRY_REMOTE_WRITE_MODES).toEqual(TELEGRAF_REMOTE_WRITE_MODES);
    expect(ZONE_TELEMETRY_DEFAULT_REMOTE_WRITE).toBe(TELEGRAF_DEFAULT_REMOTE_WRITE);
  });
});

describe('agent setting bounds', () => {
  it('gives the contract the bounds that telegraf-manager applies to its env defaults', () => {
    expect(ZONE_TELEMETRY_AGENT_BOUNDS).toEqual(TELEGRAF_AGENT_SETTING_BOUNDS);
  });
});
