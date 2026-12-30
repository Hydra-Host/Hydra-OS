import type { ResolvedRun, ResolvedStep } from '@repo/local-lab-contract';
import Redis from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BridgeRedis } from './bridge-redis';
import { type Fleet, simDeviceUuid } from './helpers';
import { HubAdminClient } from './hub-client';
import { HubDB, type ServerState } from './hub-db';
import { selectAnyDevice, selectInventoryDevice } from './lifecycle-helpers';
import type { StepImpl } from './plan/step-packs';
import { planRunStep } from './plan/step-packs/cycles';
import type { PlanClients } from './plan/types';
import { type EngineDeps, ScenarioEngine } from './scenario/engine';
import { freshState, type ScenarioState } from './scenario/state';

const FLEET: Fleet = {
  network: { name: 'hydraos-net', cidr: '192.168.200.0/24', domain: 'sim', bmc_cidr: '192.168.105.0/24' },
  nodes: [],
  baremetal: null,
  planes: { vm: false, baremetal: false },
};

function stubHubDb(state: { lifecycleStatus: string | null }): HubDB {
  return { getServerState: vi.fn().mockResolvedValue({ ...state, deviceStatus: 'ACTIVE' }) } as unknown as HubDB;
}

describe('selectInventoryDevice — SIM_LC_DEVICE_ID (bare-metal) branch', () => {
  const BM_ID = '0e8c9981-6781-5e20-9d8e-a84ccf7f548a';

  afterEach(() => {
    delete process.env.SIM_LC_DEVICE_ID;
    delete process.env.SIM_LC_DEVICE_INDEX;
    vi.restoreAllMocks();
  });

  it('uses the explicit device id verbatim when set + INVENTORY (never the index scan)', async () => {
    process.env.SIM_LC_DEVICE_ID = BM_ID;
    const hubDb = stubHubDb({ lifecycleStatus: 'INVENTORY' });
    expect(await selectInventoryDevice(hubDb, FLEET)).toBe(BM_ID);
    expect(hubDb.getServerState).toHaveBeenCalledWith(BM_ID);
  });

  it('skips (returns null) when the explicit device is not INVENTORY', async () => {
    process.env.SIM_LC_DEVICE_ID = BM_ID;
    const hubDb = stubHubDb({ lifecycleStatus: 'PROVISIONED' });
    expect(await selectInventoryDevice(hubDb, FLEET)).toBeNull();
  });

  it('fails fast when SIM_LC_DEVICE_ID is set to a non-UUID', async () => {
    process.env.SIM_LC_DEVICE_ID = 'not-a-uuid';
    const hubDb = stubHubDb({ lifecycleStatus: 'INVENTORY' });
    await expect(selectInventoryDevice(hubDb, FLEET)).rejects.toThrow(/not a UUID/);
  });
});

describe('device selectors — node pin', () => {
  const clearPins = () => {
    delete process.env.SIM_LC_DEVICE_ID;
    delete process.env.SIM_LC_DEVICE_INDEX;
  };
  beforeEach(clearPins);
  afterEach(clearPins);

  it('selects the inventory device on the node the run pins when SIM_LC_DEVICE_INDEX is unset', async () => {
    const hubDb = stubHubDb({ lifecycleStatus: 'INVENTORY' });
    expect(await selectInventoryDevice(hubDb, FLEET, 2)).toBe(simDeviceUuid(2));
  });

  it('selects any device on the node the run pins when SIM_LC_DEVICE_INDEX is unset', async () => {
    const hubDb = stubHubDb({ lifecycleStatus: 'PROVISIONED' });
    expect(await selectAnyDevice(hubDb, FLEET, 2)).toBe(simDeviceUuid(2));
  });

  it('lets SIM_LC_DEVICE_INDEX override the node the run pins', async () => {
    process.env.SIM_LC_DEVICE_INDEX = '1';
    const hubDb = stubHubDb({ lifecycleStatus: 'INVENTORY' });
    expect(await selectInventoryDevice(hubDb, FLEET, 2)).toBe(simDeviceUuid(1));
  });
});

describe('HubDB.getDataIpByBootMac — SQL shape + fixture row', () => {
  it('returns the fixture row data-plane IPv4', async () => {
    const queryRaw = vi.fn().mockResolvedValue([{ dataIp: '198.51.100.42' }]);
    const hubDb = new HubDB({ $queryRaw: queryRaw } as unknown as HubDB['prisma']);

    const ip = await hubDb.getDataIpByBootMac('00:00:5e:00:53:b4');
    expect(ip).toBe('198.51.100.42');

    const [strings, boundMac] = queryRaw.mock.calls[0]!;
    const sql = (strings as string[]).join('?');
    expect(boundMac).toBe('00:00:5e:00:53:b4');
    expect(sql).toMatch(/lower\(ii\."macAddress"\)\s*=\s*lower\(/i);
    expect(sql).not.toMatch(/name\s*=\s*'eth0'/i);
    expect(sql).toMatch(/ip\.status\s*=\s*'ACTIVE'/i);
    expect(sql).toMatch(/family\(ip\.address\)\s*=\s*4/i);
    expect(sql).toMatch(/ORDER BY ip\."createdAt" DESC/i);
  });

  it('returns null when no interface/IP matches (discovery not yet populated)', async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const hubDb = new HubDB({ $queryRaw: queryRaw } as unknown as HubDB['prisma']);
    expect(await hubDb.getDataIpByBootMac('00:00:5e:00:53:b4')).toBeNull();
  });
});

class RecordingHubDb extends HubDB {
  readonly asked: string[] = [];

  constructor() {
    super(HubDB.fromEnv().prisma);
  }

  override async getActiveDeploymentId(deviceId: string): Promise<string | null> {
    this.asked.push(deviceId);
    return null;
  }

  override async getServerState(deviceId: string): Promise<ServerState> {
    this.asked.push(deviceId);
    return { lifecycleStatus: 'INVENTORY', deviceStatus: 'ACTIVE' };
  }
}

const planRun: ResolvedStep = {
  id: 'p',
  step: 'plan.run',
  with: { plan: { name: 'p', steps: [{ step: 'end-rental' }] } },
};

const runOn = (node: number | null): ResolvedRun => ({
  runId: 'r1',
  bundleId: 'seam',
  bundleVersion: '1.0.0',
  params: {},
  env: { os: 'linux', arch: 'x86_64', slot: 0 },
  anchors: {},
  target: { select: 'inventory', node },
  checks: [],
  steps: [],
  cleanup: [],
});

function engineOn(
  r: ResolvedRun,
  state: ScenarioState,
  hubDb: HubDB,
  deps: Pick<EngineDeps, 'impls' | 'selectDevice' | 'resolveDataIp'>,
) {
  const saved: ScenarioState[] = [];
  const clients: PlanClients = {
    hubAdmin: new HubAdminClient('http://127.0.0.1:9'),
    hubDb,
    bridgeRedis: new BridgeRedis(new Redis({ lazyConnect: true }), 'seam-zone'),
    fleet: FLEET,
  };
  const engine = new ScenarioEngine(r, state, {
    ...deps,
    clients: async () => clients,
    emit: () => undefined,
    persist: (s) => saved.push(structuredClone(s)),
  });
  return { engine, saved };
}

describe('scenario engine — device', () => {
  const HELD = simDeviceUuid(1);
  let hubDb: RecordingHubDb;
  const clearPins = () => {
    delete process.env.SIM_LC_DEVICE_ID;
    delete process.env.SIM_LC_DEVICE_INDEX;
  };
  beforeEach(() => {
    clearPins();
    hubDb = new RecordingHubDb();
  });
  afterEach(async () => {
    clearPins();
    await hubDb.prisma.$disconnect();
  });

  it('resolves the data ip again on a retry after it failed to resolve', async () => {
    const seen: string[] = [];
    const device: StepImpl = {
      id: 'dev',
      needsDevice: true,
      parseArgs: (raw) => raw,
      run: async ({ plan }) => {
        seen.push(plan?.dataIp ?? 'no plan');
      },
    };
    let lookups = 0;
    const { engine, saved } = engineOn(runOn(null), freshState(), hubDb, {
      impls: { get: async () => device },
      selectDevice: async () => HELD,
      resolveDataIp: async () => {
        lookups += 1;
        if (lookups === 1) throw new Error('no data ip yet');
        return '10.0.0.7';
      },
    });
    const step: ResolvedStep = { id: 's', step: 'dev', with: {}, retry: { attempts: 2, interval: '1ms' } };
    await expect(engine.runStep(step, 'steps')).resolves.toEqual({ status: 'passed' });
    expect(seen).toEqual(['10.0.0.7']);
    expect(saved.filter((s) => s.deviceId !== null && s.dataIp === null)).toEqual([]);
  });

  it('runs plan.run on the device the scenario engine holds', async () => {
    const { engine } = engineOn(runOn(null), { ...freshState(), deviceId: HELD, dataIp: '10.0.0.5' }, hubDb, {
      impls: { get: async () => planRunStep },
      selectDevice: async () => Promise.reject(new Error('selected a second device')),
      resolveDataIp: async () => Promise.reject(new Error('resolved a second data ip')),
    });
    await expect(engine.runStep(planRun, 'steps')).resolves.toEqual({ status: 'passed' });
    expect(hubDb.asked).toEqual([HELD, HELD]);
  });

  it('selects the plan.run device through the scenario engine on the node the run pins', async () => {
    const { engine, saved } = engineOn(runOn(2), freshState(), hubDb, {
      impls: { get: async () => planRunStep },
      selectDevice: (c, { node }) => selectInventoryDevice(c.hubDb, c.fleet, node),
      resolveDataIp: async () => '10.0.0.6',
    });
    await expect(engine.runStep(planRun, 'steps')).resolves.toEqual({ status: 'passed' });
    expect(hubDb.asked).toEqual([simDeviceUuid(2), simDeviceUuid(2), simDeviceUuid(2)]);
    expect(saved.at(-1)?.deviceId).toBe(simDeviceUuid(2));
  });
});
