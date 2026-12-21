import { CABLE_ENDS, CableTerminationType } from '@repo/database';
import { describe, expect, it, vi } from 'vitest';
import {
  type CableEndRow,
  cableListConditions,
  findCableEndRows,
  hasProviderNetworkCircuitSide,
  resolveCableEnds,
} from '../cable-ends.query';

function endRow(overrides: Partial<CableEndRow>): CableEndRow {
  return {
    cableId: 'cable-1',
    cableSide: 'A',
    terminationType: 'INTERFACE',
    terminationId: 'if-1',
    portName: 'eth0',
    interfaceType: 'ETHERNET_25G',
    interfaceDeletedAt: null,
    deviceId: 'dev-1',
    deviceName: 'gpu-01',
    deviceRole: 'Server',
    deviceDeletedAt: null,
    circuitId: null,
    circuitCid: null,
    circuitTermSide: null,
    organizationId: 'org-1',
    organizationName: 'Supplier',
    zoneId: 'zone-1',
    zoneName: 'Lab',
    rackId: 'rack-1',
    rackName: 'R1',
    ...overrides,
  };
}

async function resolve(rows: CableEndRow[], cableId = 'cable-1') {
  const client = { $queryRaw: vi.fn().mockResolvedValue(rows) };
  const lookup = await resolveCableEnds(client, [cableId]);
  return lookup(cableId);
}

describe('resolveCableEnds', () => {
  it('resolves a two-ended cable to port, device, rack and zone on each side', async () => {
    const ends = await resolve([
      endRow({}),
      endRow({ cableSide: 'B', terminationId: 'if-2', portName: 'swp1', deviceId: 'dev-2', deviceName: 'leaf-1' }),
    ]);
    expect(ends.terminationCount).toBe(2);
    expect(ends.typeMismatch).toBe(false);
    expect(ends.a).toMatchObject({
      port: { id: 'if-1', name: 'eth0', type: 'INTERFACE' },
      device: { id: 'dev-1', name: 'gpu-01', role: 'Server' },
      rack: { id: 'rack-1', name: 'R1' },
      zone: { id: 'zone-1', name: 'Lab' },
    });
    expect(ends.b).toMatchObject({ port: { name: 'swp1' }, device: { name: 'leaf-1' } });
  });

  it('leaves the missing side null on a one-ended cable', async () => {
    const ends = await resolve([endRow({ cableSide: 'B' })]);
    expect(ends).toMatchObject({ a: null, terminationCount: 1, typeMismatch: false });
    expect(ends.b?.port.name).toBe('eth0');
  });

  it('flags interface ends of different types', async () => {
    const ends = await resolve([
      endRow({ interfaceType: 'IPMI_BMC' }),
      endRow({ cableSide: 'B', terminationId: 'if-2', interfaceType: 'ETHERNET_400G' }),
    ]);
    expect(ends.typeMismatch).toBe(true);
  });

  it('does not flag a mismatch when one end is not an interface', async () => {
    const ends = await resolve([
      endRow({}),
      endRow({ cableSide: 'B', terminationType: 'FRONT_PORT', terminationId: 'fp-1', interfaceType: null }),
    ]);
    expect(ends.typeMismatch).toBe(false);
  });

  it('resolves a termination whose port is gone to null but still counts it', async () => {
    const ends = await resolve([endRow({}), endRow({ cableSide: 'B', portName: null, deviceId: null })]);
    expect(ends).toMatchObject({ b: null, terminationCount: 2 });
  });

  it('resolves a circuit side to its circuit instead of a device', async () => {
    const ends = await resolve([
      endRow({}),
      endRow({
        cableSide: 'B',
        terminationType: 'CIRCUIT_TERMINATION',
        terminationId: 'ct-1',
        portName: 'Side A',
        interfaceType: null,
        deviceId: null,
        deviceName: null,
        deviceRole: null,
        circuitId: 'circuit-1',
        circuitCid: 'CID-100',
        circuitTermSide: 'A',
        rackId: null,
        rackName: null,
      }),
    ]);

    expect(ends.b).toEqual({
      port: { id: 'ct-1', name: 'Side A', type: 'CIRCUIT_TERMINATION' },
      interfaceType: null,
      device: null,
      circuit: { id: 'circuit-1', cid: 'CID-100', termSide: 'A' },
      zone: { id: 'zone-1', name: 'Lab' },
      rack: null,
    });
    expect(ends.a?.circuit).toBeNull();
  });

  it('keeps an unracked device with a null rack', async () => {
    const ends = await resolve([endRow({ rackId: null, rackName: null })]);
    expect(ends.a?.rack).toBeNull();
  });

  it('returns no ends for a cable without terminations and skips the query for no ids', async () => {
    const client = { $queryRaw: vi.fn() };
    const lookup = await resolveCableEnds(client, []);
    expect(lookup('cable-1')).toEqual({ a: null, b: null, terminationCount: 0, typeMismatch: false });
    expect(client.$queryRaw).not.toHaveBeenCalled();
  });
});

describe('cableListConditions', () => {
  it('returns nothing without filters', () => {
    expect(cableListConditions('c', {})).toEqual([]);
  });

  it('ignores pills on unknown fields and flag pills with values other than Yes or No', () => {
    expect(cableListConditions('c', { filters: 'color:eq:red|typeMismatch:eq:maybe' })).toEqual([]);
  });
});

describe('CABLE_ENDS', () => {
  it.each(Object.values(CableTerminationType))('joins the %s port table exactly once', (type) => {
    expect(CABLE_ENDS.text.split(`t."terminationType" = '${type}'`)).toHaveLength(2);
  });

  it('joins only live circuit terminations, so a soft deleted side reads as a gone port', () => {
    expect(CABLE_ENDS.text).toMatch(/JOIN "CircuitTermination" ctm ON[^\n]*\n\s*AND ctm\."deletedAt" IS NULL/);
    expect(CABLE_ENDS.text).toContain('ctm."termSide" AS "circuitTermSide", ctm."zoneId" AS "circuitZoneId"');
  });

  it("projects the interface's soft-delete stamp", () => {
    expect(CABLE_ENDS.text).toContain('i."deletedAt" AS "interfaceDeletedAt"');
  });
});

describe('findCableEndRows', () => {
  it('reads both soft-delete stamps an end needs for liveness', async () => {
    const client = { $queryRaw: vi.fn().mockResolvedValue([]) };
    await findCableEndRows(client, ['cable-1']);
    const [[strings]] = client.$queryRaw.mock.calls;
    const sql = strings.join('?');
    expect(sql).toContain('e."interfaceDeletedAt"');
    expect(sql).toContain('d."deletedAt" AS "deviceDeletedAt"');
  });

  it('joins only the live rack assignment and the live rack', async () => {
    const client = { $queryRaw: vi.fn().mockResolvedValue([]) };
    await findCableEndRows(client, ['cable-1']);
    const sql = client.$queryRaw.mock.calls[0][0].join('?');
    expect(sql).toContain('"DeviceRackAssignment" ra ON ra."deviceId" = d.id AND ra."deletedAt" IS NULL');
    expect(sql).toContain('"Rack" r ON r.id = ra."rackId" AND r."deletedAt" IS NULL');
  });

  it('takes the side and zone of a circuit end from CABLE_ENDS, which joins only live sides', async () => {
    const client = { $queryRaw: vi.fn().mockResolvedValue([]) };
    await findCableEndRows(client, ['cable-1']);
    const [[strings, ...values]] = client.$queryRaw.mock.calls;
    const sql = strings.join('?');
    expect(values).toContain(CABLE_ENDS);
    expect(sql).toContain('e."circuitTermSide"');
    expect(sql).toContain('COALESCE(d."zoneId", e."circuitZoneId")');
    expect(sql).not.toContain('"CircuitTermination"');
  });
});

describe('hasProviderNetworkCircuitSide', () => {
  it('ignores soft deleted circuit sides', async () => {
    const findFirst = vi.fn().mockResolvedValue(null);

    const found = await hasProviderNetworkCircuitSide({ circuitTermination: { findFirst } } as never, [
      { terminationType: CableTerminationType.CIRCUIT_TERMINATION, terminationId: 'ct-1' },
    ]);

    expect(found).toBe(false);
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: { in: ['ct-1'] }, providerNetworkId: { not: null }, deletedAt: null },
      select: { id: true },
    });
  });
});
