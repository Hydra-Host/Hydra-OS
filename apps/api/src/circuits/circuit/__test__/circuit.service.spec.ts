import { NotFoundException } from '@nestjs/common';
import { CircuitStatus, CircuitTerminationSide } from '@repo/database';
import { NOT_CABLED } from '@repo/device-domain';
import { CircuitTypeRecord, ProviderRecord } from '@repo/global-catalogs';
import type { TagAssignmentRepository } from '@repo/tags';
import type { ConnectedEndpointService } from 'src/dcim/connected-endpoint/connected-endpoint.service';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CircuitTerminationRecord } from '../../circuit-termination/circuit-termination.record';
import { CircuitPresenter } from '../circuit.presenter';
import { CircuitRecord } from '../circuit.record';
import { CircuitService } from '../circuit.service';

const row = {
  id: 'c-1',
  cid: 'CKT-001',
  status: CircuitStatus.ACTIVE,
  installDate: null,
  terminationDate: null,
  commitRate: null,
  description: null,
  comments: null,
  providerId: 'p-1',
  circuitTypeId: 'ct-1',
  organizationId: 'org-1',
  provider: { id: 'p-1', name: 'Cogent' },
  circuitType: { id: 'ct-1', name: 'Transit', color: 'aa1409' },
  organization: { id: 'org-1', name: 'Acme' },
  terminations: [
    {
      id: 't-a',
      termSide: CircuitTerminationSide.A,
      portSpeed: 100_000_000,
      upstreamSpeed: null,
      xconnectId: null,
      description: null,
      circuitId: 'c-1',
      zoneId: 'z-1',
      zone: { id: 'z-1', name: 'AMS1', region: { id: 'r-1', name: 'Europe' } },
      providerNetworkId: null,
      providerNetwork: null,
      createdAt: new Date('2026-09-01T00:00:00Z'),
      updatedAt: new Date('2026-09-01T00:00:00Z'),
      deletedAt: null,
    },
    {
      id: 't-z',
      termSide: CircuitTerminationSide.Z,
      portSpeed: 100_000_000,
      upstreamSpeed: null,
      xconnectId: null,
      description: null,
      circuitId: 'c-1',
      zoneId: null,
      zone: null,
      providerNetworkId: 'pn-1',
      providerNetwork: { id: 'pn-1', name: 'Cogent Peering' },
      createdAt: new Date('2026-09-01T00:00:00Z'),
      updatedAt: new Date('2026-09-01T00:00:00Z'),
      deletedAt: null,
    },
  ],
  _count: { bgpSessions: 2 },
  createdAt: new Date('2026-09-01T00:00:00Z'),
  updatedAt: new Date('2026-09-02T00:00:00Z'),
};

const meta = { page: 2, pageSize: 25, totalItems: 51, totalPages: 3 };

const tagAssignments = { tagsByObject: vi.fn().mockResolvedValue(new Map()) };
const notCabled = () => NOT_CABLED;
const connectedEndpoints = { forPorts: vi.fn().mockResolvedValue(notCabled) };
const build = () =>
  new CircuitService(
    tagAssignments as unknown as TagAssignmentRepository,
    connectedEndpoints as unknown as ConnectedEndpointService,
  );

describe('CircuitService', () => {
  afterEach(() => vi.restoreAllMocks());

  describe('list', () => {
    it('forwards the whole query to listPaginated, keeps meta and presents every row', async () => {
      const record: CircuitRecord = CircuitRecord.fromRow(row);
      const listPaginated = vi.spyOn(CircuitRecord, 'listPaginated').mockResolvedValue({ data: [record], meta });
      const query = {
        page: 2,
        pageSize: 25,
        sort: 'cid:desc',
        search: 'CKT',
        providerId: 'p-1',
        circuitTypeId: 'ct-1',
        status: CircuitStatus.ACTIVE,
      };

      const result = await build().list(query);

      expect(listPaginated).toHaveBeenCalledWith(query);
      expect(result.meta).toEqual(meta);
      expect(result.data).toEqual([CircuitPresenter.toResponse(record, [], notCabled)]);
      expect(result.data[0]?.id).toBe(row.id);
    });

    it('presents nested provider and circuitType beside the ids', async () => {
      const record: CircuitRecord = CircuitRecord.fromRow(row);
      const presented = CircuitPresenter.toResponse(record, [], notCabled);

      expect(presented.providerId).toBe('p-1');
      expect(presented.provider).toEqual({ id: 'p-1', name: 'Cogent' });
      expect(presented.circuitTypeId).toBe('ct-1');
      expect(presented.circuitType).toEqual({ id: 'ct-1', name: 'Transit', color: 'aa1409' });
      expect(presented.organization).toEqual({ id: 'org-1', name: 'Acme' });
    });

    it('presents the count of BGP sessions on the circuit', async () => {
      expect(CircuitPresenter.toResponse(CircuitRecord.fromRow(row), [], notCabled).bgpSessionCount).toBe(2);
    });

    it('presents the A side in a zone with its region and the Z side on a provider network', async () => {
      const [a, z] = CircuitPresenter.toResponse(CircuitRecord.fromRow(row), [], notCabled).terminations;

      expect(a).toMatchObject({
        termSide: CircuitTerminationSide.A,
        zone: { id: 'z-1', name: 'AMS1', region: { id: 'r-1', name: 'Europe' } },
        providerNetwork: null,
        connectedEndpoint: null,
      });
      expect(z).toMatchObject({
        termSide: CircuitTerminationSide.Z,
        zone: null,
        providerNetwork: { id: 'pn-1', name: 'Cogent Peering' },
        connectedEndpoint: null,
      });
    });

    it('returns an empty page untouched', async () => {
      vi.spyOn(CircuitRecord, 'listPaginated').mockResolvedValue({
        data: [],
        meta: { ...meta, totalItems: 0, totalPages: 0 },
      });

      const result = await build().list({ page: 1 });

      expect(result).toEqual({ data: [], meta: { ...meta, totalItems: 0, totalPages: 0 } });
    });
  });

  describe('create', () => {
    const input = { cid: 'CKT-001', providerId: 'p-1', circuitTypeId: 'ct-1' };

    it('creates once both the provider and the circuit type resolve', async () => {
      vi.spyOn(ProviderRecord, 'findByIdUnscoped').mockResolvedValue({ data: { id: 'p-1' } });
      vi.spyOn(CircuitTypeRecord, 'findByIdUnscoped').mockResolvedValue({ data: { id: 'ct-1' } });
      const record: CircuitRecord = CircuitRecord.fromRow(row);
      const create = vi.spyOn(CircuitRecord, 'create').mockResolvedValue(record);

      const result = await build().create(input);

      expect(create).toHaveBeenCalledWith(input);
      expect(result.id).toBe(row.id);
    });

    it('404s before writing when the provider is not visible', async () => {
      vi.spyOn(ProviderRecord, 'findByIdUnscoped').mockResolvedValue(null);
      vi.spyOn(CircuitTypeRecord, 'findByIdUnscoped').mockResolvedValue({ data: { id: 'ct-1' } });
      const create = vi.spyOn(CircuitRecord, 'create');

      await expect(build().create(input)).rejects.toThrow(NotFoundException);
      expect(create).not.toHaveBeenCalled();
    });

    it('404s before writing when the circuit type is not visible', async () => {
      vi.spyOn(ProviderRecord, 'findByIdUnscoped').mockResolvedValue({ data: { id: 'p-1' } });
      vi.spyOn(CircuitTypeRecord, 'findByIdUnscoped').mockResolvedValue(null);
      const create = vi.spyOn(CircuitRecord, 'create');

      await expect(build().create(input)).rejects.toThrow(NotFoundException);
      expect(create).not.toHaveBeenCalled();
    });
  });

  describe('swapTerminations', () => {
    it('swaps the sides then returns the re-read circuit', async () => {
      const swap = vi.spyOn(CircuitTerminationRecord, 'swapSides').mockResolvedValue();
      const find = vi.spyOn(CircuitRecord, 'findByIdOrThrow').mockResolvedValue(CircuitRecord.fromRow(row));

      const result = await build().swapTerminations('c-1');

      expect(swap).toHaveBeenCalledWith('c-1');
      expect(swap.mock.invocationCallOrder[0]).toBeLessThan(find.mock.invocationCallOrder[0]);
      expect(result.terminations).toHaveLength(2);
    });
  });
});
