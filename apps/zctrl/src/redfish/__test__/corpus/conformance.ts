import { expect, it } from 'vitest';

import type { TranscriptLoader } from './describe-corpus.js';
import type { CorpusExpectation } from './expectations.js';
import { replayDiscovery } from './replay.js';

function uniqueSorted(entries: readonly string[]): string[] {
  return [...new Set(entries)].sort();
}

function allowed(entries: readonly { endpoint: string }[] | undefined): string[] {
  return uniqueSorted((entries ?? []).map((entry) => entry.endpoint));
}

export interface ConformanceTierFacts {
  readonly registry: number;
  readonly displayNameToAttr: number;
  readonly fixtureMisses: readonly string[];
}

export function itConformsToCorpus(
  load: TranscriptLoader,
  expectation: CorpusExpectation,
  facts: ConformanceTierFacts = {
    registry: expectation.registry,
    displayNameToAttr: expectation.displayNameToAttr,
    fixtureMisses: [],
  },
): void {
  it(`replays ${expectation.tag}`, async () => {
    const transcript = await load(expectation.vendor, expectation.controller, expectation.model);
    const replayed = await replayDiscovery(transcript);
    const device = replayed.device;
    const discoveryGets = replayed.session.queried.length;

    expect(discoveryGets).toBe(expectation.discoveryGets);
    expect(device.vendor).toBe(expectation.deviceVendor);
    expect(device.controller).toBe(expectation.deviceController);
    expect(device.model).toBe(expectation.deviceModel);
    expect(device.modelFull).toBe(expectation.modelFull);
    expect(device.tag()).toBe(expectation.tag);
    expect(device.bootState).toBe(expectation.bootState);
    expect(device.redfishEndpoint).toBe(expectation.redfishEndpoint);
    expect(device.systemEndpoint).toBe(expectation.systemEndpoint);
    expect(device.managerEndpoint).toBe(expectation.managerEndpoint);
    expect(device.registriesEndpoint).toBe(expectation.registriesEndpoint);
    expect(device.jobserviceEndpoint).toBe(expectation.jobserviceEndpoint);
    expect(device.rebootEndpoint).toBe(expectation.rebootEndpoint);
    expect(device.biosGetEndpoint).toBe(expectation.biosGetEndpoint);
    expect(device.biosPatchEndpoint).toBe(expectation.biosPatchEndpoint);
    expect(Object.keys(device.biosParams).length).toBe(expectation.biosParams);
    expect(Object.keys(device.biosPendingParams).length).toBe(expectation.biosPendingParams);
    expect(device.rebootNeeded).toBe(expectation.rebootNeeded);
    expect(Object.keys(device.registry).length).toBe(facts.registry);
    expect(Object.keys(device.displayNameToAttr ?? {}).length).toBe(facts.displayNameToAttr);

    if (expectation.interfaces !== undefined) {
      const interfaces = await replayed.boot.findActiveInterfaces();
      expect(interfaces.length).toBe(expectation.interfaces.expected);
    }

    expect(uniqueSorted(replayed.session.missed)).toEqual(
      uniqueSorted([...allowed(expectation.allowedMisses), ...facts.fixtureMisses]),
    );
    expect(uniqueSorted(replayed.session.downgraded)).toEqual(allowed(expectation.allowedDowngrades));
  });
}
