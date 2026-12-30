import { decideStack, IDENTITY_RULES, identityReadBudget } from '@repo/redfish-identity';
import { onlyRule } from '@repo/redfish-identity/testing';
import { BMC_STACK_IDS } from '@repo/utils';
import { expect, it } from 'vitest';

import { probeTranscript, transcriptDocuments } from '../identity/probe-tree.js';
import { bmcStackKey, vectorFor } from './bmc-stack-keys.js';
import { describeCorpusTiers } from './corpus-tiers.js';
import { CORPUS_STACKS } from './stacks.js';

const ROWS = CORPUS_STACKS.map((entry) => ({ entry, key: bmcStackKey(entry) }));

describeCorpusTiers('bmc stack identity', (load) => {
  it.for(ROWS)('$key resolves its identity vector in four reads, five with a Chassis', async ({ entry }) => {
    const { identity, queried, missed } = await probeTranscript(
      await load(entry.vendor, entry.controller, entry.model),
    );

    expect(identity.warning).toBeNull();
    expect({
      stack: identity.resolvedStack,
      platformGeneration: identity.platformGeneration.value,
      cpuVendor: identity.cpuVendor,
    }).toEqual(vectorFor(entry).expected);
    expect(queried).toHaveLength(identityReadBudget(IDENTITY_RULES[identity.resolvedStack]));
    expect(missed).toEqual([]);
    expect(queried.filter((path) => /Processors|FirmwareInventory/.test(path))).toEqual([]);
  });

  it.for(ROWS)('$key matches exactly one rule', async ({ entry }) => {
    const documents = transcriptDocuments(await load(entry.vendor, entry.controller, entry.model));
    const matching = BMC_STACK_IDS.filter((stack) => decideStack(documents, onlyRule(stack)).kind === 'resolved');

    expect(matching).toEqual([vectorFor(entry).expected.stack]);
  });
});
