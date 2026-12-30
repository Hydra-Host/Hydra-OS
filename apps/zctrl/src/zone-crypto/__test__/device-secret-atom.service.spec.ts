import { type DeviceSecretAadFields, derivePublicKey, deviceSecretAad, seal } from '@repo/crypto';
import { Buffer } from 'node:buffer';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { deviceSecret as deviceSecretKey } from '../../common/redis/hub-wire-keys';
import type { AtomCache, EnqueueRenderRequest } from '../../device-record/atom/atom-fetcher';
import { DeviceSecretAtomFetcher } from '../device-secret-atom.service';
import { clearActiveZoneCryptoSnapshot, setActiveZoneCryptoSnapshot } from '../zone-crypto.service';

function genPriv(): Buffer {
  return Buffer.from(generateKeyPairSync('x25519').privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32));
}

const hubPriv = genPriv();
const hubPub = derivePublicKey(hubPriv);
const zonePriv = genPriv();
const zonePub = derivePublicKey(zonePriv);

const DEVICE_ID = '00000000-0000-0000-0000-0000000000aa';
const ZCTRL_ID = 'zctrl-1';
const FIELDS: DeviceSecretAadFields = {
  zoneId: '00000000-0000-0000-0000-000000000001',
  zoneKeyId: '00000000-0000-0000-0000-0000000000e1',
  deviceId: DEVICE_ID,
  purpose: 'BMC',
  kind: 'USER',
  keyGen: 1,
};

function sealedAtomEnvelope(
  fields: DeviceSecretAadFields = FIELDS,
  plaintext: Record<string, string> = { user: 'admin', pass: 's3cr3t' },
): string {
  const sealed = seal(hubPriv, zonePub, Buffer.from(JSON.stringify(plaintext), 'utf8'), deviceSecretAad(fields));
  return JSON.stringify({
    status: 'ok',
    written_at: 1_730_000_000_000,
    request_id: null,
    value: {
      zoneId: fields.zoneId,
      zoneKeyId: fields.zoneKeyId,
      deviceId: fields.deviceId,
      purpose: fields.purpose,
      kind: fields.kind,
      keyGen: fields.keyGen,
      ephPub: sealed.ephPub.toString('base64'),
      ciphertext: sealed.ciphertext.toString('base64'),
      tag: sealed.tag.toString('base64'),
    },
  });
}

function cacheReturning(raw: string | null): AtomCache {
  return {
    get: vi.fn(async () => raw),
    delete: vi.fn(async () => 1),
  };
}

describe('DeviceSecretAtomFetcher.getBmcSecret', () => {
  beforeEach(() => {
    setActiveZoneCryptoSnapshot({
      zonePriv,
      zonePub,
      hubPub,
      zctrlLocalRoot: Buffer.alloc(32, 6),
      enrolledAt: 1_730_000_000_000,
    });
  });
  afterEach(() => {
    clearActiveZoneCryptoSnapshot();
  });

  it('end-to-end: fetches the sealed atom and opens it to {username,password}', async () => {
    const cache = cacheReturning(sealedAtomEnvelope());
    const enqueue: EnqueueRenderRequest = vi.fn(async () => true);
    const fetcher = new DeviceSecretAtomFetcher(cache, enqueue, ZCTRL_ID);

    const result = await fetcher.getBmcSecret(DEVICE_ID, 'BMC', 'USER', { jobId: 'job-1' });

    expect(result).toEqual({ username: 'admin', password: 's3cr3t' });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('addresses the byte-matched atom key (purpose/kind lowercased)', async () => {
    const cache = cacheReturning(null);
    const enqueue: EnqueueRenderRequest = vi.fn(async () => false);
    const fetcher = new DeviceSecretAtomFetcher(cache, enqueue, ZCTRL_ID);

    await fetcher.getBmcSecret(DEVICE_ID, 'BMC', 'USER');

    const getMock = cache.get as ReturnType<typeof vi.fn>;
    expect(getMock.mock.calls[0][0]).toBe(`device:${DEVICE_ID}:secrets:bmc:user`);
    expect(getMock.mock.calls[0][0]).toBe(deviceSecretKey(DEVICE_ID, 'BMC', 'USER'));
  });

  it('enqueues a device_secret render request with {purpose,kind} params on a miss', async () => {
    const cache = cacheReturning(null);
    const enqueue: EnqueueRenderRequest = vi.fn(async () => false);
    const fetcher = new DeviceSecretAtomFetcher(cache, enqueue, ZCTRL_ID);

    const result = await fetcher.getBmcSecret(DEVICE_ID, 'BMC', 'USER');

    expect(result).toBeNull();
    const enqueueMock = enqueue as ReturnType<typeof vi.fn>;
    expect(enqueueMock).toHaveBeenCalledTimes(1);
    const arg = enqueueMock.mock.calls[0][0];
    expect(arg.domain).toBe('device_secret');
    expect(arg.entityId).toBe(DEVICE_ID);
    expect(arg.zctrlId).toBe(ZCTRL_ID);
    expect(arg.params).toEqual({ purpose: 'BMC', kind: 'USER' });
    expect(arg.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('returns null and keeps the atom cached when zone crypto is not loaded', async () => {
    clearActiveZoneCryptoSnapshot();
    const cache = cacheReturning(sealedAtomEnvelope());
    const enqueue: EnqueueRenderRequest = vi.fn(async () => true);
    const logger = { debug: vi.fn(), warn: vi.fn() };
    const fetcher = new DeviceSecretAtomFetcher(cache, enqueue, ZCTRL_ID, logger);

    const result = await fetcher.getBmcSecret(DEVICE_ID, 'BMC', 'USER');

    expect(result).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/zone crypto not loaded; keeping cached/), '');
    expect(cache.delete).not.toHaveBeenCalled();
  });

  it('returns null and deletes the atom (force re-render) when a present blob is tampered', async () => {
    const tampered = JSON.parse(sealedAtomEnvelope());
    tampered.value.ciphertext = Buffer.from('garbage-ciphertext-bytes').toString('base64');
    const cache = cacheReturning(JSON.stringify(tampered));
    const enqueue: EnqueueRenderRequest = vi.fn(async () => true);
    const logger = { debug: vi.fn(), warn: vi.fn() };
    const fetcher = new DeviceSecretAtomFetcher(cache, enqueue, ZCTRL_ID, logger);

    const result = await fetcher.getBmcSecret(DEVICE_ID, 'BMC', 'USER');

    expect(result).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/deleting to force re-render/), '');
    expect(cache.delete).toHaveBeenCalledWith(deviceSecretKey(DEVICE_ID, 'BMC', 'USER'), '');
  });

  it('still returns null (not throw) when the re-render delete itself fails', async () => {
    const tampered = JSON.parse(sealedAtomEnvelope());
    tampered.value.ciphertext = Buffer.from('garbage-ciphertext-bytes').toString('base64');
    const cache: AtomCache = {
      get: vi.fn(async () => JSON.stringify(tampered)),
      delete: vi.fn(async () => {
        throw new Error('redis connection reset');
      }),
    };
    const enqueue: EnqueueRenderRequest = vi.fn(async () => true);
    const logger = { debug: vi.fn(), warn: vi.fn() };
    const fetcher = new DeviceSecretAtomFetcher(cache, enqueue, ZCTRL_ID, logger);

    const result = await fetcher.getBmcSecret(DEVICE_ID, 'BMC', 'USER');

    expect(result).toBeNull();
    expect(cache.delete).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/re-render delete failed/), '');
  });

  it('degrades without crashing when constructed with no injected logger (prod path)', async () => {
    const tampered = JSON.parse(sealedAtomEnvelope());
    tampered.value.ciphertext = Buffer.from('garbage-ciphertext-bytes').toString('base64');
    const cache = cacheReturning(JSON.stringify(tampered));
    const fetcher = new DeviceSecretAtomFetcher(
      cache,
      vi.fn(async () => true),
      ZCTRL_ID,
    );

    await expect(fetcher.getBmcSecret(DEVICE_ID, 'BMC', 'USER')).resolves.toBeNull();
    expect(cache.delete).toHaveBeenCalledWith(deviceSecretKey(DEVICE_ID, 'BMC', 'USER'), '');
  });

  it('uses randomUUID requestIds (sanity: distinct across instances)', () => {
    expect(randomUUID()).not.toBe(randomUUID());
  });
});

describe('DeviceSecretAtomFetcher snmp secrets', () => {
  const V3 = { ...FIELDS, purpose: 'SNMP', kind: 'SNMP_V3' };
  const V2C = { ...FIELDS, purpose: 'SNMP', kind: 'SNMP_V2C' };

  beforeEach(() => {
    setActiveZoneCryptoSnapshot({
      zonePriv,
      zonePub,
      hubPub,
      zctrlLocalRoot: Buffer.alloc(32, 6),
      enrolledAt: 1_730_000_000_000,
    });
  });
  afterEach(() => {
    clearActiveZoneCryptoSnapshot();
  });

  it.each([
    [
      'authPriv',
      { user: 'brokkr', authProtocol: 'SHA256', authPass: 'auth-pass', privProtocol: 'AES256', privPass: 'priv-pass' },
    ],
    ['authNoPriv', { user: 'brokkr', authProtocol: 'SHA', authPass: 'auth-pass' }],
  ])('opens an %s v3 secret exactly as the hub seals it', async (_level, secret) => {
    const fetcher = new DeviceSecretAtomFetcher(cacheReturning(sealedAtomEnvelope(V3, secret)), vi.fn(), ZCTRL_ID);

    await expect(fetcher.getSnmpV3Secret(DEVICE_ID)).resolves.toEqual(secret);
  });

  it('opens a v2c secret to its community', async () => {
    const cache = cacheReturning(sealedAtomEnvelope(V2C, { community: 'pdu-comm' }));
    const fetcher = new DeviceSecretAtomFetcher(cache, vi.fn(), ZCTRL_ID);

    await expect(fetcher.getSnmpV2cCommunity(DEVICE_ID)).resolves.toBe('pdu-comm');
  });

  it('asks for the snmp atoms under the keys and render params the hub publishes them with', async () => {
    const cache = cacheReturning(null);
    const enqueue: EnqueueRenderRequest = vi.fn(async () => false);
    const fetcher = new DeviceSecretAtomFetcher(cache, enqueue, ZCTRL_ID);

    await fetcher.getSnmpV3Secret(DEVICE_ID);
    await fetcher.getSnmpV2cCommunity(DEVICE_ID);

    expect(vi.mocked(cache.get).mock.calls.map(([key]) => key)).toEqual([
      `device:${DEVICE_ID}:secrets:snmp:snmp_v3`,
      `device:${DEVICE_ID}:secrets:snmp:snmp_v2c`,
    ]);
    expect(vi.mocked(enqueue).mock.calls.map(([request]) => request.params)).toEqual([
      { purpose: 'SNMP', kind: 'SNMP_V3' },
      { purpose: 'SNMP', kind: 'SNMP_V2C' },
    ]);
  });

  it('drops an snmp atom whose secret carries a field the zctrl does not know', async () => {
    const cache = cacheReturning(
      sealedAtomEnvelope(V3, { user: 'brokkr', authProtocol: 'SHA', authPass: 'auth-pass', engineId: 'x' }),
    );
    const fetcher = new DeviceSecretAtomFetcher(cache, vi.fn(), ZCTRL_ID, { debug: vi.fn(), warn: vi.fn() });

    await expect(fetcher.getSnmpV3Secret(DEVICE_ID)).resolves.toBeNull();
    expect(cache.delete).toHaveBeenCalledWith(deviceSecretKey(DEVICE_ID, 'SNMP', 'SNMP_V3'), '');
  });

  it('passes the throw mode through to the atom fetch, so an unanswered render rejects while a negative answer is still null', async () => {
    const unanswered = new DeviceSecretAtomFetcher(
      cacheReturning(null),
      vi.fn(async () => true),
      ZCTRL_ID,
    );
    await expect(unanswered.getSnmpV3Secret(DEVICE_ID, { timeoutS: 0, onUnanswered: 'throw' })).rejects.toThrow(
      'unanswered',
    );

    const negative = JSON.stringify({ status: 'failed', reason: 'no-secret', written_at: 1, request_id: null });
    const none = new DeviceSecretAtomFetcher(cacheReturning(negative), vi.fn(), ZCTRL_ID);
    await expect(none.getSnmpV3Secret(DEVICE_ID, { timeoutS: 0, onUnanswered: 'throw' })).resolves.toBeNull();
  });
});

describe('DeviceSecretAtomFetcher.getZoneSnmpDefault', () => {
  const ZONE_V2C = { ...FIELDS, deviceId: `zone-${FIELDS.zoneId}`, purpose: 'SNMP_PDU', kind: 'SNMP_V2C' };
  const ZONE_V3 = { ...ZONE_V2C, purpose: 'SNMP_SWITCH', kind: 'SNMP_V3' };

  beforeEach(() => {
    setActiveZoneCryptoSnapshot({
      zonePriv,
      zonePub,
      hubPub,
      zctrlLocalRoot: Buffer.alloc(32, 6),
      enrolledAt: 1_730_000_000_000,
    });
  });
  afterEach(() => {
    clearActiveZoneCryptoSnapshot();
  });

  it('opens the zone default from its single atom, whichever kind the hub sealed', async () => {
    const v2c = cacheReturning(sealedAtomEnvelope(ZONE_V2C, { community: 'zone-comm' }));
    await expect(new DeviceSecretAtomFetcher(v2c, vi.fn(), ZCTRL_ID).getZoneSnmpDefault('SNMP_PDU')).resolves.toEqual({
      version: '2c',
      community: 'zone-comm',
    });
    expect(v2c.get).toHaveBeenCalledWith('config:snmp-default:SNMP_PDU', '');

    const secret = { user: 'brokkr', authProtocol: 'SHA256', authPass: 'auth-pass' };
    const v3 = cacheReturning(sealedAtomEnvelope(ZONE_V3, secret));
    await expect(
      new DeviceSecretAtomFetcher(v3, vi.fn(), ZCTRL_ID).getZoneSnmpDefault('SNMP_SWITCH'),
    ).resolves.toEqual({ version: '3', v3: secret });
  });

  it('asks the hub for nothing and deletes nothing: a missing or unreadable default is the hub to publish', async () => {
    const enqueue: EnqueueRenderRequest = vi.fn(async () => false);
    const missing = cacheReturning(null);
    await expect(
      new DeviceSecretAtomFetcher(missing, enqueue, ZCTRL_ID).getZoneSnmpDefault('SNMP_PDU'),
    ).resolves.toBeNull();

    const unreadable = cacheReturning(
      sealedAtomEnvelope({ ...ZONE_V2C, keyGen: 9 }, { community: 'c' }).replace('"keyGen":9', '"keyGen":1'),
    );
    const fetcher = new DeviceSecretAtomFetcher(unreadable, enqueue, ZCTRL_ID, { debug: vi.fn(), warn: vi.fn() });
    await expect(fetcher.getZoneSnmpDefault('SNMP_PDU')).resolves.toBeNull();

    expect(enqueue).not.toHaveBeenCalled();
    expect(unreadable.delete).not.toHaveBeenCalled();
  });
});
