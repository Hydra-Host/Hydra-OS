import { Test } from '@nestjs/testing';
import { CableStatus, CableTerminationType } from '@repo/database';
import { NOT_CABLED } from '@repo/device-domain';
import { ContextService } from 'src/common/context/context.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectedEndpointService } from '../connected-endpoint.service';

const prisma = {
  cableTermination: { findMany: vi.fn() },
  interface: { findMany: vi.fn() },
  consolePort: { findMany: vi.fn() },
  consoleServerPort: { findMany: vi.fn() },
  powerPort: { findMany: vi.fn() },
  powerOutlet: { findMany: vi.fn() },
  frontPort: { findMany: vi.fn() },
  rearPort: { findMany: vi.fn() },
};

const farDelegates = [
  [CableTerminationType.CONSOLE_PORT, prisma.consolePort],
  [CableTerminationType.POWER_PORT, prisma.powerPort],
  [CableTerminationType.REAR_PORT, prisma.rearPort],
] as const;

const cable = (
  id: string,
  terminations: Array<[CableTerminationType, string]>,
  status: CableStatus = CableStatus.CONNECTED,
) => ({
  id,
  label: `C-${id}`,
  status,
  terminations: terminations.map(([terminationType, terminationId]) => ({ terminationType, terminationId })),
});

describe('ConnectedEndpointService', () => {
  let service: ConnectedEndpointService;

  beforeEach(async () => {
    vi.clearAllMocks();
    for (const delegate of Object.values(prisma)) delegate.findMany.mockResolvedValue([]);
    const module = await Test.createTestingModule({
      providers: [
        ConnectedEndpointService,
        { provide: PrismaClient, useValue: prisma },
        { provide: ContextService, useValue: { organizationId: 'org-1' } },
      ],
    }).compile();
    service = module.get(ConnectedEndpointService);
  });

  it('resolves the far end of a two-ended cable', async () => {
    prisma.cableTermination.findMany.mockResolvedValue([
      {
        terminationType: CableTerminationType.INTERFACE,
        terminationId: 'if-1',
        cable: cable('c1', [
          [CableTerminationType.INTERFACE, 'if-1'],
          [CableTerminationType.INTERFACE, 'if-2'],
        ]),
      },
    ]);
    prisma.interface.findMany.mockResolvedValue([
      { id: 'if-2', name: 'swp1', device: { id: 'd-2', name: 'leaf-01', role: 'Switch' } },
    ]);

    const connection = await service.forPort(CableTerminationType.INTERFACE, 'if-1');

    expect(connection).toEqual({
      cable: { id: 'c1', label: 'C-c1', status: CableStatus.CONNECTED },
      connectedEndpoint: {
        cable: { id: 'c1', label: 'C-c1', status: CableStatus.CONNECTED },
        port: { id: 'if-2', name: 'swp1', type: CableTerminationType.INTERFACE },
        device: { id: 'd-2', name: 'leaf-01', role: 'Switch' },
        circuit: null,
      },
      pathStatus: 'complete',
      occupied: true,
    });
    expect(prisma.interface.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['if-2'] }, deletedAt: null, device: { supplierId: 'org-1' } } }),
    );
  });

  it('reports a one-ended cable as far end missing without querying ports', async () => {
    prisma.cableTermination.findMany.mockResolvedValue([
      {
        terminationType: CableTerminationType.INTERFACE,
        terminationId: 'if-1',
        cable: cable('c1', [[CableTerminationType.INTERFACE, 'if-1']], CableStatus.PLANNED),
      },
    ]);

    const connection = await service.forPort(CableTerminationType.INTERFACE, 'if-1');

    expect(connection).toEqual({
      cable: { id: 'c1', label: 'C-c1', status: CableStatus.PLANNED },
      connectedEndpoint: null,
      pathStatus: 'farEndMissing',
      occupied: true,
    });
    expect(prisma.interface.findMany).not.toHaveBeenCalled();
  });

  it('reports an uncabled port as not cabled', async () => {
    const connection = await service.forPort(CableTerminationType.INTERFACE, 'if-9');

    expect(connection).toEqual({ cable: null, connectedEndpoint: null, pathStatus: 'notCabled', occupied: false });
  });

  it('batches far-end lookups with one query per far port kind', async () => {
    prisma.cableTermination.findMany.mockResolvedValue([
      {
        terminationType: CableTerminationType.CONSOLE_PORT,
        terminationId: 'cp-1',
        cable: cable('c1', [
          [CableTerminationType.CONSOLE_PORT, 'cp-1'],
          [CableTerminationType.CONSOLE_SERVER_PORT, 'csp-1'],
        ]),
      },
      {
        terminationType: CableTerminationType.CONSOLE_PORT,
        terminationId: 'cp-2',
        cable: cable('c2', [
          [CableTerminationType.CONSOLE_PORT, 'cp-2'],
          [CableTerminationType.CONSOLE_SERVER_PORT, 'csp-2'],
        ]),
      },
      {
        terminationType: CableTerminationType.CONSOLE_PORT,
        terminationId: 'cp-3',
        cable: cable('c3', [
          [CableTerminationType.FRONT_PORT, 'fp-1'],
          [CableTerminationType.CONSOLE_PORT, 'cp-3'],
        ]),
      },
    ]);
    prisma.consoleServerPort.findMany.mockResolvedValue([
      { id: 'csp-1', name: 'ttyS1', device: { id: 'd-9', name: 'console-01', role: 'Switch' } },
      { id: 'csp-2', name: 'ttyS2', device: { id: 'd-9', name: 'console-01', role: 'Switch' } },
    ]);
    prisma.frontPort.findMany.mockResolvedValue([
      { id: 'fp-1', name: 'P1', device: { id: 'd-7', name: 'panel-01', role: 'PatchPanel' } },
    ]);

    const connectionOf = await service.forPorts(CableTerminationType.CONSOLE_PORT, ['cp-1', 'cp-2', 'cp-3', 'cp-4']);

    expect(prisma.cableTermination.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.consoleServerPort.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.consoleServerPort.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['csp-1', 'csp-2'] }, device: { supplierId: 'org-1' } } }),
    );
    expect(prisma.frontPort.findMany).toHaveBeenCalledTimes(1);
    expect(connectionOf('cp-1').connectedEndpoint?.port).toEqual({
      id: 'csp-1',
      name: 'ttyS1',
      type: CableTerminationType.CONSOLE_SERVER_PORT,
    });
    expect(connectionOf('cp-2').connectedEndpoint?.device).toEqual({ id: 'd-9', name: 'console-01', role: 'Switch' });
    expect(connectionOf('cp-3').connectedEndpoint?.port).toEqual({
      id: 'fp-1',
      name: 'P1',
      type: CableTerminationType.FRONT_PORT,
    });
    expect(connectionOf('cp-4').pathStatus).toBe('notCabled');
  });

  it.each(farDelegates)('resolves a %s far end through its own port table', async (farType, delegate) => {
    prisma.cableTermination.findMany.mockResolvedValue([
      {
        terminationType: CableTerminationType.INTERFACE,
        terminationId: 'if-1',
        cable: cable('c1', [
          [CableTerminationType.INTERFACE, 'if-1'],
          [farType, 'far-1'],
        ]),
      },
    ]);
    delegate.findMany.mockResolvedValue([
      { id: 'far-1', name: 'P1', device: { id: 'd-2', name: 'far-01', role: null } },
    ]);

    const connection = await service.forPort(CableTerminationType.INTERFACE, 'if-1');

    expect(delegate.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['far-1'] }, device: { supplierId: 'org-1' } },
      select: { id: true, name: true, device: { select: { id: true, name: true, role: true, zoneId: true } } },
    });
    expect(connection.pathStatus).toBe('complete');
    expect(connection.connectedEndpoint).toEqual({
      cable: { id: 'c1', label: 'C-c1', status: CableStatus.CONNECTED },
      port: { id: 'far-1', name: 'P1', type: farType },
      device: { id: 'd-2', name: 'far-01', role: null },
      circuit: null,
    });
  });

  describe('power port to a PDU outlet', () => {
    const ip = { id: 'ip-1', address: '10.4.0.17/16' };
    const pduDevice = { id: 'pdu-1', name: 'sim-pdu-1', role: 'PDU' };

    beforeEach(() => {
      prisma.cableTermination.findMany.mockResolvedValue(
        ['1', '2', '3', '4', '5'].map((n) => ({
          terminationType: CableTerminationType.POWER_PORT,
          terminationId: `psu-${n}`,
          cable: cable(`c${n}`, [
            [CableTerminationType.POWER_PORT, `psu-${n}`],
            [CableTerminationType.POWER_OUTLET, `o-${n}`],
          ]),
        })),
      );
      prisma.powerOutlet.findMany.mockResolvedValue([
        { id: 'o-1', name: 'Outlet-1', device: { ...pduDevice, pdu: { switchable: true }, primaryIp4: ip } },
        { id: 'o-2', name: 'Outlet-2', device: { ...pduDevice, pdu: { switchable: false }, primaryIp4: ip } },
        { id: 'o-3', name: 'Outlet-3', device: { ...pduDevice, pdu: { switchable: null }, primaryIp4: ip } },
        { id: 'o-4', name: 'Outlet-4', device: { ...pduDevice, pdu: { switchable: true }, primaryIp4: null } },
        {
          id: 'o-5',
          name: 'Outlet-5',
          device: { id: 'cdu-1', name: 'cdu-01', role: 'CDU', pdu: null, primaryIp4: ip },
        },
      ]);
    });

    it('carries the switchable flag and primary IPv4 of the far PDU, from the one outlet query', async () => {
      const connectionOf = await service.forPorts(CableTerminationType.POWER_PORT, [
        'psu-1',
        'psu-2',
        'psu-3',
        'psu-4',
      ]);

      expect(prisma.powerOutlet.findMany).toHaveBeenCalledTimes(1);
      expect(connectionOf('psu-1').connectedEndpoint).toEqual({
        cable: { id: 'c1', label: 'C-c1', status: CableStatus.CONNECTED },
        port: { id: 'o-1', name: 'Outlet-1', type: CableTerminationType.POWER_OUTLET },
        device: pduDevice,
        circuit: null,
        pdu: { switchable: true, primaryIp4: ip },
      });
      expect(connectionOf('psu-2').connectedEndpoint?.pdu).toEqual({ switchable: false, primaryIp4: ip });
      expect(connectionOf('psu-3').connectedEndpoint?.pdu).toEqual({ switchable: null, primaryIp4: ip });
      expect(connectionOf('psu-4').connectedEndpoint?.pdu).toEqual({ switchable: true, primaryIp4: null });
    });

    it('leaves the PDU off an outlet on a device that is not a PDU', async () => {
      const connection = await service.forPort(CableTerminationType.POWER_PORT, 'psu-5');

      expect(connection.connectedEndpoint).toEqual({
        cable: { id: 'c5', label: 'C-c5', status: CableStatus.CONNECTED },
        port: { id: 'o-5', name: 'Outlet-5', type: CableTerminationType.POWER_OUTLET },
        device: { id: 'cdu-1', name: 'cdu-01', role: 'CDU' },
        circuit: null,
      });
    });
  });

  it('skips the queries for an empty id list', async () => {
    const connectionOf = await service.forPorts(CableTerminationType.INTERFACE, []);

    expect(connectionOf('if-1')).toEqual(NOT_CABLED);
    expect(prisma.cableTermination.findMany).not.toHaveBeenCalled();
  });
});
