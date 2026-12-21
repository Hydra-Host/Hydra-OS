import type { Connection } from '@repo/api-client';
import { CircuitTerminationSide } from '@repo/database';
import { NOT_CABLED } from '@repo/device-domain';
import type { ConnectedEndpointService } from 'src/dcim/connected-endpoint/connected-endpoint.service';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CircuitTerminationRecord } from '../circuit-termination.record';
import { CircuitTerminationService } from '../circuit-termination.service';

const row = {
  id: 'term-1',
  termSide: CircuitTerminationSide.A,
  portSpeed: 100_000_000,
  upstreamSpeed: null,
  xconnectId: 'XC-1',
  description: null,
  circuitId: 'c-1',
  zoneId: 'z-1',
  zone: { id: 'z-1', name: 'AMS1', region: { id: 'r-1', name: 'Europe' } },
  providerNetworkId: null,
  providerNetwork: null,
  createdAt: new Date('2026-09-01T00:00:00Z'),
  updatedAt: new Date('2026-09-02T00:00:00Z'),
  deletedAt: null,
};

const cabled: Connection = {
  cable: { id: 'cable-1', label: 'XC-1', status: 'CONNECTED' },
  connectedEndpoint: {
    cable: { id: 'cable-1', label: 'XC-1', status: 'CONNECTED' },
    port: { id: 'if-1', name: 'swp1', type: 'INTERFACE' },
    device: { id: 'dev-1', name: 'leaf-1', role: 'Switch' },
    circuit: null,
  },
  pathStatus: 'complete',
  occupied: true,
};

const forPort = vi.fn<ConnectedEndpointService['forPort']>().mockResolvedValue(NOT_CABLED);
const forPorts = vi.fn<ConnectedEndpointService['forPorts']>();
const build = () => new CircuitTerminationService({ forPort, forPorts } as unknown as ConnectedEndpointService);

describe('CircuitTerminationService', () => {
  afterEach(() => vi.restoreAllMocks());

  it('creates under the path circuit and presents the nested zone, region and an uncabled endpoint', async () => {
    const create = vi
      .spyOn(CircuitTerminationRecord, 'createInCircuit')
      .mockResolvedValue(CircuitTerminationRecord.fromRow(row));
    const body = { termSide: CircuitTerminationSide.A, zoneId: 'z-1' };

    const result = await build().create('c-1', body);

    expect(create).toHaveBeenCalledWith('c-1', body);
    expect(result).toMatchObject({
      zone: { id: 'z-1', name: 'AMS1', region: { id: 'r-1', name: 'Europe' } },
      providerNetwork: null,
      connectedEndpoint: null,
    });
  });

  it('presents the cable and far end of a cabled side', async () => {
    forPort.mockResolvedValueOnce(cabled);
    vi.spyOn(CircuitTerminationRecord, 'updateInCircuit').mockResolvedValue(CircuitTerminationRecord.fromRow(row));

    const result = await build().update('c-1', 'term-1', { xconnectId: 'XC-1' });

    expect(forPort).toHaveBeenCalledWith('CIRCUIT_TERMINATION', 'term-1');
    expect(result).toMatchObject({ cable: { id: 'cable-1' }, pathStatus: 'complete', occupied: true });
    expect(result.connectedEndpoint?.device).toEqual({ id: 'dev-1', name: 'leaf-1', role: 'Switch' });
  });

  it('presents a side that ends on a provider network', async () => {
    vi.spyOn(CircuitTerminationRecord, 'updateInCircuit').mockResolvedValue(
      CircuitTerminationRecord.fromRow({
        ...row,
        zoneId: null,
        zone: null,
        providerNetworkId: 'pn-1',
        providerNetwork: { id: 'pn-1', name: 'Peering' },
      }),
    );

    const result = await build().update('c-1', 'term-1', { providerNetworkId: 'pn-1', zoneId: null });

    expect(result.zone).toBeNull();
    expect(result.providerNetwork).toEqual({ id: 'pn-1', name: 'Peering' });
  });

  it('lists each side with its circuit, provider and connection', async () => {
    const circuit = { id: 'c-1', cid: 'CKT-1', provider: { id: 'p-1', name: 'Cogent' } };
    const meta = { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 };
    vi.spyOn(CircuitTerminationRecord, 'listPaginated').mockResolvedValue({ data: [{ ...row, circuit }], meta });
    forPorts.mockResolvedValueOnce(() => cabled);

    const result = await build().list({ page: 1 });

    expect(forPorts).toHaveBeenCalledWith('CIRCUIT_TERMINATION', ['term-1']);
    expect(result.meta).toEqual(meta);
    expect(result.data[0]).toMatchObject({ id: 'term-1', circuit, cable: { id: 'cable-1' } });
  });

  it('deletes through the path circuit', async () => {
    const remove = vi.spyOn(CircuitTerminationRecord, 'deleteInCircuit').mockResolvedValue();

    await build().delete('c-1', 'term-1');

    expect(remove).toHaveBeenCalledWith('c-1', 'term-1');
  });
});
