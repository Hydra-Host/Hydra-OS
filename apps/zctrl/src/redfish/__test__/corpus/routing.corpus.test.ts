import { isRecord, type BmcStackId } from '@repo/utils';
import { expect, it } from 'vitest';

import { RedfishIdentityProbe } from '../../identity/identity-probe.js';
import { BMC_STACKS } from '../../stacks/index.js';
import { routeIdentity, type RoutedIdentity } from '../../stacks/routing.js';
import type { JsonRecord } from '../../vendor/base/base.js';
import { resolveVendorProfile } from '../../vendor/base/registry.js';
import { isTestPlaceholder } from '../identity/probe-tree.js';
import { bmcStackKey } from './bmc-stack-keys.js';
import { describeCorpusTiers } from './corpus-tiers.js';
import type { TranscriptLoader } from './describe-corpus.js';
import { replayDiscovery } from './replay.js';
import { CORPUS_STACKS, corpusStack, sampleKey } from './stacks.js';
import type { Transcript } from './transcript.js';

const FRU_BLANK_SAMPLE = 'ami/openbmc/intel';
const ROWS = CORPUS_STACKS.map((entry) => ({ entry, key: bmcStackKey(entry), sample: sampleKey(entry) }));

type Mutant = {
  readonly name: string;
  readonly sample: readonly [vendor: string, controller: string, model: string];
  readonly path: string;
  readonly edit: (document: JsonRecord) => JsonRecord;
  readonly resolved: BmcStackId;
  readonly routed: BmcStackId;
  readonly legacyProfile: string | null;
  readonly platformGeneration: string;
};

function without(document: JsonRecord, key: string): JsonRecord {
  return Object.fromEntries(Object.entries(document).filter(([candidate]) => candidate !== key));
}

const MUTANTS: readonly Mutant[] = [
  {
    name: 'Lenovo System.Model V4',
    sample: ['lenovo', 'xcc3', 'sr680a'],
    path: '/redfish/v1/Systems/1',
    edit: (system) => ({ ...system, Model: 'ThinkSystem SR680a V4' }),
    resolved: 'xcc2',
    routed: 'unknown',
    legacyProfile: 'DefaultVendorProfile',
    platformGeneration: '4',
  },
  {
    name: 'Lenovo System.Model without a V suffix',
    sample: ['lenovo', 'xcc3', 'sr680a'],
    path: '/redfish/v1/Systems/1',
    edit: (system) => ({ ...system, Model: 'ThinkSystem SR680a' }),
    resolved: 'xcc2',
    routed: 'unknown',
    legacyProfile: 'DefaultVendorProfile',
    platformGeneration: 'unknown',
  },
  {
    name: 'Dell Manager.Model 17G',
    sample: ['dell', 'idrac9', 'xe9680'],
    path: '/redfish/v1/Managers/iDRAC.Embedded.1',
    edit: (manager) => ({ ...manager, Model: '17G Monolithic' }),
    resolved: 'unknown',
    routed: 'idrac9',
    legacyProfile: 'DellVendorProfile',
    platformGeneration: 'unknown',
  },
  {
    name: 'Cisco ServiceRoot without Vendor',
    sample: ['cisco', 'cbmc', 'cai-845a-m8'],
    path: '/redfish/v1/',
    edit: (root) => without(root, 'Vendor'),
    resolved: 'cisco-cbmc',
    routed: 'ami-megarac',
    legacyProfile: 'AmiVendorProfile',
    platformGeneration: '8',
  },
  {
    name: 'Cisco ServiceRoot without Oem.Ami',
    sample: ['cisco', 'cbmc', 'cai-845a-m8'],
    path: '/redfish/v1/',
    edit: (root) => ({ ...root, Oem: without(isRecord(root['Oem']) ? root['Oem'] : {}, 'Ami') }),
    resolved: 'cisco-cbmc',
    routed: 'cisco-cbmc',
    legacyProfile: null,
    platformGeneration: '8',
  },
  {
    name: 'Aivres Manager.Model ast2500',
    sample: ['aivres', 'ast2600', 'kr6288-x2-a0-r0-00'],
    path: '/redfish/v1/Managers/1',
    edit: (manager) => ({ ...manager, Model: 'ast2500' }),
    resolved: 'unknown',
    routed: 'aivres-ast2600',
    legacyProfile: 'AivresVendorProfile',
    platformGeneration: 'unknown',
  },
  {
    name: 'AMI root with an OEM Vendor and Oem.Ami',
    sample: ['ami', 'bmc', '38810600'],
    path: '/redfish/v1/',
    edit: (root) => ({ ...root, Vendor: 'Gigabyte' }),
    resolved: 'ami-megarac',
    routed: 'unknown',
    legacyProfile: 'DefaultVendorProfile',
    platformGeneration: 'unknown',
  },
];

async function routeReplayed(transcript: Transcript): Promise<RoutedIdentity> {
  const replayed = await replayDiscovery(transcript);
  const identity = await new RedfishIdentityProbe(replayed.boot, replayed.device.redfishEndpoint, {
    rules: (stack) => BMC_STACKS[stack].identityRule,
    isPlaceholder: isTestPlaceholder,
  }).resolve();
  return routeIdentity(BMC_STACKS, identity, replayed.device.tag());
}

async function mutated(load: TranscriptLoader, mutant: Mutant): Promise<Transcript> {
  const transcript = await load(...mutant.sample);
  const document = transcript.document(mutant.path);
  if (document === undefined) throw new Error(`${mutant.name}: ${mutant.path} is not in the transcript`);
  return transcript.override({ [mutant.path]: mutant.edit(document) });
}

describeCorpusTiers('bmc stack shadow routing', (load) => {
  it.for(ROWS)('$key routes to the profile its tag picks today', async ({ entry, sample }) => {
    const routed = await routeReplayed(await load(entry.vendor, entry.controller, entry.model));

    expect(routed.legacyTag).toBe(`${entry.vendor}.${entry.controller}.${entry.model}`);
    expect(BMC_STACKS[routed.routingStack].profile()).toBe(resolveVendorProfile(routed.legacyTag));
    expect(routed.divergence === null).toBe(sample !== FRU_BLANK_SAMPLE);
  });

  it('diverges on the FRU-blank Aivres OpenBMC board only', async () => {
    const divergent: string[] = [];
    for (const { entry, sample } of ROWS) {
      const routed = await routeReplayed(await load(entry.vendor, entry.controller, entry.model));
      if (routed.divergence !== null) divergent.push(sample);
    }
    const fruBlank = corpusStack(FRU_BLANK_SAMPLE);
    const routed = await routeReplayed(await load(fruBlank.vendor, fruBlank.controller, fruBlank.model));

    expect(divergent).toEqual([FRU_BLANK_SAMPLE]);
    expect(routed.divergence).toEqual({
      resolvedStack: 'aivres-openbmc',
      routingStack: 'ami-megarac',
      legacyProfile: 'AmiVendorProfile',
      tag: 'ami.openbmc.intel',
    });
  });

  it.for(MUTANTS)('$name resolves $resolved and routes $routed', async (mutant) => {
    const routed = await routeReplayed(await mutated(load, mutant));

    expect(routed.resolvedStack).toBe(mutant.resolved);
    expect(routed.routingStack).toBe(mutant.routed);
    expect(routed.divergence?.legacyProfile ?? null).toBe(mutant.legacyProfile);
    expect(routed.platformGeneration.value).toBe(mutant.platformGeneration);
    expect(BMC_STACKS[routed.routingStack].profile()).toBe(resolveVendorProfile(routed.legacyTag));
  });
});
