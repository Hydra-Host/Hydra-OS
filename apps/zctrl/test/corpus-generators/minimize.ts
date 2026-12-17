import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';

import { isRecord } from '@repo/utils';

import { stableStringify } from '../../src/__test__/load-corpus';
import { transcriptPath } from '../../src/redfish/__test__/corpus/corpus-config';
import {
  type CorpusFixture,
  type FixturePin,
  type FixtureProvenance,
  transcriptFromFixture,
} from '../../src/redfish/__test__/corpus/corpus-document';
import { CORPUS_PROBES, type CorpusProbeRun, fixtureMisses } from '../../src/redfish/__test__/corpus/corpus-probes';
import { type FixtureDocument, isNeverAllowed, type Redactor } from '../../src/redfish/__test__/corpus/redaction';
import { replayDiscovery } from '../../src/redfish/__test__/corpus/replay';
import { type CorpusStack, sampleKey } from '../../src/redfish/__test__/corpus/stacks';
import { Transcript } from '../../src/redfish/__test__/corpus/transcript';
import { resolveAttributeName, SUPERMICRO_TEE_ATTRIBUTES } from '../../src/redfish/index';

export interface KeepPolicy {
  readonly allowlist: readonly string[];
  readonly excluded: readonly string[];
}

export const FIXTURE_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  'aivres/ast2600/kr6288-x2-a0-r0-00': ['/redfish/v1/Chassis/1'],
  'aivres/openbmc/kr9288x3': ['/redfish/v1/Chassis/1'],
  'cisco/cbmc/cai-845a-m8': ['/redfish/v1/Systems/system/Bios/Settings'],
};

export const EXCLUDED_DOCUMENTS: Readonly<Record<string, readonly string[]>> = {
  'supermicro/aspeed/sys-4029gp-trt2': ['/registries/BiosAttributeRegistry.v1_0_0.json'],
};

export const KEPT_ENTRY_FIELDS: readonly string[] = [
  'AttributeName',
  'Name',
  'DisplayName',
  'Type',
  'Value',
  'LowerBound',
  'UpperBound',
  'ScalarIncrement',
  'MinLength',
  'MaxLength',
  'ValueExpression',
  'ReadOnly',
  'Immutable',
  'Hidden',
  'GrayOut',
  'ResetRequired',
  'CurrentValue',
];

export interface PreparedFixture {
  readonly stack: CorpusStack;
  readonly sample: string;
  readonly runs: ReadonlyMap<string, CorpusProbeRun>;
  readonly documents: readonly FixtureDocument[];
  readonly prunedRegistryEntries: number;
  readonly bytesBefore: number;
  readonly documentsBefore: number;
}

export interface GeneratedFixture {
  readonly pin: FixturePin;
  readonly text: string;
}

export function keepPolicy(sample: string): KeepPolicy {
  return { allowlist: FIXTURE_ALLOWLIST[sample] ?? [], excluded: EXCLUDED_DOCUMENTS[sample] ?? [] };
}

export function keptEndpoints(transcript: Transcript, queried: Iterable<string>, policy: KeepPolicy): string[] {
  const excluded = new Set(policy.excluded);
  const kept = new Set<string>();
  for (const endpoint of [...queried, ...policy.allowlist]) {
    const hit = transcript.resolve(endpoint);
    if (hit.outcome === 'missed') continue;
    const stored = hit.outcome === 'exact' ? endpoint : (endpoint.split('?')[0] ?? endpoint);
    if (stored.includes('#/') || isNeverAllowed(stored) || excluded.has(stored)) continue;
    kept.add(stored);
  }
  return [...kept].sort();
}

function entryName(entry: Record<string, unknown>): string {
  const name = entry['AttributeName'] ?? entry['Name'];
  return typeof name === 'string' ? name : '';
}

function dependencyNames(row: unknown): string[] {
  if (!isRecord(row)) return [];
  const dependency = isRecord(row['Dependency']) ? row['Dependency'] : {};
  const mapFrom = Array.isArray(dependency['MapFrom']) ? dependency['MapFrom'] : [];
  return [
    row['DependencyFor'],
    dependency['MapToAttribute'],
    ...mapFrom.map((source) => (isRecord(source) ? source['MapFromAttribute'] : undefined)),
  ].filter((name): name is string => typeof name === 'string');
}

function isVocabularyEntry(entry: Record<string, unknown>, requestedKeys: ReadonlySet<string>): boolean {
  const name = entryName(entry);
  const displayName = typeof entry['DisplayName'] === 'string' ? entry['DisplayName'] : '';
  if (requestedKeys.has(name) || (displayName !== '' && requestedKeys.has(displayName))) return true;
  if ([...requestedKeys].some((key) => key !== '' && name.startsWith(key))) return true;
  return Object.values(SUPERMICRO_TEE_ATTRIBUTES).some(
    (attribute) => 'key' in resolveAttributeName(attribute, [name]) || attribute.displayNames.includes(displayName),
  );
}

function pickFields(entry: Record<string, unknown>): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const field of KEPT_ENTRY_FIELDS) if (field in entry) picked[field] = entry[field];
  return picked;
}

function registryEntries(body: Record<string, unknown>): Record<string, unknown> | null {
  const entries = body['RegistryEntries'];
  return isRecord(entries) && Array.isArray(entries['Attributes']) ? entries : null;
}

export function pruneRegistry(
  body: Record<string, unknown>,
  requestedKeys: ReadonlySet<string>,
): { readonly body: Record<string, unknown>; readonly pruned: number } {
  const entries = registryEntries(body);
  const attributes = (entries !== null && Array.isArray(entries['Attributes']) ? entries['Attributes'] : []).filter(
    isRecord,
  );
  const rows: unknown[] = entries !== null && Array.isArray(entries['Dependencies']) ? entries['Dependencies'] : [];
  const ownNames = new Set(attributes.map(entryName));
  const kept = new Set(attributes.filter((entry) => isVocabularyEntry(entry, requestedKeys)).map(entryName));
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of rows) {
      const names = dependencyNames(row);
      if (!names.some((name) => kept.has(name))) continue;
      for (const name of names) {
        if (ownNames.has(name) && !kept.has(name)) {
          kept.add(name);
          grew = true;
        }
      }
    }
  }
  const opaque = !rows.some((row) => dependencyNames(row).some((name) => ownNames.has(name)));
  const keptRows = opaque ? rows : rows.filter((row) => dependencyNames(row).some((name) => kept.has(name)));
  const keptAttributes = attributes.filter((entry) => kept.has(entryName(entry))).map(pickFields);
  return {
    body: { ...body, RegistryEntries: { Attributes: keptAttributes, Dependencies: keptRows } },
    pruned: attributes.length - keptAttributes.length,
  };
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function uniqueSorted(entries: Iterable<string>): string[] {
  return [...new Set(entries)].sort();
}

export async function prepareFixture(stack: CorpusStack, samplesDir: string): Promise<PreparedFixture> {
  const sample = sampleKey(stack);
  const file = transcriptPath(samplesDir, stack.vendor, stack.controller, stack.model);
  const full = await Transcript.load(file);
  const policy = keepPolicy(sample);
  const removed: Record<string, undefined> = {};
  for (const endpoint of [...full.endpoints().filter(isNeverAllowed), ...policy.excluded])
    removed[endpoint] = undefined;
  const reduced = full.override(removed);
  const runs = new Map<string, CorpusProbeRun>();
  const queried = new Set<string>();
  const requestedKeys = new Set<string>();
  for (const corpusProbe of CORPUS_PROBES) {
    const run = await corpusProbe.run(reduced);
    runs.set(corpusProbe.id, run);
    run.session.queried.forEach((endpoint) => queried.add(endpoint));
    run.requestedKeys.forEach((key) => requestedKeys.add(key));
    const missed = uniqueSorted(run.session.missed);
    const declared = uniqueSorted(fixtureMisses(sample, corpusProbe.id));
    if (stableStringify(missed) !== stableStringify(declared)) {
      throw new Error(
        `${sample} ${corpusProbe.id}: the reduced corpus misses ${missed.length} documents, FIXTURE_MISSES declares ${declared.length}`,
      );
    }
  }
  let prunedRegistryEntries = 0;
  const documents = keptEndpoints(reduced, queried, policy).map((uri): FixtureDocument => {
    const body = reduced.document(uri) ?? {};
    if (registryEntries(body) === null) return { uri, body };
    const result = pruneRegistry(body, requestedKeys);
    prunedRegistryEntries += result.pruned;
    return { uri, body: result.body };
  });
  return {
    stack,
    sample,
    runs,
    documents,
    prunedRegistryEntries,
    bytesBefore: statSync(file).size,
    documentsBefore: full.endpointCount,
  };
}

export async function finishFixture(prepared: PreparedFixture, redactor: Redactor): Promise<GeneratedFixture> {
  const documents = redactor.rewriteDocuments(prepared.documents).sort((a, b) => (a.uri < b.uri ? -1 : 1));
  const serialized = JSON.stringify(documents);
  const leaked = redactor.rawValues.filter((raw) => serialized.includes(raw)).length;
  if (leaked > 0) throw new Error(`${prepared.sample}: ${leaked} raw identifier values survived redaction`);
  const minimized = transcriptFromFixture({ documents });
  for (const corpusProbe of CORPUS_PROBES) {
    const run = await corpusProbe.run(minimized);
    const missed = uniqueSorted(run.session.missed);
    const declared = uniqueSorted(fixtureMisses(prepared.sample, corpusProbe.id));
    if (stableStringify(missed) !== stableStringify(declared)) {
      throw new Error(
        `${prepared.sample} ${corpusProbe.id}: the fixture misses ${missed.length} documents, FIXTURE_MISSES declares ${declared.length}`,
      );
    }
    const full = prepared.runs.get(corpusProbe.id);
    if (
      full === undefined ||
      stableStringify(run.fingerprint) !== stableStringify(redactor.rewriteValue(full.fingerprint))
    ) {
      throw new Error(`${prepared.sample} ${corpusProbe.id}: the fixture changes the probe outcome, reads or writes`);
    }
  }
  const replayed = await replayDiscovery(minimized);
  const root = minimized.document(replayed.device.redfishEndpoint) ?? {};
  const system = minimized.document(replayed.device.systemEndpoint) ?? {};
  const manager = minimized.document(replayed.device.managerEndpoint) ?? {};
  const provenance: FixtureProvenance = {
    sample: prepared.sample,
    model: stringOf(system['Model']),
    biosVersion: stringOf(system['BiosVersion']),
    bmcVersion: stringOf(manager['FirmwareVersion']),
    redfishVersion: stringOf(root['RedfishVersion']),
    captureDate: 'unknown',
    bytesBefore: prepared.bytesBefore,
    bytesAfter: Buffer.byteLength(stableStringify(documents)),
    documentsBefore: prepared.documentsBefore,
    documentsAfter: documents.length,
    prunedRegistryEntries: prepared.prunedRegistryEntries,
    discovery: {
      registry: Object.keys(replayed.device.registry).length,
      displayNameToAttr: Object.keys(replayed.device.displayNameToAttr ?? {}).length,
    },
  };
  const fixture: CorpusFixture = { version: prepared.stack.fixture, provenance, documents };
  const text = stableStringify(fixture);
  return {
    text,
    pin: {
      name: prepared.stack.fixture,
      sha256: createHash('sha256').update(text).digest('hex'),
      minVectors: { documents: documents.length },
      provenance,
    },
  };
}

export function renderFixtureIndex(pins: readonly FixturePin[]): string {
  const sorted = [...pins].sort((a, b) => (a.name < b.name ? -1 : 1));
  return `import type { FixturePin } from './corpus-document.js';\n\nexport const FIXTURE_PINS: readonly FixturePin[] = ${JSON.stringify(sorted, null, 2)};\n`;
}
