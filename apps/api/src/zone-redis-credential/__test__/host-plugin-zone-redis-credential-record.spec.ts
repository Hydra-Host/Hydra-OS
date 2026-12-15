import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { randomBytes } from 'node:crypto';
import { PrismaClient } from 'src/prisma/prisma.client';
import { describe, expect, it, vi } from 'vitest';

import {
  HostPluginZoneRedisCredentialRecord,
  ZONE_BRIDGE_SETUP_ENABLED,
  ZONE_REDIS_CREDENTIAL_KEY,
} from '../host-plugin-zone-redis-credential-record';

const ZONE_ID = '4f1c08e8-32f2-4a39-9a3a-55bd6f2a2f1e';
const credential = {
  redisUrl: 'rediss://zone:s3cret-pass@redis.test:6380',
  redisPrefix: ZONE_ID,
  redisEncryptionKey: randomBytes(16).toString('base64'),
};

type Row = {
  zoneId: string;
  keyVersion: number;
  revokedAt: Date | null;
  redisUrlEncrypted: string | null;
  redisPrefixEncrypted: string | null;
  redisEncryptionKeyEncrypted: string | null;
};

function makePrisma(initial: Partial<Row> | null) {
  const row: Row | null =
    initial === null
      ? null
      : {
          zoneId: ZONE_ID,
          keyVersion: 1,
          revokedAt: null,
          redisUrlEncrypted: null,
          redisPrefixEncrypted: null,
          redisEncryptionKeyEncrypted: null,
          ...initial,
        };
  const matches = (where: Record<string, unknown>) =>
    row !== null && Object.entries(where).every(([key, value]) => (row as Record<string, unknown>)[key] === value);
  return {
    row,
    zoneBridgeSetup: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => (matches(where) ? { ...row } : null)),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
        if (!matches(where) || row === null) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
  };
}

function make(prisma: ReturnType<typeof makePrisma>, env: Record<string, string> = {}) {
  const settings: Record<string, string> = {
    [ZONE_BRIDGE_SETUP_ENABLED]: 'true',
    [ZONE_REDIS_CREDENTIAL_KEY]: randomBytes(32).toString('base64'),
    ...env,
  };
  const logger = { log: vi.fn(), warn: vi.fn() };
  const port = new HostPluginZoneRedisCredentialRecord(
    prisma as never,
    { get: (key: string) => settings[key] } as never,
    logger as never,
  );
  return { port, logger };
}

describe('HostPluginZoneRedisCredentialRecord', () => {
  it('stores the credential encrypted, with the record keyVersion untouched, then reads it back', async () => {
    const prisma = makePrisma({ keyVersion: 1 });
    const { port } = make(prisma);

    await expect(port.writeIfEmpty(ZONE_ID, credential)).resolves.toBe('stored');

    expect(prisma.row?.keyVersion).toBe(1);
    for (const stored of [
      prisma.row?.redisUrlEncrypted,
      prisma.row?.redisPrefixEncrypted,
      prisma.row?.redisEncryptionKeyEncrypted,
    ]) {
      expect(stored).toEqual(expect.any(String));
      for (const plain of Object.values(credential)) expect(stored).not.toContain(plain);
    }
    await expect(port.read(ZONE_ID)).resolves.toEqual(credential);
  });

  it('leaves a stored credential as it is and reports exists', async () => {
    const prisma = makePrisma({});
    const { port } = make(prisma);
    await port.writeIfEmpty(ZONE_ID, credential);
    const before = { ...prisma.row };

    await expect(port.writeIfEmpty(ZONE_ID, { ...credential, redisPrefix: 'other' })).resolves.toBe('exists');

    expect(prisma.row).toEqual(before);
  });

  it('reports exists, not stored, when another writer fills the record between the check and the write', async () => {
    const prisma = makePrisma({});
    const { port } = make(prisma);
    prisma.zoneBridgeSetup.updateMany.mockImplementationOnce(async () => ({ count: 0 }));

    await expect(port.writeIfEmpty(ZONE_ID, credential)).resolves.toBe('exists');
  });

  it('reports no_record for a missing or revoked record and writes nothing', async () => {
    const missing = makePrisma(null);
    await expect(make(missing).port.writeIfEmpty(ZONE_ID, credential)).resolves.toBe('no_record');
    expect(missing.zoneBridgeSetup.updateMany).not.toHaveBeenCalled();

    const revoked = makePrisma({ revokedAt: new Date() });
    await expect(make(revoked).port.writeIfEmpty(ZONE_ID, credential)).resolves.toBe('no_record');
    expect(revoked.zoneBridgeSetup.updateMany).not.toHaveBeenCalled();
    await expect(make(revoked).port.read(ZONE_ID)).resolves.toBeNull();
  });

  it('reads null from a live record that holds no credential yet', async () => {
    await expect(make(makePrisma({})).port.read(ZONE_ID)).resolves.toBeNull();
  });

  it('is dormant with the flag off: no read, no write, no database call', async () => {
    const prisma = makePrisma({});
    const { port, logger } = make(prisma, { [ZONE_BRIDGE_SETUP_ENABLED]: 'false' });

    await expect(port.writeIfEmpty(ZONE_ID, credential)).resolves.toBe('not_configured');
    await expect(port.read(ZONE_ID)).resolves.toBeNull();

    expect(prisma.zoneBridgeSetup.findFirst).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(ZONE_BRIDGE_SETUP_ENABLED));
  });

  it('fails soft when the flag is on and the key is absent: not configured, a warning, no boot failure', async () => {
    for (const key of ['', undefined]) {
      const prisma = makePrisma({});
      const settings = { [ZONE_BRIDGE_SETUP_ENABLED]: 'true' } as Record<string, string>;
      if (key !== undefined) settings[ZONE_REDIS_CREDENTIAL_KEY] = key;
      const logger = { log: vi.fn(), warn: vi.fn() };
      const port = new HostPluginZoneRedisCredentialRecord(
        prisma as never,
        { get: (name: string) => settings[name] } as never,
        logger as never,
      );

      await expect(port.writeIfEmpty(ZONE_ID, credential)).resolves.toBe('not_configured');
      await expect(port.read(ZONE_ID)).resolves.toBeNull();
      expect(prisma.zoneBridgeSetup.findFirst).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(ZONE_REDIS_CREDENTIAL_KEY));
    }
  });

  it('boots through the Nest container with no key when the flag is off, with the port reporting not configured', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        HostPluginZoneRedisCredentialRecord,
        { provide: PrismaClient, useValue: makePrisma({}) },
        { provide: ConfigService, useValue: { get: () => undefined } },
        {
          provide: `LoggerService${HostPluginZoneRedisCredentialRecord.name}`,
          useValue: { log: vi.fn(), warn: vi.fn() },
        },
      ],
    }).compile();

    await expect(moduleRef.get(HostPluginZoneRedisCredentialRecord).writeIfEmpty(ZONE_ID, credential)).resolves.toBe(
      'not_configured',
    );
  });

  it('still fails the boot when the flag is on and the key is malformed', () => {
    expect(() => make(makePrisma({}), { [ZONE_REDIS_CREDENTIAL_KEY]: 'AAAA' })).toThrow();
    expect(() => make(makePrisma({}), { [ZONE_REDIS_CREDENTIAL_KEY]: 'not base64 at all!!' })).toThrow();
  });

  it('reads a stored credential only under the key that wrote it', async () => {
    const prisma = makePrisma({});
    await make(prisma).port.writeIfEmpty(ZONE_ID, credential);

    await expect(
      make(prisma, { [ZONE_REDIS_CREDENTIAL_KEY]: randomBytes(32).toString('base64') }).port.read(ZONE_ID),
    ).rejects.toThrow(/Decryption failed/);
  });

  it('names only ZONE_REDIS_CREDENTIAL_KEY when the key is wrong, and never prints it', () => {
    const key = 'not base64 at all!!';
    let message = '';
    try {
      make(makePrisma({}), { [ZONE_REDIS_CREDENTIAL_KEY]: key });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/Invalid zone Redis credential key/);
    expect(message).not.toContain(key);
  });

  it('never logs the credential', async () => {
    const prisma = makePrisma({});
    const { port, logger } = make(prisma);
    await port.writeIfEmpty(ZONE_ID, credential);
    await port.read(ZONE_ID);
    const logged = JSON.stringify([logger.log.mock.calls, logger.warn.mock.calls]);
    for (const plain of Object.values(credential)) expect(logged).not.toContain(plain);
  });
});
