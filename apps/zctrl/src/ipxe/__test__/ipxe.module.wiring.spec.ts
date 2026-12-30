import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';

import { dhcpLease } from '../../common/redis/hub-wire-keys';
import { RedisService } from '../../common/redis/redis.service';
import type { EnqueueRenderRequest } from '../../device-record/atom/atom-fetcher';
import { DeviceRecordService, ResolveOutcome } from '../../device-record/device-record.service';
import { ATOM_FETCHER, type AtomFetcher } from '../../zctrl-network/netplan-atom.service';
import { ZctrlNetworkModule } from '../../zctrl-network/zctrl-network.module';

import { IPXE_CHAIN_CALLER_BINDING, type ChainCallerBindingPort } from '../chain-caller-binding';
import { IPXE_RENDERER } from '../chain.service';
import type { DeployTokenAtomFetcher } from '../ipxe-renderer.service';
import { IpxeModule } from '../ipxe.module';

const stubAtomFetcher: AtomFetcher = { getAtom: async () => null };
const stubRedis = { get: async () => null, delete: async () => 0 } as unknown as RedisService;

@Global()
@Module({
  providers: [
    { provide: ATOM_FETCHER, useValue: stubAtomFetcher },
    { provide: RedisService, useValue: stubRedis },
  ],
  exports: [ATOM_FETCHER, RedisService],
})
class TestInfraModule {}

vi.mock('../../logger/logger.service', () => ({
  logInfo: vi.fn(async () => {}),
  logError: vi.fn(async () => {}),
  logWarning: vi.fn(async () => {}),
  logDebug: vi.fn(async () => {}),
  ContextLogger: class {
    info = vi.fn(async () => {});
    warning = vi.fn(async () => {});
    error = vi.fn(async () => {});
    debug = vi.fn(async () => {});
  },
  getLogger: vi.fn(() => ({
    info: vi.fn(async () => {}),
    warning: vi.fn(async () => {}),
    error: vi.fn(async () => {}),
    debug: vi.fn(async () => {}),
  })),
}));

describe('IpxeModule wiring render-request enqueuer reaches DeviceRecordService', () => {
  it('cold-cache identifier resolution triggers the supplied enqueueRenderRequest', async () => {
    const enqueueRenderRequest = vi.fn<EnqueueRenderRequest>(async () => true);

    const moduleRef = await Test.createTestingModule({
      imports: [TestInfraModule, ZctrlNetworkModule.forRoot(), IpxeModule.forRoot({ enqueueRenderRequest })],
    })
      .overrideProvider(RedisService)
      .useValue(stubRedis)
      .compile();

    const deviceRecord = moduleRef.get(DeviceRecordService);

    const outcome = await deviceRecord.resolveDevice(
      { mac: '00:11:22:33:44:55' },
      { jobId: 'wiring-test-job', timeoutS: 0, pollIntervalS: 0 },
    );

    expect(outcome).toBe(ResolveOutcome.UNKNOWN);
    expect(enqueueRenderRequest).toHaveBeenCalledTimes(1);
    const call = enqueueRenderRequest.mock.calls[0]?.[0];
    expect(call?.domain).toBe('device_record');
    expect(call?.params).toMatchObject({
      identifiers: { mac: '00:11:22:33:44:55' },
    });

    await moduleRef.close();
  });
});

describe('IpxeModule deploy_token fetcher', () => {
  it('skips the fetch without deleting or re-rendering when zone crypto is not loaded', async () => {
    const enqueueRenderRequest = vi.fn<EnqueueRenderRequest>(async () => true);
    const get = vi.fn(async () => null);
    const del = vi.fn(async () => 0);
    const spyRedis = { get, delete: del } as unknown as RedisService;

    const moduleRef = await Test.createTestingModule({
      imports: [TestInfraModule, ZctrlNetworkModule.forRoot(), IpxeModule.forRoot({ enqueueRenderRequest })],
    })
      .overrideProvider(RedisService)
      .useValue(spyRedis)
      .compile();

    const renderer = moduleRef.get<{ getDeployTokenAtom: DeployTokenAtomFetcher }>(IPXE_RENDERER);
    const result = await renderer.getDeployTokenAtom({
      domain: 'deploy_token',
      entityId: 'device-1',
      atomKey: 'device:device-1:deploy_token',
      jobId: 'wiring-test-job',
    });

    expect(result).toBeNull();
    expect(get).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    expect(enqueueRenderRequest).not.toHaveBeenCalled();

    await moduleRef.close();
  });
});

describe('IpxeModule chain caller binding', () => {
  const MAC = '3c:ec:ef:00:00:01';
  const LEASED_IP = '192.168.200.10';
  const lease = JSON.stringify({
    ip: LEASED_IP,
    mac: MAC,
    hostname: null,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });

  async function bindingPort(leasedIp: string): Promise<{ port: ChainCallerBindingPort; close: () => Promise<void> }> {
    const redis = {
      get: async (key: string) => (key === dhcpLease(leasedIp) ? lease : null),
      delete: async () => 0,
    } as unknown as RedisService;
    const moduleRef = await Test.createTestingModule({
      imports: [
        TestInfraModule,
        ZctrlNetworkModule.forRoot(),
        IpxeModule.forRoot({ enqueueRenderRequest: vi.fn<EnqueueRenderRequest>(async () => true) }),
      ],
    })
      .overrideProvider(RedisService)
      .useValue(redis)
      .compile();
    return { port: moduleRef.get<ChainCallerBindingPort>(IPXE_CHAIN_CALLER_BINDING), close: () => moduleRef.close() };
  }

  const query = (clientIp: string) => ({ kind: 'named' as const, route: 'chain' as const, clientIp, mac: MAC, identifiers: { mac: MAC } });

  it('lets through the holder of the lease of the MAC', async () => {
    const { port, close } = await bindingPort(LEASED_IP);
    expect(await port(query(LEASED_IP), 'wiring-test-job')).toEqual({ bound: true, allowed: true });
    await close();
  });

  it('refuses an address that holds no lease', async () => {
    const { port, close } = await bindingPort(LEASED_IP);
    expect(await port(query('192.168.200.77'), 'wiring-test-job')).toEqual({ bound: false, allowed: false });
    await close();
  });

  it('refuses an address of the zone controller itself even when it holds a lease', async () => {
    const { port, close } = await bindingPort('127.0.0.1');
    expect(await port(query('127.0.0.1'), 'wiring-test-job')).toEqual({ bound: false, allowed: false });
    await close();
  });
});
