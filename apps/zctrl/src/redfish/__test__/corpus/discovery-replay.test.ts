import { itConformsToCorpus } from './conformance.js';
import { fixtureMisses } from './corpus-probes.js';
import { describeCorpusTiers, fixturePin } from './corpus-tiers.js';
import { CORPUS_EXPECTATIONS } from './expectations.js';
import { corpusStack, sampleKey } from './stacks.js';

describeCorpusTiers('redfish discovery replay', (load, tier) => {
  for (const expectation of CORPUS_EXPECTATIONS) {
    const sample = sampleKey(expectation);
    const counts = tier === 'fixtures' ? fixturePin(corpusStack(sample)).provenance.discovery : expectation;
    itConformsToCorpus(load, expectation, {
      registry: counts.registry,
      displayNameToAttr: counts.displayNameToAttr,
      fixtureMisses: tier === 'fixtures' ? fixtureMisses(sample, 'discovery') : [],
    });
  }
});
