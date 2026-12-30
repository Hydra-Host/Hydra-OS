// Proves no ipmitool process this package starts has the BMC password on its command line, where the
// process list shows it to every local user: the password reaches the child only in its environment.
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { detectCipher } from '../cipher-detect.js';
import { buildBaseCommand, withCsvFlag } from '../command.js';
import { createIpmiDevice } from '../device.js';
import { run } from '../transport.js';

const PASSWORD = "n3w-R0tated'\"$ pw!";
const DENIED_STDERR = 'RAKP 2 message indicates an error : unauthorized role requested\n';

interface Spawned {
  argv: string[];
  env: NodeJS.ProcessEnv | undefined;
}

const spawned: Spawned[] = [];
let outcomes: { exitCode: number; stderr: string }[] = [];

vi.mock('node:child_process', () => ({
  spawn: (bin: string, args: string[], options?: SpawnOptions): ChildProcess => {
    spawned.push({ argv: [bin, ...args], env: options?.env });
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => boolean };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    const outcome = outcomes.shift() ?? { exitCode: 0, stderr: '' };
    setImmediate(() => {
      if (outcome.stderr !== '') child.stderr.emit('data', Buffer.from(outcome.stderr));
      child.emit('close', outcome.exitCode);
    });
    return child as unknown as ChildProcess;
  },
}));

const device = createIpmiDevice({ ip: '10.0.0.5', username: 'admin', password: PASSWORD, cipher: '17', jobId: 'job-1' });

function expectPasswordOnlyInEnvironment(): void {
  expect(spawned.length).toBeGreaterThan(0);
  for (const child of spawned) {
    expect(child.argv.some((arg) => arg.includes(PASSWORD))).toBe(false);
    expect(child.argv).not.toContain('-P');
    expect(child.argv).toContain('-E');
    expect(child.env?.['IPMI_PASSWORD']).toBe(PASSWORD);
    expect(child.env !== undefined && 'IPMITOOL_PASSWORD' in child.env).toBe(false);
  }
}

beforeEach(() => {
  spawned.length = 0;
  outcomes = [];
  vi.stubEnv('IPMITOOL_PASSWORD', 'stale');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the BMC password of an ipmitool child', () => {
  it.each([
    ['sensor list', ['sensor', 'list']],
    ['fru print', ['fru', 'print']],
    ['chassis status', ['chassis', 'status']],
    ['power cycle', ['power', 'cycle']],
  ])('is in the environment and not on the command line for %s', async (_name, operation) => {
    await run([...buildBaseCommand(device), ...operation], device.password, 30, { jobId: device.jobId });
    await run([...withCsvFlag(buildBaseCommand(device)), ...operation], device.password, 30);

    expect(spawned).toHaveLength(2);
    expectPasswordOnlyInEnvironment();
  });

  it('stays off the command line of the OPERATOR retry', async () => {
    outcomes = [{ exitCode: 1, stderr: DENIED_STDERR }];

    const result = await run([...buildBaseCommand(device), 'power', 'status'], device.password, 30);

    expect(spawned).toHaveLength(2);
    expect(spawned[1]?.argv).toContain('OPERATOR');
    expect(result.command.some((arg) => arg.includes(PASSWORD))).toBe(false);
    expectPasswordOnlyInEnvironment();
  });

  it('stays off the command line of every cipher probe', async () => {
    outcomes = [
      { exitCode: 1, stderr: 'Unable to establish IPMI v2 / RMCP+ session\n' },
      { exitCode: 1, stderr: 'Unable to establish IPMI v2 / RMCP+ session\n' },
      { exitCode: 0, stderr: '' },
    ];

    expect(await detectCipher(device)).toEqual({ found: true, cipher: '17' });
    expect(spawned).toHaveLength(3);
    expectPasswordOnlyInEnvironment();
  });

  it('does not enter the environment of this process', async () => {
    await run([...buildBaseCommand(device), 'chassis', 'status'], device.password, 30);

    expect(process.env['IPMI_PASSWORD']).toBeUndefined();
  });
});
