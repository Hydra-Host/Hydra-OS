import { ActiveRecordRegistry, RecordParseError } from '@repo/active-record';
import { DeviceRole, DeviceStatus, ServerLifecycleStatus, TeeCapability } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BaremetalRecord,
  DEVICE_STATUS_ALL_OPTION,
  escapeIlikePattern,
  ipSearchPattern,
  looksLikeIpSearch,
  parseGpuModelSortDirection,
  parseIpSortDirection,
  type BaremetalAggregate,
} from '../baremetal.record';

describe('BaremetalRecord.getDeviceIdsForHealthFilter', () => {
  const queryRaw = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    ActiveRecordRegistry.configureForTest({ $queryRaw: queryRaw }, null);
    queryRaw.mockResolvedValue([]);
  });

  afterEach(() => vi.resetAllMocks());

  it('maps the raw rows down to id strings', async () => {
    queryRaw.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
    expect(await BaremetalRecord.getDeviceIdsForHealthFilter('sup-1', 'Healthy')).toEqual(['a', 'b']);
  });

  it('requires a completed run for the healthy arm instead of passing devices with no run', async () => {
    await BaremetalRecord.getDeviceIdsForHealthFilter('sup-1', 'Healthy');
    const sql = queryRaw.mock.calls[0][0].join('');
    expect(sql).toContain('lc."deviceId" IS NOT NULL AND lc."testPassed" = true');
    expect(sql).not.toContain('lc."deviceId" IS NULL');
  });

  it('judges each device by its latest GPU validation, then its latest burn-in', async () => {
    await BaremetalRecord.getDeviceIdsForHealthFilter('sup-1', 'Healthy');
    const [strings, ...values] = queryRaw.mock.calls[0];
    expect(strings.join('')).toMatch(/ORDER BY "deviceId", \("type" = .*\) DESC, "endTime" DESC/);
    expect(values.slice(0, 3)).toEqual(['GpuValidation', 'GpuBurnIn', 'Completed']);
  });

  it('pins the raw query to the supplier', async () => {
    await BaremetalRecord.getDeviceIdsForHealthFilter('sup-1', 'Unhealthy');
    expect(queryRaw.mock.calls[0]).toContain('sup-1');
  });
});

// A $queryRaw tagged-template call is (TemplateStringsArray, ...values); nested Prisma.Sql
// fragments arrive as values carrying their own strings/values, so flatten them recursively.
function flattenSqlCall(call: unknown[]): string {
  const flattenValue = (value: unknown): string => {
    if (value === null || value === undefined) return '';
    if (
      typeof value === 'object' &&
      'sql' in (value as Record<string, unknown>) &&
      Array.isArray((value as Record<string, unknown>).values)
    ) {
      const fragment = value as unknown as { sql: string; values: unknown[] };
      const parts = fragment.sql.split('?');
      return parts.map((part, index) => `${part}${flattenValue(fragment.values[index])}`).join('');
    }
    return String(value);
  };
  const [strings, ...values] = call as [string[], ...unknown[]];
  return strings
    .map((part, index) => `${part}${flattenValue(values[index])}`)
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('BaremetalRecord.getDeviceIdsForIpSearch', () => {
  const queryRaw = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    ActiveRecordRegistry.configureForTest({ $queryRaw: queryRaw }, null);
    queryRaw.mockResolvedValue([]);
  });

  afterEach(() => vi.resetAllMocks());

  const flattened = (call: unknown[]): string => flattenSqlCall(call);

  it('matches an exact IP through host() = host($n::inet)', async () => {
    await BaremetalRecord.getDeviceIdsForIpSearch('sup-1', '203.0.113.6');
    const text = flattened(queryRaw.mock.calls[0]);
    expect(text).toContain('host(inside."address") = host(203.0.113.6::inet)');
    expect(text).toContain('host(outside."address") = host(203.0.113.6::inet)');
    expect(text).toContain('host(slot."address") = host(203.0.113.6::inet)');
    expect(text).not.toContain('ILIKE');
    expect(text).toContain('"supplierId" = sup-1');
  });

  it('matches a fragment through ::text ILIKE with an ESCAPE clause', async () => {
    await BaremetalRecord.getDeviceIdsForIpSearch('sup-1', '203.0');
    const text = flattened(queryRaw.mock.calls[0]);
    expect(text).toContain('inside."address"::text ILIKE %203.0% ESCAPE \'\\\'');
    expect(text).toContain('outside."address"::text ILIKE %203.0% ESCAPE \'\\\'');
    expect(text).toContain('slot."address"::text ILIKE %203.0% ESCAPE \'\\\'');
  });

  it('keeps the live/deleted polarity on the soft-delete clause', async () => {
    await BaremetalRecord.getDeviceIdsForIpSearch('sup-1', '203.0');
    expect(flattened(queryRaw.mock.calls[0])).toContain('d."deletedAt" IS NULL AND');

    await BaremetalRecord.getDeviceIdsForIpSearch('sup-1', '203.0', { decommissioned: true });
    expect(flattened(queryRaw.mock.calls[1])).toContain('d."deletedAt" IS NOT NULL');
  });

  it('restricts interface matches to non-management interfaces and reaches NAT outsides and primary slots', async () => {
    await BaremetalRecord.getDeviceIdsForIpSearch('sup-1', '203.0');
    const text = flattened(queryRaw.mock.calls[0]);
    expect(text).toContain('NOT i."mgmtOnly"');
    expect(text).toContain('outside."natInsideId" = inside."id"');
    expect(text).toContain('slot."id" IN (d."primaryIp4Id", d."primaryIp6Id")');
  });

  it('returns no ids for a search token that is not an IP', async () => {
    expect(await BaremetalRecord.getDeviceIdsForIpSearch('sup-1', 'RTX 3090')).toEqual([]);
    expect(queryRaw).not.toHaveBeenCalled();
  });
});

describe('BaremetalRecord.findPaginated', () => {
  const device = { findMany: vi.fn(), count: vi.fn() };
  const queryRaw = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    queryRaw.mockResolvedValue([]);
    ActiveRecordRegistry.configureForTest({ device, $queryRaw: queryRaw }, () => ({
      organizationId: 'sup-1',
      permissions: new Set(['device:read']),
    }));
    device.findMany.mockResolvedValue([]);
    device.count.mockResolvedValue(0);
  });

  afterEach(() => vi.resetAllMocks());

  const listedWhere = () => device.findMany.mock.calls[0][0].where;

  it('lists only ACTIVE servers when no status or location filter is set', async () => {
    await BaremetalRecord.findPaginated({ page: 1 });
    expect(listedWhere()).toMatchObject({ role: DeviceRole.Server, status: DeviceStatus.ACTIVE });
  });

  it('applies the shared device filters and lists every status so the count cards match', async () => {
    await BaremetalRecord.findPaginated({ page: 1, zoneId: 'zone-1', deviceModelId: 'model-1', unracked: true });
    expect(listedWhere()).toMatchObject({
      zoneId: 'zone-1',
      deviceModelId: 'model-1',
      NOT: { rackAssignment: { is: { deletedAt: null } } },
    });
    expect(listedWhere()).not.toHaveProperty('status');
  });

  it('drops the ACTIVE default when a shared filter pill is set', async () => {
    await BaremetalRecord.findPaginated({ page: 1, filters: 'zone:eq:Andromeda|unracked:eq:Yes' });
    expect(listedWhere()).not.toHaveProperty('status');
    expect(listedWhere().AND).toEqual([
      { zone: { name: { equals: 'Andromeda', mode: 'insensitive' } } },
      { NOT: { rackAssignment: { is: { deletedAt: null } } } },
    ]);
  });

  it('keeps the ACTIVE default for server-only pills', async () => {
    await BaremetalRecord.findPaginated({ page: 1, filters: 'gpuModel:eq:H100' });
    expect(listedWhere()).toMatchObject({ status: DeviceStatus.ACTIVE });
  });

  it('intersects the tag filter with the health filter instead of dropping it', async () => {
    queryRaw
      .mockResolvedValueOnce([{ objectId: 'a' }, { objectId: 'b' }])
      .mockResolvedValueOnce([{ id: 'b' }, { id: 'c' }]);
    await BaremetalRecord.findPaginated({ page: 1, tagId: ['tag-1'], filters: 'isHealthy:eq:Healthy' });
    expect(listedWhere()).toMatchObject({ id: { in: ['b'] } });
  });

  it('matches search against systemSerial, the column the response reports as serial', async () => {
    await BaremetalRecord.findPaginated({ page: 1, search: 'SIM525400BC0001' });
    const searchOr = listedWhere().AND.find((clause: { OR?: unknown[] }) => clause.OR)?.OR;
    expect(searchOr).toContainEqual({ systemSerial: { contains: 'SIM525400BC0001', mode: 'insensitive' } });
  });

  it('lists without the nested primary-IP includes and fills the page slots from one IpAddress read', async () => {
    const ipAddress = {
      findMany: vi.fn().mockResolvedValue([{ id: 'ip-1', address: '203.0.113.7', deletedAt: null, vrf: null }]),
    };
    ActiveRecordRegistry.configureForTest({ device, ipAddress, $queryRaw: queryRaw }, () => ({
      organizationId: 'sup-1',
      permissions: new Set(['device:read']),
    }));
    device.findMany.mockResolvedValueOnce([
      { ...aggregateRow({ id: 'a' }), primaryIp4Id: 'ip-1', primaryIp4: undefined },
      { ...aggregateRow({ id: 'b' }), oobIpId: 'ip-1', oobIp: undefined },
    ]);
    device.count.mockResolvedValueOnce(2);

    const page = await BaremetalRecord.findPaginated({ page: 1 });

    const include = device.findMany.mock.calls[0][0].include;
    expect(include).not.toHaveProperty('primaryIp4');
    expect(include).not.toHaveProperty('primaryIp6');
    expect(include).not.toHaveProperty('oobIp');
    expect(include).toHaveProperty('server');
    expect(ipAddress.findMany).toHaveBeenCalledTimes(1);
    expect(ipAddress.findMany.mock.calls[0][0].where).toEqual({ id: { in: ['ip-1'] } });
    expect(page.data[0].primaryIp4).toEqual({ id: 'ip-1', address: '203.0.113.7', deletedAt: null, vrf: null });
    expect(page.data[0].oobIp).toBeNull();
    expect(page.data[1].oobIp).toEqual({ id: 'ip-1', address: '203.0.113.7', deletedAt: null, vrf: null });
  });

  it('fails a corrupt listed row loudly with the device model and row id', async () => {
    device.findMany.mockResolvedValueOnce([{ ...aggregateRow({ id: 'bad' }), server: null }]);
    device.count.mockResolvedValueOnce(1);

    const error = await BaremetalRecord.findPaginated({ page: 1 }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RecordParseError);
    expect(error).toMatchObject({ model: 'device', recordId: 'bad' });
  });

  it('narrows IP search to ids before listing and reports the unpaginated total', async () => {
    queryRaw.mockResolvedValueOnce([{ id: 'ip-1' }]).mockResolvedValueOnce([{ id: 'ip-1' }]);
    device.findMany.mockResolvedValueOnce([{ id: 'ip-1' }]).mockResolvedValueOnce([aggregateRow({ id: 'ip-1' })]);
    const page = await BaremetalRecord.findPaginated({ page: 1, pageSize: 20, search: '203.0', sort: 'ipv4:asc' });

    const searchOr = listedWhere().AND.find((clause: { OR?: unknown[] }) => clause.OR)?.OR;
    expect(searchOr).toContainEqual({ id: { in: ['ip-1'] } });
    expect(page.meta.totalItems).toBe(1);
    expect(page.data.map((row: { id: string }) => row.id)).toEqual(['ip-1']);
  });

  it('orders the SQL page by the slot-first COALESCE with NULLS LAST and a name,id tiebreak, asc then desc', async () => {
    device.findMany
      .mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }])
      .mockResolvedValueOnce([aggregateRow({ id: 'a' }), aggregateRow({ id: 'b' })]);
    await BaremetalRecord.findPaginated({ page: 1, pageSize: 20, sort: 'ipv4:asc' });

    const orderSql = (call: unknown[]): string => flattenSqlCall(call);
    const text = orderSql(queryRaw.mock.calls[0]);
    expect(text).toContain('LEFT JOIN "IpAddress" slot4 ON slot4.id = d."primaryIp4Id" AND slot4."deletedAt" IS NULL');
    expect(text).toContain('AND i."mgmtOnly" = false');
    expect(text).toContain('AND family(COALESCE(nat.address, ip.address)) = 4');
    expect(text).toContain('ORDER BY COALESCE(slot4.address, ips.sort_ip) ASC NULLS LAST, d.name ASC, d.id ASC');
    const values = queryRaw.mock.calls[0].slice(1) as unknown[];
    expect((values[0] as { values: string[][] }).values[0]).toEqual(['a', 'b']);
    expect(values[2]).toBe(20);
    expect(values[3]).toBe(0);

    await BaremetalRecord.findPaginated({ page: 1, pageSize: 20, sort: 'ipv4:desc' });
    expect(orderSql(queryRaw.mock.calls[1])).toContain(
      'ORDER BY COALESCE(slot4.address, ips.sort_ip) DESC NULLS LAST, d.name ASC, d.id ASC',
    );
  });

  it('routes gpuModel sorts to the ordered-ids path by the displayed GPU/CPU model with NULLS LAST and a name,id tiebreak', async () => {
    device.findMany
      .mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }])
      .mockResolvedValueOnce([aggregateRow({ id: 'a' }), aggregateRow({ id: 'b' })]);
    await BaremetalRecord.findPaginated({ page: 1, pageSize: 20, sort: 'gpuModel:desc' });

    const text = flattenSqlCall(queryRaw.mock.calls[0]);
    expect(text).toContain('WHERE d.id = ANY(a,b::text[])');
    expect(text).toContain('(SELECT g.model FROM "Gpu" g WHERE g."deviceId" = d.id ORDER BY g.index ASC LIMIT 1)');
    expect(text).toContain(
      '(SELECT c.model FROM "Cpu" c WHERE c."deviceId" = d.id ORDER BY c."socketIndex" ASC LIMIT 1)',
    );
    expect(text).toContain(') DESC NULLS LAST, d.name ASC, d.id ASC');
    const values = queryRaw.mock.calls[0].slice(1) as unknown[];
    expect((values[0] as { values: string[][] }).values[0]).toEqual(['a', 'b']);
    expect(values[2]).toBe(20);
    expect(values[3]).toBe(0);

    await BaremetalRecord.findPaginated({ page: 1, pageSize: 20, sort: 'gpuModel:asc' });
    expect(flattenSqlCall(queryRaw.mock.calls[1])).toContain(') ASC NULLS LAST, d.name ASC, d.id ASC');
    expect(device.count).not.toHaveBeenCalled();
  });

  it('orders the SQL page by the first gpu or cpu model with NULLS LAST and a name,id tiebreak', async () => {
    device.findMany
      .mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }])
      .mockResolvedValueOnce([aggregateRow({ id: 'b' }), aggregateRow({ id: 'a' })]);
    queryRaw.mockResolvedValueOnce([{ id: 'b' }, { id: 'a' }]);
    const page = await BaremetalRecord.findPaginated({ page: 2, pageSize: 20, sort: 'gpuModel:desc' });

    const text = flattenSqlCall(queryRaw.mock.calls[0]);
    expect(text).toContain(
      'ORDER BY COALESCE( (SELECT g.model FROM "Gpu" g WHERE g."deviceId" = d.id ORDER BY g.index ASC LIMIT 1), (SELECT c.model FROM "Cpu" c WHERE c."deviceId" = d.id ORDER BY c."socketIndex" ASC LIMIT 1) ) DESC NULLS LAST, d.name ASC, d.id ASC',
    );
    expect(text).toContain('WHERE d.id = ANY(');
    expect(text).toContain('LIMIT 20 OFFSET 20');
    const values = queryRaw.mock.calls[0].slice(1) as unknown[];
    expect((values[0] as { values: string[][] }).values[0]).toEqual(['a', 'b']);
    expect(values[2]).toBe(20);
    expect(values[3]).toBe(20);
    expect(page.data.map((row: { id: string }) => row.id)).toEqual(['b', 'a']);
    expect(page.meta.totalItems).toBe(2);

    // Each findPaginated makes two raw calls: the gpu orderer, then the health-run attach.
    const orderSqlAfter = (before: number): string => flattenSqlCall(queryRaw.mock.calls[before]);
    // The id listing passes `select: { id: true }`; the hydrate call gets full aggregate rows.
    device.findMany.mockImplementation(async (args: { select?: { id?: boolean } }) =>
      args.select?.id ? [{ id: 'a' }, { id: 'b' }] : [aggregateRow({ id: 'b' }), aggregateRow({ id: 'a' })],
    );
    queryRaw.mockResolvedValue([{ id: 'b' }, { id: 'a' }]);

    await BaremetalRecord.findPaginated({ page: 1, pageSize: 20, sort: 'gpu:asc' });
    expect(orderSqlAfter(2)).toContain(
      'ORDER BY COALESCE( (SELECT g.model FROM "Gpu" g WHERE g."deviceId" = d.id ORDER BY g.index ASC LIMIT 1), (SELECT c.model FROM "Cpu" c WHERE c."deviceId" = d.id ORDER BY c."socketIndex" ASC LIMIT 1) ) ASC NULLS LAST, d.name ASC, d.id ASC',
    );

    await BaremetalRecord.findPaginated({ page: 1, pageSize: 20, sort: 'cpu:asc' });
    expect(orderSqlAfter(4)).toContain(
      'ORDER BY COALESCE( (SELECT g.model FROM "Gpu" g WHERE g."deviceId" = d.id ORDER BY g.index ASC LIMIT 1), (SELECT c.model FROM "Cpu" c WHERE c."deviceId" = d.id ORDER BY c."socketIndex" ASC LIMIT 1) ) ASC NULLS LAST, d.name ASC, d.id ASC',
    );
    device.findMany.mockReset();
  });

  it('returns an empty page without querying when the filtered ids are empty', async () => {
    device.findMany.mockResolvedValue([]);
    const page = await BaremetalRecord.findPaginated({ page: 1, pageSize: 20, sort: 'ipv4:asc' });

    expect(page.data).toEqual([]);
    expect(page.meta.totalItems).toBe(0);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('keeps totalItems when an out-of-range page yields no ordered ids', async () => {
    device.findMany.mockResolvedValueOnce([{ id: 'a' }]).mockResolvedValueOnce([]);
    const page = await BaremetalRecord.findPaginated({ page: 9, pageSize: 20, sort: 'ipv4:asc' });

    expect(page.data).toEqual([]);
    expect(page.meta.totalItems).toBe(1);
    expect(queryRaw).toHaveBeenCalled();
  });

  it('rehydrates rows in SQL order and keeps the full filtered count', async () => {
    queryRaw.mockResolvedValueOnce([{ id: 'b' }, { id: 'a' }]);
    device.findMany
      .mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }, { id: 'c' }])
      .mockResolvedValueOnce([aggregateRow({ id: 'a' }), aggregateRow({ id: 'b' })]);
    const page = await BaremetalRecord.findPaginated({ page: 1, pageSize: 20, sort: 'ipv4:asc' });

    expect(page.data.map((row: { id: string }) => row.id)).toEqual(['b', 'a']);
    expect(page.meta.totalItems).toBe(3);
  });

  it('narrowing deviceStatus replaces the ACTIVE default with an in-list', async () => {
    await BaremetalRecord.findPaginated({ page: 1, filters: 'deviceStatus:eq:Active' });
    expect(listedWhere()).toMatchObject({ status: { in: [DeviceStatus.ACTIVE] } });
  });

  it('excludes a deviceStatus neq from the default view', async () => {
    await BaremetalRecord.findPaginated({ page: 1, filters: 'deviceStatus:neq:Maintenance' });
    expect(listedWhere()).toMatchObject({ status: { notIn: [DeviceStatus.MAINTENANCE] } });
  });

  it('keeps the ACTIVE default when deviceStatus All is picked', async () => {
    await BaremetalRecord.findPaginated({ page: 1, filters: `deviceStatus:eq:${DEVICE_STATUS_ALL_OPTION}` });
    expect(listedWhere()).not.toHaveProperty('status');
  });

  it('resolves status display labels to id constraints through the SQL label path', async () => {
    queryRaw.mockImplementation((strings: TemplateStringsArray) => {
      if (strings.join('').includes('device_label')) return Promise.resolve([{ id: 'dev-1' }]);
      return Promise.resolve([]);
    });
    await BaremetalRecord.findPaginated({ page: 1, filters: 'status:eq:Queued' });
    expect(listedWhere()).toMatchObject({ id: { in: ['dev-1'] } });
  });

  it('passes the decommissioned pin to the status label lookup', async () => {
    queryRaw.mockResolvedValue([]);
    await BaremetalRecord.findPaginated({ page: 1, filters: 'status:eq:Inventory' }, { decommissioned: true });
    const [strings, ...values] = queryRaw.mock.calls[0];
    expect(strings.join('')).toContain('device_label');
    // The soft-delete pin and the label both ride nested Prisma.sql fragments in the values.
    const fragmentSql = values
      .filter((v) => typeof v === 'object' && v !== null && 'sql' in v)
      .map((f) => (f as { sql: string }).sql)
      .join(' ');
    expect(fragmentSql).toContain('d."deletedAt" IS NOT NULL');
    expect(JSON.stringify(values)).toContain('Inventory');
  });

  it('unions status exclusions into id notIn alongside intersecting constraints', async () => {
    queryRaw
      .mockResolvedValueOnce([{ objectId: 'a' }, { objectId: 'b' }]) // tag ids
      .mockResolvedValueOnce([{ id: 'b' }, { id: 'c' }]) // status:eq ids
      .mockResolvedValueOnce([{ id: 'a' }]); // status:neq ids
    await BaremetalRecord.findPaginated({
      page: 1,
      tagId: ['tag-1'],
      filters: 'status:eq:Queued|status:neq:Inventory',
    });
    expect(listedWhere()).toMatchObject({ id: { in: ['b'], notIn: ['a'] } });
  });
});

describe('BaremetalRecord.findOperatorServerPage', () => {
  const device = { findMany: vi.fn(), count: vi.fn() };

  beforeEach(() => {
    vi.resetAllMocks();
    ActiveRecordRegistry.configureForTest({ device }, null);
    device.findMany.mockResolvedValue([]);
    device.count.mockResolvedValue(0);
  });

  afterEach(() => vi.resetAllMocks());

  it('pages live servers of every supplier with no request context bound', async () => {
    await BaremetalRecord.findOperatorServerPage({ page: 1 });

    for (const mock of [device.findMany, device.count]) {
      const where = mock.mock.calls[0][0].where;
      expect(where).toMatchObject({ role: DeviceRole.Server, deletedAt: null });
      expect(where).not.toHaveProperty('supplierId');
    }
  });

  it('reads only the columns of the row and orders by name', async () => {
    await BaremetalRecord.findOperatorServerPage({ page: 2, pageSize: 10 });

    const args = device.findMany.mock.calls[0][0];
    expect(args.select).toEqual({
      id: true,
      name: true,
      zone: { select: { name: true } },
      gpus: { select: { model: true }, orderBy: { index: 'asc' } },
    });
    expect(args).not.toHaveProperty('include');
    expect(args).toMatchObject({ orderBy: [{ name: 'asc' }, { id: 'asc' }], skip: 10, take: 10 });
  });

  it('keeps the pins when the caller searches by name', async () => {
    await BaremetalRecord.findOperatorServerPage({ page: 1, search: 'node' });

    const where = device.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ role: DeviceRole.Server, deletedAt: null });
    expect(JSON.stringify(where)).toContain('"name":{"contains":"node"');
  });

  it('ignores a sort and a filter that the caller passes', async () => {
    await BaremetalRecord.findOperatorServerPage({ page: 1, sort: 'createdAt:desc', filters: 'role:eq:Bridge' });

    const args = device.findMany.mock.calls[0][0];
    expect(args.orderBy).toEqual([{ name: 'asc' }, { id: 'asc' }]);
    expect(args.where).toEqual({ role: DeviceRole.Server, deletedAt: null });
  });

  it('maps a row to the five fields of an operator server', async () => {
    device.findMany.mockResolvedValue([
      { id: 'device-a', name: 'node-a', zone: { name: 'Andromeda' }, gpus: [{ model: 'H100' }, { model: 'H100' }] },
      { id: 'device-b', name: 'node-b', zone: null, gpus: [] },
    ]);
    device.count.mockResolvedValue(2);

    await expect(BaremetalRecord.findOperatorServerPage({ page: 1 })).resolves.toEqual({
      data: [
        { id: 'device-a', name: 'node-a', zoneName: 'Andromeda', gpuModel: 'H100', gpuCount: 2 },
        { id: 'device-b', name: 'node-b', zoneName: null, gpuModel: null, gpuCount: 0 },
      ],
      meta: { page: 1, pageSize: 20, totalItems: 2, totalPages: 1 },
    });
  });

  it('refuses a row that does not hold the selected columns', async () => {
    device.findMany.mockResolvedValue([{ id: 'device-a', zone: null, gpus: [] }]);
    device.count.mockResolvedValue(1);

    await expect(BaremetalRecord.findOperatorServerPage({ page: 1 })).rejects.toThrow();
  });
});

describe('BaremetalRecord.extractStatusFilters', () => {
  it('returns empty arrays when filters and legacyStatus are absent', () => {
    expect(BaremetalRecord.extractStatusFilters(undefined)).toEqual({
      adjustedFilters: undefined,
      deviceStatusValues: [],
      deviceStatusExclude: [],
      deviceStatusAll: false,
      statusValues: [],
      statusExclude: [],
    });
    expect(BaremetalRecord.extractStatusFilters('')).toEqual({
      adjustedFilters: undefined,
      deviceStatusValues: [],
      deviceStatusExclude: [],
      deviceStatusAll: false,
      statusValues: [],
      statusExclude: [],
    });
  });

  it('honors deviceStatus All sentinel and consumes the tuple', () => {
    const result = BaremetalRecord.extractStatusFilters(`deviceStatus:eq:${DEVICE_STATUS_ALL_OPTION}`);
    expect(result.deviceStatusAll).toBe(true);
    expect(result.deviceStatusValues).toEqual([]);
    expect(result.adjustedFilters).toBeUndefined();
  });

  it('maps title-case deviceStatus eq onto DeviceStatus', () => {
    const result = BaremetalRecord.extractStatusFilters('deviceStatus:eq:Active');
    expect(result.deviceStatusValues).toEqual([DeviceStatus.ACTIVE]);
    expect(result.deviceStatusAll).toBe(false);
  });

  it('maps deviceStatus neq onto deviceStatusExclude', () => {
    const result = BaremetalRecord.extractStatusFilters('deviceStatus:neq:Maintenance');
    expect(result.deviceStatusExclude).toEqual([DeviceStatus.MAINTENANCE]);
    expect(result.deviceStatusValues).toEqual([]);
  });

  it('collects display-label status eq/neq values', () => {
    const result = BaremetalRecord.extractStatusFilters('status:eq:Inventory|status:neq:Queued');
    expect(result.statusValues).toEqual(['Inventory']);
    expect(result.statusExclude).toEqual(['Queued']);
  });

  it('pushes legacy top-level ?status= into statusValues', () => {
    const result = BaremetalRecord.extractStatusFilters(undefined, 'Provisioned');
    expect(result.statusValues).toEqual(['Provisioned']);
  });

  it('handles mixed deviceStatus and status filters together', () => {
    const result = BaremetalRecord.extractStatusFilters(
      'deviceStatus:eq:Staged|deviceStatus:neq:Planned|status:eq:Inventory',
      'Queued',
    );
    expect(result.deviceStatusValues).toEqual([DeviceStatus.STAGED]);
    expect(result.deviceStatusExclude).toEqual([DeviceStatus.PLANNED]);
    expect(result.statusValues).toEqual(['Inventory', 'Queued']);
  });

  it('drops unrecognized deviceStatus values', () => {
    const result = BaremetalRecord.extractStatusFilters('deviceStatus:eq:NotARealStatus');
    expect(result.deviceStatusValues).toEqual([]);
    expect(result.deviceStatusExclude).toEqual([]);
    expect(result.deviceStatusAll).toBe(false);
    expect(result.adjustedFilters).toBeUndefined();
  });

  it('preserves non-status filter tuples in adjustedFilters', () => {
    const result = BaremetalRecord.extractStatusFilters('deviceStatus:eq:Active|gpuCount:eq:4|zone:eq:Andromeda');
    expect(result.deviceStatusValues).toEqual([DeviceStatus.ACTIVE]);
    expect(result.adjustedFilters).toBe('gpuCount:eq:4|zone:eq:Andromeda');
  });

  it('pins the label SQL to the supplier, the Server role and the label CASE', async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    ActiveRecordRegistry.configureForTest({ $queryRaw: queryRaw }, null);
    await BaremetalRecord.getDeviceIdsForStatusFilter('sup-9', ['Queued']);
    const [strings, ...values] = queryRaw.mock.calls[0];
    expect(values).toContain('sup-9');
    const sql = strings.join('');
    expect(sql).toContain('dep."endDate" IS NULL');
    expect(sql).toContain("WHEN 'inventory' THEN 'Queued'");
    // Must mirror mapStatusToDeploymentStatus: DEPROVISIONING is a real ServerLifecycleStatus,
    // 'decommissioning' is not, so the dead arm would make the 'Deprovisioning' option match zero rows.
    expect(sql).toContain("WHEN 'deprovisioning' THEN 'Deprovisioning'");
    expect(sql).not.toContain('decommissioning');
    expect(sql).toContain('device_label');
    expect(sql).not.toContain('INITCAP');
    // Any JS-style comment inside the $queryRaw template reaches Postgres as SQL text and breaks the query.
    expect(sql).not.toContain('//');
  });
});

function aggregateRow(overrides: { id: string }): BaremetalAggregate {
  return {
    id: overrides.id,
    name: `device-${overrides.id}`,
    nickname: null,
    internalName: null,
    systemSerial: null,
    chassisSerial: null,
    serial: null,
    baseboardSerial: null,
    systemUuid: null,
    productSku: null,
    assetTag: null,
    role: DeviceRole.Server,
    status: DeviceStatus.ACTIVE,
    monitoringPaused: false,
    egressType: null,
    architecture: null,
    ipmiBootDeviceOverride: null,
    uefiBoot: false,
    secureBootEnabled: false,
    iommuEnabled: false,
    sriovEnabled: false,
    zoneId: null,
    zone: null,
    supplierId: 'sup-1',
    deviceModelId: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    deletedAt: null,
    netplanOverride: null,
    hubPathInterface: null,
    skuId: null,
    primaryIp4Id: null,
    primaryIp6Id: null,
    oobIpId: null,
    lastJobId: null,
    bootFilename: null,
    primaryIp4: null,
    primaryIp6: null,
    oobIp: null,
    interfaces: [],
    cpus: [],
    gpus: [],
    storageDrives: [],
    memoryConfig: null,
    description: null,
    deviceModel: null,
    rackAssignment: null,
    supplier: null,
    _count: {
      interfaces: 0,
      consolePorts: 0,
      consoleServerPorts: 0,
      powerPorts: 0,
      powerOutlets: 0,
      frontPorts: 0,
      rearPorts: 0,
    },
    server: {
      id: `server-${overrides.id}`,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      deviceId: overrides.id,
      serverRole: null,
      lifecycleStatus: ServerLifecycleStatus.INVENTORY,
      powerStatus: null,
      ipxeBuildTarget: null,
      liveLayer: null,
      liveLayerId: null,
      ipxeBuildVersion: null,
      purgeTtys: null,
      ramParams: null,
      storageLayouts: {},
      netplanOverride: null,
      vpcCapable: false,
      teeEnabled: false,
      teeEnabledObservedAt: null,
      teeCapable: TeeCapability.UNVERIFIED,
      ecoMode: false,
      hourlyPrice: null,
      floorHourlyPrice: null,
      isListed: false,
      isInterruptible: false,
      deployments: [],
      serversInReservationInvite: [],
    },
    deviceTestRuns: [],
  };
}

describe('BaremetalRecord.findDetailByDeviceId', () => {
  const queryRaw = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    ActiveRecordRegistry.configureForTest({ $queryRaw: queryRaw }, null);
  });

  afterEach(() => vi.restoreAllMocks());

  it('attaches the latest burn-in run so the detail read reports health like the list', async () => {
    const run = { deviceId: 'device-1', testPassed: true };
    const record = { data: { id: 'device-1' } };
    vi.spyOn(BaremetalRecord, 'findByDeviceId').mockResolvedValue(record as never);
    queryRaw.mockResolvedValue([run]);

    const found = await BaremetalRecord.findDetailByDeviceId('device-1');

    expect(BaremetalRecord.findByDeviceId).toHaveBeenCalledWith('device-1', { includeDeleted: true });
    expect(found?.data.deviceTestRuns).toEqual([run]);
  });

  it('returns null without querying runs when the server is missing', async () => {
    vi.spyOn(BaremetalRecord, 'findByDeviceId').mockResolvedValue(null);

    expect(await BaremetalRecord.findDetailByDeviceId('missing')).toBeNull();
    expect(queryRaw).not.toHaveBeenCalled();
  });
});

describe('escapeIlikePattern', () => {
  it('escapes backslash, percent, and underscore', () => {
    expect(escapeIlikePattern('209%_\\x')).toBe('209\\%\\_\\\\x');
  });

  it('leaves ordinary IP text unchanged', () => {
    expect(escapeIlikePattern('203.0.113')).toBe('203.0.113');
  });
});

describe('looksLikeIpSearch', () => {
  it('accepts dotted, colon, and digit-only tokens', () => {
    expect(looksLikeIpSearch('203.0.113.6')).toBe(true);
    expect(looksLikeIpSearch('203.0')).toBe(true);
    expect(looksLikeIpSearch('2001:db8::1')).toBe(true);
    expect(looksLikeIpSearch('209')).toBe(true);
  });

  it('rejects name and gpu tokens that only happen to contain digits', () => {
    expect(looksLikeIpSearch('RTX 3090')).toBe(false);
    expect(looksLikeIpSearch('server-eu-042')).toBe(false);
    expect(looksLikeIpSearch('gpu')).toBe(false);
  });
});

describe('ipSearchPattern', () => {
  it('uses exact inet match for a full IPv4', () => {
    expect(ipSearchPattern('203.0.113.6')).toEqual({ exact: true, value: '203.0.113.6' });
  });

  it('uses exact inet match for a full IPv6', () => {
    expect(ipSearchPattern('2001:db8::1')).toEqual({ exact: true, value: '2001:db8::1' });
  });

  it('uses escaped ILIKE for a prefix', () => {
    expect(ipSearchPattern('203.0.113')).toEqual({ exact: false, pattern: '%203.0.113%' });
  });

  it('uses escaped ILIKE for a short token', () => {
    expect(ipSearchPattern('209')).toEqual({ exact: false, pattern: '%209%' });
  });

  it('escapes ILIKE wildcards in partials', () => {
    expect(ipSearchPattern('10%_')).toEqual({ exact: false, pattern: '%10\\%\\_%' });
  });
});

describe('parseIpSortDirection', () => {
  it('accepts ipv4 and ip', () => {
    expect(parseIpSortDirection('ipv4:desc')).toBe('desc');
    expect(parseIpSortDirection('ip:asc')).toBe('asc');
  });

  it('defaults a missing direction to asc', () => {
    expect(parseIpSortDirection('ipv4')).toBe('asc');
  });

  it('ignores non-ip sort fields', () => {
    expect(parseIpSortDirection('name:desc')).toBeUndefined();
    expect(parseIpSortDirection('ipv4Name:asc')).toBeUndefined();
    expect(parseIpSortDirection(undefined)).toBeUndefined();
    expect(parseIpSortDirection('')).toBeUndefined();
  });

  it('reads only the first sort pair', () => {
    expect(parseIpSortDirection('ipv4:desc,name:asc')).toBe('desc');
    expect(parseIpSortDirection('name:asc,ipv4:desc')).toBeUndefined();
  });
});

describe('parseGpuModelSortDirection', () => {
  it('accepts gpuModel, gpu, and cpu', () => {
    expect(parseGpuModelSortDirection('gpuModel:desc')).toBe('desc');
    expect(parseGpuModelSortDirection('gpu:asc')).toBe('asc');
    expect(parseGpuModelSortDirection('cpu:desc')).toBe('desc');
  });

  it('defaults a missing direction to asc', () => {
    expect(parseGpuModelSortDirection('gpuModel')).toBe('asc');
  });

  it('ignores non-gpu-model sort fields', () => {
    expect(parseGpuModelSortDirection('gpuCount:desc')).toBeUndefined();
    expect(parseGpuModelSortDirection('name:desc')).toBeUndefined();
    expect(parseGpuModelSortDirection('gpuModelName:asc')).toBeUndefined();
    expect(parseGpuModelSortDirection(undefined)).toBeUndefined();
    expect(parseGpuModelSortDirection('')).toBeUndefined();
  });

  it('reads only the first sort pair', () => {
    expect(parseGpuModelSortDirection('gpuModel:desc,name:asc')).toBe('desc');
    expect(parseGpuModelSortDirection('name:asc,gpuModel:desc')).toBeUndefined();
  });
});
