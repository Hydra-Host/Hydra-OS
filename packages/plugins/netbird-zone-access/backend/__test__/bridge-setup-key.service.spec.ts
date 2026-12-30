import { BadRequestException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BridgeSetupKeyRow, LedgerRow, NetbirdZoneAccessConfig } from '../../schemas';
import {
  ZCTRL_SETUP_KEY_EXPIRES_SECONDS,
  ZCTRL_SETUP_KEY_USAGE_LIMIT,
  ZctrlSetupKeyService,
} from '../bridge-setup-key.service';

const ZONE = '33333333-3333-4333-8333-333333333333';
const ZCTRL_A = '55555555-5555-4555-8555-555555555555';
const ZCTRL_B = '66666666-6666-4666-8666-666666666666';
const PLAINTEXT_KEY = 'nb-plaintext-bridge-setup-key';

const config: NetbirdZoneAccessConfig = {
  apiBaseUrl: 'https://netbird.example.com',
  apiToken: 'token',
  sharedGroupBridges: 'Brokkr Bridges',
  sharedGroupSupport: 'Support Agents',
  mode: 'apply',
  routerMasquerade: true,
  adminOrganizationId: '',
};

const ZCTRLS: Record<string, { id: string; name: string; inMaintenance: boolean }> = {
  [ZCTRL_A]: { id: ZCTRL_A, name: 'bridge-a1b2c-55555', inMaintenance: false },
  [ZCTRL_B]: { id: ZCTRL_B, name: 'bridge-a1b2c-66666', inMaintenance: false },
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

function makeKeyStore() {
  const rows: BridgeSetupKeyRow[] = [];
  return {
    rows,
    insert: vi.fn(async (zoneId: string, bridgeId: string, externalId: string) => {
      rows.push({ zoneId, bridgeId, externalId });
    }),
    listOlder: vi.fn(async (zoneId: string, bridgeId: string, externalId: string) => {
      const position = rows.findIndex((row) => row.externalId === externalId);
      return rows
        .slice(0, Math.max(position, 0))
        .filter((row) => row.zoneId === zoneId && row.bridgeId === bridgeId);
    }),
    delete: vi.fn(async (externalId: string) => {
      const position = rows.findIndex((row) => row.externalId === externalId);
      if (position >= 0) rows.splice(position, 1);
    }),
  };
}

describe('ZctrlSetupKeyService', () => {
  const netbird = {
    listGroups: vi.fn(),
    createSetupKey: vi.fn(),
    deleteSetupKey: vi.fn(),
  };
  const ledger = { get: vi.fn() };
  const state = { getZoneById: vi.fn(), getZoneZctrl: vi.fn() };
  let keys: ReturnType<typeof makeKeyStore>;
  let minted = 0;

  function stubLedger(rows: Partial<Record<LedgerRow['kind'], string>>) {
    ledger.get.mockImplementation(async (_zoneId: string, kind: LedgerRow['kind']) =>
      rows[kind] ? ledgerRow(kind, rows[kind]!) : null,
    );
  }

  function makeService(settings: NetbirdZoneAccessConfig): ZctrlSetupKeyService {
    return new ZctrlSetupKeyService(netbird, ledger, keys, state, settings);
  }

  let service: ZctrlSetupKeyService;

  beforeEach(() => {
    vi.resetAllMocks();
    minted = 0;
    keys = makeKeyStore();
    state.getZoneById.mockResolvedValue({
      id: ZONE,
      name: 'zone-a',
      uuidSuffix: 'a1b2c3',
      networkType: 'FLAT',
      deletedAt: null,
      approvalState: 'APPROVED',
    });
    state.getZoneZctrl.mockImplementation(async (_zoneId: string, zctrlId: string) => ZCTRLS[zctrlId] ?? null);
    netbird.listGroups.mockResolvedValue([
      { id: 'grp-shared-bridges', name: 'Brokkr Bridges' },
      { id: 'grp-support', name: 'Support Agents' },
    ]);
    netbird.createSetupKey.mockImplementation(async () => {
      minted += 1;
      return { id: `sk-${minted}`, key: `${PLAINTEXT_KEY}-${minted}` };
    });
    netbird.deleteSetupKey.mockResolvedValue(undefined);
    stubLedger({ zoneGroup: 'grp-zone' });
    service = makeService(config);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('mint', () => {
    it('keeps a zone controller in maintenance out of the zone group when it enrolls again', async () => {
      state.getZoneZctrl.mockResolvedValueOnce({ ...ZCTRLS[ZCTRL_A], inMaintenance: true });

      await service.mint(ZONE, { bridgeId: ZCTRL_A });

      expect(netbird.createSetupKey).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ autoGroups: ['grp-shared-bridges'] }),
      );
    });

    it('mints a one-off permanent-peer key for the zone controller into the zone group and the shared `Brokkr Bridges` group', async () => {
      const before = Date.now();
      const result = await service.mint(ZONE, { bridgeId: ZCTRL_A });

      expect(netbird.createSetupKey).toHaveBeenCalledExactlyOnceWith({
        name: 'Brokkr Bridge (a1b2c3) - zone-a - bridge-a1b2c-55555',
        expiresSeconds: ZCTRL_SETUP_KEY_EXPIRES_SECONDS,
        usageLimit: ZCTRL_SETUP_KEY_USAGE_LIMIT,
        autoGroups: ['grp-zone', 'grp-shared-bridges'],
        ephemeral: false,
        allowExtraDnsLabels: true,
      });
      expect(ZCTRL_SETUP_KEY_EXPIRES_SECONDS).toBe(3_600);
      expect(ZCTRL_SETUP_KEY_USAGE_LIMIT).toBe(1);
      expect(result).toMatchObject({
        zoneId: ZONE,
        bridgeId: ZCTRL_A,
        setupKey: `${PLAINTEXT_KEY}-1`,
        managementUrl: 'https://netbird.example.com',
      });
      expect(result.expiresAt.getTime()).toBeGreaterThanOrEqual(before + ZCTRL_SETUP_KEY_EXPIRES_SECONDS * 1000);
    });

    it('records the NetBird key id under the zone and the zone controller and never the plaintext key', async () => {
      await service.mint(ZONE, { bridgeId: ZCTRL_A });

      expect(keys.insert).toHaveBeenCalledExactlyOnceWith(ZONE, ZCTRL_A, 'sk-1');
      expect(JSON.stringify(keys.insert.mock.calls)).not.toContain(PLAINTEXT_KEY);
    });

    it('gives two zone controllers of one zone two keys, and neither mint deletes the key of the other', async () => {
      const first = await service.mint(ZONE, { bridgeId: ZCTRL_A });
      const second = await service.mint(ZONE, { bridgeId: ZCTRL_B });

      expect(first.setupKey).not.toBe(second.setupKey);
      expect(netbird.deleteSetupKey).not.toHaveBeenCalled();
      expect(keys.rows).toEqual([
        { zoneId: ZONE, bridgeId: ZCTRL_A, externalId: 'sk-1' },
        { zoneId: ZONE, bridgeId: ZCTRL_B, externalId: 'sk-2' },
      ]);
    });

    it('deletes the older key of the same zone controller only after the replacement is recorded', async () => {
      await service.mint(ZONE, { bridgeId: ZCTRL_A });
      await service.mint(ZONE, { bridgeId: ZCTRL_B });

      const result = await service.mint(ZONE, { bridgeId: ZCTRL_A });

      expect(result.setupKey).toBe(`${PLAINTEXT_KEY}-3`);
      expect(netbird.deleteSetupKey).toHaveBeenCalledExactlyOnceWith('sk-1');
      expect(keys.insert.mock.invocationCallOrder[2]!).toBeLessThan(netbird.deleteSetupKey.mock.invocationCallOrder[0]!);
      expect(keys.rows.map((row) => row.externalId)).toEqual(['sk-2', 'sk-3']);
    });

    it('keeps the row of an older key whose delete fails and still returns the new key', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      await service.mint(ZONE, { bridgeId: ZCTRL_A });
      netbird.deleteSetupKey.mockRejectedValue(new Error('transient outage'));

      const result = await service.mint(ZONE, { bridgeId: ZCTRL_A });

      expect(result.setupKey).toBe(`${PLAINTEXT_KEY}-2`);
      expect(keys.rows.map((row) => row.externalId)).toEqual(['sk-1', 'sk-2']);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('sk-1'));
    });

    it('drops the row of an older key NetBird no longer has', async () => {
      await service.mint(ZONE, { bridgeId: ZCTRL_A });
      netbird.deleteSetupKey.mockRejectedValue(new NotFoundException('NetBird resource not found'));

      await service.mint(ZONE, { bridgeId: ZCTRL_A });

      expect(keys.rows.map((row) => row.externalId)).toEqual(['sk-2']);
    });

    it('still returns the new key when the older keys cannot be listed', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      keys.listOlder.mockRejectedValue(new Error('db is down'));

      const result = await service.mint(ZONE, { bridgeId: ZCTRL_A });

      expect(result.setupKey).toBe(`${PLAINTEXT_KEY}-1`);
      expect(netbird.deleteSetupKey).not.toHaveBeenCalled();
    });

    it('deletes the freshly minted key when its row cannot be recorded, and keeps the key out of the error', async () => {
      const persistError = new Error('unique constraint');
      keys.insert.mockRejectedValue(persistError);

      const failure = await service.mint(ZONE, { bridgeId: ZCTRL_A }).catch((error: unknown) => error);

      expect(failure).toBe(persistError);
      expect(netbird.deleteSetupKey).toHaveBeenCalledExactlyOnceWith('sk-1');
      expect(String(failure)).not.toContain(PLAINTEXT_KEY);
    });

    it('logs no plaintext key on any path', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      await service.mint(ZONE, { bridgeId: ZCTRL_A });
      netbird.deleteSetupKey.mockRejectedValue(new Error('transient outage'));
      await service.mint(ZONE, { bridgeId: ZCTRL_A });

      expect(JSON.stringify([...warn.mock.calls, ...log.mock.calls])).not.toContain(PLAINTEXT_KEY);
    });

    it('reads the zone by its id alone, whichever organization owns it', async () => {
      await service.mint(ZONE, { bridgeId: ZCTRL_A });

      expect(state.getZoneById).toHaveBeenCalledExactlyOnceWith(ZONE);
      expect(state.getZoneZctrl).toHaveBeenCalledExactlyOnceWith(ZONE, ZCTRL_A);
    });

    it('rejects with 404 when the zone is not active', async () => {
      state.getZoneById.mockResolvedValue(null);

      await expect(service.mint(ZONE, { bridgeId: ZCTRL_A })).rejects.toThrow(NotFoundException);
      expect(netbird.createSetupKey).not.toHaveBeenCalled();
    });

    it('rejects with 404 when the device is not a zone controller of the zone, and mints nothing', async () => {
      await expect(service.mint(ZONE, { bridgeId: '77777777-7777-4777-8777-777777777777' })).rejects.toThrow(
        'Zone controller not found in the zone',
      );
      expect(netbird.createSetupKey).not.toHaveBeenCalled();
      expect(keys.insert).not.toHaveBeenCalled();
    });

    it('rejects with 400 when the zone group is not reconciled yet', async () => {
      stubLedger({ bridgeGroup: 'grp-bridge', hostsGroup: 'grp-hosts' });

      await expect(service.mint(ZONE, { bridgeId: ZCTRL_A })).rejects.toThrow(BadRequestException);
      expect(netbird.createSetupKey).not.toHaveBeenCalled();
      expect(keys.insert).not.toHaveBeenCalled();
    });

    it('rejects when the shared `Brokkr Bridges` group does not exist in NetBird', async () => {
      netbird.listGroups.mockResolvedValue([{ id: 'grp-support', name: 'Support Agents' }]);

      await expect(service.mint(ZONE, { bridgeId: ZCTRL_A })).rejects.toThrow(
        "Shared NetBird group 'Brokkr Bridges' not found",
      );
      expect(netbird.createSetupKey).not.toHaveBeenCalled();
    });

    it('refuses with 503 in plan mode and neither reads, mints nor deletes a key', async () => {
      await service.mint(ZONE, { bridgeId: ZCTRL_A });
      vi.clearAllMocks();
      service = makeService({ ...config, mode: 'plan' });

      const mint = service.mint(ZONE, { bridgeId: ZCTRL_A });

      await expect(mint).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(mint).rejects.toThrow('A zone controller setup key is refused: the NetBird plugin runs in plan mode');
      expect(state.getZoneZctrl).not.toHaveBeenCalled();
      expect(netbird.createSetupKey).not.toHaveBeenCalled();
      expect(netbird.deleteSetupKey).not.toHaveBeenCalled();
      expect(keys.insert).not.toHaveBeenCalled();
      expect(keys.delete).not.toHaveBeenCalled();
    });
  });
});
