import { Test, TestingModule } from '@nestjs/testing';
import { DeviceSecretActorType, DeviceSecretKind, DeviceSecretPurpose } from '@repo/database';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { ConfigAtomWriter, TTL_DEVICE_SECRET_SECONDS, deviceSecret, serverToken } from 'src/common/redis';
import { MonitoringEventsService } from 'src/zctrl/telegraf/monitoring-events.service';
import { Mock, vi } from 'vitest';
import { DeviceSecretAtomPublisher } from '../device-secret-atom-publisher.service';
import { DeviceSecretAtomSchema } from '../device-secret-atom.schema';
import type { SealedSecretEnvelope } from '../device-secret.service';
import { DeviceSecretService } from '../device-secret.service';

const DEVICE_UUID = '11111111-2222-3333-4444-555555555555';
const ZONE_UUID = '22222222-3333-4444-5555-666666666666';
const KEY_UUID = '33333333-4444-5555-6666-777777777777';
const REQUEST_UUID = '44444444-5555-6666-7777-888888888888';
const ZCTRL_ACTOR = { type: DeviceSecretActorType.BRIDGE, id: 'zctrl-a' };

function sealedFixture(overrides: Partial<SealedSecretEnvelope> = {}): SealedSecretEnvelope {
  return {
    zoneId: ZONE_UUID,
    zoneKeyId: KEY_UUID,
    deviceId: DEVICE_UUID,
    purpose: DeviceSecretPurpose.BMC,
    kind: DeviceSecretKind.USER,
    keyGen: 3,
    ephPub: Buffer.from('eph-pub-bytes').toString('base64'),
    ciphertext: Buffer.from('sealed-user-pass').toString('base64'),
    tag: Buffer.from('auth-tag-bytes16').toString('base64'),
    ...overrides,
  };
}

describe('DeviceSecretAtomPublisher', () => {
  let service: DeviceSecretAtomPublisher;
  let getCurrentSealedByKind: Mock;
  let markDirty: Mock;
  let deleteKeys: Mock;
  let writeAtomJson: Mock;
  let delKey: Mock;
  let devicesChanged: Mock;

  beforeEach(async () => {
    getCurrentSealedByKind = vi.fn();
    markDirty = vi.fn();
    deleteKeys = vi.fn().mockResolvedValue(undefined);
    writeAtomJson = vi.fn().mockResolvedValue({ written: true });
    delKey = vi.fn().mockResolvedValue(undefined);
    devicesChanged = vi.fn().mockResolvedValue(undefined);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DeviceSecretAtomPublisher,
        { provide: DeviceSecretService, useValue: { getCurrentSealedByKind } },
        { provide: DeviceTelemetrySync, useValue: { markDirty } },
        { provide: ConfigAtomWriter, useValue: { writeAtomJson, delKey, deleteKeys } },
        { provide: MonitoringEventsService, useValue: { devicesChanged } },
        {
          provide: `LoggerService${DeviceSecretAtomPublisher.name}`,
          useValue: {
            log: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
            verbose: vi.fn(),
            setContext: vi.fn().mockReturnThis(),
          },
        },
      ],
    }).compile();

    service = module.get(DeviceSecretAtomPublisher);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('announces a written secret to the zone, since a zone controller holding the old one never asks again', async () => {
    getCurrentSealedByKind.mockResolvedValue(sealedFixture());

    await service.publishCurrent(DEVICE_UUID, DeviceSecretPurpose.BMC, DeviceSecretKind.USER, ZCTRL_ACTOR);

    expect(devicesChanged).toHaveBeenCalledWith(ZONE_UUID, [DEVICE_UUID]);
  });

  it('announces nothing for a render reply, a batch member or a write that did not land', async () => {
    getCurrentSealedByKind.mockResolvedValue(sealedFixture());
    const publish = (opts: { requestId?: string; announce?: boolean }) =>
      service.publishCurrent(DEVICE_UUID, DeviceSecretPurpose.BMC, DeviceSecretKind.USER, ZCTRL_ACTOR, opts);

    await publish({ requestId: REQUEST_UUID });
    await publish({ announce: false });
    writeAtomJson.mockResolvedValueOnce({ written: false, reason: 'stale' });
    await publish({});

    expect(devicesChanged).not.toHaveBeenCalled();
  });

  it('publishes the sealed blob as an envelope under the zone prefix + per-kind key (no TTL)', async () => {
    const sealed = sealedFixture();
    getCurrentSealedByKind.mockResolvedValueOnce(sealed);

    const result = await service.publishCurrent(
      DEVICE_UUID,
      DeviceSecretPurpose.BMC,
      DeviceSecretKind.USER,
      ZCTRL_ACTOR,
      {
        requestId: REQUEST_UUID,
      },
    );

    expect(result).toEqual({ written: true });
    expect(getCurrentSealedByKind).toHaveBeenCalledWith(
      DEVICE_UUID,
      DeviceSecretPurpose.BMC,
      DeviceSecretKind.USER,
      ZCTRL_ACTOR,
    );
    expect(writeAtomJson).toHaveBeenCalledWith(
      ZONE_UUID,
      deviceSecret(DEVICE_UUID, DeviceSecretPurpose.BMC, DeviceSecretKind.USER),
      {
        zoneId: ZONE_UUID,
        zoneKeyId: KEY_UUID,
        deviceId: DEVICE_UUID,
        purpose: DeviceSecretPurpose.BMC,
        kind: DeviceSecretKind.USER,
        keyGen: 3,
        ephPub: sealed.ephPub,
        ciphertext: sealed.ciphertext,
        tag: sealed.tag,
      },
      DeviceSecretAtomSchema,
      TTL_DEVICE_SECRET_SECONDS,
      { request_id: REQUEST_UUID },
    );
  });

  it('keys the atom under device/secrets/purpose/kind, all lowercased', () => {
    expect(deviceSecret(DEVICE_UUID, DeviceSecretPurpose.BMC, DeviceSecretKind.USER)).toBe(
      `device:${DEVICE_UUID}:secrets:bmc:user`,
    );
  });

  it('publishes only the SEALED ciphertext + binding metadata — never the decrypted credential', async () => {
    getCurrentSealedByKind.mockResolvedValueOnce(sealedFixture());
    await service.publishCurrent(DEVICE_UUID, DeviceSecretPurpose.BMC, DeviceSecretKind.USER, ZCTRL_ACTOR);

    const writtenValue = DeviceSecretAtomSchema.parse(writeAtomJson.mock.calls[0][2]);
    expect(Object.keys(writtenValue).sort()).toEqual(
      ['ciphertext', 'deviceId', 'ephPub', 'keyGen', 'kind', 'purpose', 'tag', 'zoneId', 'zoneKeyId'].sort(),
    );
    expect(writtenValue).not.toHaveProperty('user');
    expect(writtenValue).not.toHaveProperty('pass');
    expect(writtenValue).not.toHaveProperty('secret');
    expect(writtenValue.ciphertext).toBe(sealedFixture().ciphertext);
  });

  it('does NOT publish when no live/openable secret exists (absent or invalidated)', async () => {
    getCurrentSealedByKind.mockResolvedValueOnce(null);

    const result = await service.publishCurrent(
      DEVICE_UUID,
      DeviceSecretPurpose.BMC,
      DeviceSecretKind.USER,
      ZCTRL_ACTOR,
    );

    expect(result).toEqual({ written: false, reason: 'no-secret' });
    expect(writeAtomJson).not.toHaveBeenCalled();
  });

  it('passes request_id null when no requestId is supplied', async () => {
    getCurrentSealedByKind.mockResolvedValueOnce(sealedFixture());
    await service.publishCurrent(DEVICE_UUID, DeviceSecretPurpose.BMC, DeviceSecretKind.USER, ZCTRL_ACTOR);
    expect(writeAtomJson.mock.calls[0][5]).toEqual({ request_id: null });
  });

  it('surfaces a stale write result (no throw) when a newer atom won the race', async () => {
    getCurrentSealedByKind.mockResolvedValueOnce(sealedFixture());
    writeAtomJson.mockResolvedValueOnce({ written: false, reason: 'stale' });

    await expect(
      service.publishCurrent(DEVICE_UUID, DeviceSecretPurpose.BMC, DeviceSecretKind.USER, ZCTRL_ACTOR),
    ).resolves.toEqual({ written: false, reason: 'stale' });
  });

  it('fails closed if the resolved blob is malformed (schema mismatch) before any Redis write', async () => {
    getCurrentSealedByKind.mockResolvedValueOnce(sealedFixture({ ephPub: 'not valid base64 !!!' }));

    await expect(
      service.publishCurrent(DEVICE_UUID, DeviceSecretPurpose.BMC, DeviceSecretKind.USER, ZCTRL_ACTOR),
    ).rejects.toThrow();
    expect(writeAtomJson).not.toHaveBeenCalled();
  });

  it.each([
    [DeviceSecretKind.SNMP_V2C, DeviceSecretKind.SNMP_V3],
    [DeviceSecretKind.SNMP_V3, DeviceSecretKind.SNMP_V2C],
  ])('deletes the superseded %s sibling atom when publishing SNMP %s', async (published, superseded) => {
    getCurrentSealedByKind.mockResolvedValue(sealedFixture({ purpose: DeviceSecretPurpose.SNMP, kind: published }));

    await service.publishCurrent(DEVICE_UUID, DeviceSecretPurpose.SNMP, published, ZCTRL_ACTOR);

    expect(delKey).toHaveBeenCalledWith(ZONE_UUID, deviceSecret(DEVICE_UUID, DeviceSecretPurpose.SNMP, superseded));
  });

  it('leaves sibling atoms alone for non-SNMP purposes', async () => {
    getCurrentSealedByKind.mockResolvedValue(sealedFixture());

    await service.publishCurrent(DEVICE_UUID, DeviceSecretPurpose.BMC, DeviceSecretKind.USER, ZCTRL_ACTOR);

    expect(delKey).not.toHaveBeenCalled();
  });

  describe('SNMP secrets', () => {
    it('publishes nothing for a device with no SNMP secret of its own: it reads the zone default atom instead', async () => {
      getCurrentSealedByKind.mockResolvedValue(null);

      const result = await service.publishCurrent(
        DEVICE_UUID,
        DeviceSecretPurpose.SNMP,
        DeviceSecretKind.SNMP_V3,
        ZCTRL_ACTOR,
      );

      expect(result).toEqual({ written: false, reason: 'no-secret' });
      expect(writeAtomJson).not.toHaveBeenCalled();
    });

    it("refreshes the device's telemetry atom after its own SNMP secret is written, since that atom tells the zone controller which secret to read", async () => {
      getCurrentSealedByKind.mockResolvedValue(
        sealedFixture({ purpose: DeviceSecretPurpose.SNMP, kind: DeviceSecretKind.SNMP_V3 }),
      );

      await service.publishCurrent(DEVICE_UUID, DeviceSecretPurpose.SNMP, DeviceSecretKind.SNMP_V3, ZCTRL_ACTOR);
      expect(markDirty).toHaveBeenCalledWith([DEVICE_UUID]);

      markDirty.mockClear();
      await service.publishCurrent(DEVICE_UUID, DeviceSecretPurpose.SNMP, DeviceSecretKind.SNMP_V3, ZCTRL_ACTOR, {
        requestId: REQUEST_UUID,
      });
      expect(markDirty).not.toHaveBeenCalled();
    });

    it('removes the copies of a zone default left under the device keys by the earlier per-device design', async () => {
      await service.withdrawSnmp(ZONE_UUID, [DEVICE_UUID]);

      expect(deleteKeys).toHaveBeenCalledWith(ZONE_UUID, [
        deviceSecret(DEVICE_UUID, DeviceSecretPurpose.SNMP, DeviceSecretKind.SNMP_V3),
        deviceSecret(DEVICE_UUID, DeviceSecretPurpose.SNMP, DeviceSecretKind.SNMP_V2C),
      ]);
    });
  });

  describe('withdrawDeletedZone', () => {
    it('deletes the sealed secret, zone default and server_token atoms it is named, once each', async () => {
      const withdrawn = await service.withdrawDeletedZone(ZONE_UUID, {
        deviceSecrets: [
          { deviceId: DEVICE_UUID, purpose: DeviceSecretPurpose.BMC, kind: DeviceSecretKind.USER },
          { deviceId: DEVICE_UUID, purpose: DeviceSecretPurpose.BMC, kind: DeviceSecretKind.USER },
          { deviceId: DEVICE_UUID, purpose: DeviceSecretPurpose.SNMP, kind: DeviceSecretKind.SNMP_V2C },
        ],
        zoneSecretPurposes: ['SNMP_PDU'],
        serverTokenDeviceIds: [DEVICE_UUID],
      });

      expect(withdrawn).toBe(4);
      expect(deleteKeys).toHaveBeenCalledExactlyOnceWith(ZONE_UUID, [
        `device:${DEVICE_UUID}:secrets:bmc:user`,
        `device:${DEVICE_UUID}:secrets:snmp:snmp_v2c`,
        'config:snmp-default:SNMP_PDU',
        serverToken(DEVICE_UUID),
      ]);
    });

    it('deletes in batches of 1,000 keys', async () => {
      const serverTokenDeviceIds = Array.from({ length: 1_500 }, (_, index) => `device-${String(index)}`);

      const withdrawn = await service.withdrawDeletedZone(ZONE_UUID, {
        deviceSecrets: [],
        zoneSecretPurposes: [],
        serverTokenDeviceIds,
      });

      expect(withdrawn).toBe(1_500);
      expect(deleteKeys.mock.calls.map((call) => (call[1] as string[]).length)).toEqual([1_000, 500]);
    });

    it('rejects when Redis refuses the delete, so the caller can report it', async () => {
      deleteKeys.mockRejectedValueOnce(new Error('redis down'));

      await expect(
        service.withdrawDeletedZone(ZONE_UUID, { deviceSecrets: [], zoneSecretPurposes: [], serverTokenDeviceIds: ['d'] }),
      ).rejects.toThrow('redis down');
    });
  });
});
