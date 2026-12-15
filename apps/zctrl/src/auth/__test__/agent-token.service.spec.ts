import { createHash, randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { RedisConnectionError, RedisEncryptionError, RedisOperationError } from '../../common/redis/redis-client';
import { ContextLogger } from '../../logger/logger.service';
import {
  AgentTokenMintContentionError,
  AgentTokenService,
  type AgentTokenCache,
  type AuthSubject,
  type BootstrapSubject,
  type DeviceSubject,
  type DiscoverySubject,
} from '../agent-token.service';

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
    const device: DeviceSubject = { kind: 'device', deviceId: '1610', issuedAt: 1 };
    const discovery: DiscoverySubject = {
      kind: 'discovery',
      discoveryId: 'aa:bb:cc:dd:ee:ff',
      issuedAt: 1,
      expiresAt: 2,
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

    const token = await svc.mintBootstrap('device', '1610');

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
    const token = await svc.mintBootstrap('discovery', 'aa:bb:cc:dd:ee:ff');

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
    const token = await svc.mintBootstrap('device', '1610');

    const first = await svc.consumeBootstrap(token);
    const second = await svc.consumeBootstrap(token);

    expect(first).toMatchObject({ kind: 'bootstrap', grants: 'device', subjectId: '1610' });
    expect(second).toBeNull();
    expect(await svc.verify(token)).toBeNull();
  });

  it('lets only one of many concurrent consumers win', async () => {
    const svc = new AgentTokenService(new FakeCache(), makeLogger());
    const token = await svc.mintBootstrap('device', '1610');

    const results = await Promise.all(Array.from({ length: 8 }, () => svc.consumeBootstrap(token)));

    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });

  it('a new bootstrap supersedes the previous one for the same subject', async () => {
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger());
    const first = await svc.mintBootstrap('device', '1610');

    const second = await svc.mintBootstrap('device', '1610');

    expect(second).not.toBe(first);
    expect(await svc.verify(first)).toBeNull();
    expect(await svc.consumeBootstrap(first)).toBeNull();
    expect(isBootstrap(await svc.verify(second))).toBe(true);
    expect(hashKeysIn(cache)).toEqual([hashKeyOf(second)]);
  });

  it('does not supersede bootstraps of another subject or grant', async () => {
    const svc = new AgentTokenService(new FakeCache(), makeLogger());
    const a = await svc.mintBootstrap('device', '1610');
    await svc.mintBootstrap('device', '1611');
    await svc.mintBootstrap('discovery', '1610');

    expect(isBootstrap(await svc.verify(a))).toBe(true);
  });

  it('rejects the token once the absolute expiry passes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const svc = new AgentTokenService(new FakeCache(), makeLogger(), { bootstrapTtlS: 900 });
    const token = await svc.mintBootstrap('device', '1610');

    vi.setSystemTime(new Date('2026-01-01T00:15:01Z'));

    expect(await svc.verify(token)).toBeNull();
    expect(await svc.consumeBootstrap(token)).toBeNull();
  });

  it('never slides the bootstrap expiry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const cache = new FakeCache();
    const svc = new AgentTokenService(cache, makeLogger(), { bootstrapTtlS: 900 });
    const token = await svc.mintBootstrap('device', '1610');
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
    const token = await svc.mintBootstrap('device', '1610');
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
    const token = await svc.mintBootstrap('device', '1610');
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
    const token = await svc.mintBootstrap('device', '1610');

    expect(await svc.consumeBootstrap(token)).toBeNull();
  });

  it('mintBootstrap raises AgentTokenMintContentionError when the lock stays contended', async () => {
    const cache = new ScriptedLockCache([null, null]);
    const svc = new AgentTokenService(cache, makeLogger(), {
      mintLockTimeoutS: 0.05,
      mintPollIntervalS: 0.005,
      mintPollIterations: 3,
    });

    await expect(svc.mintBootstrap('device', '1610')).rejects.toBeInstanceOf(AgentTokenMintContentionError);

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
    const token = await svc.mintBootstrap('device', '1610');
    const key = hashKeyOf(token);
    cache.secret.set(key, JSON.stringify({ ...parseJsonRecord(cache.secret.get(key)), ...patch }));

    expect(await svc.verify(token)).toBeNull();
  });
});

describe('AgentTokenService.bootstrapExchange', () => {
  it('consumes a bootstrap and rotates the granted class through the exchange port', async () => {
    const svc = new AgentTokenService(new FakeCache(), makeLogger(), { deviceTtlS: 7200 });
    const token = await svc.mintBootstrap('device', '1610');

    const consumed = await svc.bootstrapExchange.consumeBootstrapHash(sha256Hex(token));
    const credential = await svc.bootstrapExchange.rotate('device', '1610');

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
