// Pins the arguments the production ATOM_FETCHER factory hands getAtom when the global NetplanAtomService fetches a netplan.
// Boots AppModule with no ATOM_FETCHER override; only getAtom is replaced, by a recorder that returns null.
import { ModulesContainer } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { AppModule } from '../app.module.js';
import { netplanConfig } from '../common/redis/hub-wire-keys.js';
import { RedisService } from '../common/redis/redis.service.js';
import { BULLMQ_RENDER_REQUEST_ENQUEUER } from '../composition/composition-tokens.js';
import type { GetAtomOptions } from '../device-record/atom/atom-fetcher.js';
import { netplanAtomSchema } from '../device-record/netplan/netplan.schema.js';
import { getLeaderConfig } from '../leader-election/leader-election.config.js';
import { NetplanAtomService } from '../zctrl-network/netplan-atom.service.js';
import { ZctrlNetworkModule } from '../zctrl-network/zctrl-network.module.js';

import { withEnv } from './env-guard.js';

const recorder = vi.hoisted(() => {
  const state: { calls: GetAtomOptions<unknown>[]; previousHostname: string | undefined; hostname: string } = {
    calls: [],
    previousHostname: process.env.BRIDGE_HOSTNAME,
    hostname: 'zctrl-pin-host',
  };
  process.env.BRIDGE_HOSTNAME = state.hostname;
  return state;
});

vi.mock('../device-record/atom/atom-fetcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../device-record/atom/atom-fetcher.js')>();
  return {
    ...actual,
    getAtom: async (options: GetAtomOptions<unknown>) => {
      recorder.calls.push(options);
      return null;
    },
  };
});

withEnv('BROKKR_ZONE_ID', '11111111-2222-3333-4444-555555555555');
withEnv('BRIDGE_ORCHESTRATOR_ENABLED', 'true');

const DEVICE_ID = 'abcdef00-1111-2222-3333-444455556666';
const JOB_ID = 'pin-job-9';

describe('production ATOM_FETCHER behind the global NetplanAtomService', () => {
  let moduleRef: TestingModule | null = null;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [await AppModule.withPluginBackends()] }).compile();
  });

  afterAll(async () => {
    await moduleRef?.close();
    moduleRef = null;
    if (recorder.previousHostname === undefined) delete process.env.BRIDGE_HOSTNAME;
    else process.env.BRIDGE_HOSTNAME = recorder.previousHostname;
  });

  function compiled(): TestingModule {
    if (moduleRef === null) throw new Error('AppModule not compiled');
    return moduleRef;
  }

  function globalNetplanAtom(): NetplanAtomService {
    const holders = [...compiled().get(ModulesContainer).values()].filter(
      (module) => module.metatype === ZctrlNetworkModule,
    );
    expect(holders).toHaveLength(1);
    const instance: unknown = holders[0]?.providers.get(NetplanAtomService)?.instance;
    if (!(instance instanceof NetplanAtomService)) throw new Error('ZctrlNetworkModule holds no NetplanAtomService');
    return instance;
  }

  it('passes the leader-config zctrl id, the RedisService, the render enqueuer and the netplan atom request', async () => {
    recorder.calls.length = 0;
    await expect(globalNetplanAtom().getLiveNetplan(DEVICE_ID, { jobId: JOB_ID })).resolves.toBeNull();

    expect(recorder.calls).toHaveLength(1);
    const call = recorder.calls[0];
    if (call === undefined) throw new Error('getAtom was not called');
    expect(call.zctrlId).toBe(getLeaderConfig().instanceId);
    expect(call.zctrlId).toBe(recorder.hostname);
    expect(call.cache).toBe(compiled().get(RedisService, { strict: false }));
    expect(call.enqueueRenderRequest).toBe(compiled().get(BULLMQ_RENDER_REQUEST_ENQUEUER, { strict: false }));
    expect(call.domain).toBe('netplan');
    expect(call.entityId).toBe(DEVICE_ID);
    expect(call.atomKey).toBe(netplanConfig(DEVICE_ID, 'live'));
    expect(call.valueSchema).toBe(netplanAtomSchema);
    expect(call.timeoutS).toBe(300);
    expect(call.jobId).toBe(JOB_ID);
  });
});
