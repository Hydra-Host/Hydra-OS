import type { Mock } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetOobConfigForTests } from '../../oob/oob.config.js';
import type { RedfishHttpResponse, RedfishRequestParams } from '../vendor/base/base.js';
import { logger, RedfishDevice } from '../vendor/base/base.js';
import { RedfishDellHandler } from '../vendor/dell/dell.js';
import { DELL_LAST_RESET_UNKNOWN } from '../vendor/dell/lib.js';

delete process.env.BROKKR_ENV;
delete process.env.HH_ENV;
delete process.env.ENVIRONMENT;

function jsonResponse(body: unknown): RedfishHttpResponse {
  return { status: 200, text: JSON.stringify(body), headers: {} };
}

type RequesterMock = Mock<(params: RedfishRequestParams) => Promise<RedfishHttpResponse>>;

function makeHandler(): { handler: RedfishDellHandler; requester: RequesterMock } {
  const device = new RedfishDevice('job-1', 'dev-1', '10.0.0.5', 'root', 'calvin');
  device.rebootTimeout = 0;
  device.jobserviceEndpoint = '/redfish/v1/Managers/iDRAC.Embedded.1/Oem/Dell/Jobs';
  device.systemEndpoint = '/redfish/v1/Systems/System.Embedded.1';
  device.rebootEndpoint = '/redfish/v1/Systems/System.Embedded.1/Actions/ComputerSystem.Reset';
  device.biosPatchEndpoint = '/redfish/v1/Systems/System.Embedded.1/Bios/Settings';
  device.dellLcServiceEndpoint = '';
  const requester = vi.fn<(params: RedfishRequestParams) => Promise<RedfishHttpResponse>>();
  return { handler: new RedfishDellHandler(device, 'job-1', requester), requester };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('waitForBiosJobTerminal', () => {
  it('polls the job URI until it reaches Completed', async () => {
    const { handler, requester } = makeHandler();
    requester
      .mockResolvedValueOnce(jsonResponse({ JobState: 'Running', PercentComplete: 50 }))
      .mockResolvedValueOnce(jsonResponse({ JobState: 'Running', PercentComplete: 80 }))
      .mockResolvedValueOnce(jsonResponse({ JobState: 'Completed', PercentComplete: 100 }));

    const outcome = await handler.waitForBiosJobTerminal('/redfish/v1/Managers/iDRAC.Embedded.1/Oem/Dell/Jobs/JID_1');

    expect(outcome).toBe('completed');
    expect(requester).toHaveBeenCalledTimes(3);
    for (const call of requester.mock.calls) {
      expect(call[0]?.url).toBe('https://10.0.0.5:443/redfish/v1/Managers/iDRAC.Embedded.1/Oem/Dell/Jobs/JID_1');
    }
  });

  it('returns failed on a terminal failure state', async () => {
    const { handler, requester } = makeHandler();
    requester.mockResolvedValueOnce(jsonResponse({ JobState: 'Failed', PercentComplete: 10, Message: 'boom' }));

    const outcome = await handler.waitForBiosJobTerminal('/jobs/JID_2');

    expect(outcome).toBe('failed');
  });
});

describe('waitForBiosJobTerminal deadlines', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('DELL_BIOS_JOB_STALL_TIMEOUT_SECONDS', '5');
    vi.stubEnv('DELL_BIOS_JOB_ABSOLUTE_TIMEOUT_SECONDS', '20');
    resetOobConfigForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    resetOobConfigForTests();
  });

  function startPolling(rebootTimeout: number, respond: (poll: number) => unknown) {
    const { handler, requester } = makeHandler();
    handler.device.rebootTimeout = rebootTimeout;
    let poll = 0;
    requester.mockImplementation(() => Promise.resolve(jsonResponse(respond(poll++))));
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const state: { outcome: string | undefined } = { outcome: undefined };
    void handler.waitForBiosJobTerminal('/jobs/JID_DEADLINE').then((o) => {
      state.outcome = o;
    });
    return { requester, errorSpy, state };
  }

  it('stalls a job whose progress never rises', async () => {
    const { requester, errorSpy, state } = startPolling(1, () => ({ JobState: 'Running', PercentComplete: 10 }));

    await vi.advanceTimersByTimeAsync(6_000);

    expect(state.outcome).toBe('stalled');
    expect(requester.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]?.[0]).toMatch(/stalled at 10\.0% for 5s/);
  });

  it('stalls a job whose progress oscillates instead of resetting the stall clock on every change', async () => {
    const { requester, errorSpy, state } = startPolling(1, (poll) => ({
      JobState: 'Running',
      PercentComplete: poll % 2 === 0 ? 10 : 11,
    }));

    await vi.advanceTimersByTimeAsync(7_000);

    expect(state.outcome).toBe('stalled');
    expect(requester.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(errorSpy.mock.calls[0]?.[0]).toMatch(/stalled at 11\.0%/);
  });

  it('times out a job that keeps creeping forward at the absolute deadline', async () => {
    const { errorSpy, state } = startPolling(1, (poll) => ({
      JobState: 'Running',
      PercentComplete: 10 + poll * 0.001,
    }));

    await vi.advanceTimersByTimeAsync(19_000);
    expect(state.outcome).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.outcome).toBe('timed_out');
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]?.[0]).toMatch(/exceeded absolute timeout of 20s/);
  });

  it('returns completed on the first poll without waiting for any deadline', async () => {
    const { requester, state } = startPolling(1, () => ({ JobState: 'Completed', PercentComplete: 100 }));

    await vi.advanceTimersByTimeAsync(1_000);

    expect(state.outcome).toBe('completed');
    expect(requester).toHaveBeenCalledTimes(1);
  });

  it('returns failed on a terminal failure state without waiting for any deadline', async () => {
    const { requester, state } = startPolling(1, () => ({ JobState: 'Failed', PercentComplete: 10, Message: 'boom' }));

    await vi.advanceTimersByTimeAsync(1_000);

    expect(state.outcome).toBe('failed');
    expect(requester).toHaveBeenCalledTimes(1);
  });

  it('keeps the 20-minute stall under default env', async () => {
    vi.unstubAllEnvs();
    resetOobConfigForTests();
    const { state } = startPolling(45, () => ({ JobState: 'Running', PercentComplete: 10 }));

    await vi.advanceTimersByTimeAsync(45_000 + 1_199_000);
    expect(state.outcome).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.outcome).toBe('stalled');
  });
});

describe('createBiosConfigJob', () => {
  it('diffs the job list to resolve the new BIOSConfiguration job URI', async () => {
    const { handler, requester } = makeHandler();
    const preexisting = { '@odata.id': '/jobs/JID_1', JobType: 'BIOSConfiguration', StartTime: '2024-01-01T00:00:00' };
    const created = { '@odata.id': '/jobs/JID_2', JobType: 'BIOSConfiguration', StartTime: '2024-01-02T00:00:00' };
    requester
      .mockResolvedValueOnce(jsonResponse({ Members: [preexisting] }))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({ Members: [preexisting, created] }));

    const [accepted, jobUrl] = await handler.createBiosConfigJob();

    expect(accepted).toBe(true);
    expect(jobUrl).toBe('/jobs/JID_2');
    const postParams = requester.mock.calls[1]?.[0];
    expect(postParams?.method).toBe('POST');
    expect(postParams?.body).toBe(
      JSON.stringify({
        JobType: 'BIOSConfiguration',
        TargetSettingsURI: '/redfish/v1/Systems/System.Embedded.1/Bios/Settings',
        RebootJobType: 'PowerCycle',
      }),
    );
  });

  it('reports not-accepted when the POST returns an error envelope', async () => {
    const { handler, requester } = makeHandler();
    requester
      .mockResolvedValueOnce(jsonResponse({ Members: [] }))
      .mockResolvedValueOnce(jsonResponse({ error: { '@Message.ExtendedInfo': [{ Message: 'job already queued' }] } }));

    const [accepted, jobUrl] = await handler.createBiosConfigJob();

    expect(accepted).toBe(false);
    expect(jobUrl).toBe('');
  });
});

describe('runBiosConfigLifecycle', () => {
  it('issues a plain reboot when no BIOS settings are pending and clears rebootNeeded once the host is back', async () => {
    const { handler, requester } = makeHandler();
    handler.device.rebootNeeded = true;
    requester
      .mockResolvedValueOnce(jsonResponse({ LastResetTime: '2024-01-01T00:00:00+00:00' }))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(
        jsonResponse({
          BootProgress: { LastState: 'SystemHardwareInitializationComplete' },
          Status: { Health: 'OK' },
          LastResetTime: '2024-01-01T00:30:00+00:00',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          BootProgress: { LastState: 'OSRunning' },
          Status: { Health: 'OK' },
          LastResetTime: '2024-01-01T01:00:00+00:00',
        }),
      );

    const outcome = await handler.runBiosConfigLifecycle();

    expect(outcome).toBe('lifecycleRan');
    expect(handler.device.rebootNeeded).toBe(false);
    const postParams = requester.mock.calls[1]?.[0];
    expect(postParams?.method).toBe('POST');
    expect(postParams?.body).toBe(JSON.stringify({ ResetType: 'GracefulRestart' }));
  });

  it('returns jobRefused and keeps rebootNeeded when iDRAC refuses the BIOS config job', async () => {
    const { handler, requester } = makeHandler();
    handler.device.rebootNeeded = true;
    handler.device.biosPendingParams = { EnableTdx: 'Enabled' };
    requester
      .mockResolvedValueOnce(jsonResponse({ LastResetTime: '2024-01-01T00:00:00+00:00' }))
      .mockResolvedValueOnce(jsonResponse({ Members: [] }))
      .mockResolvedValueOnce(jsonResponse({ error: { '@Message.ExtendedInfo': [{ Message: 'job already queued' }] } }));

    const outcome = await handler.runBiosConfigLifecycle();

    expect(outcome).toBe('jobRefused');
    expect(handler.device.rebootNeeded).toBe(true);
    expect(requester).toHaveBeenCalledTimes(3);
  });
});

describe('getLastResetTime', () => {
  it('reports the idrac10 zero timestamp as an unknown baseline so SEL entries are not all read as post-reset', async () => {
    const { handler, requester } = makeHandler();
    requester.mockResolvedValueOnce(jsonResponse({ LastResetTime: '0000-00-00T00:00:00+00:00' }));

    expect(await handler.getLastResetTime()).toBe(DELL_LAST_RESET_UNKNOWN);
  });

  it('keeps a real reset time as the baseline', async () => {
    const { handler, requester } = makeHandler();
    requester.mockResolvedValueOnce(jsonResponse({ LastResetTime: '2024-01-01T00:00:00+00:00' }));

    expect(await handler.getLastResetTime()).toBe('2024-01-01T00:00:00+00:00');
  });
});

describe('parseIso', () => {
  it('parses ISO timestamps with offsets and Z suffixes', () => {
    const withOffset = RedfishDellHandler.parseIso('2024-01-01T00:00:00+00:00');
    const withZ = RedfishDellHandler.parseIso('2024-01-01T00:00:00Z');
    expect(withOffset).not.toBeNull();
    expect(withOffset).toBe(withZ);
  });

  it('returns null for empty or malformed values', () => {
    expect(RedfishDellHandler.parseIso(null)).toBeNull();
    expect(RedfishDellHandler.parseIso('')).toBeNull();
    expect(RedfishDellHandler.parseIso('not-a-date')).toBeNull();
  });
});
