import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { z } from 'zod';

import {
  type CorpusLocation,
  type CorpusPin,
  gunzipText,
  parseCorpus,
  stableStringify,
} from '../../../__test__/load-corpus.js';
import { FIXTURE_NAME } from './stacks.js';
import { Transcript } from './transcript.js';

const count = z.number().int().nonnegative();

export const fixtureProvenanceSchema = z
  .object({
    sample: z.string(),
    model: z.string(),
    biosVersion: z.string(),
    bmcVersion: z.string(),
    redfishVersion: z.string(),
    captureDate: z.literal('unknown'),
    bytesBefore: count,
    bytesAfter: count,
    documentsBefore: count,
    documentsAfter: count,
    prunedRegistryEntries: count,
    discovery: z.object({ registry: count, displayNameToAttr: count }).strict(),
  })
  .strict();

export const corpusDocumentSchema = z
  .object({
    version: z.string().regex(FIXTURE_NAME),
    provenance: fixtureProvenanceSchema,
    documents: z.array(z.object({ uri: z.string().startsWith('/'), body: z.record(z.string(), z.unknown()) }).strict()),
  })
  .strict();

export type FixtureProvenance = z.infer<typeof fixtureProvenanceSchema>;

export type CorpusFixture = z.infer<typeof corpusDocumentSchema>;

export interface FixturePin extends CorpusPin {
  readonly provenance: FixtureProvenance;
}

// test-corpus/ is absent from the public mirror, so every reader must tolerate a missing directory
export const REDFISH_FIXTURES: CorpusLocation = {
  directory: resolve(__dirname, '..', '..', '..', '..', 'test-corpus', 'fixtures'),
  namePattern: FIXTURE_NAME,
};

export function fixturesPresent(): boolean {
  return existsSync(REDFISH_FIXTURES.directory);
}

export function fixturePath(name: string): string {
  return resolve(REDFISH_FIXTURES.directory, `${name}.json.gz`);
}

export function loadFixture(pin: FixturePin): CorpusFixture {
  if (!REDFISH_FIXTURES.namePattern.test(pin.name)) throw new Error(`fixture ${pin.name}: invalid fixture name`);
  const bytes = Buffer.from(gunzipText(readFileSync(fixturePath(pin.name))));
  const fixture = corpusDocumentSchema.parse(parseCorpus(bytes, pin, REDFISH_FIXTURES.namePattern));
  if (stableStringify(fixture.provenance) !== stableStringify(pin.provenance)) {
    throw new Error(`fixture ${pin.name}: the provenance header differs from its pin`);
  }
  return fixture;
}

export function transcriptFromFixture(fixture: Pick<CorpusFixture, 'documents'>): Transcript {
  const endpoints: Record<string, unknown> = {};
  for (const document of fixture.documents) endpoints[document.uri] = document.body;
  return Transcript.parse(endpoints);
}
