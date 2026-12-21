import { ActiveRecordRegistry } from '@repo/active-record';
import { CableTerminationType, DeviceRole, Prisma, TagObjectType } from '@repo/database';
import { CONSOLE_PORT_TABLE } from '@repo/device-domain';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { consolePortPaginationConfig } from '../../console-port/console-port.pagination';
import { listPortPage, listPortRecords, type PortListQuery } from '../port-page.query';

const supplierId = 'org-1';

function sqlText(sql: Prisma.Sql): string {
  return sql.text.replace(/\s+/g, ' ').trim();
}

describe('listPortPage', () => {
  const queryRaw = vi.fn();
  const run = (query: PortListQuery) =>
    listPortPage({ $queryRaw: queryRaw }, CONSOLE_PORT_TABLE, supplierId, query, consolePortPaginationConfig);
  const pageSql = (): Prisma.Sql => queryRaw.mock.calls[0][0];
  const countSql = (): Prisma.Sql => queryRaw.mock.calls[1][0];

  beforeEach(() => {
    queryRaw.mockReset();
    queryRaw.mockResolvedValueOnce([{ id: 'cp-2' }, { id: 'cp-1' }]).mockResolvedValueOnce([{ count: 12 }]);
  });

  it('returns the page ids in database order and the total', async () => {
    await expect(run({})).resolves.toEqual({ ids: ['cp-2', 'cp-1'], totalItems: 12 });
  });

  it('pins both queries to the supplier through the parent device and sorts by natural name with an id tiebreak', async () => {
    await run({});
    for (const sql of [pageSql(), countSql()]) {
      expect(sqlText(sql)).toContain('FROM "ConsolePort" p JOIN "Device" d ON d."id" = p."deviceId" LEFT JOIN');
      expect(sqlText(sql)).toContain('WHERE d."supplierId" = $1');
      expect(sql.values[0]).toBe(supplierId);
    }
    expect(sqlText(pageSql())).toContain('ORDER BY p."name" ASC, p."id" ASC');
  });

  it('searches the port columns and the parent device name together', async () => {
    await run({ search: 'leaf' });
    expect(sqlText(pageSql())).toContain(
      `(p."name"::text ILIKE $2 ESCAPE '\\' OR p."description"::text ILIKE $3 ESCAPE '\\' OR d."name"::text ILIKE $4 ESCAPE '\\')`,
    );
  });

  it('filters by the parent device zone, role and rack', async () => {
    await run({ zoneId: 'zone-1', deviceRole: DeviceRole.Server, rackId: 'rack-1' });
    const text = sqlText(pageSql());
    expect(text).toContain('d."zoneId"::text = $2');
    expect(text).toContain('d."role"::text = $3');
    expect(text).toContain(
      'EXISTS (SELECT 1 FROM "DeviceRackAssignment" ra WHERE ra."deviceId" = d."id" AND ra."rackId" = $4 AND ra."deletedAt" IS NULL)',
    );
    expect(pageSql().values.slice(1, 4)).toEqual(['zone-1', DeviceRole.Server, 'rack-1']);
  });

  it('matches cabled ports through a termination of their own type and negates it for not cabled', async () => {
    await run({ cabled: true });
    expect(sqlText(pageSql())).toContain(
      'EXISTS ( SELECT 1 FROM "CableTermination" ct JOIN "Cable" cab ON cab."id" = ct."cableId" AND cab."deletedAt" IS NULL WHERE ct."terminationType" = $2::"CableTerminationType" AND ct."terminationId" = p."id" )',
    );
    expect(pageSql().values[1]).toBe(CableTerminationType.CONSOLE_PORT);

    queryRaw.mockReset().mockResolvedValue([]);
    await run({ cabled: false });
    expect(sqlText(pageSql())).toContain('NOT EXISTS ( SELECT 1 FROM "CableTermination" ct');
  });

  it('counts a port as connected only when its cable has a far-end termination', async () => {
    await run({ connected: true });
    expect(sqlText(pageSql())).toContain(
      'ct."terminationId" = p."id" AND EXISTS ( SELECT 1 FROM "CableTermination" far WHERE far."cableId" = ct."cableId" AND far."id" <> ct."id" ) )',
    );
  });

  it('treats occupied as cabled for console ports', async () => {
    await run({ occupied: false });
    expect(sqlText(pageSql())).toContain('NOT EXISTS ( SELECT 1 FROM "CableTermination" ct');
    expect(sqlText(pageSql())).not.toContain('far');
  });

  it('matches the zone, rack and device pills by name and the role and type pills by value', async () => {
    await run({ filters: 'zone:eq:DC1|rack:neq:R01|device:contains:leaf|deviceRole:eq:Switch|type:eq:RJ45' });
    const text = sqlText(pageSql());
    expect(text).toContain('LEFT JOIN "Zone" z ON z."id" = d."zoneId"');
    expect(text).toContain('LEFT JOIN "Rack" r ON r."id" = dra."rackId"');
    expect(text).toContain('lower(r."name"::text) IS DISTINCT FROM $2');
    expect(text).toContain(`d."name"::text ILIKE $3 ESCAPE '\\'`);
    expect(text).toContain('(lower(z."name"::text) = $4)');
    expect(text).toContain('(d."role"::text = $5)');
    expect(text).toContain('(p."type"::text = $6)');
    expect(pageSql().values.slice(1, 6)).toEqual(['r01', '%leaf%', 'dc1', 'Switch', 'RJ45']);
  });

  it('reads the cabled, connected and occupied pills as the cable predicates', async () => {
    await run({ filters: 'cabled:eq:Yes|connected:eq:No|occupied:neq:Yes' });
    const text = sqlText(pageSql());
    expect(text).toContain(
      'AND EXISTS ( SELECT 1 FROM "CableTermination" ct JOIN "Cable" cab ON cab."id" = ct."cableId" AND cab."deletedAt" IS NULL WHERE ct."terminationType" = $2::"CableTerminationType" AND ct."terminationId" = p."id" )',
    );
    expect(text).toContain(
      'AND NOT EXISTS ( SELECT 1 FROM "CableTermination" ct JOIN "Cable" cab ON cab."id" = ct."cableId" AND cab."deletedAt" IS NULL WHERE ct."terminationType" = $3',
    );
    expect(text).toContain('far."id" <> ct."id"');
    expect(text.match(/NOT EXISTS/g)).toHaveLength(2);
  });

  it('ignores a flag pill that is not a yes or no', async () => {
    await run({ filters: 'cabled:contains:Yes' });
    expect(sqlText(pageSql())).not.toContain('CableTermination');
  });

  it('requires every listed tag through the tag subquery of its own object type', async () => {
    await run({ tagId: ['tag-a', 'tag-b'] });
    expect(sqlText(pageSql())).toContain('p."id" IN ( SELECT ta."objectId" FROM "TagAssignment" ta');
    expect(pageSql().values.slice(1, 5)).toEqual([TagObjectType.CONSOLE_PORT, 'tag-a', 'tag-b', 2]);
  });
});

describe('listPortRecords', () => {
  const queryRaw = vi.fn();

  beforeEach(() => {
    ActiveRecordRegistry.configureForTest({ $queryRaw: queryRaw }, () => ({
      organizationId: supplierId,
      permissions: new Set<string>(),
    }));
    queryRaw.mockResolvedValueOnce([{ id: 'b' }, { id: 'gone' }, { id: 'a' }]).mockResolvedValueOnce([{ count: 7 }]);
  });

  it('hydrates the page ids, keeps the raw order and drops ids the scoped re-read no longer sees', async () => {
    const hydrate = vi.fn().mockResolvedValue([{ data: { id: 'a' } }, { data: { id: 'b' } }]);

    const result = await listPortRecords(
      CONSOLE_PORT_TABLE,
      { page: 2, pageSize: 3 },
      consolePortPaginationConfig,
      hydrate,
    );

    expect(hydrate).toHaveBeenCalledWith(['b', 'gone', 'a']);
    expect(result.data).toEqual([{ data: { id: 'b' } }, { data: { id: 'a' } }]);
    expect(result.meta).toEqual({ page: 2, pageSize: 3, totalItems: 7, totalPages: 3 });
  });
});
