import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { constants, gunzipSync, gzipSync } from 'node:zlib';

import { isRecord } from '@repo/utils';

export interface CorpusDocument {
  readonly version: string;
}

export interface CorpusPin {
  readonly name: string;
  readonly sha256: string;
  readonly minVectors: Readonly<Record<string, number>>;
}

export interface CorpusLocation {
  readonly directory: string;
  readonly namePattern: RegExp;
}

const CORPUS_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*-v\d+$/;

export const TEST_VECTORS: CorpusLocation = {
  directory: resolve(__dirname, '..', '..', 'test-vectors'),
  namePattern: CORPUS_NAME,
};

function fail(pin: CorpusPin, message: string): never {
  throw new Error(`corpus ${pin.name}: ${message}`);
}

function assertName(pin: CorpusPin, namePattern: RegExp): void {
  if (!namePattern.test(pin.name)) fail(pin, 'invalid corpus name');
}

function assertPinned<T extends CorpusDocument>(doc: unknown, pin: CorpusPin): asserts doc is T {
  const version = isRecord(doc) ? doc.version : undefined;
  if (version !== pin.name) {
    fail(pin, `version mismatch: expected ${pin.name}, got ${JSON.stringify(version)}`);
  }
  for (const [section, floor] of Object.entries(pin.minVectors)) {
    const vectors = isRecord(doc) ? doc[section] : undefined;
    if (!Array.isArray(vectors)) {
      fail(pin, `section ${section} is missing / not an array (floor ${floor})`);
    }
    if (vectors.length < floor) {
      fail(pin, `section ${section} has ${vectors.length} vectors, below the floor of ${floor}`);
    }
  }
}

export function parseCorpus<T extends CorpusDocument>(
  bytes: Buffer,
  pin: CorpusPin,
  namePattern: RegExp = CORPUS_NAME,
): T {
  assertName(pin, namePattern);
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== pin.sha256) {
    fail(pin, `${pin.name}.json sha256 mismatch: expected ${pin.sha256}, got ${actual}`);
  }
  const doc: unknown = JSON.parse(bytes.toString('utf8'));
  assertPinned<T>(doc, pin);
  return doc;
}

export function loadCorpus<T extends CorpusDocument>(pin: CorpusPin, location: CorpusLocation = TEST_VECTORS): T {
  assertName(pin, location.namePattern);
  const bytes = readFileSync(resolve(location.directory, `${pin.name}.json`));
  return parseCorpus<T>(bytes, pin, location.namePattern);
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!isRecord(value)) return value;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) sorted[key] = sortKeys(value[key]);
  return sorted;
}

export function stableStringify(value: unknown): string {
  return `${JSON.stringify(sortKeys(value), null, 2)}\n`;
}

const GZIP_OS_OFFSET = 9;
const GZIP_OS_UNKNOWN = 0xff;

export function gzipText(text: string): Buffer {
  const bytes = gzipSync(text, { level: constants.Z_BEST_COMPRESSION });
  bytes[GZIP_OS_OFFSET] = GZIP_OS_UNKNOWN;
  return bytes;
}

export function gunzipText(bytes: Buffer): string {
  return gunzipSync(bytes).toString('utf8');
}

const GZIP_MAGIC = Buffer.from([0x1f, 0x8b]);

export interface CommittedJson {
  readonly file: string;
  readonly text: string;
}

export function committedJsonUnder(root: string): CommittedJson[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry): CommittedJson[] => {
    const file = join(root, entry.name);
    if (entry.isDirectory()) return committedJsonUnder(file);
    if (!entry.isFile()) return [];
    if (entry.name.endsWith('.json')) return [{ file, text: readFileSync(file, 'utf8') }];
    if (entry.name.endsWith('.json.gz')) return [{ file, text: gunzipText(readFileSync(file)) }];
    if (readFileSync(file).subarray(0, GZIP_MAGIC.length).equals(GZIP_MAGIC)) {
      throw new Error(`${file} holds gzip data under a name that is not .json.gz`);
    }
    return [];
  });
}
