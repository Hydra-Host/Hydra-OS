// Proves no ipmitool process the zone controller starts has the BMC password on its command line:
// every handler, the lanplus repair probes on both interfaces, and the long-lived SOL console child.
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createIpmiDevice } from '@repo/ipmi';
import type { RedisService } from '../../../common/redis/redis.service.js';
import type { ContextLogger } from '../../../logger/logger.service.js';
import { SolServiceFactory } from '../../sol/sol.factory.js';
import type { SOLServiceDeps } from '../../sol/sol.service.js';
import { mcGetenables, mcInfo, mcReset } from '../handlers/mc.js';
import { bootDevice, getBootParam, power } from '../handlers/power.js';
import { solDeactivate, solInfo, solPayloadEnable, solPayloadStatus, solSetEnabled } from '../handlers/sol.js';
import { repairLanplusAccess } from '../rmcp-plus.js';

const PASSWORD = "n3w-R0tated'\"$ pw!";

interface Spawned {
  argv: string[];
  env: NodeJS.ProcessEnv | undefined;
}

const spawned: Spawned[] = [];
let exitCode = 0;
let capturedSolDeps: SOLServiceDeps | undefined;

vi.mock('node:child_process', () => ({
  spawn: (bin: string, args: string[], options?: SpawnOptions): ChildProcess => {
    spawned.push({ argv: [bin, ...args], env: options?.env });
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      exitCode: number | null;
      signalCode: string | null;
      kill: () => boolean;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => true;
    setImmediate(() => {
      child.exitCode = exitCode;
      child.emit('exit', exitCode);
      child.emit('close', exitCode);
    });
    return child as unknown as ChildProcess;
  },
}));

vi.mock('../../sol/sol.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../sol/sol.service.js')>()),
  createSolService: vi.fn(async (_jobId: string, deps: SOLServiceDeps) => {
    capturedSolDeps = deps;
    return {};
  }),
}));

const device = createIpmiDevice({ ip: '10.0.0.5', username: 'ADMIN', password: PASSWORD, cipher: '17', jobId: 'job-1' });

function expectPasswordOnlyInEnvironment(children: number): void {
  expect(spawned).toHaveLength(children);
  for (const child of spawned) {
    expect(child.argv.some((arg) => arg.includes(PASSWORD))).toBe(false);
    expect(child.argv).not.toContain('-P');
    expect(child.argv).toContain('-E');
    expect(child.env?.['IPMI_PASSWORD']).toBe(PASSWORD);
  }
}

beforeEach(() => {
  spawned.length = 0;
  exitCode = 0;
  capturedSolDeps = undefined;
});

describe('the BMC password of an ipmitool child of the zone controller', () => {
  it('is in the environment and not on the command line for every handler', async () => {
    await power(device, 'status');
    await power(device, 'cycle');
    await getBootParam(device, 5);
    await bootDevice(device, 'pxe');
    await mcReset(device, 'cold');
    await mcInfo(device);
    await mcGetenables(device);
    await solInfo(device, 1);
    await solSetEnabled(device, true, 1);
    await solPayloadStatus(device, 1, 2);
    await solPayloadEnable(device, 1, 2);
    await solDeactivate(device);

    expectPasswordOnlyInEnvironment(12);
  });

  it('is in the environment for the lanplus repair probes on both interfaces', async () => {
    exitCode = 1;

    const outcome = await repairLanplusAccess(device);

    expect(outcome.lanOk).toBe(false);
    expect(spawned.map((child) => child.argv[child.argv.indexOf('-I') + 1])).toEqual(['lanplus', 'lan']);
    expectPasswordOnlyInEnvironment(2);
  });

  it('is in the environment of the SOL console child, which lives as long as the console', async () => {
    const redis = { connection: {} } as unknown as RedisService;
    await new SolServiceFactory(redis, {} as ContextLogger).create('job-1');
    if (capturedSolDeps === undefined) throw new Error('the SOL service was not created');

    for await (const _chunk of capturedSolDeps.streamFactory(device)) break;

    expect(spawned[0]?.argv.slice(-2)).toEqual(['sol', 'activate']);
    expectPasswordOnlyInEnvironment(1);
  });
});
