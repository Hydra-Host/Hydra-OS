import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Subject } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { bmDeviceUuid, hubApiFetch, hubApiSignIn, simDeviceUuid } from '../../common/hub-client';
import { RedisConnectionsService } from '../../datastore/redis-connections.service';
import { LifecycleJobsReaderService } from '../../hub/lifecycle-jobs.reader';
import { QueueReaderService } from '../../queues/queue-reader.service';
import { RunnerService, type RunState } from '../../runner/runner.service';
import { BootReadinessService } from '../boot-readiness.service';
import { FleetOpRegistry } from '../fleet-op-registry';
import { FleetPowerService } from '../fleet-power.service';
import { FleetResetService } from '../fleet-reset.service';
import { resolveRoster, type RosterNode } from '../fleet-roster';

const { pgQuery } = vi.hoisted(() => ({ pgQuery: vi.fn() }));

vi.mock('../../common/sleep', () => ({ sleep: () => Promise.resolve() }));
vi.mock('../../common/hub-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../common/hub-client')>();
  return { ...actual, hubApiSignIn: vi.fn(() => Promise.resolve(new Map())), hubApiFetch: vi.fn() };
});

vi.mock('pg', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pg')>();
  return {
    ...actual,
    Pool: class {
      connect = () => Promise.resolve({ query: pgQuery, release: vi.fn() });
      end = () => Promise.resolve();
    },
  };
});

vi.mock('ioredis', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ioredis')>();
  return {
    ...actual,
    default: class {
      on = vi.fn();
      disconnect = vi.fn();
      scan = () => Promise.resolve(['0', []]);
      multi = () => ({
        del: vi.fn(),
        lrem: vi.fn(),
        zrem: vi.fn(),
        srem: vi.fn(),
        exec: () => Promise.resolve([[null, 3]]),
      });
    },
  };
});

function makeService(inFlight: number) {
  const queueReader = { inFlightCount: vi.fn(() => Promise.resolve(inFlight)) };
  const svc = new FleetResetService(
    {} as never,
    queueReader as never,
    {} as never,
    {} as never,
    {} as never,
    { list: vi.fn() },
    {} as never,
  );
  return { svc, queueReader };
}

describe('FleetResetService.countActiveSagaJobs — active-saga guard', () => {
  it('delegates to the queue reader and returns its number unchanged', async () => {
    const { svc, queueReader } = makeService(5);
    await expect(svc.countActiveSagaJobs()).resolves.toBe(5);
    expect(queueReader.inFlightCount).toHaveBeenCalledTimes(1);
  });

  it('passes a zero straight through (no block) rather than substituting a floor of its own', async () => {
    const { svc } = makeService(0);
    await expect(svc.countActiveSagaJobs()).resolves.toBe(0);
  });
});

const VM_ROSTER = resolveRoster({
  vmNodes: () => [
    { name: 'cpu-1', seed: 'server', data_mac: '52:54:00:da:00:01' },
    { name: 'cpu-2', seed: 'server', data_mac: '52:54:00:da:00:02' },
  ],
  baremetalNodes: () => [],
});
const DORMANT_ROSTER = resolveRoster({
  vmNodes: () => [
    { name: 'cpu-1', seed: 'server', data_mac: '52:54:00:da:00:01' },
    { name: 'disc-1', seed: 'none', data_mac: '52:54:00:da:00:02' },
  ],
  baremetalNodes: () => [],
});
const BM_ROSTER = resolveRoster({
  vmNodes: () => [],
  baremetalNodes: () => [
    {
      name: 'metal-1',
      bmc_ip: '10.10.0.5',
      bmc_mac: 'aa:bb:cc:dd:ee:01',
      pxe_mac: '00:00:5e:00:53:b1',
      arch: null,
      system_id: null,
    },
  ],
});

function wirePg(deviceId: string) {
  pgQuery.mockImplementation((sql: string) => {
    if (sql.includes('FROM "Server"')) return Promise.resolve({ rows: [{ id: 'server-1' }], rowCount: 1 });
    if (sql.includes('FROM "Device"'))
      return Promise.resolve({ rows: [{ id: deviceId, name: 'device', zoneId: 'zone-1' }], rowCount: 1 });
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
}

function makeRun(): RunState {
  return {
    runId: 'reset-run',
    section: 'fleet',
    opId: 'reset',
    label: 'reset',
    status: 'running',
    startedAt: 1,
    exitCode: null,
    log$: new Subject<string>(),
    lines: [],
    bytes: 0,
    nodeIndex: null,
  };
}

async function makeResetService(roster: RosterNode[]) {
  const run = makeRun();
  const runner = {
    create: vi.fn(() => run),
    emit: vi.fn((r: RunState, text: string) => {
      r.lines.push(text);
    }),
    finalize: vi.fn(),
  };
  const power = {
    roster: () => roster,
    powerCycleRedfish: vi.fn(() => Promise.resolve(0)),
    baremetalPower: vi.fn(() => Promise.resolve({ powerState: 'On', action: 'powercycle', resetType: 'PowerCycle' })),
  };
  const lease = { key: 'fleet', bind: vi.fn(), release: vi.fn() };
  const acquire = vi.fn(() => lease);
  const moduleRef = await Test.createTestingModule({
    providers: [
      FleetResetService,
      { provide: RunnerService, useValue: runner },
      { provide: QueueReaderService, useValue: {} },
      { provide: FleetPowerService, useValue: power },
      { provide: FleetOpRegistry, useValue: { acquire } },
      { provide: RedisConnectionsService, useValue: { url: () => 'redis://127.0.0.1:6379' } },
      { provide: LifecycleJobsReaderService, useValue: { list: vi.fn() } },
      { provide: BootReadinessService, useValue: { getBootReadiness: vi.fn() } },
    ],
  }).compile();
  return { svc: moduleRef.get(FleetResetService), runner, run, power, acquire };
}

describe('FleetResetService.reset by roster node', () => {
  beforeEach(() => vi.clearAllMocks());

  it('resets a bare-metal machine by its pxe-derived device id', async () => {
    const deviceId = bmDeviceUuid('00:00:5e:00:53:b1');
    wirePg(deviceId);
    const { svc, runner, run, power } = await makeResetService(BM_ROSTER);

    svc.reset('metal-1');

    await vi.waitFor(() => expect(runner.finalize).toHaveBeenCalledWith(run, 0));
    expect(pgQuery).toHaveBeenCalledWith('SELECT id FROM "Server" WHERE "deviceId" = $1', [deviceId]);
    expect(power.baremetalPower).toHaveBeenCalledWith('metal-1', 'powercycle');
    expect(power.powerCycleRedfish).not.toHaveBeenCalled();
  });

  it('power-cycles a vm through the simulated redfish script', async () => {
    wirePg(simDeviceUuid(0));
    const { svc, runner, run, power } = await makeResetService(VM_ROSTER);

    svc.reset('cpu-1');

    await vi.waitFor(() => expect(runner.finalize).toHaveBeenCalledWith(run, 0));
    expect(power.powerCycleRedfish).toHaveBeenCalledWith('cpu-1');
    expect(power.baremetalPower).not.toHaveBeenCalled();
  });

  it('rejects an unknown machine name with 404 before creating a run', async () => {
    const { svc, runner } = await makeResetService(BM_ROSTER);

    expect(() => svc.reset('ghost')).toThrow(NotFoundException);
    expect(runner.create).not.toHaveBeenCalled();
  });

  it('rejects a dormant node with 400 before taking the fleet lease or creating a run', async () => {
    const { svc, runner, acquire } = await makeResetService(DORMANT_ROSTER);

    expect(() => svc.reset('disc-1')).toThrow(BadRequestException);
    expect(acquire).not.toHaveBeenCalled();
    expect(runner.create).not.toHaveBeenCalled();
  });
});

function wirePgWithMembership(deviceId: string, opts: { table: boolean }) {
  const state = { released: false };
  const membership = (status: string) => ({
    deployment_id: 'dep-1',
    device_id: deviceId,
    status,
    last_error: null,
    last_plan_id: 'plan-1',
    deployment_open: !state.released,
  });
  pgQuery.mockImplementation((sql: string) => {
    if (sql.includes('to_regclass')) return Promise.resolve({ rows: [{ present: opts.table }], rowCount: 1 });
    if (sql.includes('FROM plugin_ufm.membership')) {
      if (sql.includes("m.status = 'released'")) return Promise.resolve({ rows: [], rowCount: 0 });
      if (sql.includes('m.device_id = ANY')) {
        return Promise.resolve({ rows: state.released ? [] : [membership('applied')], rowCount: 1 });
      }
      return Promise.resolve({ rows: [membership(state.released ? 'released' : 'applied')], rowCount: 1 });
    }
    if (sql.includes('FROM "LifecycleJob"')) {
      const rows = state.released ? [{ id: 'job-9', phase: 'COMPLETED', error: null }] : [];
      return Promise.resolve({ rows, rowCount: rows.length });
    }
    if (sql.includes('FROM "Server"')) return Promise.resolve({ rows: [{ id: 'server-1' }], rowCount: 1 });
    if (sql.includes('FROM "Device"'))
      return Promise.resolve({ rows: [{ id: deviceId, name: 'device', zoneId: 'zone-1' }], rowCount: 1 });
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
  return state;
}

function hubAnswers(state: { released: boolean }, ...codes: number[]) {
  vi.mocked(hubApiFetch).mockImplementation(async () => {
    const code = codes.length > 1 ? (codes.shift() ?? 200) : (codes[0] ?? 200);
    if (code === 200) state.released = true;
    return { code, body: code === 200 ? { jobId: 'job-9' } : { message: `refused ${code}` } };
  });
}

function sqlCalls(fragment: string): number[] {
  return pgQuery.mock.calls.flatMap(([sql], i) =>
    typeof sql === 'string' && sql.includes(fragment) ? [pgQuery.mock.invocationCallOrder[i]] : [],
  );
}

describe('FleetResetService.reset with a UFM membership', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['accepts the end-rental at once', [200]],
    ['answers 409 before accepting', [409, 200]],
  ])('ends the rental through the hub and waits for the release when the hub %s, then resets', async (_, codes) => {
    const deviceId = simDeviceUuid(0);
    const state = wirePgWithMembership(deviceId, { table: true });
    hubAnswers(state, ...codes);
    const { svc, runner, run, power } = await makeResetService(VM_ROSTER);

    svc.reset('cpu-1');

    await vi.waitFor(() => expect(runner.finalize).toHaveBeenCalledWith(run, 0));
    expect(hubApiFetch).toHaveBeenCalledTimes(codes.length);
    expect(hubApiFetch).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(Map),
      'DELETE',
      '/api/v1/deployments/dep-1/deprovision',
    );
    const deleteOrder = vi.mocked(hubApiFetch).mock.invocationCallOrder.at(-1) ?? Infinity;
    const [deploymentReset] = sqlCalls('UPDATE "Deployment"');
    expect(deploymentReset).toBeGreaterThan(deleteOrder);
    expect(power.powerCycleRedfish).toHaveBeenCalledWith('cpu-1');
    expect(run.lines.join('')).toContain('[reset] ufm: released 1 membership(s)');
  });

  it.each([403, 500])('stops before any reset when the hub refuses with %i and names the row', async (code) => {
    const deviceId = simDeviceUuid(0);
    const state = wirePgWithMembership(deviceId, { table: true });
    hubAnswers(state, code);
    const { svc, runner, run, power } = await makeResetService(VM_ROSTER);

    svc.reset('cpu-1');

    await vi.waitFor(() => expect(runner.finalize).toHaveBeenCalledWith(run, 1));
    expect(sqlCalls('BEGIN')).toEqual([]);
    expect(sqlCalls('UPDATE')).toEqual([]);
    expect(power.powerCycleRedfish).not.toHaveBeenCalled();
    const log = run.lines.join('');
    expect(log).toContain(`the hub refused to end deployment dep-1 (${code}:`);
    expect(log).toContain('the plugin_ufm.membership row of deployment dep-1');
  });

  // the failure branches the Python twin's suite covers, so the TS copy is not covered by it alone (hydrabot, !1446)
  function wireRelease(deviceId: string, after: { status: string; plan: string; open: boolean; job: string | null }) {
    const state = { ended: false };
    pgQuery.mockImplementation((sql: string) => {
      if (sql.includes('to_regclass')) return Promise.resolve({ rows: [{ present: true }], rowCount: 1 });
      if (sql.includes('FROM plugin_ufm.membership')) {
        if (sql.includes("m.status = 'released'")) return Promise.resolve({ rows: [], rowCount: 0 });
        const row = state.ended
          ? { status: after.status, last_plan_id: after.plan, deployment_open: after.open }
          : { status: 'applied', last_plan_id: 'plan-1', deployment_open: true };
        const rows = [{ deployment_id: 'dep-1', device_id: deviceId, last_error: 'ufm said no', ...row }];
        return Promise.resolve({ rows, rowCount: 1 });
      }
      if (sql.includes('FROM "LifecycleJob"')) {
        const rows = state.ended && after.job ? [{ id: 'job-9', phase: after.job, error: 'saga broke' }] : [];
        return Promise.resolve({ rows, rowCount: rows.length });
      }
      if (sql.includes('FROM "Server"')) return Promise.resolve({ rows: [{ id: 'server-1' }], rowCount: 1 });
      if (sql.includes('FROM "Device"'))
        return Promise.resolve({ rows: [{ id: deviceId, name: 'device', zoneId: 'zone-1' }], rowCount: 1 });
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    vi.mocked(hubApiFetch).mockImplementation(async () => {
      state.ended = true;
      return { code: 200, body: { jobId: 'job-9' } };
    });
  }

  it.each([
    [
      'a release that failed under the new plan',
      { status: 'release_failed', plan: 'plan-2', open: false, job: null },
      'the UFM release of deployment dep-1 failed (ufm said no)',
    ],
    [
      'a deprovision job that failed',
      { status: 'released', plan: 'plan-2', open: true, job: 'FAILED' },
      "the hub's deprovision of deployment dep-1 ended FAILED (job job-9: saga broke)",
    ],
    [
      'an aborted deprovision with the membership still held',
      { status: 'release_pending', plan: 'plan-2', open: true, job: 'ABORTED' },
      'the plugin_ufm.membership row of deployment dep-1',
    ],
  ])('stops before any reset on %s', async (_, after, message) => {
    const deviceId = simDeviceUuid(0);
    wireRelease(deviceId, after);
    const { svc, runner, run, power } = await makeResetService(VM_ROSTER);

    svc.reset('cpu-1');

    await vi.waitFor(() => expect(runner.finalize).toHaveBeenCalledWith(run, 1));
    expect(sqlCalls('UPDATE')).toEqual([]);
    expect(power.powerCycleRedfish).not.toHaveBeenCalled();
    expect(run.lines.join('')).toContain(message);
  });

  it.each([
    [
      'a membership still releasing',
      { status: 'release_pending', plan: 'plan-2', open: false, job: 'COMPLETED' },
      'the UFM membership of deployment dep-1 is still release_pending after 0s',
    ],
    [
      'a deprovision job still running',
      { status: 'released', plan: 'plan-2', open: false, job: 'RUNNING' },
      "the hub's deprovision of deployment dep-1 is still running after 0s (job job-9 is RUNNING)",
    ],
  ])('stops at the deadline on %s', async (_, after, message) => {
    const deviceId = simDeviceUuid(0);
    wireRelease(deviceId, after);
    const { svc, runner, run, power } = await makeResetService(VM_ROSTER);
    Object.assign(svc, { ufmReleaseTimeoutMs: 0, ufmReleasePollMs: 0 });

    svc.reset('cpu-1');

    await vi.waitFor(() => expect(runner.finalize).toHaveBeenCalledWith(run, 1));
    expect(sqlCalls('UPDATE')).toEqual([]);
    expect(power.powerCycleRedfish).not.toHaveBeenCalled();
    expect(run.lines.join('')).toContain(message);
  });

  it('keeps waiting on a release_failed it found before the end-rental, until the new plan releases', async () => {
    const deviceId = simDeviceUuid(0);
    const state = { ended: false, polls: 0 };
    pgQuery.mockImplementation((sql: string) => {
      if (sql.includes('to_regclass')) return Promise.resolve({ rows: [{ present: true }], rowCount: 1 });
      if (sql.includes('FROM plugin_ufm.membership')) {
        if (sql.includes("m.status = 'released'")) return Promise.resolve({ rows: [], rowCount: 0 });
        if (sql.includes('m.deployment_id = ANY')) state.polls += 1;
        const released = state.polls >= 3;
        const row = {
          deployment_id: 'dep-1',
          device_id: deviceId,
          status: released ? 'released' : 'release_failed',
          last_error: 'ufm said no',
          last_plan_id: released ? 'plan-2' : 'plan-1',
          deployment_open: !state.ended,
        };
        return Promise.resolve({ rows: [row], rowCount: 1 });
      }
      if (sql.includes('FROM "LifecycleJob"')) {
        const rows = state.ended ? [{ id: 'job-9', phase: 'COMPLETED', error: null }] : [];
        return Promise.resolve({ rows, rowCount: rows.length });
      }
      if (sql.includes('FROM "Server"')) return Promise.resolve({ rows: [{ id: 'server-1' }], rowCount: 1 });
      if (sql.includes('FROM "Device"'))
        return Promise.resolve({ rows: [{ id: deviceId, name: 'device', zoneId: 'zone-1' }], rowCount: 1 });
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    vi.mocked(hubApiFetch).mockImplementation(async () => {
      state.ended = true;
      return { code: 200, body: { jobId: 'job-9' } };
    });
    const { svc, runner, run } = await makeResetService(VM_ROSTER);

    svc.reset('cpu-1');

    await vi.waitFor(() => expect(runner.finalize).toHaveBeenCalledWith(run, 0));
    expect(state.polls).toBe(3);
    expect(run.lines.join('')).not.toContain('failed (ufm said no)');
    expect(sqlCalls('UPDATE "Deployment"')).toHaveLength(1);
  });

  it('looks up the deprovision job once per deployment, not once per membership', async () => {
    const membership = (deviceId: string) => ({
      deployment_id: 'dep-1',
      device_id: deviceId,
      status: 'released',
      last_error: null,
      last_plan_id: 'plan-1',
      deployment_open: true,
    });
    pgQuery.mockImplementation((sql: string) => {
      if (sql.includes('to_regclass')) return Promise.resolve({ rows: [{ present: true }], rowCount: 1 });
      if (sql.includes('FROM plugin_ufm.membership')) {
        const rows = sql.includes('m.status = ANY') ? [] : [membership(simDeviceUuid(0)), membership(simDeviceUuid(1))];
        return Promise.resolve({ rows, rowCount: rows.length });
      }
      if (sql.includes('FROM "LifecycleJob"'))
        return Promise.resolve({ rows: [{ id: 'job-9', phase: 'COMPLETED', error: null }], rowCount: 1 });
      if (sql.includes('FROM "Server"')) return Promise.resolve({ rows: [{ id: 'server-1' }], rowCount: 1 });
      if (sql.includes('FROM "Device"'))
        return Promise.resolve({ rows: [{ id: simDeviceUuid(0), name: 'device', zoneId: 'zone-1' }], rowCount: 1 });
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    const { svc, runner, run } = await makeResetService(VM_ROSTER);

    svc.reset('cpu-1');

    await vi.waitFor(() => expect(runner.finalize).toHaveBeenCalledWith(run, 0));
    expect(sqlCalls('FROM "LifecycleJob"')).toHaveLength(1);
  });

  // the hub ends the rental as it dispatches the saga, so mid-deprovision the deployment is already closed
  it('waits for a running deprovision of a deployment the hub already ended, instead of refusing it', async () => {
    const deviceId = simDeviceUuid(0);
    let jobReads = 0;
    pgQuery.mockImplementation((sql: string) => {
      if (sql.includes('to_regclass')) return Promise.resolve({ rows: [{ present: true }], rowCount: 1 });
      if (sql.includes('FROM plugin_ufm.membership')) {
        const done = jobReads >= 3;
        const status = done ? 'released' : 'release_pending';
        const wanted = sql.includes("m.status = 'released'") ? status === 'released' : status !== 'released';
        const row = {
          deployment_id: 'dep-1',
          device_id: deviceId,
          status,
          last_error: null,
          last_plan_id: 'plan-1',
          deployment_open: false,
        };
        return Promise.resolve({ rows: wanted || sql.includes('m.deployment_id = ANY') ? [row] : [], rowCount: 1 });
      }
      if (sql.includes('FROM "LifecycleJob"')) {
        jobReads += 1;
        const phase = jobReads < 3 ? 'RUNNING' : 'COMPLETED';
        return Promise.resolve({ rows: [{ id: 'job-9', phase, error: null }], rowCount: 1 });
      }
      if (sql.includes('FROM "Server"')) return Promise.resolve({ rows: [{ id: 'server-1' }], rowCount: 1 });
      if (sql.includes('FROM "Device"'))
        return Promise.resolve({ rows: [{ id: deviceId, name: 'device', zoneId: 'zone-1' }], rowCount: 1 });
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    const { svc, runner, run } = await makeResetService(VM_ROSTER);

    svc.reset('cpu-1');

    await vi.waitFor(() => expect(runner.finalize).toHaveBeenCalledWith(run, 0));
    expect(hubApiFetch).not.toHaveBeenCalled();
    expect(run.lines.join('')).not.toContain('which has already ended');
    expect(run.lines.join('')).toContain('deployment dep-1 is already ending');
  });

  it('refuses a holding membership of an ended deployment without calling the hub', async () => {
    const deviceId = simDeviceUuid(0);
    pgQuery.mockImplementation((sql: string) => {
      if (sql.includes('to_regclass')) return Promise.resolve({ rows: [{ present: true }], rowCount: 1 });
      if (sql.includes('FROM plugin_ufm.membership')) {
        const rows = sql.includes("m.status = 'released'")
          ? []
          : [
              {
                deployment_id: 'dep-1',
                device_id: deviceId,
                status: 'applied',
                last_error: null,
                last_plan_id: 'plan-1',
                deployment_open: false,
              },
            ];
        return Promise.resolve({ rows, rowCount: rows.length });
      }
      if (sql.includes('FROM "Server"')) return Promise.resolve({ rows: [{ id: 'server-1' }], rowCount: 1 });
      if (sql.includes('FROM "Device"'))
        return Promise.resolve({ rows: [{ id: deviceId, name: 'device', zoneId: 'zone-1' }], rowCount: 1 });
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    const { svc, runner, run } = await makeResetService(VM_ROSTER);

    svc.reset('cpu-1');

    await vi.waitFor(() => expect(runner.finalize).toHaveBeenCalledWith(run, 1));
    expect(hubApiSignIn).not.toHaveBeenCalled();
    expect(sqlCalls('UPDATE')).toEqual([]);
    expect(run.lines.join('')).toContain('of deployment dep-1, which has already ended, so the hub cannot release it');
  });

  // an end-rental already ran: the plugin released first, the saga still wipes the node (hydrabot, !1446)
  it('waits for a deprovision already in flight, with no second end-rental, before it resets', async () => {
    const deviceId = simDeviceUuid(0);
    const released = {
      deployment_id: 'dep-1',
      device_id: deviceId,
      status: 'released',
      last_error: null,
      last_plan_id: 'plan-1',
      deployment_open: true,
    };
    const jobReads: number[] = [];
    pgQuery.mockImplementation((sql: string) => {
      if (sql.includes('to_regclass')) return Promise.resolve({ rows: [{ present: true }], rowCount: 1 });
      if (sql.includes('FROM plugin_ufm.membership')) {
        const rows = sql.includes('m.status = ANY') ? [] : [released];
        return Promise.resolve({ rows, rowCount: rows.length });
      }
      if (sql.includes('FROM "LifecycleJob"')) {
        jobReads.push(pgQuery.mock.invocationCallOrder.at(-1) ?? 0);
        const phase = jobReads.length < 3 ? 'RUNNING' : 'COMPLETED';
        return Promise.resolve({ rows: [{ id: 'job-9', phase, error: null }], rowCount: 1 });
      }
      if (sql.includes('FROM "Server"')) return Promise.resolve({ rows: [{ id: 'server-1' }], rowCount: 1 });
      if (sql.includes('FROM "Device"'))
        return Promise.resolve({ rows: [{ id: deviceId, name: 'device', zoneId: 'zone-1' }], rowCount: 1 });
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    const { svc, runner, run } = await makeResetService(VM_ROSTER);

    svc.reset('cpu-1');

    await vi.waitFor(() => expect(runner.finalize).toHaveBeenCalledWith(run, 0));
    expect(hubApiSignIn).not.toHaveBeenCalled();
    expect(hubApiFetch).not.toHaveBeenCalled();
    const [deploymentReset] = sqlCalls('UPDATE "Deployment"');
    expect(deploymentReset).toBeGreaterThan(jobReads[2]);
    expect(run.lines.join('')).toContain('deployment dep-1 is already ending; waiting for its deprovision');
  });

  it('keeps the plain SQL reset when the membership table is absent', async () => {
    const deviceId = simDeviceUuid(0);
    wirePgWithMembership(deviceId, { table: false });
    const { svc, runner, run } = await makeResetService(VM_ROSTER);

    svc.reset('cpu-1');

    await vi.waitFor(() => expect(runner.finalize).toHaveBeenCalledWith(run, 0));
    expect(hubApiSignIn).not.toHaveBeenCalled();
    expect(hubApiFetch).not.toHaveBeenCalled();
    expect(sqlCalls('UPDATE "Deployment"')).toHaveLength(1);
  });
});
