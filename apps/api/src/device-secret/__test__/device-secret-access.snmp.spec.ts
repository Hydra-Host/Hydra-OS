import { NotFoundException } from '@nestjs/common';
import { SNMP_V3_AUTH_PROTOCOLS, SNMP_V3_PRIV_PROTOCOLS, type SnmpV3Secret } from '@repo/api-client';
import { DeviceSecretActorType, DeviceSecretKind, DeviceSecretPurpose, ZoneSecretPurpose } from '@repo/database';
import { snmpV3CredentialsSchema } from '@repo/monitoring-common';
import { AuthType, type IdentityContext } from 'src/auth/identity-context';
import { DesignationOperatorPolicy } from 'src/common/authz/operator-policy';
import { ContextService } from 'src/common/context/context.service';
import { describe, expect, it, vi } from 'vitest';
import { DeviceSecretAccessService } from '../device-secret-access.service';

const ZONE_ID = 'zone-1';
const V3: SnmpV3Secret = {
  user: 'brokkr',
  authProtocol: 'SHA256',
  authPass: 'auth-pass-1',
  privProtocol: 'AES128',
  privPass: 'priv-pass-1',
};

function build(hubTab = true) {
  const deviceSecretService = {
    write: vi.fn().mockResolvedValue({
      version: 1,
      purpose: DeviceSecretPurpose.SNMP,
      kind: DeviceSecretKind.SNMP_V3,
      createdAt: new Date('2026-10-21T00:00:00.000Z'),
      createdById: 'user-1',
      invalidatedAt: null,
    }),
  };
  const prisma = {
    zone: { findUnique: vi.fn().mockResolvedValue({ id: ZONE_ID }) },
    device: {
      findUnique: vi.fn().mockResolvedValue({ id: 'pdu-1' }),
      findMany: vi.fn().mockResolvedValue([{ id: 'pdu-1' }, { id: 'pdu-2' }]),
    },
  };
  const atomPublisher = {
    publishCurrent: vi.fn().mockResolvedValue({ written: true }),
    withdrawSnmp: vi.fn().mockResolvedValue(undefined),
    announceChanged: vi.fn().mockResolvedValue(undefined),
  };
  const zoneSecretService = {
    writeFor: vi.fn().mockResolvedValue({ created: true }),
    publishSnmpDefaultAtom: vi.fn().mockResolvedValue('written'),
  };
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const contextService = new ContextService(new DesignationOperatorPolicy());
  const service = new DeviceSecretAccessService(
    deviceSecretService as never,
    contextService as never,
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    atomPublisher as never,
    { record: vi.fn() } as never,
    zoneSecretService as never,
    { hubTabEnabled: () => hubTab } as never,
    {} as never,
    logger as never,
  );
  const identity = {
    authType: AuthType.Session,
    role: 'Admin',
    organizationId: 'org-operator',
    organization: { id: 'org-operator' },
    permissions: new Set(['device-secret:access']),
    session: { user: { id: 'user-1', email: 'operator@example.com' } },
  } as unknown as IdentityContext;
  const inContext = <T>(fn: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      contextService.run(
        {
          requestId: 'req-1',
          identity,
          method: 'POST',
          path: '/api/v1',
          ipAddress: '203.0.113.9',
          userAgent: 'vitest',
        },
        () => {
          fn().then(resolve, reject);
        },
      );
    });
  return { service, deviceSecretService, prisma, atomPublisher, zoneSecretService, inContext };
}

describe('DeviceSecretAccessService SNMP secrets', () => {
  it('seals a v2c community for a device still on SNMP v2c', async () => {
    const { service, deviceSecretService, inContext } = build();

    await inContext(() =>
      service.write('sw-1', {
        purpose: DeviceSecretPurpose.SNMP,
        kind: DeviceSecretKind.SNMP_V2C,
        secret: { community: 'c0mm' },
      }),
    );

    expect(deviceSecretService.write).toHaveBeenCalledWith(
      'sw-1',
      DeviceSecretPurpose.SNMP,
      DeviceSecretKind.SNMP_V2C,
      { community: 'c0mm' },
      'user-1',
      { apiKeyId: undefined },
    );
  });

  it('saves one zone default per device type and never writes a device secret, so a device keeps its own', async () => {
    const { service, deviceSecretService, zoneSecretService, inContext } = build();

    await inContext(() =>
      service.writeZoneSnmpCredentials(ZONE_ID, {
        roles: ['PDU', 'Switch', 'NetworkSwitch'],
        credentials: { kind: 'SNMP_V3', secret: V3 },
      }),
    );

    expect(zoneSecretService.writeFor.mock.calls.map(([, zoneId, input]) => [zoneId, input.purpose])).toEqual([
      [ZONE_ID, ZoneSecretPurpose.SNMP_PDU],
      [ZONE_ID, ZoneSecretPurpose.SNMP_SWITCH],
    ]);
    expect(zoneSecretService.writeFor).toHaveBeenCalledWith(
      { userId: 'user-1', email: 'operator@example.com' },
      ZONE_ID,
      {
        purpose: ZoneSecretPurpose.SNMP_PDU,
        kind: 'SNMP_V3',
        secret: V3,
        ifAbsent: false,
      },
    );
    expect(deviceSecretService.write).not.toHaveBeenCalled();
  });

  it('publishes the default once as a zone atom and announces the devices that fall back to it, writing nothing per device', async () => {
    const { service, prisma, atomPublisher, zoneSecretService, inContext } = build();

    const result = await inContext(() =>
      service.writeZoneSnmpCredentials(ZONE_ID, { roles: ['PDU'], credentials: { kind: 'SNMP_V3', secret: V3 } }),
    );

    expect(zoneSecretService.publishSnmpDefaultAtom).toHaveBeenCalledWith(ZONE_ID, ZoneSecretPurpose.SNMP_PDU, {
      type: DeviceSecretActorType.USER,
      id: 'user-1',
    });
    expect(prisma.device.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          zoneId: ZONE_ID,
          role: { in: ['PDU'] },
          deletedAt: null,
          deviceSecrets: { none: { purpose: DeviceSecretPurpose.SNMP, invalidatedAt: null } },
        },
      }),
    );
    expect(atomPublisher.publishCurrent).not.toHaveBeenCalled();
    expect(atomPublisher.withdrawSnmp).toHaveBeenCalledWith(ZONE_ID, ['pdu-1', 'pdu-2']);
    expect(atomPublisher.announceChanged.mock.calls).toEqual([[ZONE_ID, ['pdu-1', 'pdu-2']]]);
    expect(result).toEqual({ written: 2, failed: [] });
  });

  it('keeps a committed default a success when its atom cannot be published; the hourly reconcile republishes it', async () => {
    const { service, zoneSecretService, atomPublisher, inContext } = build();
    zoneSecretService.publishSnmpDefaultAtom.mockRejectedValue(new Error('redis down'));

    const result = await inContext(() =>
      service.writeZoneSnmpCredentials(ZONE_ID, { roles: ['PDU'], credentials: { kind: 'SNMP_V3', secret: V3 } }),
    );

    expect(result).toEqual({ written: 2, failed: [] });
    expect(atomPublisher.announceChanged).not.toHaveBeenCalled();
  });

  it('announces a switch default to both switch roles, since they share it, whichever one the operator picked', async () => {
    const { service, prisma, inContext } = build();

    await inContext(() =>
      service.writeZoneSnmpCredentials(ZONE_ID, { roles: ['Switch'], credentials: { kind: 'SNMP_V3', secret: V3 } }),
    );

    expect(prisma.device.findMany.mock.calls[0][0].where.role.in.sort()).toEqual(['NetworkSwitch', 'Switch']);
  });

  it('404s on a managed deployment, where the zone SNMP default is set from the admin app', async () => {
    const { service, prisma, zoneSecretService, inContext } = build(false);

    await expect(
      inContext(() =>
        service.writeZoneSnmpCredentials(ZONE_ID, { roles: ['PDU'], credentials: { kind: 'SNMP_V3', secret: V3 } }),
      ),
    ).rejects.toThrow(NotFoundException);
    expect(prisma.zone.findUnique).not.toHaveBeenCalled();
    expect(zoneSecretService.writeFor).not.toHaveBeenCalled();
  });

  it('404s for an unknown zone without touching any device', async () => {
    const { service, prisma, zoneSecretService, inContext } = build();
    prisma.zone.findUnique.mockResolvedValue(null);

    await expect(
      inContext(() =>
        service.writeZoneSnmpCredentials(ZONE_ID, {
          roles: ['PDU', 'Switch'],
          credentials: { kind: 'SNMP_V3', secret: V3 },
        }),
      ),
    ).rejects.toThrow(NotFoundException);
    expect(prisma.device.findMany).not.toHaveBeenCalled();
    expect(zoneSecretService.writeFor).not.toHaveBeenCalled();
  });
});

// the hub validates protocols on write and the zone controller re-checks them on open; a protocol in one list but not
// the other is accepted here and then refused there, so the device never polls
describe('snmp v3 protocol lists', () => {
  it('match between the hub write gate and the zone-controller open guard', () => {
    expect(snmpV3CredentialsSchema.shape.authProtocol.options).toEqual([...SNMP_V3_AUTH_PROTOCOLS]);
    expect(snmpV3CredentialsSchema.shape.privProtocol.unwrap().options).toEqual([...SNMP_V3_PRIV_PROTOCOLS]);
  });
});
