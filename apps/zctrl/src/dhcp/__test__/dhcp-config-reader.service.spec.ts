import { derivePublicKey, seal, zoneConfigAtomAad } from '@repo/crypto';
import { Buffer } from 'node:buffer';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ConfigScanGate } from '../../common/redis/config-generation-gate';
import type { DhcpAtomValue, DhcpZoneOpsAtomValue } from '../dhcp-atom-value.schema';
import { resetZoneCryptoConfigForTests } from '../../zone-crypto/zone-crypto.config';
import { clearActiveZoneCryptoSnapshot, setActiveZoneCryptoSnapshot } from '../../zone-crypto/zone-crypto.service';
import { DhcpConfigReaderService } from '../dhcp-config-reader.service';
import { makeAtom, makeLogger, okEnvelope } from './test-factories.js';
import type { RecordingMeterFake } from '../../__test__/telemetry-meter-fake.js';

const holder = vi.hoisted((): { fake: RecordingMeterFake | null } => ({ fake: null }));

vi.mock('@repo/telemetry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@repo/telemetry')>();
  const { createRecordingMeterFake } = await import('../../__test__/telemetry-meter-fake.js');
  const fake = createRecordingMeterFake();
  holder.fake = fake;
  return { ...actual, getTelemetryMeter: () => fake.meter };
});

const DROPPED = 'brokkr.dhcp.sealed_records_dropped';

function allDrops(): Array<{ value: number; attrs?: Record<string, unknown> }> {
  return holder.fake?.counters[DROPPED] ?? [];
}

const VALID_VALUE: DhcpAtomValue = makeAtom();

function failedEnvelope(reason: string, writtenAt = 0): string {
  return JSON.stringify({
    status: 'failed',
    reason,
    written_at: writtenAt,
    request_id: null,
  });
}

function createReader(
  redisOverrides: Record<string, unknown> = {},
  logger: ReturnType<typeof makeLogger> = makeLogger(),
  gate: ConfigScanGate | null = null,
  zoneId = 'zone-under-test',
) {
  const redis = {
    scan: vi.fn().mockResolvedValue([]),
    get: vi.fn().mockResolvedValue(null),
    ...redisOverrides,
  };
  return { reader: new DhcpConfigReaderService(redis as never, logger as never, zoneId, gate), redis, logger };
}

function gateOf(...tickets: Array<{ reason: 'changed'; commit: ReturnType<typeof vi.fn> } | null>) {
  const check = vi.fn();
  for (const ticket of tickets) check.mockResolvedValueOnce(ticket);
  return { check };
}

describe('DhcpConfigReaderService', () => {
  it('returns ok with an empty map when no atoms exist', async () => {
    const { reader } = createReader();

    const result = await reader.readAll();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.configs.size).toBe(0);
    }
  });

  it('returns ok with parsed configs, extracting prefixId from the key', async () => {
    const prefixId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const key = `prefix:${prefixId}:config:dhcp`;
    const { reader } = createReader({
      scan: vi.fn().mockResolvedValue([key]),
      get: vi.fn().mockResolvedValue(okEnvelope(VALID_VALUE)),
    });

    const result = await reader.readAll();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.configs.size).toBe(1);
      expect(result.configs.get(prefixId)).toEqual(VALID_VALUE);
    }
  });

  it('skips failed-envelope atoms without error (returns null from readAtom)', async () => {
    const key = 'prefix:aaa:config:dhcp';
    const { reader } = createReader({
      scan: vi.fn().mockResolvedValue([key]),
      get: vi.fn().mockResolvedValue(failedEnvelope('render error')),
    });

    const result = await reader.readAll();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.configs.size).toBe(0);
    }
  });

  it('skips malformed JSON atoms without fatality', async () => {
    const key = 'prefix:aaa:config:dhcp';
    const { reader } = createReader({
      scan: vi.fn().mockResolvedValue([key]),
      get: vi.fn().mockResolvedValue('not json'),
    });

    const result = await reader.readAll();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.configs.size).toBe(0);
    }
  });

  it('skips absent atoms (null GET) without fatality', async () => {
    const key = 'prefix:aaa:config:dhcp';
    const { reader } = createReader({
      scan: vi.fn().mockResolvedValue([key]),
      get: vi.fn().mockResolvedValue(null),
    });

    const result = await reader.readAll();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.configs.size).toBe(0);
    }
  });

  it('returns ok:false (fail-closed) when Redis SCAN throws', async () => {
    const logger = makeLogger();
    const { reader } = createReader(
      {
        scan: vi.fn().mockRejectedValue(new Error('connection refused')),
      },
      logger,
    );

    const result = await reader.readAll();
    expect(result.ok).toBe(false);
    expect(logger.warning).toHaveBeenCalled();
  });

  it('returns ok:false (fail-closed) when readAtom batch rejects', async () => {
    const key = 'prefix:aaa:config:dhcp';
    const logger = makeLogger();
    const { reader } = createReader(
      {
        scan: vi.fn().mockResolvedValue([key]),
        get: vi.fn().mockRejectedValue(new Error('timeout')),
      },
      logger,
    );

    const result = await reader.readAll();
    expect(result.ok).toBe(false);
    expect(logger.warning).toHaveBeenCalled();
  });

  it('handles multiple atoms, skipping invalid ones', async () => {
    const prefixA = 'aaa';
    const prefixB = 'bbb';
    const keyA = `prefix:${prefixA}:config:dhcp`;
    const keyB = `prefix:${prefixB}:config:dhcp`;
    const valueB: DhcpAtomValue = { ...VALID_VALUE, subnet: '10.0.2.0/24' };

    const { reader } = createReader({
      scan: vi.fn().mockResolvedValue([keyA, keyB]),
      get: vi.fn().mockResolvedValueOnce('bad json').mockResolvedValueOnce(okEnvelope(valueB)),
    });

    const result = await reader.readAll();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.configs.size).toBe(1);
      expect(result.configs.get(prefixB)).toEqual(valueB);
    }
  });

  it('warns and skips atoms whose key does not match the expected pattern', async () => {
    const key = 'bad-key-format';
    const logger = makeLogger();
    const { reader } = createReader(
      {
        scan: vi.fn().mockResolvedValue([key]),
        get: vi.fn().mockResolvedValue(okEnvelope(VALID_VALUE)),
      },
      logger,
    );

    const result = await reader.readAll();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.configs.size).toBe(0);
    }
    expect(logger.warning).toHaveBeenCalled();
  });

  describe('readZoneOps', () => {
    const OPS_VALUE: DhcpZoneOpsAtomValue = {
      leaderPollMs: 2000,
      pruneIntervalMs: 60000,
      declineBackoffSeconds: 600,
    };

    function opsEnvelope(value: DhcpZoneOpsAtomValue): string {
      return JSON.stringify({ status: 'ok', value, written_at: 0, request_id: null });
    }

    it('reads the zone ops atom from the wire-contract key literal', async () => {
      const get = vi.fn().mockResolvedValue(opsEnvelope(OPS_VALUE));
      const { reader } = createReader({ get });

      const result = await reader.readZoneOps();

      expect(result).toEqual(OPS_VALUE);
      expect(get.mock.calls[0]?.[0]).toBe('config:dhcp');
    });

    it('returns null when the atom is absent', async () => {
      const { reader } = createReader({ get: vi.fn().mockResolvedValue(null) });

      await expect(reader.readZoneOps()).resolves.toBeNull();
    });

    it('returns null when the envelope value fails schema validation', async () => {
      const { reader } = createReader({
        get: vi.fn().mockResolvedValue(opsEnvelope({ ...OPS_VALUE, leaderPollMs: 0 })),
      });

      await expect(reader.readZoneOps()).resolves.toBeNull();
    });

    it('returns null and warns (fail-safe) when the Redis read throws', async () => {
      const logger = makeLogger();
      const { reader } = createReader({ get: vi.fn().mockRejectedValue(new Error('connection refused')) }, logger);

      await expect(reader.readZoneOps()).resolves.toBeNull();
      expect(logger.warning).toHaveBeenCalled();
    });
  });

  describe('generation gate', () => {
    it('returns the last good map without a scan when the gate gives no ticket', async () => {
      const ticket = { reason: 'changed' as const, commit: vi.fn() };
      const gate = gateOf(ticket, null);
      const { reader, redis } = createReader(
        {
          scan: vi.fn().mockResolvedValue(['prefix:p1:config:dhcp']),
          get: vi.fn().mockResolvedValue(okEnvelope(VALID_VALUE)),
        },
        makeLogger(),
        gate,
      );
      const first = await reader.readAll('j');
      const second = await reader.readAll('j');
      expect(redis.scan).toHaveBeenCalledTimes(1);
      expect(ticket.commit).toHaveBeenCalledTimes(1);
      expect(second).toEqual(first);
      expect(first.ok && second.ok && first.configs !== second.configs).toBe(true);
    });

    it('does not commit the ticket when the scan fails', async () => {
      const ticket = { reason: 'changed' as const, commit: vi.fn() };
      const { reader } = createReader(
        { scan: vi.fn().mockRejectedValue(new Error('down')) },
        makeLogger(),
        gateOf(ticket),
      );
      expect(await reader.readAll()).toEqual({ ok: false });
      expect(ticket.commit).not.toHaveBeenCalled();
    });

    it('does not commit the ticket when an atom read fails', async () => {
      const ticket = { reason: 'changed' as const, commit: vi.fn() };
      const { reader } = createReader(
        {
          scan: vi.fn().mockResolvedValue(['prefix:p1:config:dhcp']),
          get: vi.fn().mockRejectedValue(new Error('down')),
        },
        makeLogger(),
        gateOf(ticket),
      );
      expect(await reader.readAll()).toEqual({ ok: false });
      expect(ticket.commit).not.toHaveBeenCalled();
    });

    it('scans when the gate gives no ticket but no good map exists yet', async () => {
      const { reader, redis } = createReader({}, makeLogger(), gateOf(null));
      await reader.readAll();
      expect(redis.scan).toHaveBeenCalledTimes(1);
    });
  });

  describe('sealed records (zone crypto required)', () => {
    const ZONE = '00000000-0000-0000-0000-000000000001';
    const ENROLLMENT_ID = '00000000-0000-0000-0000-0000000000e1';
    const KEY_A = 'prefix:aaaaaaaa-0000-0000-0000-000000000001:config:dhcp';
    const KEY_B = 'prefix:bbbbbbbb-0000-0000-0000-000000000002:config:dhcp';
    const PREFIX_A = 'aaaaaaaa-0000-0000-0000-000000000001';
    const PREFIX_B = 'bbbbbbbb-0000-0000-0000-000000000002';

    function genPriv(): Buffer {
      return Buffer.from(
        generateKeyPairSync('x25519').privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32),
      );
    }

    const hubPriv = genPriv();
    const zonePriv = genPriv();

    function enableZoneCrypto(): void {
      vi.stubEnv('BROKKR_HUB_URL', 'https://hub.example.test');
      resetZoneCryptoConfigForTests();
      setActiveZoneCryptoSnapshot({
        zonePriv,
        zonePub: derivePublicKey(zonePriv),
        hubPub: derivePublicKey(hubPriv),
        zctrlLocalRoot: Buffer.alloc(32, 6),
        enrolledAt: 1_730_000_000_000,
      });
    }

    afterEach(() => {
      holder.fake?.reset();
      vi.unstubAllEnvs();
      resetZoneCryptoConfigForTests();
      clearActiveZoneCryptoSnapshot();
    });

    function sealedEnvelope(
      value: unknown,
      binding: { atomKey: string; zoneId?: string; keyGen?: number },
      plain: DhcpAtomValue = VALID_VALUE,
    ): string {
      const keyGen = binding.keyGen ?? 2;
      const sealed = seal(
        hubPriv,
        derivePublicKey(zonePriv),
        Buffer.from(JSON.stringify(value), 'utf8'),
        zoneConfigAtomAad({
          zoneId: binding.zoneId ?? ZONE,
          zoneKeyId: ENROLLMENT_ID,
          keyGen,
          atomKey: binding.atomKey,
        }),
      );
      return JSON.stringify({
        status: 'ok',
        value: {
          ...plain,
          seal: {
            zoneKeyId: ENROLLMENT_ID,
            keyGen,
            ephPub: sealed.ephPub.toString('base64'),
            ciphertext: sealed.ciphertext.toString('base64'),
            tag: sealed.tag.toString('base64'),
          },
        },
        written_at: 0,
        request_id: null,
      });
    }

    function readerOver(records: Record<string, string>, logger = makeLogger()) {
      return createReader(
        {
          scan: vi.fn().mockResolvedValue(Object.keys(records)),
          get: vi.fn().mockImplementation(async (key: string) => records[key] ?? null),
        },
        logger,
        null,
        ZONE,
      );
    }

    async function configsOf(reader: DhcpConfigReaderService): Promise<Map<string, DhcpAtomValue>> {
      const result = await reader.readAll();
      if (!result.ok) throw new Error('read unavailable');
      return result.configs;
    }

    it('uses the opened value of a sealed record', async () => {
      enableZoneCrypto();
      const { reader } = readerOver({ [KEY_A]: sealedEnvelope(VALID_VALUE, { atomKey: KEY_A }) });
      const result = await reader.readAll();
      expect(result.ok && result.configs.get(PREFIX_A)).toEqual(VALID_VALUE);
      expect(result.ok && result.dropped).toBe(0);
    });

    it('ignores the plain fields of a sealed record', async () => {
      enableZoneCrypto();
      const redirected = makeAtom({ nextServer: '192.0.2.99', routers: ['192.0.2.1'] });
      const { reader } = readerOver({ [KEY_A]: sealedEnvelope(VALID_VALUE, { atomKey: KEY_A }, redirected) });
      expect((await configsOf(reader)).get(PREFIX_A)).toEqual(VALID_VALUE);
    });

    it('drops a record that carries no seal and logs it', async () => {
      enableZoneCrypto();
      const logger = makeLogger();
      const { reader } = readerOver({ [KEY_A]: okEnvelope(VALID_VALUE) }, logger);
      expect(await reader.readAll()).toEqual({ ok: true, configs: new Map(), dropped: 1 });
      expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining('not sealed'), expect.anything());
      expect(allDrops()).toEqual([{ value: 1, attrs: { reason: 'unsealed' } }]);
    });

    it('does not count an absent atom as dropped', async () => {
      enableZoneCrypto();
      const records: Record<string, string | null> = { [KEY_A]: null, [KEY_B]: okEnvelope(VALID_VALUE) };
      const { reader } = createReader(
        {
          scan: vi.fn().mockResolvedValue(Object.keys(records)),
          get: vi.fn().mockImplementation(async (key: string) => records[key] ?? null),
        },
        makeLogger(),
        null,
        ZONE,
      );
      expect(await reader.readAll()).toEqual({ ok: true, configs: new Map(), dropped: 1 });
    });

    it('serves the dropped count of the last scan when the gate skips the scan', async () => {
      enableZoneCrypto();
      const ticket = { reason: 'changed' as const, commit: vi.fn() };
      const { reader, redis } = createReader(
        {
          scan: vi.fn().mockResolvedValue([KEY_A]),
          get: vi.fn().mockResolvedValue(okEnvelope(VALID_VALUE)),
        },
        makeLogger(),
        gateOf(ticket, null),
        ZONE,
      );
      const first = await reader.readAll('j');
      const second = await reader.readAll('j');
      expect(redis.scan).toHaveBeenCalledTimes(1);
      expect(first).toEqual({ ok: true, configs: new Map(), dropped: 1 });
      expect(second).toEqual(first);
    });

    it('drops a sealed record that was moved to another prefix key', async () => {
      enableZoneCrypto();
      const logger = makeLogger();
      const { reader } = readerOver(
        { [KEY_A]: sealedEnvelope(VALID_VALUE, { atomKey: KEY_A }), [KEY_B]: sealedEnvelope(VALID_VALUE, { atomKey: KEY_A }) },
        logger,
      );
      const configs = await configsOf(reader);
      expect([...configs.keys()]).toEqual([PREFIX_A]);
      expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining('could not be opened'), expect.anything());
      expect(allDrops()).toEqual([{ value: 1, attrs: { reason: 'unopenable' } }]);
    });

    it('drops a record sealed for another zone', async () => {
      enableZoneCrypto();
      const other = '00000000-0000-0000-0000-000000000002';
      const { reader } = readerOver({ [KEY_A]: sealedEnvelope(VALID_VALUE, { atomKey: KEY_A, zoneId: other }) });
      expect((await configsOf(reader)).size).toBe(0);
      expect(allDrops()).toEqual([{ value: 1, attrs: { reason: 'unopenable' } }]);
    });

    it('drops a record whose seal names a generation it was not sealed under', async () => {
      enableZoneCrypto();
      const tampered = JSON.parse(sealedEnvelope(VALID_VALUE, { atomKey: KEY_A }));
      tampered.value.seal.keyGen = 3;
      const { reader } = readerOver({ [KEY_A]: JSON.stringify(tampered) });
      expect((await configsOf(reader)).size).toBe(0);
      expect(allDrops()).toEqual([{ value: 1, attrs: { reason: 'unopenable' } }]);
    });

    it('drops a record whose opened value fails the schema, and keeps the others', async () => {
      enableZoneCrypto();
      const logger = makeLogger();
      const { reader } = readerOver(
        {
          [KEY_A]: sealedEnvelope({ ...VALID_VALUE, mode: 'BOGUS' }, { atomKey: KEY_A }),
          [KEY_B]: sealedEnvelope(VALID_VALUE, { atomKey: KEY_B }),
        },
        logger,
      );
      expect([...(await configsOf(reader)).keys()]).toEqual([PREFIX_B]);
      expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining('invalid configuration'), expect.anything());
      expect(allDrops()).toEqual([{ value: 1, attrs: { reason: 'invalid' } }]);
    });

    it('drops a record with a malformed seal without making the read unavailable', async () => {
      enableZoneCrypto();
      const malformed = JSON.stringify({
        status: 'ok',
        value: { ...VALID_VALUE, seal: { zoneKeyId: ENROLLMENT_ID } },
        written_at: 0,
        request_id: null,
      });
      const { reader } = readerOver({ [KEY_A]: malformed, [KEY_B]: sealedEnvelope(VALID_VALUE, { atomKey: KEY_B }) });
      const result = await reader.readAll();
      expect(result.ok && [...result.configs.keys()]).toEqual([PREFIX_B]);
      expect(result.ok && result.dropped).toBe(1);
      expect(allDrops()).toEqual([{ value: 1, attrs: { reason: 'malformed' } }]);
    });

    it('is unavailable, not empty, while zone crypto has not loaded', async () => {
      vi.stubEnv('BROKKR_HUB_URL', 'https://hub.example.test');
      resetZoneCryptoConfigForTests();
      const { reader, redis } = readerOver({ [KEY_A]: okEnvelope(VALID_VALUE) });
      expect(await reader.readAll()).toEqual({ ok: false });
      expect(redis.scan).not.toHaveBeenCalled();
    });

    it('opens nothing when the reader was built without its own zone id', async () => {
      enableZoneCrypto();
      const { reader } = createReader(
        {
          scan: vi.fn().mockResolvedValue([KEY_A]),
          get: vi.fn().mockResolvedValue(sealedEnvelope(VALID_VALUE, { atomKey: KEY_A })),
        },
        makeLogger(),
        null,
        '',
      );
      expect((await configsOf(reader)).size).toBe(0);
      expect(allDrops()).toEqual([{ value: 1, attrs: { reason: 'unopenable' } }]);
    });

    it('reads plain records as before while zone crypto is not required', async () => {
      vi.stubEnv('BROKKR_HUB_URL', '');
      resetZoneCryptoConfigForTests();
      const { reader } = readerOver({ [KEY_A]: okEnvelope(VALID_VALUE) });
      const result = await reader.readAll();
      expect(result.ok && result.configs.get(PREFIX_A)).toEqual(VALID_VALUE);
      expect(result.ok && result.dropped).toBe(0);
    });
  });
});
