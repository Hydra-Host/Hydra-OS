import { createHash, randomUUID } from 'node:crypto';

import { NO_BOOT_BINDING } from '@repo/agent-channel-server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RedisConnectionError, RedisEncryptionError, RedisOperationError } from '../../common/redis/redis-client';
import { ContextLogger } from '../../logger/logger.service';
import {
  AgentTokenMintContentionError,
  AgentTokenRevokedError,
  AgentTokenService,
  REVOKED_AT_ZONE_KEY,
  revokedAtDeviceKey,
  type AgentTokenCache,
  type AuthSubject,
  type BootstrapSubject,
  type DeviceSubject,
  type DiscoverySubject,
} from '../agent-token.service';
import { hashKey, hashToken, serializeTokenPayload } from '../agent-token-codec';

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function makeLogger(): ContextLogger {
  return new ContextLogger();
}

class FakeCache implements AgentTokenCache {
  secret = new Map<string, string>();
  secretTtl = new Map<string, number>();
  locks = new Map<string, string>();

  async delete(key: string): Promise<number> {
    const existed = this.secret.has(key);
    this.secret.delete(key);
    this.secretTtl.delete(key);
    return existed ? 1 : 0;
  }

  async secretSet(key: string, value: string, ttl?: number | null): Promise<unknown> {
    this.secret.set(key, value);
    if (ttl !== undefined && ttl !== null) this.secretTtl.set(key, ttl);
    return true;
  }

  async secretGet(key: string): Promise<string | null> {
    return this.secret.has(key) ? this.secret.get(key)! : null;
  }

  async secretGetDel(key: string): Promise<string | null> {
    const value = this.secret.get(key);
    if (value === undefined) return null;
    this.secret.delete(key);
    this.secretTtl.delete(key);
    return value;
  }

  async acquireLock(lockKey: string): Promise<string | null> {
    if (this.locks.has(lockKey)) return null;
    const token = randomUUID();
    this.locks.set(lockKey, token);
    return token;
  }

  async releaseLock(lockKey: string, token: string): Promise<boolean> {
    if (this.locks.get(lockKey) === token) {
      this.locks.delete(lockKey);
      return true;
    }
    return false;
  }
}

class ScriptedLockCache extends FakeCache {
  private idx = 0;
  acquireCalls = 0;

  constructor(
    private readonly results: ReadonlyArray<string | null>,
    private readonly onAcquire?: (callCount: number) => Promise<void>,
  ) {
    super();
  }

  async acquireLock(_lockKey: string): Promise<string | null> {
    const i = Math.min(this.idx, this.results.length - 1);
    const result = this.results[i];
    this.idx += 1;
    this.acquireCalls += 1;
    if (this.onAcquire) await this.onAcquire(this.acquireCalls);
    return result;
  }
}

function hashKeyOf(token: string): string {
  return `agent-token:hash:${sha256Hex(token)}`;
}

function deviceKeyOf(deviceId: string): string {
  return `agent-token:device:${deviceId}`;
}

function discoveryKeyOf(discoveryId: string): string {
  return `agent-token:discovery:${discoveryId}`;
}

function parseJsonRecord(raw: string | undefined): Record<string, unknown> {
  if (raw === undefined) throw new Error('expected JSON string, got undefined');
  return JSON.parse(raw) as Record<string, unknown>;
}

function isDevice(subject: AuthSubject | null): subject is DeviceSubject {
  return subject !== null && subject.kind === 'device';
}

function isBootstrap(subject: AuthSubject | null): subject is BootstrapSubject {
  return subject !== null && subject.kind === 'bootstrap';
}

function bootstrapKeyOf(grants: string, id: string): string {
  return `agent-token:bootstrap:${grants}:${id}`;
}

function hashKeysIn(cache: FakeCache): string[] {
  return [...cache.secret.keys()].filter((k) => k.startsWith('agent-token:hash:'));
}

function isDiscovery(subject: AuthSubject | null): subject is DiscoverySubject {
  return subject !== null && subject.kind === 'discovery';
}

describe('AgentTokenService — types and construction', () => {
  it('exposes device + discovery subject kinds', () => {
    const device: DeviceSubject = { kind: 'device', deviceId: '1610', issuedAt: 1, ...NO_BOOT_BINDING };
    const discovery: DiscoverySubject = {
      kind: 'discovery',
      discoveryId: 'aa:bb:cc:dd:ee:ff',
      issuedAt: 1,
      expiresAt: 2,
      ...NO_BOOT_BINDING,
    };
    expect(device.kind).toBe('device');
    expect(discovery.kind).toBe('discovery');
  });

  it('accepts injected cache + option overrides', () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger(), { tokenBytes: 32, discoveryTtlS: 300 });
    expect(svc.deviceTtlS).toBeGreaterThan(0);
    expect(svc).toBeInstanceOf(AgentTokenService);
  });
});

describe('AgentTokenService.mintDevice', () => {
  it('writes both indices and returns the raw token', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());

    const token = await svc.mintDevice('1610');

    expect(typeof token).toBe('string');
    expect(token).toHaveLength(64);
    const hashRecord = parseJsonRecord(cache.secret.get(hashKeyOf(token)));
    expect(hashRecord['kind']).toBe('device');
    expect(hashRecord['device_id']).toBe('1610');
    const deviceBlob = parseJsonRecord(cache.secret.get(deviceKeyOf('1610')));
    expect(deviceBlob['token']).toBe(token);
  });

  it('sets sliding TTL on both indices using deviceTtlS', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger(), { deviceTtlS: 7_776_000 });
    const token = await svc.mintDevice('1610');
    expect(cache.secretTtl.get(hashKeyOf(token))).toBe(7_776_000);
    expect(cache.secretTtl.get(deviceKeyOf('1610'))).toBe(7_776_000);
  });

  it('compensates the hash record when the device-keyed write fails', async () => {
    class FailingCache extends FakeCache {
      async secretSet(key: string, value: string, ttl?: number | null): Promise<unknown> {
        if (key.startsWith('agent-token:device:')) {
          throw new Error('redis write failed');
        }
        return super.secretSet(key, value, ttl);
      }
    }
    const failing = new FailingCache();
    const svc = new AgentTokenService(failing, makeLogger());

    await expect(svc.mintDevice('1610')).rejects.toThrow(/redis write failed/);

    expect(failing.secret.size).toBe(0);
  });
});

describe('AgentTokenService.verify', () => {
  it('returns a device subject for a freshly minted device token', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());
    const token = await svc.mintDevice('1610');

    const subject = await svc.verify(token);

    expect(isDevice(subject)).toBe(true);
    if (isDevice(subject)) expect(subject.deviceId).toBe('1610');
  });

  it('returns null for an unknown token', async () => {
    const svc = new AgentTokenService(new FakeCache(), makeLogger());
    expect(await svc.verify('deadbeef'.repeat(8))).toBeNull();
  });

  it('returns null for an empty token', async () => {
    const svc = new AgentTokenService(new FakeCache(), makeLogger());
    expect(await svc.verify('')).toBeNull();
  });

  type Mutate = (payload: Record<string, unknown>) => string | Record<string, unknown>;

  const mutations: ReadonlyArray<{ name: string; mutate: Mutate }> = [
    { name: 'bad_json', mutate: () => 'not-json' },
    {
      name: 'missing_kind',
      mutate: (p) => {
        const { kind: _kind, ...rest } = p;
        return rest;
      },
    },
    { name: 'unknown_kind', mutate: (p) => ({ ...p, kind: 'alien' }) },
    {
      name: 'missing_issued_at',
      mutate: (p) => {
        const { issued_at: _i, ...rest } = p;
        return rest;
      },
    },
    { name: 'non_int_issued_at', mutate: (p) => ({ ...p, issued_at: 'not-an-int' }) },
    {
      name: 'missing_device_id',
      mutate: (p) => {
        const { device_id: _d, ...rest } = p;
        return rest;
      },
    },
  ];

  it.each(mutations)('returns null for malformed device payload: $name', async ({ mutate }) => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());
    const token = await svc.mintDevice('1610');
    const key = hashKeyOf(token);
    const payload = parseJsonRecord(cache.secret.get(key));
    const mutated = mutate(payload);
    cache.secret.set(key, typeof mutated === 'string' ? mutated : JSON.stringify(mutated));

    expect(await svc.verify(token)).toBeNull();
  });
});

describe('AgentTokenService.mintOrReuseDevice', () => {
  it('reuses an existing token for the same device', async () => {
    const svc = new AgentTokenService(new FakeCache(), makeLogger());
    const a = await svc.mintOrReuseDevice('1610');
    const b = await svc.mintOrReuseDevice('1610');
    expect(a).toBe(b);
  });

  it('mints distinct tokens for distinct devices', async () => {
    const svc = new AgentTokenService(new FakeCache(), makeLogger());
    const a = await svc.mintOrReuseDevice('1610');
    const b = await svc.mintOrReuseDevice('1611');
    expect(a).not.toBe(b);
  });

  it('serializes concurrent callers — single token, single hash record', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());

    const results = await Promise.all(Array.from({ length: 8 }, () => svc.mintOrReuseDevice('1610')));

    expect(new Set(results).size).toBe(1);
    const hashKeys = [...cache.secret.keys()].filter((k) => k.startsWith('agent-token:hash:'));
    expect(hashKeys).toHaveLength(1);
  });

  it('slides TTL on the reuse path', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger(), { deviceTtlS: 7_776_000 });
    const token = await svc.mintOrReuseDevice('1610');

    for (const k of [...cache.secretTtl.keys()]) cache.secretTtl.set(k, 10);

    const reused = await svc.mintOrReuseDevice('1610');
    expect(reused).toBe(token);
    expect(cache.secretTtl.get(hashKeyOf(token))).toBe(7_776_000);
    expect(cache.secretTtl.get(deviceKeyOf('1610'))).toBe(7_776_000);
  });

  it('succeeds on retry after lock-TTL sleep when the peer crashed', async () => {
    const cache = new ScriptedLockCache([null, 'fresh-lock-token']);
    const svc = new AgentTokenService(cache, makeLogger(), {
      mintLockTimeoutS: 0.05,
      mintPollIntervalS: 0.005,
      mintPollIterations: 3,
    });

    const token = await svc.mintOrReuseDevice('1610');

    expect(typeof token).toBe('string');
    expect(token).toHaveLength(64);
    expect(cache.acquireCalls).toBe(2);
    const hashKeys = [...cache.secret.keys()].filter((k) => k.startsWith('agent-token:hash:'));
    expect(hashKeys).toHaveLength(1);
    expect(cache.secret.has(deviceKeyOf('1610'))).toBe(true);
  });

  it('short-circuits to the peer token if the peer finishes during TTL sleep', async () => {
    const peerToken = 'peer-minted-token-0123456789abcdef0123456789abcdef0123456789ab01';
    const peerHash = sha256Hex(peerToken);
    const devicePayload = JSON.stringify({
      token: peerToken,
      hash: peerHash,
      issued_at: Math.floor(Date.now() / 1000),
    });
    const hashPayload = JSON.stringify({
      kind: 'device',
      device_id: '1610',
      issued_at: Math.floor(Date.now() / 1000),
    });

    const onAcquire = async (callCount: number): Promise<void> => {
      if (callCount === 1) {
        cache.secret.set(deviceKeyOf('1610'), devicePayload);
        cache.secret.set(`agent-token:hash:${peerHash}`, hashPayload);
      }
    };

    const cache = new ScriptedLockCache([null, null], onAcquire);
    const svc = new AgentTokenService(cache, makeLogger(), {
      mintLockTimeoutS: 0.05,
      mintPollIntervalS: 0.005,
      mintPollIterations: 3,
    });

    const got = await svc.mintOrReuseDevice('1610');
    expect(got).toBe(peerToken);
    expect(cache.acquireCalls).toBe(1);
  });

  it('waits the poll interval and the lock timeout in seconds, not milliseconds', async () => {
    vi.useFakeTimers();
    try {
      const cache = new ScriptedLockCache([null, null, 'fresh-lock-token']);
      const svc = new AgentTokenService(cache, makeLogger(), {
        mintLockTimeoutS: 30,
        mintPollIntervalS: 2,
        mintPollIterations: 1,
      });

      const pending = svc.mintOrReuseDevice('1610');
      await vi.advanceTimersByTimeAsync(1999);
      expect(cache.acquireCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(cache.acquireCalls).toBe(2);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(cache.acquireCalls).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(cache.acquireCalls).toBe(3);

      await expect(pending).resolves.toHaveLength(64);
    } finally {
      vi.useRealTimers();
    }
  });

  it('raises AgentTokenMintContentionError when the lock stays contended', async () => {
    const cache = new ScriptedLockCache([null, null]);
    const svc = new AgentTokenService(cache, makeLogger(), {
      mintLockTimeoutS: 0.05,
      mintPollIntervalS: 0.005,
      mintPollIterations: 3,
    });

    await expect(svc.mintOrReuseDevice('1610')).rejects.toBeInstanceOf(AgentTokenMintContentionError);

    const hashKeys = [...cache.secret.keys()].filter((k) => k.startsWith('agent-token:hash:'));
    expect(hashKeys).toHaveLength(0);
    expect(cache.secret.has(deviceKeyOf('1610'))).toBe(false);
  });
});

describe('AgentTokenService — discovery flow', () => {
  it('mintDiscovery writes both indices with kind=discovery', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger(), { discoveryTtlS: 3600 });

    const token = await svc.mintDiscovery('aa:bb:cc:dd:ee:ff');

    expect(typeof token).toBe('string');
    expect(token).toHaveLength(64);
    const hashRecord = parseJsonRecord(cache.secret.get(hashKeyOf(token)));
    expect(hashRecord['kind']).toBe('discovery');
    expect(hashRecord['discovery_id']).toBe('aa:bb:cc:dd:ee:ff');
    expect(hashRecord['expires_at'] as number).toBeGreaterThan(hashRecord['issued_at'] as number);
    const discoveryBlob = parseJsonRecord(cache.secret.get(discoveryKeyOf('aa:bb:cc:dd:ee:ff')));
    expect(discoveryBlob['token']).toBe(token);
  });

  it('verify returns a discovery subject for a freshly minted discovery token', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());
    const token = await svc.mintDiscovery('aa:bb:cc:dd:ee:ff');

    const subject = await svc.verify(token);

    expect(isDiscovery(subject)).toBe(true);
    if (isDiscovery(subject)) expect(subject.discoveryId).toBe('aa:bb:cc:dd:ee:ff');
  });

  it('mintOrReuseDiscovery is per-MAC independent and idempotent', async () => {
    const svc = new AgentTokenService(new FakeCache(), makeLogger());

    const a1 = await svc.mintOrReuseDiscovery('aa:bb:cc:dd:ee:ff');
    const a2 = await svc.mintOrReuseDiscovery('aa:bb:cc:dd:ee:ff');
    const b1 = await svc.mintOrReuseDiscovery('11:22:33:44:55:66');

    expect(a1).toBe(a2);
    expect(a1).not.toBe(b1);
  });

  it('mintOrReuseDiscovery serializes concurrent callers for the same MAC', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());

    const results = await Promise.all(Array.from({ length: 8 }, () => svc.mintOrReuseDiscovery('aa:bb:cc:dd:ee:ff')));

    expect(new Set(results).size).toBe(1);
    const hashKeys = [...cache.secret.keys()].filter((k) => k.startsWith('agent-token:hash:'));
    expect(hashKeys).toHaveLength(1);
  });
});

describe('AgentTokenService — discovery reuse', () => {
  it('slides the discovery expiry and TTL on reuse', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger(), { discoveryTtlS: 3600 });
    const token = await svc.mintOrReuseDiscovery('aa:bb:cc:dd:ee:ff');
    const firstExpiry = parseJsonRecord(cache.secret.get(hashKeyOf(token)))['expires_at'];

    vi.setSystemTime(new Date('2026-01-01T00:10:00Z'));
    const reused = await svc.mintOrReuseDiscovery('aa:bb:cc:dd:ee:ff');

    expect(reused).toBe(token);
    const hashRecord = parseJsonRecord(cache.secret.get(hashKeyOf(token)));
    expect(hashRecord['expires_at']).toBe(Number(firstExpiry) + 600);
    expect(parseJsonRecord(cache.secret.get(discoveryKeyOf('aa:bb:cc:dd:ee:ff')))['expires_at']).toBe(
      hashRecord['expires_at'],
    );
    expect(cache.secretTtl.get(hashKeyOf(token))).toBe(3600);
  });

  afterEach(() => {
    vi.useRealTimers();
  });
});

describe('AgentTokenService.rotate', () => {
  it('replaces the device token and revokes the old hash and index', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger(), { deviceTtlS: 7200 });
    const old = await svc.mintOrReuseDevice('1610');

    const rotated = await svc.rotate('device', '1610');

    expect(rotated.token).not.toBe(old);
    expect(rotated.expiresInS).toBe(7200);
    expect(await svc.verify(old)).toBeNull();
    expect(cache.secret.has(hashKeyOf(old))).toBe(false);
    expect(parseJsonRecord(cache.secret.get(deviceKeyOf('1610')))['token']).toBe(rotated.token);
    expect(hashKeysIn(cache)).toEqual([hashKeyOf(rotated.token)]);
    const subject = await svc.verify(rotated.token);
    expect(isDevice(subject) && subject.deviceId).toBe('1610');
    expect(await svc.mintOrReuseDevice('1610')).toBe(rotated.token);
  });

  it('replaces the discovery token and revokes the old hash and index', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger(), { discoveryTtlS: 600 });
    const old = await svc.mintOrReuseDiscovery('aa:bb:cc:dd:ee:ff');

    const rotated = await svc.rotate('discovery', 'aa:bb:cc:dd:ee:ff');

    expect(rotated.expiresInS).toBe(600);
    expect(await svc.verify(old)).toBeNull();
    expect(hashKeysIn(cache)).toEqual([hashKeyOf(rotated.token)]);
    expect(isDiscovery(await svc.verify(rotated.token))).toBe(true);
  });

  it('mints a fresh token when no prior token exists', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());

    const rotated = await svc.rotate('device', '1610');

    expect(isDevice(await svc.verify(rotated.token))).toBe(true);
  });

  it('a contended mintOrReuse during a rotate returns the replacement, never the revoked token', async () => {
    class SlowRevokeCache extends FakeCache {
      async delete(key: string): Promise<number> {
        const removed = await super.delete(key);
        if (key.startsWith('agent-token:hash:')) await new Promise((resolve) => setTimeout(resolve, 20));
        return removed;
      }
    }
    const cache = new SlowRevokeCache();
    const svc = new AgentTokenService(cache, makeLogger(), {
      mintLockTimeoutS: 0.05,
      mintPollIntervalS: 0.005,
      mintPollIterations: 3,
    });
    const old = await svc.mintDevice('1610');

    const rotating = svc.rotate('device', '1610');
    await new Promise((resolve) => setTimeout(resolve, 1));
    const reused = await svc.mintOrReuseDevice('1610');
    const { token: replacement } = await rotating;

    expect(reused).not.toBe(old);
    expect(reused).toBe(replacement);
    expect(await svc.verify(reused)).not.toBeNull();
  });

  it('raises AgentTokenMintContentionError and keeps the old token when the lock stays contended', async () => {
    const cache = new ScriptedLockCache(['lock-token', null, null]);
    const svc = new AgentTokenService(cache, makeLogger(), {
      mintLockTimeoutS: 0.05,
      mintPollIntervalS: 0.005,
      mintPollIterations: 3,
    });
    const old = await svc.mintOrReuseDevice('1610');

    await expect(svc.rotate('device', '1610')).rejects.toBeInstanceOf(AgentTokenMintContentionError);

    expect(isDevice(await svc.verify(old))).toBe(true);
    expect(hashKeysIn(cache)).toEqual([hashKeyOf(old)]);
  });
});

describe('AgentTokenService.revoke', () => {
  it('deletes both the hash record and the index', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());
    const token = await svc.mintOrReuseDevice('1610');

    await svc.revoke('device', '1610');

    expect(await svc.verify(token)).toBeNull();
    expect(cache.secret.has(deviceKeyOf('1610'))).toBe(false);
  });

  it('a revoke issued while mintOrReuse is sliding the token still revokes it', async () => {
    class InterleavingCache extends FakeCache {
      onIndexRead: (() => Promise<void>) | null = null;
      async secretGet(key: string): Promise<string | null> {
        const value = await super.secretGet(key);
        const hook = this.onIndexRead;
        if (hook && key === deviceKeyOf('1610')) {
          this.onIndexRead = null;
          await hook();
        }
        return value;
      }
    }
    const cache = new InterleavingCache();
    const svc = new AgentTokenService(cache, makeLogger(), {
      mintLockTimeoutS: 0.05,
      mintPollIntervalS: 0.005,
      mintPollIterations: 3,
    });
    const token = await svc.mintOrReuseDevice('1610');
    let revoking: Promise<void> = Promise.resolve();
    cache.onIndexRead = async () => {
      revoking = svc.revoke('device', '1610');
      await new Promise((resolve) => setTimeout(resolve, 20));
    };

    expect(await svc.mintOrReuseDevice('1610')).toBe(token);
    await revoking;

    expect(await svc.verify(token)).toBeNull();
    expect(cache.secret.has(deviceKeyOf('1610'))).toBe(false);
    expect(hashKeysIn(cache)).toHaveLength(0);
  });

  it('a dangling index left by a failed revoke never restores the deleted hash', async () => {
    class FailIndexDeleteCache extends FakeCache {
      failIndexDelete = false;
      async delete(key: string): Promise<number> {
        if (this.failIndexDelete && key === deviceKeyOf('1610')) throw new Error('redis down');
        return super.delete(key);
      }
    }
    const cache = new FailIndexDeleteCache();
    const svc = new AgentTokenService(cache, makeLogger());
    const token = await svc.mintOrReuseDevice('1610');
    cache.failIndexDelete = true;

    await expect(svc.revoke('device', '1610')).rejects.toThrow('redis down');
    cache.failIndexDelete = false;

    expect(await svc.slideDeviceTtl('1610')).toBe(false);
    const next = await svc.mintOrReuseDevice('1610');
    expect(next).not.toBe(token);
    expect(await svc.verify(token)).toBeNull();
    expect(await svc.verify(next)).not.toBeNull();
  });

  it('slideDeviceTtl waits for a contended lock and then extends the TTL', async () => {
    const cache = new ScriptedLockCache(['lock-token', null, 'lock-token']);
    const svc = new AgentTokenService(cache, makeLogger(), {
      mintLockTimeoutS: 0.05,
      mintPollIntervalS: 0.005,
      mintPollIterations: 3,
    });
    const token = await svc.mintOrReuseDevice('1610');
    cache.secretTtl.set(hashKeyOf(token), 1);
    cache.secretTtl.set(deviceKeyOf('1610'), 1);

    expect(await svc.slideDeviceTtl('1610')).toBe(true);

    expect(cache.acquireCalls).toBe(3);
    expect(cache.secretTtl.get(hashKeyOf(token))).toBe(svc.deviceTtlS);
    expect(cache.secretTtl.get(deviceKeyOf('1610'))).toBe(svc.deviceTtlS);
  });

  it('concurrent slideDeviceTtl calls all succeed without waiting for the lock TTL', async () => {
    class SlowSlideCache extends FakeCache {
      async secretSet(key: string, value: string, ttl?: number | null): Promise<unknown> {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return super.secretSet(key, value, ttl);
      }
    }
    const cache = new SlowSlideCache();
    const svc = new AgentTokenService(cache, makeLogger(), {
      mintLockTimeoutS: 5,
      mintPollIntervalS: 0.005,
      mintPollIterations: 200,
    });
    const token = await svc.mintOrReuseDevice('1610');
    cache.secretTtl.set(hashKeyOf(token), 1);
    cache.secretTtl.set(deviceKeyOf('1610'), 1);

    const start = Date.now();
    const results = await Promise.all([
      svc.slideDeviceTtl('1610'),
      svc.slideDeviceTtl('1610'),
      svc.slideDeviceTtl('1610'),
    ]);
    const elapsed = Date.now() - start;

    expect(results).toEqual([true, true, true]);
    expect(elapsed).toBeLessThan(1000);
    expect(cache.secretTtl.get(hashKeyOf(token))).toBe(svc.deviceTtlS);
    expect(cache.secretTtl.get(deviceKeyOf('1610'))).toBe(svc.deviceTtlS);
    expect(cache.locks.size).toBe(0);
  });

  it('a loser that gets the lock on an in-loop retry runs critical and does not throw', async () => {
    const cache = new ScriptedLockCache(['lock-token', null, null, 'lock-token']);
    const svc = new AgentTokenService(cache, makeLogger(), {
      mintLockTimeoutS: 0.05,
      mintPollIntervalS: 0.005,
      mintPollIterations: 3,
    });
    const token = await svc.mintOrReuseDevice('1610');
    cache.secretTtl.set(hashKeyOf(token), 1);
    cache.secretTtl.set(deviceKeyOf('1610'), 1);

    expect(await svc.slideDeviceTtl('1610')).toBe(true);

    expect(cache.acquireCalls).toBe(4);
    expect(cache.secretTtl.get(hashKeyOf(token))).toBe(svc.deviceTtlS);
    expect(cache.secretTtl.get(deviceKeyOf('1610'))).toBe(svc.deviceTtlS);
  });

  it('a revoke racing a reuse slide leaves the revoked token unverifiable', async () => {
    class SlowSlideCache extends FakeCache {
      async secretSet(key: string, value: string, ttl?: number | null): Promise<unknown> {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return super.secretSet(key, value, ttl);
      }
    }
    const cache = new SlowSlideCache();
    const svc = new AgentTokenService(cache, makeLogger(), {
      mintLockTimeoutS: 0.05,
      mintPollIntervalS: 0.005,
      mintPollIterations: 3,
    });
    const token = await svc.mintOrReuseDevice('1610');

    const [, revoked] = await Promise.allSettled([
      svc.mintOrReuseDevice('1610'),
      svc.revoke('device', '1610'),
      svc.slideDeviceTtl('1610'),
    ]);

    expect(revoked.status).toBe('fulfilled');
    expect(await svc.verify(token)).toBeNull();
  });
});

describe('AgentTokenService — bootstrap tokens', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('writes a bootstrap hash record and index with the absolute TTL', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger(), { bootstrapTtlS: 900 });

    const token = (await svc.mintBootstrap('device', '1610', { peerIp: '10.0.0.5', planId: null })).token;

    expect(token).toHaveLength(64);
    const hashRecord = parseJsonRecord(cache.secret.get(hashKeyOf(token)));
    expect(hashRecord['kind']).toBe('bootstrap');
    expect(hashRecord['grants']).toBe('device');
    expect(hashRecord['subject_id']).toBe('1610');
    expect(Number(hashRecord['expires_at']) - Number(hashRecord['issued_at'])).toBe(900);
    expect(cache.secretTtl.get(hashKeyOf(token))).toBe(900);
    const index = parseJsonRecord(cache.secret.get(bootstrapKeyOf('device', '1610')));
    expect(index['hash']).toBe(sha256Hex(token));
    expect(index['token']).toBeUndefined();
  });

  it('verify returns a bootstrap subject distinct from device and discovery', async () => {
    const svc = new AgentTokenService(new FakeCache(), makeLogger());
    const token = (await svc.mintBootstrap('discovery', 'aa:bb:cc:dd:ee:ff', { peerIp: '10.0.0.5', planId: null })).token;

    const subject = await svc.verify(token);

    expect(isBootstrap(subject)).toBe(true);
    expect(isDevice(subject)).toBe(false);
    expect(isDiscovery(subject)).toBe(false);
    if (isBootstrap(subject)) {
      expect(subject.grants).toBe('discovery');
      expect(subject.subjectId).toBe('aa:bb:cc:dd:ee:ff');
      expect(subject.tokenHash).toBe(sha256Hex(token));
    }
  });

  it('consumeBootstrap succeeds once and a second consume returns null', async () => {
    const svc = new AgentTokenService(new FakeCache(), makeLogger());
    const token = (await svc.mintBootstrap('device', '1610', { peerIp: '10.0.0.5', planId: null })).token;

    const first = await svc.consumeBootstrap(token);
    const second = await svc.consumeBootstrap(token);

    expect(first).toMatchObject({ kind: 'bootstrap', grants: 'device', subjectId: '1610' });
    expect(second).toBeNull();
    expect(await svc.verify(token)).toBeNull();
  });

  it('lets only one of many concurrent consumers win', async () => {
    const svc = new AgentTokenService(new FakeCache(), makeLogger());
    const token = (await svc.mintBootstrap('device', '1610', { peerIp: '10.0.0.5', planId: null })).token;

    const results = await Promise.all(Array.from({ length: 8 }, () => svc.consumeBootstrap(token)));

    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });

  it('a new bootstrap supersedes the previous one for the same subject', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());
    const first = (await svc.mintBootstrap('device', '1610', { peerIp: '10.0.0.5', planId: null })).token;

    const second = (await svc.mintBootstrap('device', '1610', { peerIp: '10.0.0.5', planId: null })).token;

    expect(second).not.toBe(first);
    expect(await svc.verify(first)).toBeNull();
    expect(await svc.consumeBootstrap(first)).toBeNull();
    expect(isBootstrap(await svc.verify(second))).toBe(true);
    expect(hashKeysIn(cache)).toEqual([hashKeyOf(second)]);
  });

  it('does not supersede bootstraps of another subject or grant', async () => {
    const svc = new AgentTokenService(new FakeCache(), makeLogger());
    const a = (await svc.mintBootstrap('device', '1610', { peerIp: '10.0.0.5', planId: null })).token;
    await svc.mintBootstrap('device', '1611', { peerIp: '10.0.0.5', planId: null });
    await svc.mintBootstrap('discovery', '1610', { peerIp: '10.0.0.5', planId: null });

    expect(isBootstrap(await svc.verify(a))).toBe(true);
  });

  it('rejects the token once the absolute expiry passes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const svc = new AgentTokenService(new FakeCache(), makeLogger(), { bootstrapTtlS: 900 });
    const token = (await svc.mintBootstrap('device', '1610', { peerIp: '10.0.0.5', planId: null })).token;

    vi.setSystemTime(new Date('2026-01-01T00:15:01Z'));

    expect(await svc.verify(token)).toBeNull();
    expect(await svc.consumeBootstrap(token)).toBeNull();
  });

  it('never slides the bootstrap expiry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger(), { bootstrapTtlS: 900 });
    const token = (await svc.mintBootstrap('device', '1610', { peerIp: '10.0.0.5', planId: null })).token;
    const before = cache.secret.get(hashKeyOf(token));

    vi.setSystemTime(new Date('2026-01-01T00:10:00Z'));
    await svc.verify(token);
    await svc.mintOrReuseDevice('1610');
    await svc.slideDeviceTtl('1610');

    expect(cache.secret.get(hashKeyOf(token))).toBe(before);
    expect(cache.secretTtl.get(hashKeyOf(token))).toBe(900);
  });

  it('consumeBootstrap ignores non-bootstrap tokens and leaves them valid', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());
    const token = await svc.mintOrReuseDevice('1610');

    expect(await svc.consumeBootstrap(token)).toBeNull();
    expect(await svc.consumeBootstrap('')).toBeNull();
    expect(isDevice(await svc.verify(token))).toBe(true);
    expect(cache.secret.has(hashKeyOf(token))).toBe(true);
  });

  it('consumeBootstrap returns null for a corrupted payload', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());
    const token = (await svc.mintBootstrap('device', '1610', { peerIp: '10.0.0.5', planId: null })).token;
    cache.secret.set(hashKeyOf(token), 'not-json');

    expect(await svc.consumeBootstrap(token)).toBeNull();
  });

  it('consumeBootstrap returns null when the cache read fails', async () => {
    class FailingReadCache extends FakeCache {
      failReads = false;
      async secretGet(key: string): Promise<string | null> {
        if (this.failReads) throw new Error('decrypt failed');
        return super.secretGet(key);
      }
    }
    const cache = new FailingReadCache();
    const svc = new AgentTokenService(cache, makeLogger());
    const token = (await svc.mintBootstrap('device', '1610', { peerIp: '10.0.0.5', planId: null })).token;
    cache.failReads = true;

    expect(await svc.consumeBootstrap(token)).toBeNull();
    expect(cache.secret.has(hashKeyOf(token))).toBe(true);
  });

  it('consumeBootstrap returns null when a concurrent consumer wins the GETDEL', async () => {
    class LostRaceCache extends FakeCache {
      async secretGetDel(key: string): Promise<string | null> {
        await super.secretGetDel(key);
        return null;
      }
    }
    const svc = new AgentTokenService(new LostRaceCache(), makeLogger());
    const token = (await svc.mintBootstrap('device', '1610', { peerIp: '10.0.0.5', planId: null })).token;

    expect(await svc.consumeBootstrap(token)).toBeNull();
  });

  it('mintBootstrap raises AgentTokenMintContentionError when the lock stays contended', async () => {
    const cache = new ScriptedLockCache([null, null]);
    const svc = new AgentTokenService(cache, makeLogger(), {
      mintLockTimeoutS: 0.05,
      mintPollIntervalS: 0.005,
      mintPollIterations: 3,
    });

    await expect(svc.mintBootstrap('device', '1610', { peerIp: '10.0.0.5', planId: null })).rejects.toBeInstanceOf(AgentTokenMintContentionError);

    expect(hashKeysIn(cache)).toHaveLength(0);
    expect(cache.secret.has(bootstrapKeyOf('device', '1610'))).toBe(false);
  });

  it.each([
    { name: 'bad_grants', patch: { grants: 'bridge' } },
    { name: 'missing_expiry', patch: { expires_at: undefined } },
    { name: 'empty_subject', patch: { subject_id: '' } },
  ])('verify rejects a malformed bootstrap payload: $name', async ({ patch }) => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());
    const token = (await svc.mintBootstrap('device', '1610', { peerIp: '10.0.0.5', planId: null })).token;
    const key = hashKeyOf(token);
    cache.secret.set(key, JSON.stringify({ ...parseJsonRecord(cache.secret.get(key)), ...patch }));

    expect(await svc.verify(token)).toBeNull();
  });
});

describe('AgentTokenService.bootstrapExchange', () => {
  it('consumes a bootstrap and rotates the granted class through the exchange port', async () => {
    const svc = new AgentTokenService(new FakeCache(), makeLogger(), { deviceTtlS: 7200 });
    const token = (await svc.mintBootstrap('device', '1610', { peerIp: '10.0.0.5', planId: null })).token;

    const consumed = await svc.bootstrapExchange.consumeBootstrapHash(sha256Hex(token));
    const credential = await svc.bootstrapExchange.rotate('device', '1610', NO_BOOT_BINDING);

    expect(consumed).toMatchObject({ kind: 'bootstrap', grants: 'device', subjectId: '1610' });
    expect(credential.expiresInS).toBe(7200);
    expect(isDevice(await svc.verify(credential.token))).toBe(true);
  });

  it.each([
    { name: 'mint contention', error: new AgentTokenMintContentionError('contended'), transient: true },
    { name: 'redis connection', error: new RedisConnectionError('down'), transient: true },
    { name: 'redis operation', error: new RedisOperationError('timeout'), transient: true },
    { name: 'redis encryption', error: new RedisEncryptionError('bad key'), transient: false },
    { name: 'plain error', error: new Error('boom'), transient: false },
  ])('classifies a $name rotate failure as transient=$transient', ({ error, transient }) => {
    const svc = new AgentTokenService(new FakeCache(), makeLogger());

    expect(svc.bootstrapExchange.isTransientRotateError(error)).toBe(transient);
  });
});

describe('AgentTokenService — boot binding', () => {
  const BINDING = { peerIp: '10.0.0.5', planId: 'plan-1' };
  const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it('returns a v4 boot id with the token and stores the three values', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());
    const { token, bootId } = await svc.mintBootstrap('device', 'dev-1', BINDING);
    expect(bootId).toMatch(UUID_V4);
    expect(await svc.verify(token)).toMatchObject({
      kind: 'bootstrap',
      bootId,
      peerIp: '10.0.0.5',
      planId: 'plan-1',
    });
  });

  it('mints a new boot id for each bootstrap token', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());
    const first = await svc.mintBootstrap('device', 'dev-1', BINDING);
    const second = await svc.mintBootstrap('device', 'dev-1', BINDING);
    expect(second.bootId).not.toBe(first.bootId);
  });

  it('stores null for an empty peer address and a null plan', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());
    const { token } = await svc.mintBootstrap('discovery', 'aa:bb:cc:dd:ee:ff', { peerIp: '', planId: null });
    expect(await svc.verify(token)).toMatchObject({ peerIp: null, planId: null });
  });

  it('carries the binding of the consumed bootstrap token to the exchanged token', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());
    const { token, bootId } = await svc.mintBootstrap('device', 'dev-1', BINDING);
    const consumed = await svc.consumeBootstrap(token);
    if (consumed === null) throw new Error('bootstrap token was not consumed');
    const credential = await svc.bootstrapExchange.rotate('device', 'dev-1', consumed);
    expect(await svc.verify(credential.token)).toEqual({
      kind: 'device',
      deviceId: 'dev-1',
      issuedAt: expect.any(Number),
      bootId,
      peerIp: '10.0.0.5',
      planId: 'plan-1',
    });
  });

  it('copies the binding to the next token when rotate gets none', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());
    const binding = { bootId: 'b-1', peerIp: '10.0.0.5', planId: 'plan-1' };
    await svc.rotate('device', 'dev-1', '', binding);
    const next = await svc.rotate('device', 'dev-1');
    expect(await svc.verify(next.token)).toMatchObject(binding);
  });

  it('keeps the binding when the TTL slides', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());
    const binding = { bootId: 'b-1', peerIp: '10.0.0.5', planId: null };
    const { token } = await svc.rotate('device', 'dev-1', '', binding);
    expect(await svc.slideDeviceTtl('dev-1')).toBe(true);
    expect(await svc.verify(token)).toMatchObject(binding);
    const next = await svc.rotate('device', 'dev-1');
    expect(await svc.verify(next.token)).toMatchObject(binding);
  });

  it('logs the boot id, peer address and plan id at mint, never the token', async () => {
    const logger = makeLogger();
    const info = vi.spyOn(logger, 'info');
    const svc = new AgentTokenService(new FakeCache(), logger);
    const { token, bootId } = await svc.mintBootstrap('device', 'dev-1', BINDING);
    const line = info.mock.calls.map(([message]) => message).find((message) => message.includes('bootstrap bound'));
    expect(line).toContain(`boot_id=${bootId}`);
    expect(line).toContain('peer_ip=10.0.0.5');
    expect(line).toContain('plan_id=plan-1');
    expect(line).not.toContain(token);
  });

  it('reads a token from before the change as three nulls', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());
    const legacy = 'f'.repeat(64);
    const issuedAt = Math.floor(Date.now() / 1000);
    await cache.secretSet(
      hashKey(hashToken(legacy)),
      serializeTokenPayload({ kind: 'device', device_id: 'dev-9', issued_at: issuedAt }),
      60,
    );
    expect(await svc.verify(legacy)).toEqual({
      kind: 'device',
      deviceId: 'dev-9',
      issuedAt,
      bootId: null,
      peerIp: null,
      planId: null,
    });
  });

  it('gives a token with no boot three nulls', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());
    expect(await svc.verify(await svc.mintDevice('dev-2'))).toMatchObject({ bootId: null, peerIp: null, planId: null });
  });
});

describe('AgentTokenService — absolute device lifetime', () => {
  const LIMIT_S = 100;
  const START = new Date('2026-01-01T00:00:00Z');

  afterEach(() => {
    vi.useRealTimers();
  });

  function build(mode: 'observe' | 'enforce') {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    const cache = new FakeCache();
    const logger = makeLogger();
    const warning = vi.spyOn(logger, 'warning');
    const svc = new AgentTokenService(cache, logger, { deviceMaxLifetimeS: LIMIT_S, sessionIntegrityMode: mode });
    return { cache, svc, warning };
  }

  function advance(seconds: number): void {
    vi.setSystemTime(new Date(Date.now() + seconds * 1000));
  }

  it('observe: verify still returns the subject after the limit', async () => {
    const { svc } = build('observe');
    const token = await svc.mintDevice('dev-1');
    advance(LIMIT_S + 1);
    expect(await svc.verify(token)).toMatchObject({ kind: 'device', deviceId: 'dev-1' });
  });

  it('observe: a slide after the limit logs WOULD REFUSE reason=token_lifetime and extends the TTL', async () => {
    const { svc, cache, warning } = build('observe');
    const token = await svc.mintDevice('dev-1');
    advance(LIMIT_S + 1);
    expect(await svc.slideDeviceTtl('dev-1')).toBe(true);
    expect(warning).toHaveBeenCalledWith(
      expect.stringMatching(/WOULD REFUSE reason=token_lifetime device_id=dev-1/),
      expect.anything(),
    );
    expect(cache.secret.has(hashKeyOf(token))).toBe(true);
  });

  it('enforce: verify returns null after the limit', async () => {
    const { svc } = build('enforce');
    const token = await svc.mintDevice('dev-1');
    advance(LIMIT_S + 1);
    expect(await svc.verify(token)).toBeNull();
  });

  it('enforce: slideDeviceTtl returns false after the limit and deletes the hash and the index', async () => {
    const { svc, cache } = build('enforce');
    const token = await svc.mintDevice('dev-1');
    advance(LIMIT_S + 1);
    expect(await svc.slideDeviceTtl('dev-1')).toBe(false);
    expect(cache.secret.has(hashKeyOf(token))).toBe(false);
    expect(cache.secret.has(deviceKeyOf('dev-1'))).toBe(false);
  });

  it('enforce: a token inside the limit slides and keeps issued_at', async () => {
    const { svc, cache } = build('enforce');
    const token = await svc.mintDevice('dev-1');
    const issuedAt = parseJsonRecord(cache.secret.get(hashKeyOf(token))).issued_at;
    advance(LIMIT_S - 1);
    expect(await svc.slideDeviceTtl('dev-1')).toBe(true);
    expect(parseJsonRecord(cache.secret.get(hashKeyOf(token))).issued_at).toBe(issuedAt);
    expect(parseJsonRecord(cache.secret.get(deviceKeyOf('dev-1'))).issued_at).toBe(issuedAt);
  });

  it('enforce: a device index without issued_at takes the age from the hash record', async () => {
    const { svc, cache } = build('enforce');
    const token = await svc.mintDevice('dev-1');
    const { issued_at: _dropped, ...withoutIssuedAt } = parseJsonRecord(cache.secret.get(deviceKeyOf('dev-1')));
    cache.secret.set(deviceKeyOf('dev-1'), serializeTokenPayload(withoutIssuedAt));
    advance(LIMIT_S + 1);
    expect(await svc.slideDeviceTtl('dev-1')).toBe(false);
    expect(cache.secret.has(hashKeyOf(token))).toBe(false);
  });

  it('enforce: reuseDevice after the limit returns null and mints nothing', async () => {
    const { svc, cache } = build('enforce');
    await svc.mintDevice('dev-1');
    advance(LIMIT_S + 1);
    const setSpy = vi.spyOn(cache, 'secretSet');
    expect(await svc.reuseDevice('dev-1')).toBeNull();
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('reuseDevice for a device with no token returns null and mints nothing', async () => {
    const { svc, cache } = build('enforce');
    expect(await svc.reuseDevice('dev-1')).toBeNull();
    expect(cache.secret.size).toBe(0);
  });

  it('reuseDevice inside the limit returns the present token, and the subject keeps its binding', async () => {
    const { svc } = build('enforce');
    const binding = { bootId: 'b-1', peerIp: '10.0.0.5', planId: 'plan-1' };
    const { token } = await svc.rotate('device', 'dev-1', '', binding);
    expect(await svc.reuseDevice('dev-1')).toBe(token);
    expect(await svc.verify(token)).toMatchObject(binding);
  });

  it('enforce: mintOrReuseDevice after the limit returns a new token and the old token does not verify', async () => {
    const { svc } = build('enforce');
    const old = await svc.mintDevice('dev-1');
    advance(LIMIT_S + 1);
    const fresh = await svc.mintOrReuseDevice('dev-1');
    expect(fresh).not.toBe(old);
    expect(await svc.verify(old)).toBeNull();
    expect(await svc.verify(fresh)).toMatchObject({ kind: 'device', deviceId: 'dev-1' });
  });

  function buildContended(mode: 'observe' | 'enforce', locks: ReadonlyArray<string | null>) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
    const cache = new ScriptedLockCache(locks);
    const svc = new AgentTokenService(cache, makeLogger(), {
      deviceMaxLifetimeS: LIMIT_S,
      sessionIntegrityMode: mode,
      mintLockTimeoutS: 0.05,
      mintPollIntervalS: 0.005,
      mintPollIterations: 3,
    });
    return { cache, svc };
  }

  it('enforce: reuseDevice under a contended lock does not hand out a token past the limit', async () => {
    const { svc } = buildContended('enforce', [null, null, 'lock-token']);
    const old = await svc.mintDevice('dev-1');
    advance(LIMIT_S + 1);
    expect(await svc.reuseDevice('dev-1')).toBeNull();
    expect(await svc.verify(old)).toBeNull();
  });

  it('enforce: mintOrReuseDevice under a contended lock mints a new token past the limit', async () => {
    const { svc } = buildContended('enforce', [null, 'lock-token']);
    const old = await svc.mintDevice('dev-1');
    advance(LIMIT_S + 1);
    const fresh = await svc.mintOrReuseDevice('dev-1');
    expect(fresh).not.toBe(old);
    expect(await svc.verify(fresh)).toMatchObject({ kind: 'device', deviceId: 'dev-1' });
  });

  it('observe: a contended poll past the limit still returns the old token', async () => {
    const { svc } = buildContended('observe', [null]);
    const old = await svc.mintDevice('dev-1');
    advance(LIMIT_S + 1);
    expect(await svc.reuseDevice('dev-1')).toBe(old);
  });

  it('the limit does not apply to a discovery token', async () => {
    const { svc } = build('enforce');
    const token = await svc.mintDiscovery('disc-1');
    advance(LIMIT_S + 1);
    expect(await svc.verify(token)).toMatchObject({ kind: 'discovery', discoveryId: 'disc-1' });
  });
});

describe('AgentTokenService — sessions follow the token', () => {
  const START = new Date('2026-01-01T00:00:00Z');
  const BINDING = { bootId: 'b-1', peerIp: '10.0.0.5', planId: 'plan-1' };

  afterEach(() => {
    vi.useRealTimers();
  });

  function build(
    mode: 'observe' | 'enforce' = 'enforce',
    cancelSessions: (deviceId: string) => Promise<number> = vi.fn(async () => 1),
    cache: FakeCache = new FakeCache(),
  ) {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    const logger = makeLogger();
    const warning = vi.spyOn(logger, 'warning');
    const error = vi.spyOn(logger, 'error');
    const svc = new AgentTokenService(cache, logger, {
      deviceMaxLifetimeS: 100,
      sessionIntegrityMode: mode,
      cancelSessions,
    });
    return { cache, svc, warning, error, cancelSessions };
  }

  function advance(seconds: number): void {
    vi.setSystemTime(new Date(Date.now() + seconds * 1000));
  }

  async function deviceSubject(svc: AgentTokenService, binding = BINDING): Promise<DeviceSubject> {
    const { token } = await svc.rotate('device', 'dev-1', '', binding);
    const subject = await svc.verify(token);
    if (!isDevice(subject)) throw new Error('expected a device subject');
    return subject;
  }

  it('revoke of a device token writes the revocation time before the delete and calls cancelSessions with the device id', async () => {
    const cancelSessions = vi.fn(async (_deviceId: string) => 1);
    const { svc, cache } = build('enforce', cancelSessions);
    await svc.rotate('device', 'dev-1', '', BINDING);
    cancelSessions.mockClear();
    const seenAtDelete: boolean[] = [];
    const originalDelete = cache.delete.bind(cache);
    vi.spyOn(cache, 'delete').mockImplementation(async (key: string) => {
      seenAtDelete.push(cache.secret.has(revokedAtDeviceKey('dev-1')));
      return originalDelete(key);
    });

    await svc.revoke('device', 'dev-1');

    expect(seenAtDelete.length).toBeGreaterThan(0);
    expect(seenAtDelete.every(Boolean)).toBe(true);
    expect(cache.secret.get(revokedAtDeviceKey('dev-1'))).toBe(String(Math.floor(START.getTime() / 1000)));
    expect(cancelSessions).toHaveBeenCalledExactlyOnceWith('dev-1');
  });

  it('revoke of a discovery token writes no device revocation time and does not call cancelSessions', async () => {
    const cancelSessions = vi.fn(async () => 1);
    const { svc, cache } = build('enforce', cancelSessions);
    await svc.mintDiscovery('disc-1');

    await svc.revoke('discovery', 'disc-1');

    expect([...cache.secret.keys()].some((key) => key.startsWith('agent-token:revoked-at:'))).toBe(false);
    expect(cancelSessions).not.toHaveBeenCalled();
  });

  it('rotate in enforce calls cancelSessions after the new token is written', async () => {
    const indexPresentAtCancel: boolean[] = [];
    const cache = new FakeCache();
    const cancelSessions = vi.fn(async () => {
      indexPresentAtCancel.push(cache.secret.has(deviceKeyOf('dev-1')));
      return 1;
    });
    const { svc } = build('enforce', cancelSessions, cache);

    await svc.rotate('device', 'dev-1', '', BINDING);

    expect(cancelSessions).toHaveBeenCalledExactlyOnceWith('dev-1');
    expect(indexPresentAtCancel).toEqual([true]);
  });

  it('rotate in observe logs WOULD REFUSE reason=token_gone and does not call cancelSessions', async () => {
    const { svc, warning, cancelSessions } = build('observe');

    await svc.rotate('device', 'dev-1', '', BINDING);

    expect(cancelSessions).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith(
      'WOULD REFUSE reason=token_gone device_id=dev-1 cause=rotate',
      expect.anything(),
    );
  });

  it('rotate in enforce logs no refusal line when no session was ended', async () => {
    const { svc, warning } = build('enforce', vi.fn(async () => 0));

    await svc.rotate('device', 'dev-1', '', BINDING);

    expect(warning.mock.calls.some(([line]) => line.startsWith('REFUSED reason=token_gone'))).toBe(false);
  });

  it('rotate in enforce logs the refusal with the count of ended sessions', async () => {
    const { svc, warning } = build('enforce', vi.fn(async () => 1));

    await svc.rotate('device', 'dev-1', '', BINDING);

    expect(warning).toHaveBeenCalledWith(
      'REFUSED reason=token_gone device_id=dev-1 cause=rotate sessions=1',
      expect.anything(),
    );
  });

  it('a cancelSessions error does not fail the rotate and is logged', async () => {
    const { svc, error } = build(
      'enforce',
      vi.fn(async () => {
        throw new Error('registry down');
      }),
    );

    const credential = await svc.rotate('device', 'dev-1', '', BINDING);

    expect(await svc.verify(credential.token)).toMatchObject({ kind: 'device', deviceId: 'dev-1' });
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/session cancel failed device_id=dev-1: registry down/), expect.anything());
  });

  it('sessionTokenState is live for the subject of the present token', async () => {
    const { svc } = build();
    expect(await svc.sessionTokenState(await deviceSubject(svc))).toBe('live');
  });

  it('observe: sessionTokenState is revoked after revoke, on a second service instance over the same cache', async () => {
    const { svc, cache } = build('observe');
    const subject = await deviceSubject(svc);
    const other = new AgentTokenService(cache, makeLogger(), { sessionIntegrityMode: 'observe' });

    await svc.revoke('device', 'dev-1');

    expect(await other.sessionTokenState(subject)).toBe('revoked');
  });

  it('sessionTokenState is revoked for a subject that is older than the zone revocation time', async () => {
    const { svc, cache } = build();
    const subject = await deviceSubject(svc);
    cache.secret.set(REVOKED_AT_ZONE_KEY, String(subject.issuedAt + 1));
    expect(await svc.sessionTokenState(subject)).toBe('revoked');
  });

  it('sessionTokenState is gone for the subject of a token that rotate replaced', async () => {
    const { svc } = build();
    const subject = await deviceSubject(svc);
    advance(2);
    await svc.rotate('device', 'dev-1');
    expect(await svc.sessionTokenState(subject)).toBe('gone');
  });

  it('sessionTokenState is gone for the first of two tokens of two boots that were minted in the same second', async () => {
    const { svc } = build();
    const first = await deviceSubject(svc);
    await svc.rotate('device', 'dev-1', '', { ...BINDING, bootId: 'b-2' });
    expect(await svc.sessionTokenState(first)).toBe('gone');
  });

  it('sessionTokenState is gone when the index is deleted by hand', async () => {
    const { svc, cache } = build();
    const subject = await deviceSubject(svc);
    cache.secret.delete(deviceKeyOf('dev-1'));
    expect(await svc.sessionTokenState(subject)).toBe('gone');
  });

  it('sessionTokenState is expired after the lifetime limit', async () => {
    const { svc } = build();
    const subject = await deviceSubject(svc);
    advance(101);
    expect(await svc.sessionTokenState(subject)).toBe('expired');
  });

  it('sessionTokenState treats a token with no boot id and an index with no boot id as equal', async () => {
    const { svc } = build();
    const token = await svc.mintDevice('dev-1');
    const subject = await svc.verify(token);
    if (!isDevice(subject)) throw new Error('expected a device subject');
    expect(await svc.sessionTokenState(subject)).toBe('live');
  });

  it('sessionTokenState is live for a zone controller subject', async () => {
    const { svc } = build();
    expect(await svc.sessionTokenState({ kind: 'bridge', bridgeId: 'z-1', issuedAt: 1 })).toBe('live');
  });

  it('sessionTokenState rejects when the cache read throws', async () => {
    const { svc, cache } = build();
    const subject = await deviceSubject(svc);
    vi.spyOn(cache, 'secretGet').mockRejectedValue(new Error('redis down'));
    await expect(svc.sessionTokenState(subject)).rejects.toThrow('redis down');
  });

  it('a bootstrap token consumed before a revoke does not mint after it', async () => {
    const { svc, cache } = build();
    const { token } = await svc.mintBootstrap('device', 'dev-1', { peerIp: '10.0.0.5', planId: null });
    const consumed = await svc.consumeBootstrap(token);
    if (consumed === null) throw new Error('bootstrap token was not consumed');

    await svc.revoke('device', 'dev-1');

    const rotation = svc.bootstrapExchange.rotate('device', 'dev-1', consumed);
    await expect(rotation).rejects.toBeInstanceOf(AgentTokenRevokedError);
    await rotation.catch((error: unknown) => {
      expect(svc.bootstrapExchange.isTransientRotateError(error)).toBe(false);
    });
    expect(cache.secret.has(deviceKeyOf('dev-1'))).toBe(false);
  });

  it('a bootstrap token minted after a revoke mints', async () => {
    const { svc } = build();
    await svc.revoke('device', 'dev-1');
    advance(2);
    const { token } = await svc.mintBootstrap('device', 'dev-1', { peerIp: '10.0.0.5', planId: null });
    const consumed = await svc.consumeBootstrap(token);
    if (consumed === null) throw new Error('bootstrap token was not consumed');

    const credential = await svc.bootstrapExchange.rotate('device', 'dev-1', consumed);

    expect(await svc.verify(credential.token)).toMatchObject({ kind: 'device', deviceId: 'dev-1' });
  });
});

describe('AgentTokenService.currentBoot', () => {
  const START = new Date('2026-01-01T00:00:00Z');
  const BINDING = { bootId: 'b-1', peerIp: '10.0.0.5', planId: 'plan-1' };

  afterEach(() => {
    vi.useRealTimers();
  });

  function build() {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger(), { sessionIntegrityMode: 'enforce' });
    return { cache, svc };
  }

  function advance(seconds: number): void {
    vi.setSystemTime(new Date(Date.now() + seconds * 1000));
  }

  it('currentBoot is null for a device with no token and no revocation', async () => {
    const { svc } = build();

    await expect(svc.currentBoot('dev-1')).resolves.toBeNull();
  });

  it('currentBoot returns the boot id and plan id of the live token', async () => {
    const { svc } = build();
    await svc.rotate('device', 'dev-1', '', BINDING);

    await expect(svc.currentBoot('dev-1')).resolves.toEqual({ bootId: 'b-1', planId: 'plan-1', revoked: false });
  });

  it('currentBoot returns nulls for a token minted with no boot binding', async () => {
    const { svc } = build();
    await svc.rotate('device', 'dev-1', '', NO_BOOT_BINDING);

    await expect(svc.currentBoot('dev-1')).resolves.toEqual({ bootId: null, planId: null, revoked: false });
  });

  it('currentBoot keeps the boot id when the token TTL slides', async () => {
    const { svc } = build();
    await svc.rotate('device', 'dev-1', '', BINDING);
    advance(10);
    await svc.slideDeviceTtl('dev-1');

    await expect(svc.currentBoot('dev-1')).resolves.toMatchObject({ bootId: 'b-1', revoked: false });
  });

  it('currentBoot returns null when the index is present and the hash record is gone', async () => {
    const { svc, cache } = build();
    await svc.rotate('device', 'dev-1', '', BINDING);
    for (const key of hashKeysIn(cache)) cache.secret.delete(key);

    await expect(svc.currentBoot('dev-1')).resolves.toBeNull();
  });

  it('currentBoot rejects when the cache read throws', async () => {
    const { svc, cache } = build();
    await svc.rotate('device', 'dev-1', '', BINDING);
    cache.secretGet = async () => {
      throw new Error('cache unavailable');
    };

    await expect(svc.currentBoot('dev-1')).rejects.toThrow('cache unavailable');
  });

  it('currentBoot reports revoked after the device token is revoked', async () => {
    const { svc } = build();
    await svc.rotate('device', 'dev-1', '', BINDING);
    await svc.revoke('device', 'dev-1');

    await expect(svc.currentBoot('dev-1')).resolves.toEqual({ bootId: null, planId: null, revoked: true });
  });

  it('currentBoot returns the new boot after a revoke followed by a later rotate', async () => {
    const { svc } = build();
    await svc.rotate('device', 'dev-1', '', BINDING);
    await svc.revoke('device', 'dev-1');
    advance(5);
    await svc.rotate('device', 'dev-1', '', { ...BINDING, bootId: 'b-2' });

    await expect(svc.currentBoot('dev-1')).resolves.toEqual({ bootId: 'b-2', planId: 'plan-1', revoked: false });
  });

  it('currentBoot reports revoked for a live token issued at or before the revocation time', async () => {
    const { svc, cache } = build();
    await svc.rotate('device', 'dev-1', '', BINDING);
    cache.secret.set(revokedAtDeviceKey('dev-1'), String(Math.floor(START.getTime() / 1000)));

    await expect(svc.currentBoot('dev-1')).resolves.toMatchObject({ revoked: true });
  });

  it('currentBoot reports revoked for a zone-wide revocation after the token was issued', async () => {
    const { svc, cache } = build();
    await svc.rotate('device', 'dev-1', '', BINDING);
    cache.secret.set(REVOKED_AT_ZONE_KEY, String(Math.floor(START.getTime() / 1000) + 1));

    await expect(svc.currentBoot('dev-1')).resolves.toMatchObject({ revoked: true });
  });
});

class ScanCache extends FakeCache {
  async scan(pattern: string): Promise<string[]> {
    const prefix = pattern.slice(0, -1);
    return [...this.secret.keys()].filter((key) => key.startsWith(prefix));
  }
}

describe('AgentTokenService — revoke for the hub', () => {
  const START = new Date('2026-01-01T00:00:00Z');
  const NOW_S = String(Math.floor(START.getTime() / 1000));
  const BINDING = { bootId: 'b-1', peerIp: '10.0.0.5', planId: 'plan-1' };

  afterEach(() => {
    vi.useRealTimers();
  });

  function build(cache: FakeCache = new ScanCache()) {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    const cancelSessions = vi.fn(async (_deviceId: string) => 2);
    const cancelAllSessions = vi.fn(async () => 5);
    const svc = new AgentTokenService(cache, makeLogger(), { cancelSessions, cancelAllSessions });
    return { cache, svc, cancelSessions, cancelAllSessions };
  }

  it('revokeDevice deletes the device token, the pending device bootstrap token and calls cancelSessions', async () => {
    const { svc, cache, cancelSessions } = build();
    await svc.rotate('device', 'dev-1', '', BINDING);
    await svc.mintBootstrap('device', 'dev-1', { peerIp: '10.0.0.5', planId: 'plan-1' });

    const result = await svc.revokeDevice('dev-1');

    expect(result).toEqual({ revokedTokens: 2, cancelledSessions: 2 });
    expect(cache.secret.has(deviceKeyOf('dev-1'))).toBe(false);
    expect(cache.secret.has(bootstrapKeyOf('device', 'dev-1'))).toBe(false);
    expect(hashKeysIn(cache)).toEqual([]);
    expect(cancelSessions).toHaveBeenCalledWith('dev-1');
  });

  it('revoke of a device also deletes its pending bootstrap token', async () => {
    const { svc, cache } = build();
    await svc.mintBootstrap('device', 'dev-x', { peerIp: '10.0.0.5', planId: null });

    await svc.revoke('device', 'dev-x');

    expect(cache.secret.has(bootstrapKeyOf('device', 'dev-x'))).toBe(false);
    expect(hashKeysIn(cache)).toEqual([]);
  });

  it('revokeDevice for a device with no token returns zero, writes the revocation time and still calls cancelSessions', async () => {
    const { svc, cache, cancelSessions } = build();

    const result = await svc.revokeDevice('dev-9');

    expect(result).toEqual({ revokedTokens: 0, cancelledSessions: 2 });
    expect(cache.secret.get(revokedAtDeviceKey('dev-9'))).toBe(NOW_S);
    expect(cancelSessions).toHaveBeenCalledWith('dev-9');
  });

  it('revokeAllDevices writes the zone revocation time before the first delete', async () => {
    const { svc, cache } = build();
    await svc.rotate('device', 'dev-1', '', BINDING);
    const seenAtDelete: boolean[] = [];
    const originalDelete = cache.delete.bind(cache);
    vi.spyOn(cache, 'delete').mockImplementation(async (key: string) => {
      seenAtDelete.push(cache.secret.has(REVOKED_AT_ZONE_KEY));
      return originalDelete(key);
    });

    await svc.revokeAllDevices();

    expect(seenAtDelete.length).toBeGreaterThan(0);
    expect(seenAtDelete.every(Boolean)).toBe(true);
    expect(cache.secret.get(REVOKED_AT_ZONE_KEY)).toBe(NOW_S);
  });

  it('revokeAllDevices revokes each device token that the scan finds', async () => {
    const { svc, cache } = build();
    await svc.rotate('device', 'dev-1', '', BINDING);
    await svc.rotate('device', 'dev-2', '', BINDING);

    const result = await svc.revokeAllDevices();

    expect(result.revokedTokens).toBe(2);
    expect(cache.secret.has(deviceKeyOf('dev-1'))).toBe(false);
    expect(cache.secret.has(deviceKeyOf('dev-2'))).toBe(false);
    expect(hashKeysIn(cache)).toEqual([]);
  });

  it('zone scope revokes a pending bootstrap token of a device with no device token', async () => {
    const { svc, cache } = build();
    await svc.mintBootstrap('device', 'dev-3', { peerIp: '10.0.0.5', planId: null });
    const acquire = vi.spyOn(cache, 'acquireLock');

    const result = await svc.revokeAllDevices();

    expect(result.revokedTokens).toBe(1);
    expect(acquire.mock.calls.map(([lockKey]) => lockKey)).toEqual(['agent-token:mint:bootstrap:device:dev-3']);
    expect(cache.secret.has(bootstrapKeyOf('device', 'dev-3'))).toBe(false);
    expect(hashKeysIn(cache)).toEqual([]);
  });

  it('zone scope revokes discovery tokens and discovery bootstrap tokens', async () => {
    const { svc, cache } = build();
    await svc.mintDiscovery('disc-1');
    await svc.mintBootstrap('discovery', 'disc-2', { peerIp: '10.0.0.6', planId: null });
    const acquire = vi.spyOn(cache, 'acquireLock');

    const result = await svc.revokeAllDevices();

    expect(result.revokedTokens).toBe(2);
    expect(acquire.mock.calls.map(([lockKey]) => lockKey)).toEqual([
      'agent-token:mint:discovery:disc-1',
      'agent-token:mint:bootstrap:discovery:disc-2',
    ]);
    expect(cache.secret.has(discoveryKeyOf('disc-1'))).toBe(false);
    expect(cache.secret.has(bootstrapKeyOf('discovery', 'disc-2'))).toBe(false);
    expect(hashKeysIn(cache)).toEqual([]);
  });

  it('zone scope skips a bootstrap key that names no known grant', async () => {
    const { svc, cache } = build();
    cache.secret.set('agent-token:bootstrap:bogus:x', 'x');
    const acquire = vi.spyOn(cache, 'acquireLock');
    const remove = vi.spyOn(cache, 'delete');

    const result = await svc.revokeAllDevices();

    expect(result.revokedTokens).toBe(0);
    expect(acquire).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(cache.secret.has('agent-token:bootstrap:bogus:x')).toBe(true);
  });

  it('zone scope calls cancelAllSessions once, after the deletes', async () => {
    const { svc, cache, cancelAllSessions } = build();
    await svc.rotate('device', 'dev-1', '', BINDING);
    const indexPresentAtCancel: boolean[] = [];
    cancelAllSessions.mockImplementation(async () => {
      indexPresentAtCancel.push(cache.secret.has(deviceKeyOf('dev-1')));
      return 5;
    });

    const result = await svc.revokeAllDevices();

    expect(cancelAllSessions).toHaveBeenCalledTimes(1);
    expect(indexPresentAtCancel).toEqual([false]);
    expect(result.cancelledSessions).toBe(5);
  });

  it('revokeAllDevices leaves no key behind when a ttl slide is mid-write', async () => {
    const { svc, cache } = build();
    await svc.rotate('device', 'dev-1', '', BINDING);
    let reachedWrite!: () => void;
    const atWrite = new Promise<void>((resolve) => (reachedWrite = resolve));
    let releaseSlide!: () => void;
    const gate = new Promise<void>((resolve) => (releaseSlide = resolve));
    const originalSet = cache.secretSet.bind(cache);
    let paused = false;
    vi.spyOn(cache, 'secretSet').mockImplementation(async (key, value, ttl) => {
      if (!paused && key === deviceKeyOf('dev-1')) {
        paused = true;
        reachedWrite();
        await gate;
      }
      return originalSet(key, value, ttl);
    });

    const slide = svc.slideDeviceTtl('dev-1');
    await atWrite;
    const revoke = svc.revokeAllDevices();
    await vi.advanceTimersByTimeAsync(500);
    releaseSlide();
    await slide;
    await vi.advanceTimersByTimeAsync(500);
    await revoke;

    expect(cache.secret.has(deviceKeyOf('dev-1'))).toBe(false);
    expect(hashKeysIn(cache)).toEqual([]);
  });

  it('revokeAllDevices throws when the cache has no scan', async () => {
    const { svc, cache } = build(new FakeCache());

    await expect(svc.revokeAllDevices()).rejects.toThrow('cannot scan');
    expect(cache.secret.has(REVOKED_AT_ZONE_KEY)).toBe(false);
  });
});
