import { derivePublicKey, open, zoneConfigAtomAad } from '@repo/crypto';
import { Buffer } from 'node:buffer';
import { generateKeyPairSync } from 'node:crypto';
import type { ConfigAtomWriter } from 'src/common/redis';
import { DHCP_ZONE_CONFIG_KEY, TTL_DHCP_CONFIG_SECONDS, dhcpConfig } from 'src/common/redis';
import { vi } from 'vitest';
import type { ZoneCryptoConfig } from 'src/zone-crypto/zone-crypto.config';
import type { ZoneCryptoRepository } from 'src/zone-crypto/zone-crypto.repository';
import { DhcpAtomSchema, DhcpZoneOpsAtomSchema, type DhcpAtom, type DhcpZoneOpsAtom } from '../dhcp-atom.schema';
import { DhcpConfigRedisWriterService } from '../dhcp-config-redis-writer.service';

function genPriv(): Buffer {
  return Buffer.from(generateKeyPairSync('x25519').privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32));
}

const HUB_PRIV = genPriv();
const HUB_PUB = derivePublicKey(HUB_PRIV);
const ZONE_PRIV = genPriv();
const ENROLLMENT = {
  id: '00000000-0000-0000-0000-0000000000e1',
  generation: 3,
  zonePub: derivePublicKey(ZONE_PRIV),
};

describe('DhcpConfigRedisWriterService', () => {
  let service: DhcpConfigRedisWriterService;
  let writeAtomJson: ReturnType<typeof vi.fn>;
  let delKey: ReturnType<typeof vi.fn>;
  let findEnrollmentByZoneId: ReturnType<typeof vi.fn>;
  let hubPrivateKey: Buffer | null;
  const ZONE = '99999999-0000-0000-0000-000000000000';
  const PREFIX_ID = '11111111-2222-3333-4444-555555555555';
  const VALUE: DhcpAtom = {
    mode: 'AUTHORITATIVE',
    subnet: '10.0.1.0/24',
    pools: [{ start: '10.0.1.100', end: '10.0.1.200' }],
    routers: ['10.0.1.1'],
    dnsServers: [],
    leaseTtlSeconds: 3600,
    reservations: [],
    dhcpOptions: [],
    nextServer: null,
    ipxeBuildTarget: null,
    relay: null,
  };

  beforeEach(() => {
    writeAtomJson = vi.fn().mockResolvedValue({ written: true });
    delKey = vi.fn().mockResolvedValue(undefined);

    findEnrollmentByZoneId = vi.fn().mockResolvedValue(null);
    hubPrivateKey = HUB_PRIV;
    const atomWriter = { writeAtomJson, delKey } as unknown as ConfigAtomWriter;
    const zoneCryptoConfig = {
      get privateKey() {
        return hubPrivateKey;
      },
    } as unknown as ZoneCryptoConfig;
    const zoneCryptoRepository = { findEnrollmentByZoneId } as unknown as ZoneCryptoRepository;
    const logger = {
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as never;

    service = new DhcpConfigRedisWriterService(atomWriter, zoneCryptoConfig, zoneCryptoRepository, logger);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('writes the DHCP config as an ok envelope at the correct key with TTL 0 using DhcpAtomSchema', async () => {
    await service.set(ZONE, PREFIX_ID, VALUE);
    expect(writeAtomJson).toHaveBeenCalledWith(
      ZONE,
      dhcpConfig(PREFIX_ID),
      VALUE,
      DhcpAtomSchema,
      TTL_DHCP_CONFIG_SECONDS,
      { request_id: null },
    );
  });

  describe('seal', () => {
    const KEY = dhcpConfig(PREFIX_ID);

    function writtenAtom(): DhcpAtom {
      return DhcpAtomSchema.parse(writeAtomJson.mock.calls[0][2]);
    }

    function openSeal(atom: DhcpAtom, overrides: { atomKey?: string; keyGen?: number } = {}): Buffer {
      const { seal } = atom;
      if (seal === undefined) throw new Error('record carries no seal');
      return open(
        ZONE_PRIV,
        HUB_PUB,
        Buffer.from(seal.ephPub, 'base64'),
        Buffer.from(seal.ciphertext, 'base64'),
        Buffer.from(seal.tag, 'base64'),
        zoneConfigAtomAad({
          zoneId: ZONE,
          zoneKeyId: seal.zoneKeyId,
          keyGen: overrides.keyGen ?? seal.keyGen,
          atomKey: overrides.atomKey ?? KEY,
        }),
      );
    }

    it('seals the plain fields for an enrolled zone so only the zone private key opens them', async () => {
      findEnrollmentByZoneId.mockResolvedValue(ENROLLMENT);
      await service.set(ZONE, PREFIX_ID, VALUE);
      const atom = writtenAtom();
      expect(atom.seal).toMatchObject({ zoneKeyId: ENROLLMENT.id, keyGen: ENROLLMENT.generation });
      expect(JSON.parse(openSeal(atom).toString('utf8'))).toEqual(VALUE);
      expect(writeAtomJson.mock.calls[0][2]).toEqual({ ...VALUE, seal: atom.seal });
    });

    it('binds the seal to the key and the generation it was written for', async () => {
      findEnrollmentByZoneId.mockResolvedValue(ENROLLMENT);
      await service.set(ZONE, PREFIX_ID, VALUE);
      const atom = writtenAtom();
      expect(() => openSeal(atom, { atomKey: dhcpConfig('another-prefix') })).toThrow();
      expect(() => openSeal(atom, { keyGen: ENROLLMENT.generation + 1 })).toThrow();
    });

    it('seals equal fields for the same key and enrollment to a byte-equal seal', async () => {
      findEnrollmentByZoneId.mockResolvedValue(ENROLLMENT);
      await service.set(ZONE, PREFIX_ID, VALUE);
      await service.set(ZONE, PREFIX_ID, VALUE);
      const [first, second] = writeAtomJson.mock.calls.map((call) => DhcpAtomSchema.parse(call[2]).seal);
      expect(first).toEqual(second);
    });

    it('seals other fields, another key or another enrollment under another ephemeral key', async () => {
      findEnrollmentByZoneId.mockResolvedValue(ENROLLMENT);
      await service.set(ZONE, PREFIX_ID, VALUE);
      await service.set(ZONE, PREFIX_ID, { ...VALUE, leaseTtlSeconds: 600 });
      await service.set(ZONE, 'another-prefix', VALUE);
      findEnrollmentByZoneId.mockResolvedValue({ ...ENROLLMENT, generation: ENROLLMENT.generation + 1 });
      await service.set(ZONE, PREFIX_ID, VALUE);
      const ephemerals = writeAtomJson.mock.calls.map((call) => DhcpAtomSchema.parse(call[2]).seal?.ephPub);
      expect(new Set(ephemerals).size).toBe(ephemerals.length);
    });

    it('seals under another ephemeral key once the hub key changes', async () => {
      findEnrollmentByZoneId.mockResolvedValue(ENROLLMENT);
      await service.set(ZONE, PREFIX_ID, VALUE);
      hubPrivateKey = genPriv();
      await service.set(ZONE, PREFIX_ID, VALUE);
      const [first, second] = writeAtomJson.mock.calls.map((call) => DhcpAtomSchema.parse(call[2]).seal);
      expect(first?.ephPub).not.toBe(second?.ephPub);
    });

    it('never seals a stale seal carried by the value it is given', async () => {
      findEnrollmentByZoneId.mockResolvedValue(ENROLLMENT);
      const carried = { ...VALUE, seal: { ...ENROLLMENT, zoneKeyId: ENROLLMENT.id, ephPub: '', ciphertext: '', tag: '' } };
      await service.set(ZONE, PREFIX_ID, carried);
      expect(JSON.parse(openSeal(writtenAtom()).toString('utf8'))).toEqual(VALUE);
    });

    it('writes nothing when the enrollment lookup fails', async () => {
      findEnrollmentByZoneId.mockRejectedValue(new Error('db down'));
      await expect(service.set(ZONE, PREFIX_ID, VALUE)).rejects.toThrow('db down');
      expect(writeAtomJson).not.toHaveBeenCalled();
    });

    it('writes the plain atom for a zone without an enrollment', async () => {
      await service.set(ZONE, PREFIX_ID, VALUE);
      expect(writeAtomJson.mock.calls[0][2]).toEqual(VALUE);
      expect(findEnrollmentByZoneId).toHaveBeenCalledWith(ZONE);
    });

    it('writes the plain atom while the hub key is dormant', async () => {
      hubPrivateKey = null;
      findEnrollmentByZoneId.mockResolvedValue(ENROLLMENT);
      await service.set(ZONE, PREFIX_ID, VALUE);
      expect(writeAtomJson.mock.calls[0][2]).toEqual(VALUE);
    });

    it('hands out a sealer for an enrolled zone that writes the seal the record carries, and none otherwise', async () => {
      await expect(service.sealerFor(ZONE)).resolves.toBeNull();
      findEnrollmentByZoneId.mockResolvedValue(ENROLLMENT);
      const sealer = await service.sealerFor(ZONE);
      expect(sealer).toMatchObject({ zoneKeyId: ENROLLMENT.id, keyGen: ENROLLMENT.generation });
      await service.set(ZONE, PREFIX_ID, VALUE);
      expect(sealer?.seal(PREFIX_ID, VALUE)).toEqual(writtenAtom().seal);
      expect(JSON.stringify(writtenAtom().seal)).toBe(JSON.stringify(sealer?.seal(PREFIX_ID, VALUE)));
      hubPrivateKey = null;
      await expect(service.sealerFor(ZONE)).resolves.toBeNull();
    });
  });

  it('deletes the DHCP config key via the atom writer', async () => {
    await service.clear(ZONE, PREFIX_ID);
    expect(delKey).toHaveBeenCalledWith(ZONE, dhcpConfig(PREFIX_ID));
  });

  it('surfaces the write result (no throw) when the envelope is stale', async () => {
    writeAtomJson.mockResolvedValueOnce({ written: false, reason: 'stale' });
    await expect(service.set(ZONE, PREFIX_ID, VALUE)).resolves.toEqual({
      written: false,
      reason: 'stale',
    });
  });

  it('surfaces a contextual error when writeAtomJson rejects', async () => {
    writeAtomJson.mockRejectedValueOnce(new Error('redis down'));
    await expect(service.set(ZONE, PREFIX_ID, VALUE)).rejects.toThrow('redis down');
  });

  it('verifies TTL_DHCP_CONFIG_SECONDS is 0 (durable, no expiry)', () => {
    expect(TTL_DHCP_CONFIG_SECONDS).toBe(0);
  });

  it('verifies dhcpConfig key format', () => {
    expect(dhcpConfig(PREFIX_ID)).toBe(`prefix:${PREFIX_ID}:config:dhcp`);
  });

  describe('zone ops atom', () => {
    const OPS_VALUE: DhcpZoneOpsAtom = {
      leaderPollMs: 2000,
      pruneIntervalMs: 60000,
      declineBackoffSeconds: 600,
    };

    it('verifies DHCP_ZONE_CONFIG_KEY matches the wire literal the zone controller reads', () => {
      expect(DHCP_ZONE_CONFIG_KEY).toBe('config:dhcp');
    });

    it('writes the zone ops atom at the zone-global key with TTL 0 using DhcpZoneOpsAtomSchema', async () => {
      await service.setZoneOps(ZONE, OPS_VALUE);
      expect(writeAtomJson).toHaveBeenCalledWith(
        ZONE,
        DHCP_ZONE_CONFIG_KEY,
        OPS_VALUE,
        DhcpZoneOpsAtomSchema,
        TTL_DHCP_CONFIG_SECONDS,
        { request_id: null },
      );
    });

    it('deletes the zone ops key via the atom writer', async () => {
      await service.clearZoneOps(ZONE);
      expect(delKey).toHaveBeenCalledWith(ZONE, DHCP_ZONE_CONFIG_KEY);
    });

    it('surfaces the write result (no throw) when the envelope is stale', async () => {
      writeAtomJson.mockResolvedValueOnce({ written: false, reason: 'stale' });
      await expect(service.setZoneOps(ZONE, OPS_VALUE)).resolves.toEqual({
        written: false,
        reason: 'stale',
      });
    });
  });
});
