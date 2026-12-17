import { isRecord } from '@repo/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { JsonRecord, RedfishBaseHandler } from '../../../vendor/base/base.js';
import { PropertyAccessError, RedfishDevice } from '../../../vendor/base/base.js';
import { RedfishDiscoveryHandler } from '../../../vendor/base/discovery.js';
import type { ReplayOptions } from '../replay.js';
import { replayDevice, replayDiscovery, transcriptRequester } from '../replay.js';
import { ReplaySession, Transcript } from '../transcript.js';

function bodyOf(transcript: Transcript, session: ReplaySession, endpoint: string): unknown {
  const hit = transcript.resolve(endpoint);
  session.record(endpoint, hit.outcome);
  return hit.value;
}

function asFetchResult(value: unknown): JsonRecord {
  if (isRecord(value)) return value;
  throw new PropertyAccessError(`cannot read property 'get' of ${Array.isArray(value) ? 'array' : typeof value}`);
}

function installTranscriptFetch(
  handler: RedfishBaseHandler,
  transcript: Transcript,
  options: ReplayOptions = {},
): ReplaySession {
  const session = options.session ?? new ReplaySession();
  const writeResponse = options.writeResponse ?? {};
  vi.spyOn(handler, 'fetch').mockImplementation((method: string, endpoint: string, payload: JsonRecord) => {
    if (method.toUpperCase() !== 'GET') {
      session.recordWrite({ method: method.toUpperCase(), endpoint, payload });
      return Promise.resolve(writeResponse);
    }
    return Promise.resolve(asFetchResult(bodyOf(transcript, session, endpoint)));
  });
  return session;
}

const minimal = Transcript.parse({
  '/redfish': { v1: '/redfish/v1/' },
  '/redfish/v1/': { Vendor: 'Probe', Oem: {}, Systems: { '@odata.id': '/redfish/v1/Systems' } },
  '/redfish/v1/Systems': { Members: [{ '@odata.id': '/redfish/v1/Systems/1' }] },
  '/redfish/v1/Systems/1': { Model: 'Z1' },
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('installTranscriptFetch', () => {
  it('answers gets from the transcript and logs writes', async () => {
    const device = new RedfishDevice('job', 'dev', '10.0.0.1', 'u', 'p');
    const handler = new RedfishDiscoveryHandler(device, 'job');
    const session = installTranscriptFetch(handler, minimal, { writeResponse: { ok: true } });

    await handler.discover();
    const written = await handler.fetch('PATCH', '/redfish/v1/Systems/1', { Boot: 'Pxe' });

    expect(device.vendor).toBe('probe');
    expect(device.systemEndpoint).toBe('/redfish/v1/Systems/1');
    expect(written).toEqual({ ok: true });
    expect(session.writes).toEqual([
      { method: 'PATCH', endpoint: '/redfish/v1/Systems/1', payload: { Boot: 'Pxe' } },
    ]);
    expect(session.missed).toEqual([]);
    expect(session.queried).toContain('/redfish/v1/');
  });

  it('defaults writes to an empty document so success is never acquired by accident', async () => {
    const device = new RedfishDevice('job', 'dev', '10.0.0.1', 'u', 'p');
    const handler = new RedfishDiscoveryHandler(device, 'job');
    installTranscriptFetch(handler, minimal);

    expect(await handler.fetch('PATCH', '/redfish/v1/Systems/1', {})).toEqual({});
  });

  it('answers a get the transcript never captured with an empty document and records the miss', async () => {
    const device = new RedfishDevice('job', 'dev', '10.0.0.1', 'u', 'p');
    const handler = new RedfishDiscoveryHandler(device, 'job');
    const session = installTranscriptFetch(handler, minimal);

    expect(await handler.fetch('GET', '/redfish/v1/Chassis', {})).toEqual({});
    expect(session.missed).toEqual(['/redfish/v1/Chassis']);
    expect(session.queried).toContain('/redfish/v1/Chassis');
  });

  it('throws a PropertyAccessError when a transcript entry resolves to a non-record value', () => {
    const device = new RedfishDevice('job', 'dev', '10.0.0.1', 'u', 'p');
    const handler = new RedfishDiscoveryHandler(device, 'job');
    const arrayEntry = Transcript.parse({ '/redfish/v1/Chassis': ['not', 'a', 'record'] });
    installTranscriptFetch(handler, arrayEntry);

    expect(() => handler.fetch('GET', '/redfish/v1/Chassis', {})).toThrow(
      new PropertyAccessError("cannot read property 'get' of array"),
    );
  });

  it('reports the primitive typeof when a transcript entry resolves to a scalar value', () => {
    const device = new RedfishDevice('job', 'dev', '10.0.0.1', 'u', 'p');
    const handler = new RedfishDiscoveryHandler(device, 'job');
    const scalarEntry = Transcript.parse({ '/redfish/v1/Chassis': 'not-a-record' });
    installTranscriptFetch(handler, scalarEntry);

    expect(() => handler.fetch('GET', '/redfish/v1/Chassis', {})).toThrow(
      new PropertyAccessError("cannot read property 'get' of string"),
    );
  });
});

describe('transcriptRequester', () => {
  it('drives the real fetch body, populating the call stack', async () => {
    const { requester, session } = transcriptRequester(minimal);
    const device = new RedfishDevice('job', 'dev', '10.0.0.1', 'u', 'p');
    const handler = new RedfishDiscoveryHandler(device, 'job', requester);

    await handler.discover();

    expect(device.vendor).toBe('probe');
    expect(device.callStack.length).toBeGreaterThan(0);
    expect(device.callStack[0]?.endpoint).toBe('/redfish');
    expect(device.callStack[0]?.status).toBe(200);
    expect(session.missed).toEqual([]);
  });

  it('answers an uncaptured endpoint with a 404 and an empty document', async () => {
    const { requester, session } = transcriptRequester(minimal);
    const device = new RedfishDevice('job', 'dev', '10.0.0.1', 'u', 'p');
    const handler = new RedfishDiscoveryHandler(device, 'job', requester);

    expect(await handler.fetch('GET', '/redfish/v1/Chassis', {})).toEqual({});
    expect(session.missed).toEqual(['/redfish/v1/Chassis']);
    expect(device.callStack[0]?.status).toBe(404);
  });

  it('preserves a query string through the url round trip', async () => {
    const withQuery = Transcript.parse({ '/redfish/v1/X?$expand=*($levels=1)': { Members: [] } });
    const { requester, session } = transcriptRequester(withQuery);
    const device = new RedfishDevice('job', 'dev', '10.0.0.1', 'u', 'p');
    const handler = new RedfishDiscoveryHandler(device, 'job', requester);

    await handler.fetch('GET', '/redfish/v1/X?$expand=*($levels=1)', {});

    expect(session.missed).toEqual([]);
    expect(session.downgraded).toEqual([]);
  });

  it('treats a trailing slash as a distinct endpoint rather than normalizing it away', async () => {
    const withSlash = Transcript.parse({ '/redfish/v1/Systems/1/': { Model: 'Z1' } });
    const { requester, session } = transcriptRequester(withSlash);
    const device = new RedfishDevice('job', 'dev', '10.0.0.1', 'u', 'p');
    const handler = new RedfishDiscoveryHandler(device, 'job', requester);

    await handler.fetch('GET', '/redfish/v1/Systems/1/', {});
    expect(session.missed).toEqual([]);

    await handler.fetch('GET', '/redfish/v1/Systems/1', {});
    expect(session.missed).toEqual(['/redfish/v1/Systems/1']);
  });
});

describe('cross-namespace bios replay', () => {
  const REGISTRY_URI = '/rest/v1/registrystore/registries/en/hpbiosattributeregistryp89_1_1_42';

  const ilo4Transcript = Transcript.parse({
    '/redfish': { v1: '/redfish/v1' },
    '/redfish/v1': {
      Oem: { Hp: {} },
      Systems: { '@odata.id': '/redfish/v1/Systems' },
      Registries: { '@odata.id': '/redfish/v1/Registries/' },
    },
    '/redfish/v1/Systems': { Members: [{ '@odata.id': '/redfish/v1/Systems/1/' }] },
    '/redfish/v1/Systems/1/': {
      Model: 'ProLiant DL360 Gen9',
      Oem: { Hp: { PostState: 'FinishedPost', links: { BIOS: { href: '/redfish/v1/systems/1/bios/' } } } },
      links: { ManagedBy: [{ href: '/redfish/v1/Managers/1/' }] },
    },
    '/redfish/v1/Managers/1/': { FirmwareVersion: 'iLO 4 v2.80' },
    '/redfish/v1/systems/1/bios/': {
      AttributeRegistry: 'HpBiosAttributeRegistryP89.1.1.42',
      BootMode: 'Uefi',
      links: { Settings: { href: '/rest/v1/systems/1/bios/Settings' } },
    },
    '/redfish/v1/Registries/HpBiosAttributeRegistryP89.1.1.42/': {
      Location: [{ Language: 'en', Uri: { extref: REGISTRY_URI } }],
    },
    [REGISTRY_URI]: { RegistryEntries: { Attributes: [{ Name: 'BootMode' }] } },
    '/rest/v1/systems/1/bios/Settings': { BootMode: 'LegacyBios' },
  });

  it('reads the bios document from the redfish namespace and patches through the rest namespace', async () => {
    const { device, session } = await replayDiscovery(ilo4Transcript);

    expect(device.tag()).toBe('hp.ilo4.dl360');
    expect(device.biosGetEndpoint).toBe('/redfish/v1/systems/1/bios/');
    expect(device.biosPatchEndpoint).toBe('/rest/v1/systems/1/bios/Settings');
    expect(device.biosParams['BootMode']).toBe('Uefi');
    expect(device.biosPendingParams).toEqual({ BootMode: 'LegacyBios' });
    expect(session.queried).toContain('/redfish/v1/systems/1/bios/');
    expect(session.queried).toContain('/rest/v1/systems/1/bios/Settings');
    expect(session.queried).toContain(REGISTRY_URI);
    expect(session.missed).toEqual([]);
  });
});

describe('replayDevice', () => {
  it('shares one device and requester across the handler family', async () => {
    const replayed = replayDevice(minimal);

    expect(replayed.boot.device).toBe(replayed.device);
    expect(replayed.bios.device).toBe(replayed.device);
    expect(replayed.boot.requester).toBe(replayed.requester);

    const discovered = await replayDiscovery(minimal);

    expect(discovered.device.vendor).toBe('probe');
  });
});
