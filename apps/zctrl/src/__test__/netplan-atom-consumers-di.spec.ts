// Pins which NetplanAtomService singleton the AppModule graph hands the agent upgrade, the provision steps and InitrdNetplanService.
// Boots AppModule like composition-root-integration; createDeviceService is replaced by a probe that calls getLiveNetplan.
import { Global, Module } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type MockInstance } from 'vitest';

import { AppModule } from '../app.module.js';
import { InitrdNetplanService } from '../device-record/netplan/initrd-netplan.service.js';
import { DeployOsStep } from '../provision/steps/deploy-os.step.js';
import { PrepareStorageStep } from '../provision/steps/prepare-storage.step.js';
import { ResolveDeployTargetStep } from '../provision/steps/resolve-deploy-target.step.js';
import type { SagaContext } from '../saga-framework/saga.types.js';
import {
  ATOM_FETCHER,
  NetplanAtomService as ZctrlNetworkNetplanAtomService,
  type AtomFetcher,
} from '../zctrl-network/netplan-atom.service.js';

import { withEnv } from './env-guard.js';

const probe = vi.hoisted(() => {
  class ProbeReached extends Error {}
  const state: {
    deviceId: string;
    getDeviceById: ((deviceId: string) => Promise<unknown>) | null;
    ProbeReached: typeof ProbeReached;
  } = { deviceId: 'probe-device-1', getDeviceById: null, ProbeReached };
  return state;
});

vi.mock('../devices/device.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../devices/device.service.js')>();
  return {
    ...actual,
    createDeviceService: async (jobId: string, deps: Parameters<typeof actual.createDeviceService>[1]) => {
      await deps.getLiveNetplan(probe.deviceId, jobId);
      throw new probe.ProbeReached();
    },
  };
});

vi.mock('../composition/grpc-server-factory.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../composition/grpc-server-factory.js')>();
  return {
    ...actual,
    buildAgentUpgradeService: (collaborators: Parameters<typeof actual.buildAgentUpgradeService>[0]) => {
      probe.getDeviceById = (deviceId) => collaborators.deviceService.getDeviceById(deviceId);
      return actual.buildAgentUpgradeService(collaborators);
    },
  };
});

withEnv('BROKKR_ZONE_ID', '11111111-2222-3333-4444-555555555555');
withEnv('BRIDGE_ORCHESTRATOR_ENABLED', 'true');

const EXPECTED_HOLDER = 'zctrl-network';
const JOB_ID = 'probe-job-1';

const stubAtomFetcher: AtomFetcher = {
  getAtom: async () => null,
};

@Global()
@Module({
  providers: [{ provide: ATOM_FETCHER, useValue: stubAtomFetcher }],
  exports: [ATOM_FETCHER],
})
class AtomFetcherTestModule {}

type GetLiveNetplanSpy = MockInstance<
  (deviceId: string, options?: { jobId?: string; timeoutS?: number }) => Promise<string | null>
>;

const spies: Array<{ holder: string; spy: GetLiveNetplanSpy }> = [
  {
    holder: 'zctrl-network',
    spy: vi.spyOn(ZctrlNetworkNetplanAtomService.prototype, 'getLiveNetplan').mockResolvedValue(null),
  },
];

function reached(): Array<{ holder: string; args: unknown[] }> {
  return spies.flatMap(({ holder, spy }) => spy.mock.calls.map((args) => ({ holder, args })));
}

function receivers(): unknown[] {
  return spies.flatMap(({ spy }) => spy.mock.contexts);
}

function sagaContext(payload: Record<string, unknown>): SagaContext {
  return {
    planId: 'probe-plan',
    stepName: 'probe',
    deviceId: probe.deviceId,
    payload,
    jobId: JOB_ID,
    attempt: 1,
    metadata: {},
    stepResults: {},
  };
}

describe('NetplanAtomService consumers in the AppModule graph', () => {
  let moduleRef: TestingModule | null = null;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AtomFetcherTestModule, await AppModule.withPluginBackends()],
    }).compile();
  });

  afterAll(async () => {
    await moduleRef?.close();
    moduleRef = null;
  });

  afterEach(() => {
    for (const { spy } of spies) spy.mockClear();
  });

  function resolve<T>(token: new (...args: never[]) => T): T {
    if (moduleRef === null) throw new Error('AppModule not compiled');
    return moduleRef.get(token, { strict: false });
  }

  it('the agent upgrade device lookup reaches the expected copy with an empty job id', async () => {
    const getDeviceById = probe.getDeviceById;
    if (getDeviceById === null) throw new Error('agent upgrade service was not built');
    await expect(getDeviceById(probe.deviceId)).rejects.toBeInstanceOf(probe.ProbeReached);
    expect(reached()).toEqual([{ holder: EXPECTED_HOLDER, args: [probe.deviceId, { jobId: '' }] }]);
  });

  it('ResolveDeployTargetStep reaches the expected copy with the saga job id', async () => {
    await expect(resolve(ResolveDeployTargetStep).execute(sagaContext({}))).rejects.toBeInstanceOf(probe.ProbeReached);
    expect(reached()).toEqual([{ holder: EXPECTED_HOLDER, args: [probe.deviceId, { jobId: JOB_ID }] }]);
  });

  it('PrepareStorageStep reaches the expected copy with the saga job id', async () => {
    await expect(resolve(PrepareStorageStep).execute(sagaContext({}))).rejects.toBeInstanceOf(probe.ProbeReached);
    expect(reached()).toEqual([{ holder: EXPECTED_HOLDER, args: [probe.deviceId, { jobId: JOB_ID }] }]);
  });

  it('DeployOsStep reaches the expected copy with the saga job id', async () => {
    const deviceData = {
      netplan: 'network:\n  version: 2\n',
      gpu_model: null,
      purge_ttys: false,
      serial_port: null,
      device_type: null,
      network_type: null,
    };
    await expect(resolve(DeployOsStep).execute(sagaContext({ device_data: deviceData }))).rejects.toBeInstanceOf(
      probe.ProbeReached,
    );
    expect(reached()).toEqual([{ holder: EXPECTED_HOLDER, args: [probe.deviceId, { jobId: JOB_ID }] }]);
  });

  it('InitrdNetplanService reaches the expected copy with its 30 s budget', async () => {
    await expect(
      resolve(InitrdNetplanService).fetchLiveNetplanForInitrd(probe.deviceId, { jobId: JOB_ID }),
    ).resolves.toBe('');
    expect(reached()).toEqual([{ holder: EXPECTED_HOLDER, args: [probe.deviceId, { jobId: JOB_ID, timeoutS: 30 }] }]);
  });

  it('every consumer reaches one shared singleton', async () => {
    const getDeviceById = probe.getDeviceById;
    if (getDeviceById === null) throw new Error('agent upgrade service was not built');
    await expect(getDeviceById(probe.deviceId)).rejects.toBeInstanceOf(probe.ProbeReached);
    await expect(resolve(ResolveDeployTargetStep).execute(sagaContext({}))).rejects.toBeInstanceOf(probe.ProbeReached);
    await expect(resolve(PrepareStorageStep).execute(sagaContext({}))).rejects.toBeInstanceOf(probe.ProbeReached);
    await resolve(InitrdNetplanService).fetchLiveNetplanForInitrd(probe.deviceId, { jobId: JOB_ID });
    expect(receivers()).toHaveLength(4);
    expect(new Set(receivers()).size).toBe(1);
  });
});
