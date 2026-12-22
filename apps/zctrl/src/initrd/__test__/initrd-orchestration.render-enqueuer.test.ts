import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { AgentTokenService } from '../../auth/agent-token.service.js';
import type { RedisService } from '../../common/redis/redis.service.js';
import type { EnqueueRenderRequest, EnqueueRenderRequestParams } from '../../device-record/atom/atom-fetcher.js';
import { DeviceRecordService } from '../../device-record/device-record.service.js';
import type { NetplanAtomService } from '../../zctrl-network/netplan-atom.service.js';
import type { ZctrlIpResolutionService } from '../../zctrl-network/zctrl-ip-resolution.service.js';
import { InitrdOrchestrationService } from '../initrd-orchestration.service.js';

function makeColdCache(): RedisService {
  return {
    get: vi.fn(async (_key: string, _jobId?: string) => null),
    delete: vi.fn(async (_key: string, _jobId?: string) => 1),
  } as unknown as RedisService;
}

describe('InitrdOrchestrationService — render enqueuer wiring', () => {
  it('invokes the injected enqueuer when atomFetcher.getAtom hits a cold cache', async () => {
    const cache = makeColdCache();
    const enqueueRenderRequest: EnqueueRenderRequest = vi.fn(async (_p: EnqueueRenderRequestParams) => false);

    const service = new InitrdOrchestrationService(
      cache,
      {} as DeviceRecordService,
      {} as NetplanAtomService,
      {} as ZctrlIpResolutionService,
      {} as AgentTokenService,
      enqueueRenderRequest,
    );

    const fetcher = (
      service as unknown as {
        atomFetcher(): import('../../devices/device.service.js').AtomFetcherLike;
      }
    ).atomFetcher();

    const recordSchema = z.object({}).passthrough();
    const result = await fetcher.getAtom({
      domain: 'device_record',
      entityId: 'device-2',
      atomKey: 'device:record:device-2',
      valueSchema: recordSchema,
      jobId: 'test-job',
    });

    expect(result).toBeNull();
    expect(enqueueRenderRequest).toHaveBeenCalledTimes(1);
    const call = vi.mocked(enqueueRenderRequest).mock.calls[0][0];
    expect(call.domain).toBe('device_record');
    expect(call.entityId).toBe('device-2');
  });
});

describe('InitrdOrchestrationService.resolveDownloadByPath — path-traversal guard', () => {
  function makeService(): InitrdOrchestrationService {
    return new InitrdOrchestrationService(
      makeColdCache(),
      {} as DeviceRecordService,
      {} as NetplanAtomService,
      {} as ZctrlIpResolutionService,
      {} as AgentTokenService,
      vi.fn(async () => false),
    );
  }

  it('rejects a percent-decoded traversal name as invalid before touching the serving service', async () => {
    const service = makeService();
    const createSpy = vi.spyOn(service, 'createServingService');

    const result = await service.resolveDownloadByPath('job', 'brokkr-discovery-../../secret.img', '10.0.0.1');

    expect(result).toEqual({
      initrdFile: null,
      scheduleCleanup: false,
      secretBearing: false,
      invalidBuildName: true,
      appendix: null,
    });
    expect(createSpy).not.toHaveBeenCalled();
  });
});

describe('InitrdOrchestrationService.resolveDefaultDownload — per-device images', () => {
  afterEach(() => {
    delete process.env.BRIDGE_DEVICE_BINDING_MODE;
  });

  it.each(['observe', 'enforce'])('never serves a per-device image on the query route (%s mode)', async (mode) => {
    process.env.BRIDGE_DEVICE_BINDING_MODE = mode;
    const service = new InitrdOrchestrationService(
      makeColdCache(),
      {} as DeviceRecordService,
      {} as NetplanAtomService,
      {} as ZctrlIpResolutionService,
      {} as AgentTokenService,
      vi.fn(async () => false),
    );
    const findInitrdFile = vi.fn(async (name: string | null) => `/tmp/${name ?? 'brokkr-live.img'}`);
    vi.spyOn(service, 'createServingService').mockResolvedValue({ findInitrdFile } as never);

    for (const name of [
      'brokkr-discovery-11111111-1111-1111-1111-111111111111.img',
      'brokkr-discovery-mac-aabbccddeeff.img',
    ]) {
      expect((await service.resolveDefaultDownload('job', name)).initrdFile).toBeNull();
    }
    expect(findInitrdFile).not.toHaveBeenCalled();
  });
});

describe('InitrdOrchestrationService.resolveDownloadByPath — C2 device-ownership guard', () => {
  beforeEach(() => {
    process.env.BRIDGE_DEVICE_BINDING_MODE = 'enforce';
  });
  afterEach(() => {
    delete process.env.BRIDGE_DEVICE_BINDING_MODE;
  });

  const NETPLAN = 'network:\n  ethernets:\n    eth0:\n      addresses:\n        - 10.0.0.5/24\n';
  const UUID_BUILD = 'brokkr-discovery-11111111-1111-1111-1111-111111111111.img';
  const DEVICE_ID = '11111111-1111-1111-1111-111111111111';
  const LIVE_INTENT = { kind: 'provision', plan_id: 'plan-1', not_after: new Date(Date.now() + 3_600_000).toISOString() };

  function recordCache(value: Record<string, unknown>): Partial<RedisService> {
    const envelope = JSON.stringify({
      status: 'ok',
      value,
      written_at: Math.floor(Date.now() / 1000),
      request_id: null,
    });
    return { get: vi.fn(async (key: string) => (key === `device:${DEVICE_ID}:device_record` ? envelope : null)) };
  }

  function makeService(overrides: {
    deviceRecord?: Partial<DeviceRecordService>;
    netplanAtom?: Partial<NetplanAtomService>;
    cache?: Partial<RedisService>;
    enqueue?: EnqueueRenderRequest;
  }): InitrdOrchestrationService {
    const cache = (overrides.cache ?? makeColdCache()) as RedisService;
    const enqueue = overrides.enqueue ?? vi.fn(async () => false);
    return new InitrdOrchestrationService(
      cache,
      (overrides.deviceRecord ?? new DeviceRecordService(cache, enqueue)) as DeviceRecordService,
      (overrides.netplanAtom ?? {}) as NetplanAtomService,
      {} as ZctrlIpResolutionService,
      {} as AgentTokenService,
      enqueue,
    );
  }

  function hubThatPublishes(value: Record<string, unknown>): {
    cache: Partial<RedisService>;
    enqueue: ReturnType<typeof vi.fn<EnqueueRenderRequest>>;
  } {
    const published = recordCache(value);
    let answered = false;
    return {
      cache: { get: vi.fn(async (key: string, jobId?: string) => (answered ? published.get!(key, jobId) : null)) },
      enqueue: vi.fn<EnqueueRenderRequest>(async (request) => {
        answered = request.domain === 'device_record' && request.entityId === DEVICE_ID;
        return true;
      }),
    };
  }

  function stubServing(service: InitrdOrchestrationService): ReturnType<typeof vi.fn> {
    const build = vi.fn(async () => ({ ready: true, grant: null }));
    vi.spyOn(service, 'createServingService').mockResolvedValue({
      buildDeviceInitrdOnDemand: build,
      findInitrdFile: vi.fn(async () => '/tmp/out.img'),
      scheduleDelayedCleanup: vi.fn(() => undefined),
    } as never);
    return build;
  }

  it('serves a per-device image when the client IP is one of the device addresses', async () => {
    const service = makeService({
      netplanAtom: { getLiveNetplan: vi.fn(async () => NETPLAN) },
      cache: recordCache({ id: DEVICE_ID, bootIntent: LIVE_INTENT }),
    });
    const build = stubServing(service);

    const result = await service.resolveDownloadByPath('job', UUID_BUILD, '10.0.0.5');

    expect(build).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      initrdFile: '/tmp/out.img',
      scheduleCleanup: true,
      secretBearing: true,
      invalidBuildName: false,
      appendix: null,
    });
  });

  it('serves a bound device whose record has no boot intent key', async () => {
    const service = makeService({
      netplanAtom: { getLiveNetplan: vi.fn(async () => NETPLAN) },
      cache: recordCache({ id: DEVICE_ID }),
    });
    const build = stubServing(service);

    const result = await service.resolveDownloadByPath('job', UUID_BUILD, '10.0.0.5');

    expect(build).toHaveBeenCalledTimes(1);
    expect(result.initrdFile).toBe('/tmp/out.img');
  });

  it('serves a bound device whose missing record the hub publishes on request', async () => {
    const { cache, enqueue } = hubThatPublishes({ id: DEVICE_ID, bootIntent: LIVE_INTENT });
    const service = makeService({ netplanAtom: { getLiveNetplan: vi.fn(async () => NETPLAN) }, cache, enqueue });
    const build = stubServing(service);

    const result = await service.resolveDownloadByPath('job', UUID_BUILD, '10.0.0.5');

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(build).toHaveBeenCalledTimes(1);
    expect(result.initrdFile).toBe('/tmp/out.img');
  });

  it('refuses a bound device when the record that the hub publishes on request expects no boot', async () => {
    const { cache, enqueue } = hubThatPublishes({ id: DEVICE_ID, bootIntent: null });
    const service = makeService({ netplanAtom: { getLiveNetplan: vi.fn(async () => NETPLAN) }, cache, enqueue });
    const build = stubServing(service);

    const result = await service.resolveDownloadByPath('job', UUID_BUILD, '10.0.0.5');

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(build).not.toHaveBeenCalled();
    expect(result.initrdFile).toBeNull();
  });

  it('refuses a bound device whose record the hub does not publish', async () => {
    const enqueue = vi.fn<EnqueueRenderRequest>(async () => false);
    const service = makeService({ netplanAtom: { getLiveNetplan: vi.fn(async () => NETPLAN) }, enqueue });
    const build = stubServing(service);

    const result = await service.resolveDownloadByPath('job', UUID_BUILD, '10.0.0.5');

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(build).not.toHaveBeenCalled();
    expect(result.initrdFile).toBeNull();
  });

  it('refuses a bound device when the hub expects no boot', async () => {
    const service = makeService({
      netplanAtom: { getLiveNetplan: vi.fn(async () => NETPLAN) },
      cache: recordCache({ id: DEVICE_ID, bootIntent: null }),
    });
    const build = stubServing(service);

    const result = await service.resolveDownloadByPath('job', UUID_BUILD, '10.0.0.5');

    expect(build).not.toHaveBeenCalled();
    expect(result.initrdFile).toBeNull();
  });

  it('rejects (404, no build) when the client IP is not an address of the requested device', async () => {
    const enqueue = vi.fn<EnqueueRenderRequest>(async () => false);
    const service = makeService({ netplanAtom: { getLiveNetplan: vi.fn(async () => NETPLAN) }, enqueue });
    const build = stubServing(service);

    const result = await service.resolveDownloadByPath('job', UUID_BUILD, '10.0.0.9');

    expect(enqueue).not.toHaveBeenCalled();
    expect(build).not.toHaveBeenCalled();
    expect(result).toEqual({
      initrdFile: null,
      scheduleCleanup: false,
      secretBearing: false,
      invalidBuildName: false,
      appendix: null,
    });
  });

  it('rejects when the client IP is empty', async () => {
    const service = makeService({ netplanAtom: { getLiveNetplan: vi.fn(async () => NETPLAN) } });
    const build = stubServing(service);

    const result = await service.resolveDownloadByPath('job', UUID_BUILD, '');

    expect(build).not.toHaveBeenCalled();
    expect(result.initrdFile).toBeNull();
  });

  // The first-boot case the netplan-only version got wrong: a never-seen device has no record and no
  // netplan, only the DHCP lease the zone controller itself issued. That lease is the proof.
  it('serves a MAC-keyed build to the holder of that MAC lease, with no device record', async () => {
    const leaseJson = JSON.stringify({
      ip: '10.0.0.5',
      mac: 'aa:bb:cc:dd:ee:ff',
      hostname: null,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const resolveByPointerOnly = vi.fn(async () => 'UNKNOWN');
    const service = makeService({
      cache: { get: vi.fn(async (key: string) => (key === 'dhcp:lease:10.0.0.5' ? leaseJson : null)) },
      deviceRecord: { resolveByPointerOnly } as unknown as Partial<DeviceRecordService>,
    });
    const build = stubServing(service);

    const result = await service.resolveDownloadByPath('job', 'brokkr-discovery-mac-aabbccddeeff.img', '10.0.0.5');

    expect(build).toHaveBeenCalledTimes(1);
    expect(result.initrdFile).toBe('/tmp/out.img');
  });

  it('refuses a discovery name that names no device, without building', async () => {
    const service = makeService({ netplanAtom: { getLiveNetplan: vi.fn(async () => NETPLAN) } });
    const build = stubServing(service);

    const result = await service.resolveDownloadByPath('job', 'brokkr-discovery-mac-zzbbccddeeff.img', '10.0.0.5');

    expect(build).not.toHaveBeenCalled();
    expect(result.initrdFile).toBeNull();
  });

  it('refuses a MAC-keyed build when the caller holds a lease for a different MAC', async () => {
    const leaseJson = JSON.stringify({
      ip: '10.0.0.5',
      mac: '11:22:33:44:55:66',
      hostname: null,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const service = makeService({
      cache: { get: vi.fn(async (key: string) => (key === 'dhcp:lease:10.0.0.5' ? leaseJson : null)) },
    });
    const build = stubServing(service);

    const result = await service.resolveDownloadByPath('job', 'brokkr-discovery-mac-aabbccddeeff.img', '10.0.0.5');

    expect(build).not.toHaveBeenCalled();
    expect(result.initrdFile).toBeNull();
  });
});
