import type { Mock } from 'vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RedfishHttpResponse, RedfishRequestParams } from '../vendor/base/base.js';
import { RedfishDevice } from '../vendor/base/base.js';
import { RedfishTeeHandler } from '../vendor/base/tee.js';
import { RedfishDellHandler } from '../vendor/dell/dell.js';

delete process.env.BROKKR_ENV;
delete process.env.HH_ENV;
delete process.env.ENVIRONMENT;

const BASE = 'https://10.0.0.5:443';
const JOBS = '/redfish/v1/Managers/iDRAC.Embedded.1/Oem/Dell/Jobs';
const SYSTEM = '/redfish/v1/Systems/System.Embedded.1';
const RESET = `${SYSTEM}/Actions/ComputerSystem.Reset`;
const BIOS = `${SYSTEM}/Bios`;
const BIOS_SETTINGS = `${SYSTEM}/Bios/Settings`;
const COMMITTED_JOB = `${JOBS}/JID_COMMITTED`;

type RequesterMock = Mock<(params: RedfishRequestParams) => Promise<RedfishHttpResponse>>;

interface BmcState {
  jobs: Record<string, unknown>[];
  committedJobState: string;
  liveBios: Record<string, unknown>;
}

function jsonResponse(body: unknown): RedfishHttpResponse {
  return { status: 200, text: JSON.stringify(body), headers: {} };
}

function makeDevice(): RedfishDevice {
  const device = new RedfishDevice('job-1', 'dev-1', '10.0.0.5', 'root', 'calvin');
  device.vendor = 'dell';
  device.controller = 'idrac9';
  device.model = 'xe9680';
  device.rebootTimeout = 0;
  device.jobserviceEndpoint = JOBS;
  device.systemEndpoint = SYSTEM;
  device.rebootEndpoint = RESET;
  device.biosGetEndpoint = BIOS;
  device.biosPatchEndpoint = BIOS_SETTINGS;
  device.dellLcServiceEndpoint = '';
  return device;
}

function bmc(state: BmcState): RequesterMock {
  let systemReads = 0;
  return vi.fn<(params: RedfishRequestParams) => Promise<RedfishHttpResponse>>(async (params) => {
    const path = params.url.replace(BASE, '');
    if (params.method === 'GET' && path.startsWith(`${JOBS}?`)) return jsonResponse({ Members: state.jobs });
    if (params.method === 'GET' && path === COMMITTED_JOB) {
      return jsonResponse({ JobState: state.committedJobState, PercentComplete: 100 });
    }
    if (params.method === 'GET' && path === SYSTEM) {
      systemReads += 1;
      return jsonResponse(
        systemReads === 1
          ? { LastResetTime: '2026-10-09T19:00:00+00:00' }
          : {
              BootProgress: { LastState: 'OSRunning' },
              Status: { Health: 'OK' },
              LastResetTime: '2026-10-09T19:10:00+00:00',
            },
      );
    }
    if (params.method === 'GET' && path === BIOS) return jsonResponse({ Attributes: state.liveBios });
    if (params.method === 'GET' && path === BIOS_SETTINGS) return jsonResponse({ Attributes: {} });
    if (params.method === 'POST' && path === RESET) return jsonResponse({});
    throw new Error(`unexpected ${params.method} ${path}`);
  });
}

function calls(requester: RequesterMock, method: string, path: string): RedfishRequestParams[] {
  return requester.mock.calls
    .map(([params]) => params)
    .filter((p) => p.method === method && p.url === `${BASE}${path}`);
}

const committedBiosJob = { '@odata.id': COMMITTED_JOB, JobType: 'BIOSConfiguration', JobState: 'Scheduled' };

afterEach(() => {
  vi.restoreAllMocks();
});

describe('findPendingBiosJobUrl', () => {
  it('finds a committed BIOS job and ignores finished or non-BIOS jobs that do not block BIOS writes', async () => {
    const requester = bmc({
      jobs: [
        { '@odata.id': `${JOBS}/JID_DONE`, JobType: 'BIOSConfiguration', JobState: 'Completed' },
        { '@odata.id': `${JOBS}/JID_FAILED`, JobType: 'BIOSConfiguration', JobState: 'Failed' },
        { '@odata.id': `${JOBS}/JID_FW`, JobType: 'FirmwareUpdate', JobState: 'Scheduled' },
        committedBiosJob,
      ],
      committedJobState: 'Scheduled',
      liveBios: {},
    });
    const handler = new RedfishDellHandler(makeDevice(), 'job-1', requester);

    expect(await handler.findPendingBiosJobUrl()).toBe(COMMITTED_JOB);
  });
});

describe('applyCommittedBiosJob', () => {
  it('leaves the host alone when no BIOS job is committed', async () => {
    const requester = bmc({ jobs: [], committedJobState: 'Completed', liveBios: {} });
    const handler = new RedfishDellHandler(makeDevice(), 'job-1', requester);

    expect(await handler.applyCommittedBiosJob()).toBe(true);
    expect(calls(requester, 'POST', RESET)).toHaveLength(0);
    expect(handler.device.lastHostResetAt).toBeNull();
  });

  it('reboots to run a committed BIOS job and refreshes the BIOS view so later writes compare against live values', async () => {
    const requester = bmc({
      jobs: [committedBiosJob],
      committedJobState: 'Completed',
      liveBios: { IntelSgx: 'Off', BootMode: 'Uefi' },
    });
    const device = makeDevice();
    device.rebootNeeded = true;
    device.biosParams = { IntelSgx: 'On' };
    device.biosPendingParams = { PxeDev1Interface: 'NIC.Integrated.1-1-1' };
    const handler = new RedfishDellHandler(device, 'job-1', requester);

    expect(await handler.applyCommittedBiosJob()).toBe(true);
    expect(calls(requester, 'POST', RESET).map((p) => p.body)).toEqual([
      JSON.stringify({ ResetType: 'GracefulRestart' }),
    ]);
    expect(calls(requester, 'GET', BIOS_SETTINGS)).toHaveLength(1);
    expect(device.biosParams).toEqual({ IntelSgx: 'Off', BootMode: 'Uefi' });
    expect(device.biosPendingParams).toEqual({});
    expect(device.rebootNeeded).toBe(false);
    expect(device.lastHostResetAt).not.toBeNull();
  });

  it('reports failure when the committed job fails so callers do not stage writes the iDRAC will reject', async () => {
    const requester = bmc({ jobs: [committedBiosJob], committedJobState: 'Failed', liveBios: {} });
    const handler = new RedfishDellHandler(makeDevice(), 'job-1', requester);

    expect(await handler.applyCommittedBiosJob()).toBe(false);
  });
});

describe('Dell setTee with a committed BIOS job', () => {
  it('runs the committed job before the first TEE BIOS write, then completes the disable', async () => {
    const requester = bmc({ jobs: [committedBiosJob], committedJobState: 'Completed', liveBios: {} });
    const handler = new RedfishTeeHandler(makeDevice(), 'job-1', requester);
    const writeBios = vi.spyOn(handler, 'writeBiosParam').mockImplementation(async (key, value, parentKey = null) => ({
      key,
      resolvedKey: key,
      parentKey,
      status: 'written',
      patchIssued: true,
      before: null,
      written: value,
      settle: 'pendingReset',
      messageIds: [],
    }));

    expect(await handler.setTee(false)).toBe(true);

    const resetOrder =
      requester.mock.invocationCallOrder[
        requester.mock.calls.findIndex(([p]) => p.method === 'POST' && p.url === `${BASE}${RESET}`)
      ];
    expect(resetOrder).toBeDefined();
    expect(writeBios).toHaveBeenCalledWith('IntelSgx', 'Off');
    expect(Math.min(...writeBios.mock.invocationCallOrder)).toBeGreaterThan(resetOrder ?? Infinity);
  });

  it('does not attempt any TEE BIOS write while the committed job cannot be applied', async () => {
    const requester = bmc({ jobs: [committedBiosJob], committedJobState: 'Failed', liveBios: {} });
    const handler = new RedfishTeeHandler(makeDevice(), 'job-1', requester);

    expect(await handler.setTee(false)).toBe(false);
    expect(requester.mock.calls.filter(([p]) => p.method === 'PATCH')).toHaveLength(0);
  });
});
