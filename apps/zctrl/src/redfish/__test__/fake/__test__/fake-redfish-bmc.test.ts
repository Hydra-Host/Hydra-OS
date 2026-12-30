import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  activeFakeClock,
  FAKE_CLOCK_EPOCH_MS,
  FakeClock,
  installFakeClock,
  uninstallFakeClock,
} from '../../../../__test__/fake-clock.js';
import { GoldenTape } from '../../../../__test__/golden-transcript.js';
import { defaultRedfishRequester, type JsonRecord, RedfishDevice } from '../../../vendor/base/base.js';
import { RedfishBiosHandler } from '../../../vendor/base/bios.js';
import { RedfishDellHandler } from '../../../vendor/dell/dell.js';
import { Transcript } from '../../corpus/transcript.js';
import { FAKE_CAPABILITIES, fakeCapability } from '../capabilities.js';
import { FakeRedfishBmc, type FakeEndpoints, type FakeKnobs, type FakeResponse } from '../fake-redfish-bmc.js';
import { startFakeHttpServer } from '../fake-http.js';
import {
  type ApplyOnReset,
  DELL_JOBS,
  type EtagPolicy,
  type FakePersonality,
  type JobModel,
  type PatchReply,
  type ResetModel,
  type SettingsSemantics,
  tagged,
  X14_PERSONALITY,
} from '../personalities.js';

vi.mock(import('../../../vendor/base/base.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  sleep: (await import('../../../../__test__/fake-clock.js')).fakeClockSleep,
}));

const SYSTEM = '/redfish/v1/Systems/1';
const BIOS = `${SYSTEM}/Bios`;
const SETTINGS = `${BIOS}/Settings`;
const RESET = `${SYSTEM}/Actions/ComputerSystem.Reset`;
const JOBS_EXPANDED = `${DELL_JOBS.jobsCollection.value}?$expand=*($levels=1)`;
const ENDPOINTS: FakeEndpoints = { system: SYSTEM, bios: BIOS, settings: SETTINGS, resetTarget: RESET };
const covered: string[] = [];

function capabilityIt(id: string, test: () => Promise<void> | void): void {
  covered.push(id);
  it(`${id}: ${fakeCapability(id).selfTest}`, test);
}

function personality(overrides: Partial<FakePersonality> = {}): FakePersonality {
  return {
    ...X14_PERSONALITY,
    settingsSemantics: tagged<SettingsSemantics>('emptyUntilWrite', 'assumed', 'fake self-test'),
    patchReply: tagged<PatchReply>('extendedInfoSuccess', 'assumed', 'fake self-test'),
    ...overrides,
  };
}

function tree(settings: JsonRecord | null, extra: Record<string, unknown>): Transcript {
  return Transcript.parse({
    [SYSTEM]: {
      '@odata.id': SYSTEM,
      PowerState: 'On',
      LastResetTime: '2000-01-01T00:00:00+00:00',
      BootProgress: { LastState: 'OSRunning' },
      Status: { Health: 'OK' },
    },
    [BIOS]: { '@odata.id': BIOS, '@odata.etag': 'W/"bios-7"', Attributes: { ProcVirtualization: 'Disabled', Tme: 'Disabled' } },
    [SETTINGS]: settings === null ? { '@odata.id': SETTINGS } : { '@odata.id': SETTINGS, Attributes: settings },
    ...extra,
  });
}

function bmc(
  settings: JsonRecord | null,
  overrides: Partial<FakePersonality> = {},
  knobs: FakeKnobs = {},
  extra: Record<string, unknown> = {},
): FakeRedfishBmc {
  return new FakeRedfishBmc(tree(settings, extra), personality(overrides), ENDPOINTS, installFakeClock(new FakeClock()), knobs);
}

function get(fake: FakeRedfishBmc, path: string): FakeResponse {
  return fake.handle({ method: 'GET', path, ifMatch: null, contentType: null, body: null });
}

function patch(fake: FakeRedfishBmc, path: string, body: JsonRecord, ifMatch: string | null = null): FakeResponse {
  return fake.handle({ method: 'PATCH', path, ifMatch, contentType: 'application/json', body: JSON.stringify(body) });
}

function post(fake: FakeRedfishBmc, path: string, body: JsonRecord): FakeResponse {
  return fake.handle({ method: 'POST', path, ifMatch: null, contentType: 'application/json', body: JSON.stringify(body) });
}

function json(response: FakeResponse): unknown {
  return JSON.parse(response.text);
}

function biosHandler(fake: FakeRedfishBmc): RedfishBiosHandler {
  const device = new RedfishDevice('fake-job', 'fake-device', '198.18.0.10', 'fake', 'fake');
  device.vendor = 'selftest';
  device.biosGetEndpoint = BIOS;
  device.biosPatchEndpoint = SETTINGS;
  return new RedfishBiosHandler(device, 'fake-job', fake.requester);
}

function dellDevice(): RedfishDevice {
  const device = new RedfishDevice('fake-job', 'fake-device', '198.18.0.10', 'fake', 'fake');
  device.systemEndpoint = SYSTEM;
  device.biosPatchEndpoint = SETTINGS;
  device.jobserviceEndpoint = DELL_JOBS.jobsCollection.value;
  device.rebootEndpoint = RESET;
  device.dellLcServiceEndpoint = DELL_JOBS.lcStatusAction.value;
  device.biosPendingParams = { Tme: 'Enabled' };
  device.rebootNeeded = true;
  return device;
}

const DELL_OVERRIDES: Partial<FakePersonality> = {
  settingsSemantics: tagged<SettingsSemantics>('delta', 'assumed', 'fake self-test'),
  applyOnReset: tagged<ApplyOnReset>('jobOnly', 'assumed', 'fake self-test'),
  jobModel: tagged<JobModel>(DELL_JOBS, 'assumed', 'fake self-test'),
  resetModel: tagged<ResetModel>({ lastResetTime: 'advance' }, 'assumed', 'fake self-test'),
};

afterEach(() => {
  uninstallFakeClock();
});

describe('FakeRedfishBmc', () => {
  capabilityIt('treeServe', () => {
    const fake = bmc(null);
    const system = get(fake, SYSTEM);

    expect(system.status).toBe(200);
    expect(json(system)).toMatchObject({ '@odata.id': SYSTEM, PowerState: 'On' });
    expect(system.headers['ETag']).toBe('W/"1"');
    expect(get(fake, BIOS).headers['ETag']).toBe('W/"bios-7"');
  });

  capabilityIt('unknownGet404', () => {
    const fake = bmc(null);

    expect(get(fake, '/redfish/v1/Nowhere').status).toBe(404);
    expect(fake.missed).toEqual(['/redfish/v1/Nowhere']);
  });

  capabilityIt('errorBodyStatus', () => {
    const errorOf = (messageId: string): JsonRecord => ({
      error: { '@Message.ExtendedInfo': [{ MessageId: messageId, Message: 'stored error' }] },
    });
    const fake = bmc(null, {}, {}, {
      '/err/missing': errorOf('Base.1.4.ResourceMissingAtURI'),
      '/err/method': errorOf('IDRAC.2.9.SYS402'),
      '/err/license': errorOf('Base.v1_4_0.OemLicenseNotPassed'),
      '/err/code': { error: { code: 'Base.v1_10_3.GeneralError' } },
      '/err/none': { error: {} },
      '/err/action': errorOf('Base.1.8.ActionNotSupported'),
      '/err/bare-license': errorOf('Acme.1.0.LicenseNotPassed'),
      '/err/foreign-oem': errorOf('Acme.1.0.SYS402'),
      '/err/privilege': errorOf('Base.1.8.InsufficientPrivilege'),
      '/err/busy': errorOf('Base.1.8.ServiceTemporarilyUnavailable'),
      '/err/index': errorOf('Base.1.8.InvalidIndex'),
      '/err/second': {
        error: {
          '@Message.ExtendedInfo': [{ MessageId: 'Base.1.18.ResetRequired' }, { MessageId: 'Base.1.8.ResourceNotFound' }],
        },
      },
    });
    const paths = [
      '/err/missing',
      '/err/method',
      '/err/license',
      '/err/code',
      '/err/none',
      '/err/action',
      '/err/bare-license',
      '/err/foreign-oem',
      '/err/privilege',
      '/err/busy',
      '/err/index',
      '/err/second',
    ];

    expect(paths.map((path) => get(fake, path).status)).toEqual([404, 405, 403, 500, 500, 405, 403, 500, 403, 503, 400, 404]);
  });

  capabilityIt('nonJsonPageAsError', async () => {
    const fake = bmc(null, {}, {}, { '/page': { unknown: '<html>busy</html>' } });
    const page = get(fake, '/page');

    expect(page.status).toBe(500);
    expect(page.text).toBe('<html>busy</html>');
    expect(page.headers['content-type']).toBe('text/html');
    await expect(biosHandler(fake).fetch('GET', '/page', {})).resolves.toEqual({ unknown: '<html>busy</html>' });
  });

  capabilityIt('settingsSemantics', () => {
    const echo = bmc(
      { ProcVirtualization: 'Disabled', Tme: 'Disabled' },
      { settingsSemantics: tagged<SettingsSemantics>('fullEcho', 'assumed', 'fake self-test') },
    );
    patch(echo, SETTINGS, { Attributes: { Tme: 'Enabled' } });
    const delta = bmc(
      { IscsiF1F2ErrorPrompt: 'Enabled' },
      { settingsSemantics: tagged<SettingsSemantics>('delta', 'assumed', 'fake self-test') },
    );
    patch(delta, SETTINGS, { Attributes: { Tme: 'Enabled' } });
    const empty = bmc(null);
    const untouched = json(get(empty, SETTINGS));
    patch(empty, SETTINGS, { Attributes: { SocketSecurityConfig: { EnableTme: 'Enabled' } } });
    patch(empty, SETTINGS, { Attributes: { SocketSecurityConfig: { EnableTdx: 'Enabled' } } });

    expect(json(get(echo, SETTINGS))).toEqual({ '@odata.id': SETTINGS, Attributes: { ProcVirtualization: 'Disabled', Tme: 'Enabled' } });
    expect(json(get(delta, SETTINGS))).toEqual({ '@odata.id': SETTINGS, Attributes: { IscsiF1F2ErrorPrompt: 'Enabled', Tme: 'Enabled' } });
    expect(untouched).toEqual({ '@odata.id': SETTINGS });
    expect(json(get(empty, SETTINGS))).toEqual({
      '@odata.id': SETTINGS,
      Attributes: { SocketSecurityConfig: { EnableTme: 'Enabled', EnableTdx: 'Enabled' } },
    });
  });

  capabilityIt('applyOnReset', () => {
    const immediate = bmc(null);
    patch(immediate, SETTINGS, { Attributes: { Tme: 'Enabled' } });
    post(immediate, RESET, { ResetType: 'ForceRestart' });
    const jobOnly = bmc(null, { applyOnReset: tagged<ApplyOnReset>('jobOnly', 'assumed', 'fake self-test') });
    patch(jobOnly, SETTINGS, { Attributes: { Tme: 'Enabled' } });
    post(jobOnly, RESET, { ResetType: 'ForceRestart' });
    const never = bmc(null, {}, { applyOnReset: 'never' });
    patch(never, SETTINGS, { Attributes: { Tme: 'Enabled' } });
    post(never, RESET, { ResetType: 'ForceRestart' });
    const second = bmc(null, {}, { applyOnReset: { fromReset: 2 } });
    patch(second, SETTINGS, { Attributes: { Tme: 'Enabled' } });
    post(second, RESET, { ResetType: 'ForceRestart' });
    const afterFirst = second.liveAttributes;
    post(second, RESET, { ResetType: 'ForceRestart' });

    expect(immediate.liveAttributes).toEqual({ ProcVirtualization: 'Disabled', Tme: 'Enabled' });
    expect(immediate.pendingAttributes).toEqual({});
    expect(jobOnly.pendingAttributes).toEqual({ Tme: 'Enabled' });
    expect(never.liveAttributes).toEqual({ ProcVirtualization: 'Disabled', Tme: 'Disabled' });
    expect(afterFirst).toEqual({ ProcVirtualization: 'Disabled', Tme: 'Disabled' });
    expect(second.liveAttributes).toEqual({ ProcVirtualization: 'Disabled', Tme: 'Enabled' });
  });

  capabilityIt('etagPolicy', () => {
    const fake = bmc(null, { etagPolicy: tagged<EtagPolicy>({ requireIfMatch: true }, 'assumed', 'fake self-test') });
    const missing = patch(fake, SETTINGS, { Attributes: { Tme: 'Enabled' } });
    const stale = patch(fake, SETTINGS, { Attributes: { Tme: 'Enabled' } }, 'W/"stale"');
    const etag = get(fake, BIOS).headers['ETag'];
    const fresh = patch(fake, SETTINGS, { Attributes: { Tme: 'Enabled' } }, etag);
    post(fake, RESET, { ResetType: 'ForceRestart' });

    expect([missing.status, stale.status, fresh.status]).toEqual([428, 412, 200]);
    expect(get(fake, BIOS).headers['ETag']).toBe('W/"2"');
    expect(patch(fake, SETTINGS, { Attributes: { Tme: 'Disabled' } }, etag).status).toBe(412);
  });

  capabilityIt('patchReplyKnobs', async () => {
    const dependent = bmc(null, {}, { patchReplies: ['readOnlyDependent'] });
    const dependentResult = await biosHandler(dependent).setBiosParam('Tme', 'Enabled');
    const retry = bmc(null, {}, { patchReplies: ['retryResolution'] });
    const retryResult = await biosHandler(retry).setBiosParam('Tme', 'Enabled');
    const retrySleeps = activeFakeClock().sleeps;
    const bare = bmc(null, {}, { patchReplyDefault: 'bare' });
    const bareResult = await biosHandler(bare).setBiosParam('Tme', 'Enabled');
    const refused = bmc(null, {}, { failPatchKeys: ['Tme'] });
    const refusedResult = await biosHandler(refused).setBiosParam('Tme', 'Enabled');
    const once = bmc(null, {}, { failPatchKeysOnce: ['Tme'] });
    const firstOnce = await biosHandler(once).setBiosParam('Tme', 'Enabled');
    const secondOnce = await biosHandler(once).setBiosParam('Tme', 'Enabled');

    expect(dependentResult).toBe(true);
    expect(dependent.pendingAttributes).toEqual({});
    expect(retryResult).toBe(true);
    expect(retrySleeps).toEqual([15_000]);
    expect(retry.pendingAttributes).toEqual({ Tme: 'Enabled' });
    expect(bareResult).toBe(true);
    expect(refusedResult).toBeNull();
    expect([firstOnce, secondOnce]).toEqual([null, true]);
  });

  capabilityIt('documentPatch', () => {
    const fake = bmc(null, {}, { patchReplies: ['readOnlyDependent'] }, { '/err/stored': { error: {} } });
    const before = get(fake, SYSTEM).headers['ETag'];
    const merged = patch(fake, SYSTEM, { Boot: { BootSourceOverrideTarget: 'Pxe' }, Status: { State: 'Enabled' } });
    const unknown = patch(fake, '/redfish/v1/Nowhere', { Boot: { BootSourceOverrideTarget: 'Pxe' } });
    const stored = patch(fake, '/err/stored', { Boot: { BootSourceOverrideTarget: 'Pxe' } });
    const settings = patch(fake, SETTINGS, { Attributes: { Tme: 'Enabled' } });

    expect(merged.status).toBe(200);
    expect(json(merged)).toEqual({ '@Message.ExtendedInfo': [expect.objectContaining({ MessageId: 'Base.1.8.Success' })] });
    expect(json(get(fake, SYSTEM))).toMatchObject({
      PowerState: 'On',
      Boot: { BootSourceOverrideTarget: 'Pxe' },
      Status: { Health: 'OK', State: 'Enabled' },
    });
    expect([before, get(fake, SYSTEM).headers['ETag']]).toEqual(['W/"1"', 'W/"2"']);
    expect([unknown.status, stored.status]).toEqual([405, 405]);
    expect(settings.status).toBe(400);
    expect(fake.pendingAttributes).toEqual({});
  });

  capabilityIt('dellJobModel', async () => {
    const accepted = bmc({}, DELL_OVERRIDES, {}, { [JOBS_EXPANDED]: { Members: [] } });
    patch(accepted, SETTINGS, { Attributes: { Tme: 'Enabled' } });
    const acceptedDevice = dellDevice();
    await new RedfishDellHandler(acceptedDevice, 'fake-job', accepted.requester).runBiosConfigLifecycle();
    const refused = bmc({}, DELL_OVERRIDES, { dellJobAccepts: false }, { [JOBS_EXPANDED]: { Members: [] } });
    patch(refused, SETTINGS, { Attributes: { Tme: 'Enabled' } });
    const refusedDevice = dellDevice();
    await new RedfishDellHandler(refusedDevice, 'fake-job', refused.requester).runBiosConfigLifecycle();

    expect(acceptedDevice.rebootNeeded).toBe(false);
    expect(accepted.liveAttributes).toEqual({ ProcVirtualization: 'Disabled', Tme: 'Enabled' });
    expect(accepted.resets).toBe(1);
    expect(refusedDevice.rebootNeeded).toBe(true);
    expect(refused.liveAttributes).toEqual({ ProcVirtualization: 'Disabled', Tme: 'Disabled' });
    expect(refused.resets).toBe(0);
  });

  capabilityIt('resetModel', async () => {
    const advancing = bmc(null, { resetModel: tagged<ResetModel>({ lastResetTime: 'advance' }, 'assumed', 'fake self-test') });
    await activeFakeClock().sleep(60_000);
    post(advancing, RESET, { ResetType: 'ForceRestart' });
    const absent = bmc(null);
    post(absent, RESET, { ResetType: 'ForceOff' });

    expect(json(get(advancing, SYSTEM))).toMatchObject({
      PowerState: 'On',
      LastResetTime: new Date(FAKE_CLOCK_EPOCH_MS + 60_000).toISOString(),
    });
    expect(json(get(absent, SYSTEM))).toMatchObject({ PowerState: 'Off', LastResetTime: '2000-01-01T00:00:00+00:00' });
  });

  capabilityIt('httpAdapter', async () => {
    const fake = bmc(null);
    const server = await startFakeHttpServer(fake);
    try {
      const request = { method: 'GET', headers: {}, username: 'fake', password: 'fake', body: null, timeoutS: 5 };
      const bios = await defaultRedfishRequester({ ...request, url: `${server.origin}${BIOS}` });
      const missing = await defaultRedfishRequester({ ...request, url: `${server.origin}/redfish/v1/Nowhere` });

      expect(bios.status).toBe(200);
      expect(JSON.parse(bios.text)).toEqual(json(get(fake, BIOS)));
      expect(bios.headers['etag']).toBe('W/"bios-7"');
      expect(missing.status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it('answers 500 over HTTP when the fake fails to handle a request', async () => {
    const fake = bmc(null);
    vi.spyOn(fake, 'handle').mockImplementation(() => {
      throw new Error('fake handler failed');
    });
    const server = await startFakeHttpServer(fake);
    try {
      const request = { method: 'GET', headers: {}, username: 'fake', password: 'fake', body: null, timeoutS: 5 };
      const failed = await defaultRedfishRequester({ ...request, url: `${server.origin}${BIOS}` });

      expect(failed.status).toBe(500);
      expect(JSON.parse(failed.text)).toEqual({ error: { code: 'Base.1.8.InternalError', message: 'fake handler failed' } });
    } finally {
      await server.close();
    }
  });

  capabilityIt('outageRefused', async () => {
    const fake = bmc(null);
    const tape = new GoldenTape();
    fake.tape = tape;
    fake.outage = 'refused';
    tape.phase('verify');

    await expect(biosHandler(fake).fetch('GET', BIOS, {})).resolves.toEqual({});
    expect(tape.entries).toEqual([
      {
        kind: 'request',
        phase: 'verify',
        method: 'GET',
        path: BIOS,
        ifMatch: null,
        contentType: 'application/json',
        body: null,
        status: null,
        error: 'ECONNREFUSED',
        response: null,
      },
    ]);
  });

  capabilityIt('requestTape', async () => {
    const fake = bmc(null);
    const tape = new GoldenTape();
    fake.tape = tape;
    tape.phase('apply');
    const handler = biosHandler(fake);
    await handler.fetch('GET', BIOS, {});
    await handler.setBiosParam('Tme', 'Enabled');

    expect(tape.entries).toEqual([
      expect.objectContaining({ method: 'GET', path: BIOS, status: 200, response: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } }),
      expect.objectContaining({
        method: 'PATCH',
        path: SETTINGS,
        body: { Attributes: { Tme: 'Enabled' } },
        status: 200,
        response: { '@Message.ExtendedInfo': [expect.objectContaining({ MessageId: 'Base.1.8.Success' })] },
      }),
    ]);
  });

  it('self-tests every capability the table marks as built', () => {
    expect([...covered].sort()).toEqual(
      FAKE_CAPABILITIES.filter((capability) => capability.built)
        .map((capability) => capability.id)
        .sort(),
    );
  });

  it('lists every capability that is not built yet', () => {
    expect(FAKE_CAPABILITIES.filter((capability) => !capability.built).map((capability) => capability.id)).toEqual([
      'settingsDeferral',
      'unhideAfterFence',
      'managerReset',
      'firmwareInventory',
      'httpsAdapter',
      'taskModel',
      'postProgress',
    ]);
  });
});
