import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { afterAll, describe, expect, it } from 'vitest';

import { gunzipText, gzipText, loadCorpus, parseCorpus, stableStringify } from './load-corpus.js';

interface SanitizeCorpus {
  version: string;
  vectors: unknown[];
}

const SANITIZE_SHA256 = '58a64a0232cad6c15a8dbe3cf83409ad146744ec2213f08e395ca7db50933a02';

function synthetic(doc: unknown): { bytes: Buffer; sha256: string } {
  const bytes = Buffer.from(JSON.stringify(doc), 'utf8');
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

describe('loadCorpus', () => {
  it('returns the parsed document when the pin matches', () => {
    const corpus = loadCorpus<SanitizeCorpus>({
      name: 'redis-url-sanitize-v1',
      sha256: SANITIZE_SHA256,
      minVectors: { vectors: 23 },
    });

    expect(corpus.version).toBe('redis-url-sanitize-v1');
    expect(corpus.vectors).toHaveLength(23);
  });

  it('throws naming the file and both digests when the bytes do not match the pinned sha256', () => {
    const wrong = '0'.repeat(64);

    expect(() => loadCorpus({ name: 'redis-url-sanitize-v1', sha256: wrong, minVectors: {} })).toThrow(
      `corpus redis-url-sanitize-v1: redis-url-sanitize-v1.json sha256 mismatch: expected ${wrong}, got ${SANITIZE_SHA256}`,
    );
  });

  it('refuses a name that is not a versioned corpus stem', () => {
    for (const name of ['../package', 'atom-envelope', 'Atom-Envelope-v1', 'atom-envelope-v1.json']) {
      expect(() => loadCorpus({ name, sha256: SANITIZE_SHA256, minVectors: {} })).toThrow(
        `corpus ${name}: invalid corpus name`,
      );
    }
  });
});

describe('parseCorpus', () => {
  it('throws when the corpus version differs from its name', () => {
    const { bytes, sha256 } = synthetic({ version: 'other-v1', vectors: [] });

    expect(() => parseCorpus(bytes, { name: 'synthetic-v1', sha256, minVectors: {} })).toThrow(
      'corpus synthetic-v1: version mismatch: expected synthetic-v1, got "other-v1"',
    );
  });

  it('throws when a floored section has fewer vectors than its floor', () => {
    const { bytes, sha256 } = synthetic({ version: 'synthetic-v1', vectors: [1] });

    expect(() => parseCorpus(bytes, { name: 'synthetic-v1', sha256, minVectors: { vectors: 2 } })).toThrow(
      'corpus synthetic-v1: section vectors has 1 vectors, below the floor of 2',
    );
  });

  it('accepts a floored section whose length equals its floor', () => {
    const { bytes, sha256 } = synthetic({ version: 'synthetic-v1', vectors: [1, 2] });

    expect(parseCorpus(bytes, { name: 'synthetic-v1', sha256, minVectors: { vectors: 2 } })).toEqual({
      version: 'synthetic-v1',
      vectors: [1, 2],
    });
  });

  it('throws when a floored section is missing or not an array', () => {
    for (const doc of [{ version: 'synthetic-v1' }, { version: 'synthetic-v1', vectors: { a: 1 } }]) {
      const { bytes, sha256 } = synthetic(doc);

      expect(() => parseCorpus(bytes, { name: 'synthetic-v1', sha256, minVectors: { vectors: 1 } })).toThrow(
        'corpus synthetic-v1: section vectors is missing / not an array (floor 1)',
      );
    }
  });

  it('checks the sha256 before parsing so unverified bytes are never decoded', () => {
    const bytes = Buffer.from('{ not json', 'utf8');

    expect(() => parseCorpus(bytes, { name: 'synthetic-v1', sha256: '0'.repeat(64), minVectors: {} })).toThrow(
      /^corpus synthetic-v1: synthetic-v1\.json sha256 mismatch/,
    );
  });
});

describe('loadCorpus with a location', () => {
  const directory = mkdtempSync(join(tmpdir(), 'load-corpus-location-'));
  const namePattern = /^[a-z]+\/[a-z0-9_.-]+$/;
  const name = 'stack/model__bios-1.0__bmc-2.0';
  const text = stableStringify({ version: name, documents: [{ uri: '/redfish', body: {} }] });
  mkdirSync(join(directory, 'stack'));
  writeFileSync(join(directory, `${name}.json`), text);
  const sha256 = createHash('sha256').update(text).digest('hex');

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('reads a pinned document from another directory under its own name pattern', () => {
    const doc = loadCorpus<{ version: string; documents: unknown[] }>(
      { name, sha256, minVectors: { documents: 1 } },
      { directory, namePattern },
    );

    expect(doc.documents).toHaveLength(1);
  });

  it('refuses a name its location pattern rejects', () => {
    expect(() => loadCorpus({ name: '../escape', sha256, minVectors: {} }, { directory, namePattern })).toThrow(
      'corpus ../escape: invalid corpus name',
    );
  });
});

describe('stableStringify', () => {
  it('sorts keys at every depth, keeps array order and ends with a newline', () => {
    expect(stableStringify({ b: 1, a: { d: [2, 1], c: 0 } })).toBe(
      '{\n  "a": {\n    "c": 0,\n    "d": [\n      2,\n      1\n    ]\n  },\n  "b": 1\n}\n',
    );
  });
});

describe('gzipText', () => {
  it('writes a gzip that names no platform and no time and inflates to the text', () => {
    const text = '{\n  "version": "a/m__bios-1__bmc-2"\n}\n';
    const bytes = gzipText(text);

    expect(bytes.subarray(0, 4).toString('hex')).toBe('1f8b0800');
    expect(bytes.readUInt32LE(4)).toBe(0);
    expect(bytes[9]).toBe(0xff);
    expect(gunzipSync(bytes).toString('utf8')).toBe(text);
    expect(gzipText(text).equals(bytes)).toBe(true);
  });
});

describe('gunzipText', () => {
  it('inflates gzipped bytes back to the same utf-8 text', () => {
    const text = '{"name":"caf\u00e9 \u2713"}\n';

    expect(gunzipText(gzipText(text))).toBe(text);
  });
});
