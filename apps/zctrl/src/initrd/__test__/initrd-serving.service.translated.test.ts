import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi, type Mock } from 'vitest';

import { NIL_DEVICE_ID } from '../../common/redis/redis-keys.js';
import type { InitrdServingDeps } from '../initrd-serving.service.js';
import { createInitrdServingService, InitrdServingService } from '../initrd-serving.service.js';
import { resetInitrdConfigForTests } from '../initrd.config.js';

const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const key of ['PERSISTENT_STORAGE_PATH', 'BROKKR_ZONE_ID']) {
    savedEnv[key] = process.env[key];
  }
  process.env.BROKKR_ZONE_ID = '00000000-0000-4000-8000-000000000001';
  resetInitrdConfigForTests();
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetInitrdConfigForTests();
});

interface FakeCache {
  get: Mock<(...args: any[]) => any>;
  set: Mock<(...args: any[]) => any>;
  hgetall: Mock<(...args: any[]) => any>;
  acquireLock: Mock<(...args: any[]) => any>;
  releaseLock: Mock<(...args: any[]) => any>;
  waitForLockRelease: Mock<(...args: any[]) => any>;
}

function makeCache(overrides: Partial<FakeCache> = {}): FakeCache {
  return {
    get: overrides.get ?? vi.fn(async () => null),
    set: overrides.set ?? vi.fn(async () => 'OK'),
    hgetall: overrides.hgetall ?? vi.fn(async () => ({})),
    acquireLock: overrides.acquireLock ?? vi.fn(async () => 'lock-token'),
    releaseLock: overrides.releaseLock ?? vi.fn(async () => true),
    waitForLockRelease: overrides.waitForLockRelease ?? vi.fn(async () => true),
  };
}

function makeDeps(overrides: Partial<InitrdServingDeps> = {}): InitrdServingDeps {
  return {
    cache: (overrides.cache as InitrdServingDeps['cache']) ?? makeCache(),
    resolveDeviceRecordByMac: overrides.resolveDeviceRecordByMac ?? (async () => null),
    getDeviceById: overrides.getDeviceById ?? (async () => null),
    buildHydraOsDiscoveryInitrd: overrides.buildHydraOsDiscoveryInitrd ?? (async () => undefined),
    agentBootstrap: overrides.agentBootstrap,
  };
}

async function mkTmpBuildsDir(label: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `${label}-`));
  process.env.PERSISTENT_STORAGE_PATH = dir;
  resetInitrdConfigForTests();
  return join(dir, 'initrd-builds');
}

describe('InitrdServingService.getBuildsDir', () => {
  it('returns the configured initrd-builds path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'builds-cfg-'));
    process.env.PERSISTENT_STORAGE_PATH = root;
    resetInitrdConfigForTests();
    const svc = new InitrdServingService('test-job', makeDeps());
    expect(await svc.getBuildsDir()).toBe(join(root, 'initrd-builds'));
    await rm(root, { recursive: true, force: true });
  });
});

describe('InitrdServingService.findInitrdFile', () => {
  it('returns the default brokkr-live.img when no name is provided', async () => {
    const builds = await mkTmpBuildsDir('find-default');
    await mkdir(builds, { recursive: true });
    await writeFile(join(builds, 'brokkr-live.img'), Buffer.from('x'));

    const svc = new InitrdServingService('t', makeDeps());
    expect(await svc.findInitrdFile()).toBe(join(builds, 'brokkr-live.img'));
  });

  it('accepts a bare build name and appends .img', async () => {
    const builds = await mkTmpBuildsDir('find-bare');
    await mkdir(builds, { recursive: true });
    await writeFile(join(builds, 'bridge-agent.img'), Buffer.from('x'));

    const svc = new InitrdServingService('t', makeDeps());
    expect(await svc.findInitrdFile('bridge-agent')).toBe(join(builds, 'bridge-agent.img'));
  });

  it('accepts a build name with the .img suffix included', async () => {
    const builds = await mkTmpBuildsDir('find-suffixed');
    await mkdir(builds, { recursive: true });
    await writeFile(join(builds, 'brokkr-live.img'), Buffer.from('x'));

    const svc = new InitrdServingService('t', makeDeps());
    expect(await svc.findInitrdFile('brokkr-live.img')).toBe(join(builds, 'brokkr-live.img'));
  });

  it('serves a device-specific brokkr-discovery image by exact name', async () => {
    const builds = await mkTmpBuildsDir('find-device');
    await mkdir(builds, { recursive: true });
    await writeFile(join(builds, 'brokkr-discovery-42.img'), Buffer.from('x'));

    const svc = new InitrdServingService('t', makeDeps());
    expect(await svc.findInitrdFile('brokkr-discovery-42.img')).toBe(join(builds, 'brokkr-discovery-42.img'));
  });

  it('returns null when the requested file does not exist', async () => {
    const builds = await mkTmpBuildsDir('find-missing');
    await mkdir(builds, { recursive: true });

    const svc = new InitrdServingService('t', makeDeps());
    expect(await svc.findInitrdFile('nonexistent')).toBeNull();
  });

  it('returns null for an unknown build-type bare name', async () => {
    const builds = await mkTmpBuildsDir('find-invalid');
    await mkdir(builds, { recursive: true });

    const svc = new InitrdServingService('t', makeDeps());
    expect(await svc.findInitrdFile('invalid_type')).toBeNull();
  });

  it('rejects a path-traversal name that escapes the builds dir', async () => {
    const builds = await mkTmpBuildsDir('find-traversal');
    await mkdir(builds, { recursive: true });
    await writeFile(join(builds, '..', 'secret.img'), Buffer.from('top-secret'));

    const svc = new InitrdServingService('t', makeDeps());
    expect(await svc.findInitrdFile('brokkr-discovery-../../secret.img')).toBeNull();
    expect(await svc.findInitrdFile('brokkr-discovery-../secret.img')).toBeNull();
  });
});

describe('InitrdServingService.scheduleDelayedCleanup', () => {
  async function waitForGone(path: string, deadlineMs = 5000): Promise<boolean> {
    const start = Date.now();
    for (;;) {
      try {
        await stat(path);
      } catch {
        return true;
      }
      if (Date.now() - start > deadlineMs) return false;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }

  it('unlinks the target after the delay elapses', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cleanup-real-'));
    const target = join(dir, 'doomed.img');
    await writeFile(target, Buffer.from('x'));

    const svc = new InitrdServingService('t', makeDeps());
    svc.scheduleDelayedCleanup(target, 0);

    expect(await waitForGone(target)).toBe(true);
    await rm(dir, { recursive: true, force: true });
  });

  it('swallows a missing-file error after the delay', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cleanup-missing-'));
    const svc = new InitrdServingService('t', makeDeps());
    svc.scheduleDelayedCleanup(join(dir, 'nope.img'), 0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await rm(dir, { recursive: true, force: true });
  });
});

describe('createInitrdServingService', () => {
  it('returns an InitrdServingService instance', async () => {
    await mkTmpBuildsDir('factory');
    const svc = await createInitrdServingService('job-xyz', makeDeps());
    expect(svc).toBeInstanceOf(InitrdServingService);
  });
});

describe('InitrdServingService.buildDeviceInitrdOnDemand — short-circuits', () => {
  it('skips lock acquisition when the build name is unparseable', async () => {
    await mkTmpBuildsDir('short-bad-name');
    const cache = makeCache();
    const svc = new InitrdServingService('t', makeDeps({ cache }));

    await svc.buildDeviceInitrdOnDemand('brokkr-live.img');

    expect(cache.acquireLock).not.toHaveBeenCalled();
  });

  it('skips lock acquisition when the discovery payload is a non-uuid device id', async () => {
    await mkTmpBuildsDir('short-non-uuid');
    const cache = makeCache();
    const svc = new InitrdServingService('t', makeDeps({ cache }));

    await svc.buildDeviceInitrdOnDemand('brokkr-discovery-notauuid.img');

    expect(cache.acquireLock).not.toHaveBeenCalled();
  });

  it('brokkr-discovery-<NIL>.img is a bounded give-up: no build, no throw', async () => {
    await mkTmpBuildsDir('nil-give-up');
    const getDeviceById = vi.fn(async () => null);
    const buildHydraOsDiscoveryInitrd = vi.fn(async () => undefined);
    const svc = new InitrdServingService('t', makeDeps({ getDeviceById, buildHydraOsDiscoveryInitrd }));

    await svc.buildDeviceInitrdOnDemand(`brokkr-discovery-${NIL_DEVICE_ID}.img`);

    expect(buildHydraOsDiscoveryInitrd).not.toHaveBeenCalled();
    expect(getDeviceById).not.toHaveBeenCalled();
  });
});

describe('InitrdServingService.buildDeviceInitrdOnDemand — discovery initrd cache', () => {
  const deviceUuid = 'abcdef00-1111-2222-3333-444455556666';
  const buildName = `brokkr-discovery-${deviceUuid}.img`;

  async function runDiscoveryBuild(cache: FakeCache, builds: string): Promise<Mock<(...args: any[]) => any>> {
    const buildDiscovery = vi.fn(async () => {
      await mkdir(builds, { recursive: true });
      await writeFile(join(builds, buildName), Buffer.from('img-bytes'));
    });
    const svc = new InitrdServingService(
      't',
      makeDeps({
        cache,
        getDeviceById: async () => ({ id: deviceUuid, netplan: 'x' }),
        buildHydraOsDiscoveryInitrd: buildDiscovery,
      }),
    );
    await svc.buildDeviceInitrdOnDemand(buildName);
    return buildDiscovery;
  }

  it('caches the discovery initrd after building it', async () => {
    const builds = await mkTmpBuildsDir('discovery-cache');
    const cache = makeCache();
    const buildDiscovery = await runDiscoveryBuild(cache, builds);
    expect(buildDiscovery).toHaveBeenCalledOnce();
    expect(cache.set).toHaveBeenCalledOnce();
    expect(cache.set.mock.calls[0]?.[0]).toMatch(new RegExp(`^device:${deviceUuid}:initrd:brokkr-discovery:`));
  });

  it('caches nothing and releases the lock when the build fails, so the next request builds again', async () => {
    const builds = await mkTmpBuildsDir('discovery-build-retry');
    const cache = makeCache();
    const buildDiscovery = vi
      .fn()
      .mockRejectedValueOnce(new Error('no zone controller for agent.yaml'))
      .mockImplementationOnce(async () => {
        await mkdir(builds, { recursive: true });
        await writeFile(join(builds, buildName), Buffer.from('img-bytes'));
      });
    const svc = new InitrdServingService(
      't',
      makeDeps({
        cache,
        getDeviceById: async () => ({ id: deviceUuid, netplan: 'x' }),
        buildHydraOsDiscoveryInitrd: buildDiscovery,
      }),
    );

    expect(await svc.buildDeviceInitrdOnDemand(buildName)).toEqual({ ready: false, grant: null });
    expect(cache.set).not.toHaveBeenCalled();
    expect(cache.releaseLock).toHaveBeenCalledOnce();

    expect(await svc.buildDeviceInitrdOnDemand(buildName)).toEqual({ ready: true, grant: null });
    expect(buildDiscovery).toHaveBeenCalledTimes(2);
    expect(cache.set).toHaveBeenCalledOnce();
  });

  it('serves the cached discovery initrd without rebuilding', async () => {
    const builds = await mkTmpBuildsDir('discovery-cache-hit');
    const cache = makeCache({ get: vi.fn(async () => Buffer.from('cached-bytes').toString('base64')) });
    const buildDiscovery = await runDiscoveryBuild(cache, builds);
    expect(buildDiscovery).not.toHaveBeenCalled();
    expect(cache.acquireLock).not.toHaveBeenCalled();
    expect((await stat(join(builds, buildName))).size).toBe('cached-bytes'.length);
  });

  it('serves the discovery initrd another instance built while this one waited on the lock', async () => {
    const builds = await mkTmpBuildsDir('discovery-cache-after-wait');
    let reads = 0;
    const cache = makeCache({
      acquireLock: vi.fn(async () => null),
      get: vi.fn(async (key: string) => {
        if (key.endsWith(':rescue:ssh_pub_keys')) return null;
        return ++reads === 1 ? null : Buffer.from('peer-bytes').toString('base64');
      }),
    });
    const buildDiscovery = await runDiscoveryBuild(cache, builds);
    expect(cache.waitForLockRelease).toHaveBeenCalledOnce();
    expect(buildDiscovery).not.toHaveBeenCalled();
    expect((await stat(join(builds, buildName))).size).toBe('peer-bytes'.length);
  });
});

describe('InitrdServingService.buildDeviceInitrdOnDemand — netplan change', () => {
  const deviceUuid = 'abcdef00-1111-2222-3333-999955556666';
  const buildName = `brokkr-discovery-${deviceUuid}.img`;

  it.each([
    ['a plain image', false, null],
    ['a bootstrap image', true, null],
    ['a rescue image', false, 'brokkr-live'],
  ])('rebuilds %s after the netplan changes and reuses it while unchanged', async (_label, agentBootstrap, rescueOs) => {
    const builds = await mkTmpBuildsDir('netplan-change');
    const store = new Map<string, string>([[`device:${deviceUuid}:rescue:ssh_pub_keys`, 'ssh-ed25519 AAAADEPLOY r@h']]);
    const cache = makeCache({
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      set: vi.fn(async (key: string, value: string) => store.set(key, value)),
    });
    let netplan = 'nameservers: [1.1.1.1]';
    const build = vi.fn(async () => {
      await mkdir(builds, { recursive: true });
      await writeFile(join(builds, buildName), netplan);
    });
    const svc = new InitrdServingService(
      't',
      makeDeps({
        cache,
        agentBootstrap,
        getDeviceById: async () => ({ id: deviceUuid, netplan, rescue_os: rescueOs }),
        buildHydraOsDiscoveryInitrd: build,
      }),
    );
    const serve = async () => {
      expect((await svc.buildDeviceInitrdOnDemand(buildName)).ready).toBe(true);
      return readFile(join(builds, buildName), 'utf8');
    };

    expect(await serve()).toBe('nameservers: [1.1.1.1]');
    expect(await serve()).toBe('nameservers: [1.1.1.1]');
    expect(build).toHaveBeenCalledTimes(1);

    netplan = 'nameservers: [9.9.9.9]';

    expect(await serve()).toBe('nameservers: [9.9.9.9]');
    expect(await serve()).toBe('nameservers: [9.9.9.9]');
    expect(build).toHaveBeenCalledTimes(2);
  });
});

describe('InitrdServingService.buildDeviceInitrdOnDemand — client_ip threading', () => {
  it('forwards client_ip + output_name to the discovery builder on a UUID-keyed build', async () => {
    const deviceUuid = 'abcdef00-1111-2222-3333-444455556666';
    await mkTmpBuildsDir('client-ip');

    const cache = makeCache();
    const buildDiscovery = vi.fn();
    const svc = new InitrdServingService(
      't',
      makeDeps({
        cache,
        getDeviceById: async () => ({ id: deviceUuid, netplan: 'x' }),
        buildHydraOsDiscoveryInitrd: buildDiscovery,
      }),
    );

    await svc.buildDeviceInitrdOnDemand(`brokkr-discovery-${deviceUuid}.img`, '172.16.8.10');

    expect(buildDiscovery).toHaveBeenCalledOnce();
    const args = buildDiscovery.mock.calls[0];
    expect(args?.[3]).toBe(`brokkr-discovery-${deviceUuid}.img`);
    expect(args?.[4]).toBe('172.16.8.10');
  });

  it('acquires the build lock with a TTL above the worst-case build budget', async () => {
    const deviceUuid = 'abcdef00-1111-2222-3333-444455556666';
    await mkTmpBuildsDir('lock-ttl');

    const cache = makeCache();
    const svc = new InitrdServingService(
      't',
      makeDeps({
        cache,
        getDeviceById: async () => ({ id: deviceUuid, netplan: 'x' }),
        buildHydraOsDiscoveryInitrd: vi.fn(),
      }),
    );

    await svc.buildDeviceInitrdOnDemand(`brokkr-discovery-${deviceUuid}.img`);

    expect(cache.acquireLock.mock.calls[0]?.[1]).toBeGreaterThan(600);
  });
});

describe('InitrdServingService.buildDeviceInitrdOnDemand — MAC-keyed fact resolution', () => {
  it('sources facts from a placeholder device_record atom and skips discovery:pending', async () => {
    await mkTmpBuildsDir('placeholder-facts');

    const cache = makeCache();
    const placeholder = {
      id: '22222222-2222-2222-2222-222222222222',
      is_placeholder: true,
      status: 'inventory',
      role: 'discovered-hosts',
    };
    const buildDiscovery = vi.fn();
    const svc = new InitrdServingService(
      't',
      makeDeps({
        cache,
        resolveDeviceRecordByMac: async () =>
          placeholder as unknown as Awaited<ReturnType<InitrdServingDeps['resolveDeviceRecordByMac']>>,
        buildHydraOsDiscoveryInitrd: buildDiscovery,
      }),
    );

    await svc.buildDeviceInitrdOnDemand('brokkr-discovery-mac-aabbccddeeff.img');

    expect(cache.hgetall).not.toHaveBeenCalled();
    expect(buildDiscovery).toHaveBeenCalledOnce();
    const args = buildDiscovery.mock.calls[0];
    const deviceData = args?.[2] as Record<string, unknown>;
    expect(deviceData.status).toBe('inventory');
    expect(deviceData.role).toBe('discovered-hosts');
    expect(deviceData.id).toBe(NIL_DEVICE_ID);
    expect(deviceData.mac).toBe('aa:bb:cc:dd:ee:ff');
    expect(args?.[3]).toBe('brokkr-discovery-mac-aabbccddeeff.img');
  });

  it('falls back to discovery:pending facts when no placeholder record resolves', async () => {
    await mkTmpBuildsDir('pending-facts');

    const cache = makeCache({
      hgetall: vi.fn(async () => ({ manufacturer: 'Dell', serial: 'ABC123' })),
    });
    const buildDiscovery = vi.fn();
    const svc = new InitrdServingService(
      't',
      makeDeps({
        cache,
        resolveDeviceRecordByMac: async () => null,
        buildHydraOsDiscoveryInitrd: buildDiscovery,
      }),
    );

    await svc.buildDeviceInitrdOnDemand('brokkr-discovery-mac-aabbccddeeff.img');

    expect(cache.hgetall).toHaveBeenCalledOnce();
    expect(buildDiscovery).toHaveBeenCalledOnce();
    const args = buildDiscovery.mock.calls[0];
    const deviceData = args?.[2] as Record<string, unknown>;
    expect(deviceData.manufacturer).toBe('Dell');
    expect(deviceData.serial).toBe('ABC123');
    expect(deviceData.id).toBe(NIL_DEVICE_ID);
    expect(deviceData.mac).toBe('aa:bb:cc:dd:ee:ff');
  });

  it('aborts without building when neither a placeholder record nor discovery:pending facts are found', async () => {
    await mkTmpBuildsDir('no-facts');

    const cache = makeCache({ hgetall: vi.fn(async () => ({})) });
    const buildDiscovery = vi.fn();
    const svc = new InitrdServingService(
      't',
      makeDeps({
        cache,
        resolveDeviceRecordByMac: async () => null,
        buildHydraOsDiscoveryInitrd: buildDiscovery,
      }),
    );

    await svc.buildDeviceInitrdOnDemand('brokkr-discovery-mac-aabbccddeeff.img');

    expect(buildDiscovery).not.toHaveBeenCalled();
  });
});

describe('InitrdServingService.buildDeviceInitrdOnDemand — deployment keys on the live initrd', () => {
  const deviceUuid = 'abcdef00-1111-2222-3333-777755556666';
  const buildName = `brokkr-discovery-${deviceUuid}.img`;

  const rescueKeyAtom = `device:${deviceUuid}:rescue:ssh_pub_keys`;

  async function runBuild(rescueKeys: string | null, builds: string, record: Record<string, unknown> | null) {
    const cache = makeCache({
      get: vi.fn(async (key: string) => (key === rescueKeyAtom ? rescueKeys : null)),
    });
    const getDeviceById = vi.fn<InitrdServingDeps['getDeviceById']>(async () => record);
    const buildDiscovery = vi.fn<InitrdServingDeps['buildHydraOsDiscoveryInitrd']>(async () => {
      await mkdir(builds, { recursive: true });
      await writeFile(join(builds, buildName), Buffer.from('img-bytes'));
    });
    const svc = new InitrdServingService(
      't',
      makeDeps({ cache, getDeviceById, buildHydraOsDiscoveryInitrd: buildDiscovery }),
    );
    await svc.buildDeviceInitrdOnDemand(buildName);
    return { cache, getDeviceById, buildDiscovery };
  }

  function readKeys(cache: FakeCache): string[] {
    return cache.get.mock.calls.map((call) => String(call[0]));
  }

  it('passes the deployment keys to the builder and keys the cache on their digest on a live os rescue', async () => {
    const builds = await mkTmpBuildsDir('rescue-keys');
    const { cache, getDeviceById, buildDiscovery } = await runBuild('ssh-ed25519 AAAADEPLOY renter@host', builds, {
      id: deviceUuid,
      rescue_os: 'brokkr-live',
    });

    expect(getDeviceById).toHaveBeenCalledOnce();
    expect(buildDiscovery.mock.calls[0]?.[5]).toBe('ssh-ed25519 AAAADEPLOY renter@host');
    expect(cache.set.mock.calls[0]?.[0]).toMatch(
      new RegExp(`^device:${deviceUuid}:initrd:brokkr-discovery:[^:]+:rescue-[0-9a-f]{16}$`),
    );
  });

  it('passes the empty key list and keys the cache on its digest on a renter rescue without keys', async () => {
    const builds = await mkTmpBuildsDir('rescue-empty-keys');
    const { cache, buildDiscovery } = await runBuild('', builds, { id: deviceUuid, rescue_os: 'brokkr-live' });

    expect(buildDiscovery.mock.calls[0]?.[5]).toBe('');
    expect(cache.set.mock.calls[0]?.[0]).toMatch(
      new RegExp(`^device:${deviceUuid}:initrd:brokkr-discovery:[^:]+:rescue-[0-9a-f]{16}$`),
    );
  });

  it('builds without keys and without a rescue suffix when the rescue record is absent', async () => {
    const builds = await mkTmpBuildsDir('rescue-no-keys');
    const { cache, buildDiscovery } = await runBuild(null, builds, { id: deviceUuid, rescue_os: 'brokkr-live' });

    expect(buildDiscovery.mock.calls[0]?.[5]).toBeNull();
    expect(cache.set.mock.calls[0]?.[0]).not.toContain(':rescue-');
  });

  it.each([
    ['the lifecycle marker', 'brokkr-discovery'],
    ['no rescue', null],
    ['an unknown slug', 'ubuntu-rescue-os'],
  ])('leaves a key atom unread and the cache key unsuffixed for %s', async (_label, rescueOs) => {
    const builds = await mkTmpBuildsDir('rescue-not-live');
    const { cache, buildDiscovery } = await runBuild('ssh-ed25519 AAAADEPLOY renter@host', builds, {
      id: deviceUuid,
      rescue_os: rescueOs,
    });

    expect(readKeys(cache)).not.toContain(rescueKeyAtom);
    expect(buildDiscovery.mock.calls[0]?.[5]).toBeNull();
    expect(cache.set.mock.calls[0]?.[0]).not.toContain(':rescue-');
  });

  it('leaves a key atom unread and the cache key unsuffixed when the device record is missing', async () => {
    const builds = await mkTmpBuildsDir('rescue-no-record');
    const { cache, buildDiscovery } = await runBuild('ssh-ed25519 AAAADEPLOY renter@host', builds, null);

    expect(readKeys(cache)).not.toContain(rescueKeyAtom);
    expect(readKeys(cache).some((key) => key.includes(':rescue-'))).toBe(false);
    expect(buildDiscovery).not.toHaveBeenCalled();
  });
});

describe('InitrdServingService.buildDeviceInitrdOnDemand — agent bootstrap grant', () => {
  const deviceUuid = 'abcdef00-1111-2222-3333-888855556666';
  const buildName = `brokkr-discovery-${deviceUuid}.img`;
  const rescueKeyAtom = `device:${deviceUuid}:rescue:ssh_pub_keys`;

  function writingBuilder(builds: string, name: string): InitrdServingDeps['buildHydraOsDiscoveryInitrd'] {
    return vi.fn<InitrdServingDeps['buildHydraOsDiscoveryInitrd']>(async () => {
      await mkdir(builds, { recursive: true });
      await writeFile(join(builds, name), Buffer.from('img-bytes'));
    });
  }

  it('returns a device grant and keys the cache apart for a token-less device image', async () => {
    const builds = await mkTmpBuildsDir('bootstrap-device');
    const cache = makeCache();
    const svc = new InitrdServingService(
      't',
      makeDeps({
        cache,
        agentBootstrap: true,
        getDeviceById: async () => ({ id: deviceUuid }),
        buildHydraOsDiscoveryInitrd: writingBuilder(builds, buildName),
      }),
    );

    expect(await svc.buildDeviceInitrdOnDemand(buildName)).toEqual({
      ready: true,
      grant: { grants: 'device', subjectId: deviceUuid },
    });
    expect(cache.set.mock.calls[0]?.[0]).toMatch(
      new RegExp(`^device:${deviceUuid}:initrd:brokkr-discovery:[^:]+:bootstrap$`),
    );
  });

  it('returns a discovery grant keyed on the colon MAC for a MAC-keyed image', async () => {
    const builds = await mkTmpBuildsDir('bootstrap-mac');
    const name = 'brokkr-discovery-mac-aabbccddeeff.img';
    const svc = new InitrdServingService(
      't',
      makeDeps({
        agentBootstrap: true,
        cache: makeCache({ hgetall: vi.fn(async () => ({ serial: 'S1' })) }),
        buildHydraOsDiscoveryInitrd: writingBuilder(builds, name),
      }),
    );

    expect(await svc.buildDeviceInitrdOnDemand(name)).toEqual({
      ready: true,
      grant: { grants: 'discovery', subjectId: 'aa:bb:cc:dd:ee:ff' },
    });
  });

  it('returns the grant when serving a cached image without rebuilding', async () => {
    await mkTmpBuildsDir('bootstrap-cache-hit');
    const cache = makeCache({ get: vi.fn(async () => Buffer.from('cached').toString('base64')) });
    const build = vi.fn();
    const svc = new InitrdServingService(
      't',
      makeDeps({
        cache,
        agentBootstrap: true,
        getDeviceById: async () => ({ id: deviceUuid }),
        buildHydraOsDiscoveryInitrd: build,
      }),
    );

    expect(await svc.buildDeviceInitrdOnDemand(buildName)).toEqual({
      ready: true,
      grant: { grants: 'device', subjectId: deviceUuid },
    });
    expect(build).not.toHaveBeenCalled();
    expect(String(cache.get.mock.calls.at(-1)?.[0])).toMatch(/:bootstrap$/);
  });

  it('returns no grant for a rescue image', async () => {
    const builds = await mkTmpBuildsDir('bootstrap-rescue');
    const cache = makeCache({
      get: vi.fn(async (key: string) => (key === rescueKeyAtom ? 'ssh-ed25519 AAAADEPLOY renter@host' : null)),
    });
    const svc = new InitrdServingService(
      't',
      makeDeps({
        cache,
        agentBootstrap: true,
        getDeviceById: async () => ({ id: deviceUuid, rescue_os: 'brokkr-live' }),
        buildHydraOsDiscoveryInitrd: writingBuilder(builds, buildName),
      }),
    );

    expect(await svc.buildDeviceInitrdOnDemand(buildName)).toEqual({ ready: true, grant: null });
    expect(cache.set.mock.calls[0]?.[0]).not.toContain(':bootstrap');
  });

  it('returns no grant and keeps the cache key when the flag is off', async () => {
    const builds = await mkTmpBuildsDir('bootstrap-off');
    const cache = makeCache();
    const svc = new InitrdServingService(
      't',
      makeDeps({
        cache,
        getDeviceById: async () => ({ id: deviceUuid }),
        buildHydraOsDiscoveryInitrd: writingBuilder(builds, buildName),
      }),
    );

    expect(await svc.buildDeviceInitrdOnDemand(buildName)).toEqual({ ready: true, grant: null });
    expect(cache.set.mock.calls[0]?.[0]).not.toContain(':bootstrap');
  });

  it('reports not ready when the device record is missing', async () => {
    await mkTmpBuildsDir('bootstrap-no-device');
    const svc = new InitrdServingService(
      't',
      makeDeps({ agentBootstrap: true, getDeviceById: async () => null, buildHydraOsDiscoveryInitrd: vi.fn() }),
    );

    expect(await svc.buildDeviceInitrdOnDemand(buildName)).toEqual({ ready: false, grant: null });
  });

  it('reports not ready when the builder runs but writes no image', async () => {
    await mkTmpBuildsDir('bootstrap-no-file');
    const build = vi.fn(async () => undefined);
    const svc = new InitrdServingService(
      't',
      makeDeps({
        agentBootstrap: true,
        getDeviceById: async () => ({ id: deviceUuid }),
        buildHydraOsDiscoveryInitrd: build,
      }),
    );

    expect(await svc.buildDeviceInitrdOnDemand(buildName)).toEqual({ ready: false, grant: null });
    expect(build).toHaveBeenCalledTimes(1);
  });
});
