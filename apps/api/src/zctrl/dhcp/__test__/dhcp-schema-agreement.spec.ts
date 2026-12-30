import { derivePublicKey } from '@repo/crypto';
import { Buffer } from 'node:buffer';
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { openZoneConfigAtom } from '../../../../../zctrl/src/zone-crypto/zone-config-atom-open';
import {
  DhcpAtomSealSchema as ZctrlDhcpAtomSealSchema,
  DhcpAtomValueSchema,
} from '../../../../../zctrl/src/dhcp/dhcp-atom-value.schema';
import { dhcpConfig } from '../../../common/redis';
import { DhcpAtomSchema, DhcpAtomSealSchema } from '../dhcp-atom.schema';
import { DhcpConfigRedisWriterService } from '../dhcp-config-redis-writer.service';

const SHARED_FIXTURES = [
  {
    name: 'authoritative with all fields populated',
    input: {
      mode: 'AUTHORITATIVE' as const,
      subnet: '10.0.1.0/24',
      pools: [{ start: '10.0.1.100', end: '10.0.1.200' }],
      routers: ['10.0.1.1'],
      dnsServers: ['8.8.8.8'],
      leaseTtlSeconds: 3600,
      reservations: [{ mac: 'aa:bb:cc:dd:ee:ff', ip: '10.0.1.50' }],
      proxyAllowedMacs: [],
      dhcpOptions: [
        { code: 43, value: '0a:0b:0c', force: true },
        { code: 150, value: '10.0.1.1' },
      ],
      nextServer: '10.0.1.1',
      ipxeBuildTarget: 'IPXE' as const,
      relay: { relayAgentIp: '10.0.1.254' },
    },
  },
  {
    name: 'proxy mode with allowed MACs',
    input: {
      mode: 'PROXY' as const,
      subnet: '192.168.0.0/24',
      pools: [],
      routers: [],
      dnsServers: [],
      leaseTtlSeconds: 600,
      reservations: [
        { mac: 'aa:bb:cc:00:11:22', ip: '192.168.0.10', bootFilename: 'custom-image.efi' },
        { mac: 'aa:bb:cc:00:11:33', ip: '192.168.0.11' },
      ],
      proxyAllowedMacs: ['aa:bb:cc:00:11:22', 'aa:bb:cc:00:11:33'],
      dhcpOptions: [],
      nextServer: null,
      ipxeBuildTarget: null,
      relay: null,
    },
  },
  {
    name: 'reservation with a per-device ipxeBuildTarget override',
    input: {
      mode: 'AUTHORITATIVE' as const,
      subnet: '10.0.1.0/24',
      pools: [{ start: '10.0.1.100', end: '10.0.1.200' }],
      routers: ['10.0.1.1'],
      dnsServers: [],
      leaseTtlSeconds: 600,
      reservations: [
        { mac: 'aa:bb:cc:dd:ee:01', ip: '10.0.1.50', ipxeBuildTarget: 'SNP' as const },
        { mac: 'aa:bb:cc:dd:ee:02', ip: '10.0.1.51' },
      ],
      proxyAllowedMacs: [],
      dhcpOptions: [],
      nextServer: '10.0.1.1',
      ipxeBuildTarget: 'IPXE' as const,
      relay: null,
    },
  },
  {
    name: 'off mode (minimal)',
    input: {
      mode: 'OFF' as const,
      subnet: '172.16.0.0/16',
      pools: [],
      routers: [],
      dnsServers: [],
      leaseTtlSeconds: 120,
      reservations: [],
      proxyAllowedMacs: [],
      dhcpOptions: [],
      nextServer: null,
      ipxeBuildTarget: 'SNPONLY' as const,
      relay: null,
    },
  },
];

describe('DHCP atom schema agreement (hub + zone controller)', () => {
  it('both schemas reject an invalid bootFilename', () => {
    const input = {
      ...SHARED_FIXTURES[1].input,
      reservations: [{ mac: 'aa:bb:cc:00:11:22', ip: '192.168.0.10', bootFilename: 'bad/path.efi' }],
    };
    expect(DhcpAtomSchema.safeParse(input).success).toBe(false);
    expect(DhcpAtomValueSchema.safeParse(input).success).toBe(false);
  });

  for (const fixture of SHARED_FIXTURES) {
    it(`both schemas parse "${fixture.name}" identically`, () => {
      const hubResult = DhcpAtomSchema.safeParse(fixture.input);
      const zctrlResult = DhcpAtomValueSchema.safeParse(fixture.input);

      expect(hubResult.success).toBe(true);
      expect(zctrlResult.success).toBe(true);

      if (hubResult.success && zctrlResult.success) {
        expect(hubResult.data).toEqual(zctrlResult.data);
      }
    });
  }

  it('hub and zone-controller schemas have the same top-level field names, the seal aside', () => {
    const hubKeys = Object.keys(DhcpAtomSchema.shape)
      .filter((key) => key !== 'seal')
      .sort();
    const zctrlKeys = Object.keys(DhcpAtomValueSchema.shape).sort();
    expect(hubKeys).toEqual(zctrlKeys);
  });

  it('hub and zone-controller seal schemas have the same field names', () => {
    expect(Object.keys(DhcpAtomSealSchema.shape).sort()).toEqual(Object.keys(ZctrlDhcpAtomSealSchema.shape).sort());
  });

  it('a seal value the hub schema accepts also parses on the zone controller', () => {
    const seal = {
      zoneKeyId: '00000000-0000-0000-0000-0000000000e1',
      keyGen: 2,
      ephPub: 'AAAA',
      ciphertext: 'BBBB',
      tag: 'CCCC',
    };
    expect(ZctrlDhcpAtomSealSchema.parse(DhcpAtomSealSchema.parse(seal))).toEqual(seal);
  });

  it('hub schema rejects extra properties (strict mode)', () => {
    const input = { ...SHARED_FIXTURES[0].input, bogus: true };
    const hubResult = DhcpAtomSchema.safeParse(input);
    expect(hubResult.success).toBe(false);
  });

  it('zone-controller schema allows extra properties (top-level lax for rolling upgrades)', () => {
    const input = { ...SHARED_FIXTURES[0].input, bogus: true };
    const zctrlResult = DhcpAtomValueSchema.safeParse(input);
    expect(zctrlResult.success).toBe(true);
  });

  it('a record the hub writer seals opens on the zone controller under the key the zone controller scans', async () => {
    const privateKeyOf = () =>
      Buffer.from(generateKeyPairSync('x25519').privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32));
    const hubPriv = privateKeyOf();
    const zonePriv = privateKeyOf();
    const zoneId = '99999999-0000-0000-0000-000000000000';
    const prefixId = '11111111-2222-3333-4444-555555555555';
    const writeAtomJson = vi.fn().mockResolvedValue({ written: true });
    const writer = new DhcpConfigRedisWriterService(
      { writeAtomJson } as never,
      { privateKey: hubPriv } as never,
      {
        findEnrollmentByZoneId: vi
          .fn()
          .mockResolvedValue({ id: '00000000-0000-0000-0000-0000000000e1', generation: 3, zonePub: derivePublicKey(zonePriv) }),
      } as never,
      { log: vi.fn() } as never,
    );
    const { input } = SHARED_FIXTURES[0];

    await writer.set(zoneId, prefixId, DhcpAtomSchema.parse(input));

    const written = DhcpAtomSchema.parse(writeAtomJson.mock.calls[0][2]);
    const opened = openZoneConfigAtom(
      { zonePriv, hubPub: derivePublicKey(hubPriv), zonePub: derivePublicKey(zonePriv), zctrlLocalRoot: Buffer.alloc(32), enrolledAt: 0 },
      ZctrlDhcpAtomSealSchema.parse(written.seal),
      { zoneId, atomKey: dhcpConfig(prefixId) },
    );
    expect(DhcpAtomValueSchema.parse(JSON.parse(opened.toString('utf8')))).toEqual(DhcpAtomValueSchema.parse(input));
  });
});
