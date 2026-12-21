import { CableTerminationType } from '@repo/database';
import { describe, expect, it, vi } from 'vitest';
import {
  type FarEndClient,
  findPortRows,
  groupIdsByType,
  NOT_CABLED,
  portOwnership,
  resolveFarEnds,
  toConnection,
} from '../cable-far-end.query';

const { INTERFACE, POWER_OUTLET, POWER_PORT, CIRCUIT_TERMINATION } = CableTerminationType;

const portSelect = {
  id: true,
  name: true,
  device: { select: { id: true, name: true, role: true, zoneId: true } },
};
const outletSelect = {
  ...portSelect,
  device: {
    select: {
      ...portSelect.device.select,
      pdu: { select: { switchable: true } },
      primaryIp4: { select: { id: true, address: true } },
    },
  },
};
const circuitSelect = { id: true, termSide: true, circuit: { select: { id: true, cid: true } } };

function client() {
  const delegate = () => ({ findMany: vi.fn().mockResolvedValue([]) });
  return {
    cableTermination: delegate(),
    interface: delegate(),
    consolePort: delegate(),
    consoleServerPort: delegate(),
    powerPort: delegate(),
    powerOutlet: delegate(),
    frontPort: delegate(),
    rearPort: delegate(),
    circuitTermination: delegate(),
  };
}

const asClient = (prisma: ReturnType<typeof client>) => prisma as unknown as FarEndClient;

const cable = (id: string, ends: Array<[CableTerminationType, string]>) => ({
  id,
  label: `${id}-label`,
  status: 'CONNECTED',
  type: 'CAT6',
  color: null,
  terminations: ends.map(([terminationType, terminationId]) => ({ terminationType, terminationId })),
});

const pdu = { id: 'pdu-1', name: 'pdu-a', role: 'PDU', zoneId: 'zone-1' };
const sw = { id: 'sw-1', name: 'leaf-1', role: 'NETWORK_SWITCH', zoneId: 'zone-1' };

describe('findPortRows', () => {
  it.each([
    [CableTerminationType.CONSOLE_PORT, 'consolePort'],
    [CableTerminationType.CONSOLE_SERVER_PORT, 'consoleServerPort'],
    [CableTerminationType.POWER_PORT, 'powerPort'],
    [CableTerminationType.FRONT_PORT, 'frontPort'],
    [CableTerminationType.REAR_PORT, 'rearPort'],
  ] as const)('queries %s through the %s delegate pinned to the supplier', async (type, delegate) => {
    const prisma = client();

    await findPortRows(asClient(prisma), type, ['p-1'], { supplierId: 's-1' });

    expect(prisma[delegate].findMany).toHaveBeenCalledWith({
      where: { id: { in: ['p-1'] }, device: { supplierId: 's-1' } },
      select: portSelect,
    });
  });

  it("reads an outlet's PDU switchable flag and primary IPv4 in the same query", async () => {
    const prisma = client();
    const ip = { id: 'ip-1', address: '10.4.0.17/16' };
    prisma.powerOutlet.findMany.mockResolvedValue([
      { id: 'o-1', name: 'Outlet-1', device: { ...pdu, pdu: { switchable: true }, primaryIp4: ip } },
      { id: 'o-2', name: 'Outlet-2', device: { ...pdu, pdu: { switchable: null }, primaryIp4: null } },
    ]);

    const rows = await findPortRows(asClient(prisma), POWER_OUTLET, ['o-1', 'o-2'], { supplierId: 's-1' });

    expect(prisma.powerOutlet.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.powerOutlet.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['o-1', 'o-2'] }, device: { supplierId: 's-1' } },
      select: outletSelect,
    });
    expect(rows).toEqual([
      { id: 'o-1', name: 'Outlet-1', device: pdu, circuit: null, pdu: { switchable: true, primaryIp4: ip } },
      { id: 'o-2', name: 'Outlet-2', device: pdu, circuit: null, pdu: { switchable: null, primaryIp4: null } },
    ]);
  });

  it('leaves the PDU out for an outlet on a device that is not a PDU', async () => {
    const prisma = client();
    prisma.powerOutlet.findMany.mockResolvedValue([
      { id: 'o-1', name: 'Outlet-1', device: { ...sw, pdu: null, primaryIp4: null } },
    ]);

    const [row] = await findPortRows(asClient(prisma), POWER_OUTLET, ['o-1'], { supplierId: 's-1' });

    expect(row).toEqual({ id: 'o-1', name: 'Outlet-1', device: sw, circuit: null });
  });

  it('drops the supplier pin for the operator scope', async () => {
    const prisma = client();

    await findPortRows(asClient(prisma), POWER_PORT, ['p-1'], { supplierId: null });
    await findPortRows(asClient(prisma), CIRCUIT_TERMINATION, ['ct-1'], { supplierId: null });

    expect(prisma.powerPort.findMany).toHaveBeenCalledWith({ where: { id: { in: ['p-1'] } }, select: portSelect });
    expect(prisma.circuitTermination.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['ct-1'] }, deletedAt: null },
      select: circuitSelect,
    });
  });

  it('skips soft-deleted interfaces only when asked', async () => {
    const prisma = client();

    await findPortRows(asClient(prisma), INTERFACE, ['if-1'], { supplierId: 's-1', liveInterfacesOnly: true });
    await findPortRows(asClient(prisma), INTERFACE, ['if-1'], { supplierId: 's-1' });

    expect(prisma.interface.findMany.mock.calls.map(([args]) => args.where.deletedAt)).toEqual([null, undefined]);
  });

  it('resolves circuit sides on the supplier circuits, with the circuit in place of a device', async () => {
    const prisma = client();
    prisma.circuitTermination.findMany.mockResolvedValue([
      { id: 'ct-1', termSide: 'A', circuit: { id: 'circuit-1', cid: 'CID-100' } },
    ]);

    const rows = await findPortRows(asClient(prisma), CIRCUIT_TERMINATION, ['ct-1'], { supplierId: 's-1' });

    expect(prisma.circuitTermination.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['ct-1'] }, deletedAt: null, circuit: { organizationId: 's-1' } },
      select: circuitSelect,
    });
    expect(rows).toEqual([
      { id: 'ct-1', name: 'Side A', device: null, circuit: { id: 'circuit-1', cid: 'CID-100', termSide: 'A' } },
    ]);
  });
});

describe('groupIdsByType', () => {
  it('buckets ids per termination type in first-seen order', () => {
    const grouped = groupIdsByType([
      { terminationType: INTERFACE, terminationId: 'if-1' },
      { terminationType: CableTerminationType.REAR_PORT, terminationId: 'rp-1' },
      { terminationType: INTERFACE, terminationId: 'if-2' },
    ]);

    expect([...grouped]).toEqual([
      [INTERFACE, ['if-1', 'if-2']],
      [CableTerminationType.REAR_PORT, ['rp-1']],
    ]);
  });
});

describe('resolveFarEnds', () => {
  it('runs no query for no ports', async () => {
    const prisma = client();

    const ends = await resolveFarEnds(asClient(prisma), [], { supplierId: 's-1' });

    expect(ends({ terminationType: POWER_PORT, terminationId: 'psu-1' })).toBeUndefined();
    expect(prisma.cableTermination.findMany).not.toHaveBeenCalled();
  });

  it('resolves the far port and device of a two-ended cable', async () => {
    const prisma = client();
    prisma.cableTermination.findMany.mockResolvedValue([
      {
        terminationType: POWER_PORT,
        terminationId: 'psu-1',
        cable: cable('cable-1', [
          [POWER_PORT, 'psu-1'],
          [POWER_OUTLET, 'outlet-1'],
        ]),
      },
    ]);
    prisma.powerOutlet.findMany.mockResolvedValue([
      { id: 'outlet-1', name: 'outlet-1', device: { ...pdu, pdu: null, primaryIp4: null } },
    ]);

    const ends = await resolveFarEnds(asClient(prisma), [{ terminationType: POWER_PORT, terminationId: 'psu-1' }], {
      supplierId: 's-1',
    });

    expect(ends({ terminationType: POWER_PORT, terminationId: 'psu-1' })).toEqual({
      cable: { id: 'cable-1', label: 'cable-1-label', status: 'CONNECTED', type: 'CAT6', color: null },
      far: { terminationType: POWER_OUTLET, terminationId: 'outlet-1' },
      farPort: { id: 'outlet-1', name: 'outlet-1', device: pdu, circuit: null },
    });
    expect(prisma.powerOutlet.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['outlet-1'] }, device: { supplierId: 's-1' } },
      select: outletSelect,
    });
  });

  it('keeps a one-ended cable with no far end', async () => {
    const prisma = client();
    prisma.cableTermination.findMany.mockResolvedValue([
      { terminationType: POWER_PORT, terminationId: 'psu-1', cable: cable('cable-1', [[POWER_PORT, 'psu-1']]) },
    ]);

    const ends = await resolveFarEnds(asClient(prisma), [{ terminationType: POWER_PORT, terminationId: 'psu-1' }], {
      supplierId: 's-1',
    });

    expect(ends({ terminationType: POWER_PORT, terminationId: 'psu-1' })).toMatchObject({ far: null, farPort: null });
    expect(prisma.powerOutlet.findMany).not.toHaveBeenCalled();
  });

  it('leaves uncabled ports out and keeps a far port outside the scope as missing', async () => {
    const prisma = client();
    prisma.cableTermination.findMany.mockResolvedValue([
      {
        terminationType: POWER_PORT,
        terminationId: 'psu-1',
        cable: cable('cable-1', [
          [POWER_PORT, 'psu-1'],
          [POWER_OUTLET, 'foreign-outlet'],
        ]),
      },
    ]);

    const ends = await resolveFarEnds(
      asClient(prisma),
      [
        { terminationType: POWER_PORT, terminationId: 'psu-1' },
        { terminationType: POWER_PORT, terminationId: 'psu-2' },
      ],
      { supplierId: 's-1' },
    );

    expect(ends({ terminationType: POWER_PORT, terminationId: 'psu-2' })).toBeUndefined();
    expect(ends({ terminationType: POWER_PORT, terminationId: 'psu-1' })).toMatchObject({
      far: { terminationType: POWER_OUTLET, terminationId: 'foreign-outlet' },
      farPort: null,
    });
  });

  it('batches mixed local and far kinds into one query per kind, skipping soft-deleted far interfaces', async () => {
    const prisma = client();
    prisma.cableTermination.findMany.mockResolvedValue([
      {
        terminationType: INTERFACE,
        terminationId: 'eth0',
        cable: cable('cable-1', [
          [INTERFACE, 'eth0'],
          [INTERFACE, 'swp1'],
        ]),
      },
      {
        terminationType: INTERFACE,
        terminationId: 'eth1',
        cable: cable('cable-2', [
          [INTERFACE, 'eth1'],
          [CIRCUIT_TERMINATION, 'ct-1'],
        ]),
      },
      {
        terminationType: POWER_PORT,
        terminationId: 'psu-1',
        cable: cable('cable-3', [
          [POWER_OUTLET, 'outlet-1'],
          [POWER_PORT, 'psu-1'],
        ]),
      },
    ]);
    prisma.interface.findMany.mockResolvedValue([{ id: 'swp1', name: 'swp1', device: sw }]);
    prisma.circuitTermination.findMany.mockResolvedValue([
      { id: 'ct-1', termSide: 'Z', circuit: { id: 'circuit-1', cid: 'CID-1' } },
    ]);
    prisma.powerOutlet.findMany.mockResolvedValue([
      { id: 'outlet-1', name: 'outlet-1', device: { ...pdu, pdu: null, primaryIp4: null } },
    ]);

    const ends = await resolveFarEnds(
      asClient(prisma),
      [
        { terminationType: INTERFACE, terminationId: 'eth0' },
        { terminationType: INTERFACE, terminationId: 'eth1' },
        { terminationType: POWER_PORT, terminationId: 'psu-1' },
      ],
      { supplierId: null },
    );

    expect(prisma.cableTermination.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.cableTermination.findMany.mock.calls[0][0].where).toEqual({
      OR: [
        { terminationType: INTERFACE, terminationId: { in: ['eth0', 'eth1'] } },
        { terminationType: POWER_PORT, terminationId: { in: ['psu-1'] } },
      ],
      cable: { deletedAt: null },
    });
    expect(prisma.interface.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['swp1'] }, deletedAt: null },
      select: portSelect,
    });
    expect(ends({ terminationType: INTERFACE, terminationId: 'eth0' })?.farPort).toEqual({
      id: 'swp1',
      name: 'swp1',
      device: sw,
      circuit: null,
    });
    expect(ends({ terminationType: INTERFACE, terminationId: 'eth1' })?.farPort).toEqual({
      id: 'ct-1',
      name: 'Side Z',
      device: null,
      circuit: { id: 'circuit-1', cid: 'CID-1', termSide: 'Z' },
    });
    expect(ends({ terminationType: POWER_PORT, terminationId: 'psu-1' })?.farPort?.device).toEqual(pdu);
  });
});

describe('toConnection', () => {
  const end = {
    cable: { id: 'cable-1', label: 'C-1', status: 'CONNECTED' as const, type: null, color: 'red' },
    far: { terminationType: POWER_OUTLET, terminationId: 'outlet-1' },
    farPort: {
      id: 'outlet-1',
      name: 'OUT-1',
      device: { id: 'pdu-1', name: 'pdu-a', role: null, zoneId: 'zone-1' },
      circuit: null,
    },
  };
  const cable = { id: 'cable-1', label: 'C-1', status: 'CONNECTED' };

  it('reads an uncabled port as not cabled', () => {
    expect(toConnection(undefined, (device) => device)).toEqual(NOT_CABLED);
  });

  it('projects a resolved far end through the device picker', () => {
    expect(toConnection(end, ({ id, name }) => ({ id, name }))).toEqual({
      cable,
      connectedEndpoint: {
        cable,
        port: { id: 'outlet-1', name: 'OUT-1', type: POWER_OUTLET },
        device: { id: 'pdu-1', name: 'pdu-a' },
        circuit: null,
      },
      pathStatus: 'complete',
      occupied: true,
    });
  });

  it("carries the far outlet's PDU onto the far end, and nothing for other far ports", () => {
    const pdu = { switchable: true, primaryIp4: { id: 'ip-1', address: '10.4.0.17/16' } };

    expect(
      toConnection({ ...end, farPort: { ...end.farPort, pdu } }, (device) => device).connectedEndpoint,
    ).toMatchObject({ pdu });
    expect(toConnection(end, (device) => device).connectedEndpoint).not.toHaveProperty('pdu');
  });

  it('reads a cable without a resolved far port as far end missing', () => {
    expect(toConnection({ ...end, farPort: null }, (device) => device)).toEqual({
      cable,
      connectedEndpoint: null,
      pathStatus: 'farEndMissing',
      occupied: true,
    });
  });
});

describe('portOwnership', () => {
  it("sorts live ports into the supplier's and other suppliers', leaving refs to deleted ports out", async () => {
    const prisma = client();
    prisma.interface.findMany.mockImplementation(async ({ where }: { where: { device?: object } }) =>
      where.device
        ? [{ id: 'mine', name: 'eth0', device: null }]
        : [
            { id: 'mine', name: 'eth0', device: null },
            { id: 'theirs', name: 'eth1', device: null },
          ],
    );

    const { owned, foreign } = await portOwnership(
      asClient(prisma),
      [
        { terminationType: INTERFACE, terminationId: 'mine' },
        { terminationType: INTERFACE, terminationId: 'theirs' },
        { terminationType: INTERFACE, terminationId: 'deleted' },
      ],
      'org-1',
    );

    expect({ owned: [...owned], foreign: [...foreign] }).toEqual({
      owned: ['INTERFACE:mine'],
      foreign: ['INTERFACE:theirs'],
    });
    expect(prisma.interface.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ['mine', 'theirs', 'deleted'] }, device: { supplierId: 'org-1' } },
      }),
    );
  });
});
