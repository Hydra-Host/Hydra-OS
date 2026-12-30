import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  RedfishSessionFactory,
  STACK_DIVERGENCE_LOG,
  type RedfishSessionWarning,
} from '../../session/redfish-session.js';
import { BMC_STACKS } from '../../stacks/index.js';
import { logger, RedfishDevice } from '../../vendor/base/base.js';
import { vendorProfileFor } from '../../vendor/base/registry.js';
import { transcriptRequester } from '../corpus/replay.js';
import { Transcript } from '../corpus/transcript.js';
import { isTestPlaceholder } from '../identity/probe-tree.js';
import { loadSupermicroTeeFixture, SUPERMICRO_X14_FIXTURE } from '../supermicro-tee.testutil.js';
import { FRU_BLANK_TREE } from './fru-blank-tree.testutil.js';

function x14Transcript(): Transcript {
  return Transcript.parse(loadSupermicroTeeFixture(SUPERMICRO_X14_FIXTURE).tree).override({
    '/redfish': { v1: '/redfish/v1' },
  });
}

function openSession(transcript: Transcript) {
  const { requester, session: replay } = transcriptRequester(transcript);
  const warnings: RedfishSessionWarning[] = [];
  const factory = new RedfishSessionFactory({
    stacks: BMC_STACKS,
    isPlaceholder: isTestPlaceholder,
    onWarning: (warning) => warnings.push(warning),
    requester,
  });
  const device = new RedfishDevice('session-job', 'session-device', '127.0.0.1', 'u', 'p');
  return { factory, device, session: factory.open(device, 'session-job'), replay, warnings };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('RedfishSession on the FRU-blank Aivres OpenBMC board', () => {
  it('resolves aivres-openbmc, routes ami-megarac and pins the AMI profile', async () => {
    const { session, device } = openSession(Transcript.parse(FRU_BLANK_TREE));

    const routed = await session.load();

    expect(device.tag()).toBe('ami.openbmc.intel');
    expect(routed.resolvedStack).toBe('aivres-openbmc');
    expect(routed.routingStack).toBe('ami-megarac');
    expect(vendorProfileFor(device)).toBe(BMC_STACKS['ami-megarac'].profile());
  });

  it('logs one divergence and reports it once', async () => {
    const warn = vi.spyOn(logger, 'warning');
    const { session, warnings } = openSession(Transcript.parse(FRU_BLANK_TREE));

    await session.load();

    expect(warn.mock.calls.filter(([message]) => message.startsWith(STACK_DIVERGENCE_LOG))).toHaveLength(1);
    expect(warnings).toEqual([
      {
        jobId: 'session-job',
        deviceId: 'session-device',
        resolvedStack: 'aivres-openbmc',
        routingStack: 'ami-megarac',
        tag: 'ami.openbmc.intel',
        identityWarning: null,
        divergence: {
          resolvedStack: 'aivres-openbmc',
          routingStack: 'ami-megarac',
          legacyProfile: 'AmiVendorProfile',
          tag: 'ami.openbmc.intel',
        },
      },
    ]);
  });

  it('serves the repeated Bios read and every identity read from the session cache', async () => {
    const { session, replay } = openSession(Transcript.parse(FRU_BLANK_TREE));

    await session.load();

    expect(replay.queried).toEqual([
      '/redfish',
      '/redfish/v1/',
      '/redfish/v1/Systems',
      '/redfish/v1/Systems/1',
      '/redfish/v1/Managers/1',
      '/redfish/v1/Systems/1/Bios',
    ]);
  });
});

describe('RedfishSession on the X14 fixture', () => {
  it('keeps routing parity and records the X14 board generation', async () => {
    const { session, device, warnings } = openSession(x14Transcript());

    const routed = await session.load();

    expect(device.tag()).toBe('supermicro.ast2600.sys-222ha-tn');
    expect(routed.resolvedStack).toBe('supermicro');
    expect(routed.routingStack).toBe('supermicro');
    expect(routed.divergence).toBeNull();
    expect(routed.platformGeneration).toEqual({ value: 'X14', source: 'chassis', raw: 'X14DBM-AP' });
    expect(warnings).toEqual([]);
  });

  it('reads the System once and adds only the Chassis to the discovery reads', async () => {
    const { session, replay } = openSession(x14Transcript());

    await session.load();

    expect(replay.queried.filter((path) => path === '/redfish/v1/Systems/1')).toHaveLength(1);
    expect(replay.queried.filter((path) => path === '/redfish/v1/Chassis/1')).toHaveLength(1);
    expect(new Set(replay.queried).size).toBe(replay.queried.length);
  });
});

describe('RedfishSession lifecycle', () => {
  it('loads once and returns the same session for the same device', async () => {
    const { factory, device, session, replay } = openSession(Transcript.parse(FRU_BLANK_TREE));

    await session.load();
    const reads = replay.queried.length;
    await session.load();
    await session.teeHandler();

    expect(factory.open(device, 'session-job')).toBe(session);
    expect(replay.queried).toHaveLength(reads);
  });

  it('reads through to the BMC once the session has loaded', async () => {
    const { session, replay } = openSession(Transcript.parse(FRU_BLANK_TREE));

    const boot = await session.bootHandler();
    await boot.fetch('GET', '/redfish/v1/Systems/1', {});

    expect(replay.queried.filter((path) => path === '/redfish/v1/Systems/1')).toHaveLength(2);
  });

  it('reports an unreadable identity and keeps default routing when the BMC serves no Redfish root', async () => {
    const { session, device, replay, warnings } = openSession(Transcript.parse({}));

    const routed = await session.load();

    expect(replay.queried).toEqual(['/redfish']);
    expect(device.tag()).toBe('..');
    expect(routed.resolvedStack).toBe('unknown');
    expect(routed.routingStack).toBe('unknown');
    expect(routed.warning).toEqual({
      code: 'identityUnreadable',
      document: 'serviceRoot',
      path: null,
      reason: 'linkMissing',
    });
    expect(warnings).toHaveLength(1);
  });

  it('rejects load when discovery throws', async () => {
    const { session } = openSession(Transcript.parse({ '/redfish': { v1: '/redfish/v1/' }, '/redfish/v1/': [] }));

    await expect(session.load()).rejects.toThrow("cannot read property 'get' of array");
  });
});
