import { BadRequestException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { GrantRow, LedgerRow, NetbirdZoneAccessConfig } from '../../schemas';
import { JitGrantService } from '../jit-grant.service';

const CONFIG: NetbirdZoneAccessConfig = {
  apiBaseUrl: 'https://netbird.example.com',
  apiToken: 'token',
  sharedGroupBridges: 'Brokkr Bridges',
  sharedGroupSupport: 'Support Agents',
  mode: 'apply',
  adminOrganizationId: '',
  routerMasquerade: true,
};

const ZONE = '33333333-3333-4333-8333-333333333333';
const GRANT_ID = '11111111-1111-4111-8111-111111111111';
const PLAINTEXT_KEY = 'nb-plaintext-setup-key-value';

const ZONE_ROW = {
  id: ZONE,
  name: 'zone-a',
  uuidSuffix: 'a1b2c3',
  networkType: 'FLAT',
  deletedAt: null,
  approvalState: 'APPROVED',
};

function ledgerRow(kind: LedgerRow['kind'], externalId: string): LedgerRow {
  return {
    id: '00000000-0000-4000-8000-000000000000',
    zoneId: ZONE,
    kind,
    externalId,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  };
}

function grantRow(overrides: Partial<GrantRow> = {}): GrantRow {
  return {
    id: GRANT_ID,
    zoneId: ZONE,
    requestedBy: 'user-1',
    requestedByEmail: 'user@example.com',
    groupId: 'grp-eph',
    policyId: 'pol-eph',
    setupKeyId: 'sk-eph',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    expiresAt: new Date('2026-01-01T01:00:00.000Z'),
    revokedAt: null,
    ...overrides,
  };
}

describe('JitGrantService', () => {
  const netbird = {
    createGroup: vi.fn(),
    createPolicy: vi.fn(),
    createSetupKey: vi.fn(),
    deleteGroup: vi.fn(),
    deletePolicy: vi.fn(),
    deleteSetupKey: vi.fn(),
  };
  const grants = {
    create: vi.fn(),
    listActive: vi.fn(),
    listAll: vi.fn(),
    findById: vi.fn(),
    findExpiredUnrevoked: vi.fn(),
    findActiveByZone: vi.fn(),
    markRevoked: vi.fn(),
  };
  const ledger = {
    get: vi.fn(),
    listAll: vi.fn(),
  };
  const state = {
    getZoneById: vi.fn(),
  };

  function stubGroups(groups: Partial<Record<LedgerRow['kind'], string>>) {
    ledger.get.mockImplementation(async (_zoneId: string, kind: LedgerRow['kind']) =>
      groups[kind] ? ledgerRow(kind, groups[kind]!) : null,
    );
  }

  function makeService(config: NetbirdZoneAccessConfig): JitGrantService {
    return new JitGrantService(netbird as never, grants as never, ledger as never, state as never, config);
  }

  let service: JitGrantService;

  beforeEach(() => {
    vi.clearAllMocks();
    state.getZoneById.mockResolvedValue(ZONE_ROW);
    service = makeService(CONFIG);
  });

  describe('requestGrant', () => {
    it('mints group + policy + setup key and persists the setupKeyId not the plaintext key', async () => {
      stubGroups({ zoneGroup: 'grp-zone' });
      netbird.createGroup.mockResolvedValue({ id: 'grp-eph', name: 'eph' });
      netbird.createPolicy.mockResolvedValue({ id: 'pol-eph', name: 'eph', enabled: true });
      netbird.createSetupKey.mockResolvedValue({ id: 'sk-eph', key: PLAINTEXT_KEY });
      grants.create.mockResolvedValue(grantRow());

      const result = await service.requestGrant(ZONE, 2, { userId: 'user-1', email: 'user@example.com' });

      expect(state.getZoneById).toHaveBeenCalledExactlyOnceWith(ZONE);
      expect(netbird.createGroup).toHaveBeenCalledTimes(1);
      expect(netbird.createPolicy).toHaveBeenCalledWith(
        expect.objectContaining({
          enabled: true,
          rules: [
            expect.objectContaining({
              action: 'accept',
              sources: ['grp-eph'],
              destinations: ['grp-zone'],
            }),
          ],
        }),
      );
      expect(netbird.createSetupKey).toHaveBeenCalledWith(
        expect.objectContaining({ expiresSeconds: 7200, autoGroups: ['grp-eph'] }),
      );
      expect(netbird.createSetupKey.mock.calls[0]?.[0]).not.toHaveProperty('ephemeral');
      expect(netbird.createSetupKey.mock.calls[0]?.[0]).not.toHaveProperty('allowExtraDnsLabels');

      const persisted = grants.create.mock.calls[0]?.[0];
      expect(persisted.setupKeyId).toBe('sk-eph');
      expect(persisted).not.toHaveProperty('setupKey');
      expect(JSON.stringify(persisted)).not.toContain(PLAINTEXT_KEY);

      expect(result.setupKey).toBe(PLAINTEXT_KEY);
      expect(result.id).toBe(GRANT_ID);
      expect(result.zoneId).toBe(ZONE);
    });

    it('names the group, policy and setup key after the zone and requester with a unique suffix', async () => {
      stubGroups({ zoneGroup: 'grp-zone' });
      netbird.createGroup.mockResolvedValue({ id: 'grp-eph', name: 'eph' });
      netbird.createPolicy.mockResolvedValue({ id: 'pol-eph', name: 'eph', enabled: true });
      netbird.createSetupKey.mockResolvedValue({ id: 'sk-eph', key: PLAINTEXT_KEY });
      grants.create.mockResolvedValue(grantRow());

      await service.requestGrant(ZONE, 2, { userId: 'user-1', email: 'user@example.com' });
      await service.requestGrant(ZONE, 2, { userId: 'user-1', email: 'user@example.com' });

      const [first, second] = netbird.createGroup.mock.calls.map((call) => String(call[0]));
      expect(first).toMatch(/^Brokkr JIT \(a1b2c3\) - zone-a - user@example\.com - [0-9a-f]{8}$/);
      expect(second).not.toBe(first);
      expect(netbird.createPolicy.mock.calls[0]?.[0].name).toBe(first);
      expect(netbird.createSetupKey.mock.calls[0]?.[0].name).toBe(first);
    });

    it('falls back to the user id when the requester has no email', async () => {
      stubGroups({ zoneGroup: 'grp-zone' });
      netbird.createGroup.mockResolvedValue({ id: 'grp-eph', name: 'eph' });
      netbird.createPolicy.mockResolvedValue({ id: 'pol-eph', name: 'eph', enabled: true });
      netbird.createSetupKey.mockResolvedValue({ id: 'sk-eph', key: PLAINTEXT_KEY });
      grants.create.mockResolvedValue(grantRow());

      await service.requestGrant(ZONE, 2, { userId: 'user-1', email: '' });

      expect(String(netbird.createGroup.mock.calls[0]?.[0])).toMatch(/^Brokkr JIT \(a1b2c3\) - zone-a - user-1 - /);
    });

    it('rejects with 404 when the zone is gone', async () => {
      state.getZoneById.mockResolvedValue(null);

      await expect(service.requestGrant(ZONE, 2, { userId: 'user-1', email: 'user@example.com' })).rejects.toThrow(
        NotFoundException,
      );
      expect(netbird.createGroup).not.toHaveBeenCalled();
    });

    it('rejects with 400 when the zone group is not reconciled yet', async () => {
      stubGroups({ bridgeGroup: 'grp-bridges', hostsGroup: 'grp-hosts' });

      await expect(service.requestGrant(ZONE, 2, { userId: 'user-1', email: 'user@example.com' })).rejects.toThrow(
        BadRequestException,
      );
      expect(netbird.createGroup).not.toHaveBeenCalled();
      expect(grants.create).not.toHaveBeenCalled();
    });

    it('deletes the freshly minted policy, setup key, and group when the grant persist fails', async () => {
      stubGroups({ zoneGroup: 'grp-zone' });
      netbird.createGroup.mockResolvedValue({ id: 'grp-eph', name: 'eph' });
      netbird.createPolicy.mockResolvedValue({ id: 'pol-eph', name: 'eph', enabled: true });
      netbird.createSetupKey.mockResolvedValue({ id: 'sk-eph', key: PLAINTEXT_KEY });
      const persistError = new Error('unique constraint');
      grants.create.mockRejectedValue(persistError);

      await expect(service.requestGrant(ZONE, 2, { userId: 'user-1', email: 'user@example.com' })).rejects.toBe(
        persistError,
      );

      expect(netbird.deletePolicy).toHaveBeenCalledWith('pol-eph');
      expect(netbird.deleteSetupKey).toHaveBeenCalledWith('sk-eph');
      expect(netbird.deleteGroup).toHaveBeenCalledWith('grp-eph');
    });

    it('tears down the ephemeral group when policy creation fails', async () => {
      stubGroups({ zoneGroup: 'grp-zone' });
      netbird.createGroup.mockResolvedValue({ id: 'grp-eph', name: 'eph' });
      const policyError = new Error('policy boom');
      netbird.createPolicy.mockRejectedValue(policyError);

      await expect(service.requestGrant(ZONE, 2, { userId: 'user-1', email: 'user@example.com' })).rejects.toBe(
        policyError,
      );

      expect(netbird.deleteGroup).toHaveBeenCalledWith('grp-eph');
      expect(netbird.deletePolicy).not.toHaveBeenCalled();
      expect(netbird.deleteSetupKey).not.toHaveBeenCalled();
      expect(grants.create).not.toHaveBeenCalled();
    });

    it('tears down the ephemeral group and policy when setup key creation fails', async () => {
      stubGroups({ zoneGroup: 'grp-zone' });
      netbird.createGroup.mockResolvedValue({ id: 'grp-eph', name: 'eph' });
      netbird.createPolicy.mockResolvedValue({ id: 'pol-eph', name: 'eph', enabled: true });
      const setupKeyError = new Error('setup key boom');
      netbird.createSetupKey.mockRejectedValue(setupKeyError);

      await expect(service.requestGrant(ZONE, 2, { userId: 'user-1', email: 'user@example.com' })).rejects.toBe(
        setupKeyError,
      );

      expect(netbird.deletePolicy).toHaveBeenCalledWith('pol-eph');
      expect(netbird.deleteGroup).toHaveBeenCalledWith('grp-eph');
      expect(netbird.deleteSetupKey).not.toHaveBeenCalled();
      expect(grants.create).not.toHaveBeenCalled();
    });
  });

  describe('cleanup', () => {
    it('deletes the ephemeral policy, setup key, and group then revokes each expired grant', async () => {
      grants.findExpiredUnrevoked.mockResolvedValue([grantRow()]);

      await service.cleanup();

      expect(netbird.deletePolicy).toHaveBeenCalledWith('pol-eph');
      expect(netbird.deleteSetupKey).toHaveBeenCalledWith('sk-eph');
      expect(netbird.deleteGroup).toHaveBeenCalledWith('grp-eph');
      expect(grants.markRevoked).toHaveBeenCalledWith(GRANT_ID);
    });

    it('is idempotent when there is nothing expired', async () => {
      grants.findExpiredUnrevoked.mockResolvedValue([]);

      await service.cleanup();

      expect(netbird.deleteGroup).not.toHaveBeenCalled();
      expect(grants.markRevoked).not.toHaveBeenCalled();
    });

    it('leaves the grant unrevoked when a NetBird delete fails so the next run retries it', async () => {
      grants.findExpiredUnrevoked.mockResolvedValue([grantRow()]);
      netbird.deleteGroup.mockRejectedValue(new Error('transient outage'));

      await service.cleanup();

      expect(grants.markRevoked).not.toHaveBeenCalled();
    });

    it('revokes the grant when a NetBird delete returns 404 for an already-gone object', async () => {
      grants.findExpiredUnrevoked.mockResolvedValue([grantRow()]);
      netbird.deletePolicy.mockRejectedValue(new NotFoundException('NetBird resource not found'));
      netbird.deleteSetupKey.mockRejectedValue(new NotFoundException('NetBird resource not found'));
      netbird.deleteGroup.mockRejectedValue(new NotFoundException('NetBird resource not found'));

      await service.cleanup();

      expect(grants.markRevoked).toHaveBeenCalledWith(GRANT_ID);
    });

    it('revokes only after every NetBird object is deleted', async () => {
      grants.findExpiredUnrevoked.mockResolvedValue([grantRow()]);
      netbird.deletePolicy.mockResolvedValue(undefined);
      netbird.deleteSetupKey.mockResolvedValue(undefined);
      netbird.deleteGroup.mockResolvedValue(undefined);

      await service.cleanup();

      expect(grants.markRevoked).toHaveBeenCalledWith(GRANT_ID);
    });

    it('continues cleaning up remaining grants when one expireGrant fails', async () => {
      grants.findExpiredUnrevoked.mockResolvedValue([grantRow({ id: 'g-1' }), grantRow({ id: 'g-2' })]);
      netbird.deleteGroup.mockRejectedValueOnce(new Error('transient outage'));

      await service.cleanup();

      expect(grants.markRevoked).toHaveBeenCalledWith('g-2');
      expect(grants.markRevoked).not.toHaveBeenCalledWith('g-1');
    });

    it('continues cleaning up remaining grants when markRevoked throws for one', async () => {
      grants.findExpiredUnrevoked.mockResolvedValue([grantRow({ id: 'g-1' }), grantRow({ id: 'g-2' })]);
      grants.markRevoked.mockRejectedValueOnce(new Error('db error'));

      await service.cleanup();

      expect(grants.markRevoked).toHaveBeenCalledWith('g-2');
    });
  });

  describe('revokeActiveForZone', () => {
    it('deletes NetBird objects and revokes every active grant in the zone', async () => {
      grants.findActiveByZone.mockResolvedValue([grantRow({ id: 'g-1' }), grantRow({ id: 'g-2' })]);
      netbird.deletePolicy.mockResolvedValue(undefined);
      netbird.deleteSetupKey.mockResolvedValue(undefined);
      netbird.deleteGroup.mockResolvedValue(undefined);

      await service.revokeActiveForZone(ZONE);

      expect(grants.findActiveByZone).toHaveBeenCalledWith(ZONE);
      expect(grants.markRevoked).toHaveBeenCalledWith('g-1');
      expect(grants.markRevoked).toHaveBeenCalledWith('g-2');
    });

    it('is idempotent when the zone has no active grants', async () => {
      grants.findActiveByZone.mockResolvedValue([]);

      await service.revokeActiveForZone(ZONE);

      expect(netbird.deleteGroup).not.toHaveBeenCalled();
      expect(grants.markRevoked).not.toHaveBeenCalled();
    });
  });

  describe('listGrants', () => {
    it('returns the active set without mutating or tearing down anything', async () => {
      const active = [grantRow()];
      grants.listActive.mockResolvedValue(active);

      const result = await service.listGrants(ZONE);

      expect(grants.listActive).toHaveBeenCalledExactlyOnceWith(ZONE);
      expect(grants.findExpiredUnrevoked).not.toHaveBeenCalled();
      expect(grants.markRevoked).not.toHaveBeenCalled();
      expect(netbird.deletePolicy).not.toHaveBeenCalled();
      expect(netbird.deleteSetupKey).not.toHaveBeenCalled();
      expect(netbird.deleteGroup).not.toHaveBeenCalled();
      expect(result).toBe(active);
    });

    it('lists the active grants of every zone when no zone is given', async () => {
      grants.listActive.mockResolvedValue([]);

      await service.listGrants();

      expect(grants.listActive).toHaveBeenCalledExactlyOnceWith(undefined);
    });
  });

  describe('in plan mode', () => {
    let planning: JitGrantService;

    function expectNoWrite() {
      for (const write of Object.values(netbird)) expect(write).not.toHaveBeenCalled();
      expect(grants.create).not.toHaveBeenCalled();
      expect(grants.markRevoked).not.toHaveBeenCalled();
    }

    beforeEach(() => {
      planning = makeService({ ...CONFIG, mode: 'plan' });
    });

    it('refuses a grant with 503 before it reads the zone', async () => {
      stubGroups({ zoneGroup: 'grp-zone' });

      const request = planning.requestGrant(ZONE, 24, { userId: 'user-1', email: 'user@example.com' });

      await expect(request).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(request).rejects.toThrow('A JIT grant is refused: the NetBird plugin runs in plan mode');
      expect(state.getZoneById).not.toHaveBeenCalled();
      expectNoWrite();
    });

    it('keeps expired grants unrevoked', async () => {
      grants.findExpiredUnrevoked.mockResolvedValue([grantRow()]);

      await planning.cleanup();

      expectNoWrite();
    });

    it('keeps the active grants of a zone unrevoked', async () => {
      grants.findActiveByZone.mockResolvedValue([grantRow({ id: 'g-1' }), grantRow({ id: 'g-2' })]);

      await planning.revokeActiveForZone(ZONE);

      expectNoWrite();
    });
  });
});
