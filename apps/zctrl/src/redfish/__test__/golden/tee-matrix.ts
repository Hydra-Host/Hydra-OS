import { isRecord } from '@repo/utils';

import type { GoldenEntry } from '../../../__test__/golden-transcript.js';
import type { JsonRecord } from '../../vendor/base/base.js';
import type { Transcript } from '../corpus/transcript.js';
import type { FakeEndpoints, FakeKnobs } from '../fake/fake-redfish-bmc.js';

export type TeeDirection = 'enable' | 'disable';

export interface BiosWrite {
  readonly section: string | null;
  readonly key: string;
  readonly value: unknown;
}

export interface TeeCellContext {
  readonly transcript: Transcript;
  readonly endpoints: FakeEndpoints;
  readonly baselineWrites: readonly BiosWrite[];
  readonly enableWrites: readonly BiosWrite[];
}

export interface TeeScenario {
  readonly id: string;
  readonly applies: (context: TeeCellContext) => boolean;
  readonly transcript: (context: TeeCellContext) => Transcript;
  readonly knobs: FakeKnobs;
}

const SGX_KEY = /sgx/i;
const SGX_ONE_SHOT = /factory|package/i;
const KEY_SPLIT = /keysplit/i;

export function fixtureSlug(fixture: string): string {
  return fixture.replace('/', '.').replace(/__/g, '.');
}

export function biosWrites(entries: readonly GoldenEntry[], settings: string): BiosWrite[] {
  const seen = new Set<string>();
  const writes: BiosWrite[] = [];
  const add = (write: BiosWrite): void => {
    const id = `${write.section ?? ''}/${write.key}`;
    if (seen.has(id)) return;
    seen.add(id);
    writes.push(write);
  };
  for (const entry of entries) {
    if (entry.kind !== 'request' || entry.method !== 'PATCH' || entry.path !== settings) continue;
    const attributes = isRecord(entry.body) ? entry.body['Attributes'] : undefined;
    if (!isRecord(attributes)) continue;
    for (const [key, value] of Object.entries(attributes)) {
      if (!isRecord(value)) {
        add({ section: null, key, value });
        continue;
      }
      for (const [inner, innerValue] of Object.entries(value)) add({ section: key, key: inner, value: innerValue });
    }
  }
  return writes;
}

function registryEntriesOf(body: JsonRecord | undefined): JsonRecord[] {
  const registryEntries = body === undefined ? undefined : body['RegistryEntries'];
  const attributes = isRecord(registryEntries) ? registryEntries['Attributes'] : undefined;
  return Array.isArray(attributes) ? attributes.filter(isRecord) : [];
}

function registryEndpoints(transcript: Transcript): string[] {
  return transcript.endpoints().filter((endpoint) => registryEntriesOf(transcript.document(endpoint)).length > 0);
}

function entryName(entry: JsonRecord): string {
  const name = entry['AttributeName'] ?? entry['Name'];
  return typeof name === 'string' ? name : '';
}

function registryEntry(context: TeeCellContext, key: string): JsonRecord | undefined {
  for (const endpoint of registryEndpoints(context.transcript)) {
    const found = registryEntriesOf(context.transcript.document(endpoint)).find((entry) => entryName(entry) === key);
    if (found !== undefined) return found;
  }
  return undefined;
}

function mapRegistry(transcript: Transcript, map: (entry: JsonRecord) => JsonRecord): Transcript {
  const overrides: Record<string, JsonRecord> = {};
  for (const endpoint of registryEndpoints(transcript)) {
    const body = transcript.document(endpoint) ?? {};
    const registryEntries = isRecord(body['RegistryEntries']) ? body['RegistryEntries'] : {};
    overrides[endpoint] = { ...body, RegistryEntries: { ...registryEntries, Attributes: registryEntriesOf(body).map(map) } };
  }
  return transcript.override(overrides);
}

function withoutRegistry(transcript: Transcript): Transcript {
  const overrides: Record<string, undefined> = {};
  for (const endpoint of registryEndpoints(transcript)) overrides[endpoint] = undefined;
  return transcript.override(overrides);
}

function attributesOf(document: JsonRecord): JsonRecord {
  return isRecord(document['Attributes']) ? document['Attributes'] : {};
}

function writeInto(
  attributes: JsonRecord,
  writes: readonly BiosWrite[],
  valueOf: (write: BiosWrite) => unknown,
  onlyExisting: boolean,
): JsonRecord {
  const out: JsonRecord = structuredClone(attributes);
  for (const write of writes) {
    if (write.section === null) {
      if (!onlyExisting || write.key in out) out[write.key] = valueOf(write);
      continue;
    }
    const current = out[write.section];
    const section = isRecord(current) ? current : {};
    if (!onlyExisting || write.key in section) out[write.section] = { ...section, [write.key]: valueOf(write) };
  }
  return out;
}

function liveValue(context: TeeCellContext, write: BiosWrite): unknown {
  const attributes = attributesOf(context.transcript.document(context.endpoints.bios) ?? {});
  if (write.section === null) return attributes[write.key];
  const section = attributes[write.section];
  return isRecord(section) ? section[write.key] : undefined;
}

function withLive(context: TeeCellContext, writes: readonly BiosWrite[], valueOf: (write: BiosWrite) => unknown): Transcript {
  const bios = context.transcript.document(context.endpoints.bios) ?? {};
  const overrides: Record<string, JsonRecord> = {
    [context.endpoints.bios]: { ...bios, Attributes: writeInto(attributesOf(bios), writes, valueOf, false) },
  };
  const settings = context.endpoints.settings === '' ? undefined : context.transcript.document(context.endpoints.settings);
  if (settings !== undefined && isRecord(settings['Attributes'])) {
    overrides[context.endpoints.settings] = {
      ...settings,
      Attributes: writeInto(attributesOf(settings), writes, valueOf, true),
    };
  }
  return context.transcript.override(overrides);
}

function withPending(context: TeeCellContext, writes: readonly BiosWrite[], valueOf: (write: BiosWrite) => unknown): Transcript {
  const settings = context.transcript.document(context.endpoints.settings) ?? {};
  return context.transcript.override({
    [context.endpoints.settings]: { ...settings, Attributes: writeInto(attributesOf(settings), writes, valueOf, false) },
  });
}

function staleValue(context: TeeCellContext, write: BiosWrite): unknown {
  const entry = registryEntry(context, write.key);
  const options = entry !== undefined && Array.isArray(entry['Value']) ? entry['Value'].filter(isRecord) : [];
  const live = liveValue(context, write);
  const candidate = options.map((option) => option['ValueName']).find((name) => name !== write.value && name !== live);
  return candidate ?? `${String(write.value)}Stale`;
}

function sgxWrites(context: TeeCellContext): BiosWrite[] {
  return context.enableWrites.filter((write) => SGX_KEY.test(write.key) && !SGX_ONE_SHOT.test(write.key));
}

function keySplitWrites(context: TeeCellContext): BiosWrite[] {
  const attributes = attributesOf(context.transcript.document(context.endpoints.bios) ?? {});
  return Object.entries(attributes).flatMap(([key, value]): BiosWrite[] => {
    if (!isRecord(value)) return KEY_SPLIT.test(key) ? [{ section: null, key, value: 4 }] : [];
    return Object.keys(value)
      .filter((inner) => KEY_SPLIT.test(inner))
      .map((inner) => ({ section: key, key: inner, value: 4 }));
  });
}

const hasRegistry = (context: TeeCellContext): boolean => registryEndpoints(context.transcript).length > 0;
const wrote = (context: TeeCellContext): boolean => context.baselineWrites.length > 0;
const firstWrite = (context: TeeCellContext): BiosWrite => {
  const [write] = context.baselineWrites;
  if (write === undefined) throw new Error('scenario needs a baseline write');
  return write;
};
const wroteToSettings = (context: TeeCellContext): boolean => wrote(context) && context.endpoints.settings !== '';
const wroteRegistryKey = (context: TeeCellContext): boolean =>
  wrote(context) && registryEntry(context, firstWrite(context).key) !== undefined;
const flagFirstWrite =
  (flag: string) =>
  (context: TeeCellContext): Transcript =>
    mapRegistry(context.transcript, (entry) => (entryName(entry) === firstWrite(context).key ? { ...entry, [flag]: true } : entry));
const unchanged = (context: TeeCellContext): Transcript => context.transcript;
const resetRequired =
  (value: boolean | null) =>
  (context: TeeCellContext): Transcript =>
    mapRegistry(context.transcript, (entry) => ({ ...entry, ResetRequired: value }));

export const TEE_SCENARIOS: readonly TeeScenario[] = [
  { id: 'baseline', applies: () => true, transcript: unchanged, knobs: {} },
  { id: 'registry-absent', applies: hasRegistry, transcript: (context) => withoutRegistry(context.transcript), knobs: {} },
  { id: 'reset-required-true', applies: hasRegistry, transcript: resetRequired(true), knobs: {} },
  { id: 'reset-required-false', applies: hasRegistry, transcript: resetRequired(false), knobs: {} },
  { id: 'reset-required-null', applies: hasRegistry, transcript: resetRequired(null), knobs: {} },
  {
    id: 'stale-pending',
    applies: wroteToSettings,
    transcript: (context) => withPending(context, [firstWrite(context)], (write) => staleValue(context, write)),
    knobs: {},
  },
  {
    id: 'already-live',
    applies: wrote,
    transcript: (context) => withLive(context, context.baselineWrites, (write) => write.value),
    knobs: {},
  },
  {
    id: 'pending-equals-target',
    applies: wroteToSettings,
    transcript: (context) => withPending(context, context.baselineWrites, (write) => write.value),
    knobs: {},
  },
  { id: 'read-only-in-registry', applies: wroteRegistryKey, transcript: flagFirstWrite('ReadOnly'), knobs: {} },
  { id: 'read-only-dependent-reply', applies: wrote, transcript: unchanged, knobs: { patchReplies: ['readOnlyDependent'] } },
  { id: 'retry-resolution-reply', applies: wrote, transcript: unchanged, knobs: { patchReplies: ['retryResolution'] } },
  { id: 'bare-2xx', applies: wrote, transcript: unchanged, knobs: { patchReplyDefault: 'bare' } },
  { id: 'hidden-key', applies: wroteRegistryKey, transcript: flagFirstWrite('Hidden'), knobs: {} },
  {
    id: 'sgx-already-enabled',
    applies: (context) => sgxWrites(context).length > 0,
    transcript: (context) => withLive(context, sgxWrites(context), (write) => write.value),
    knobs: {},
  },
  {
    id: 'keysplit-4',
    applies: (context) => keySplitWrites(context).length > 0,
    transcript: (context) => withLive(context, keySplitWrites(context), (write) => write.value),
    knobs: {},
  },
];
