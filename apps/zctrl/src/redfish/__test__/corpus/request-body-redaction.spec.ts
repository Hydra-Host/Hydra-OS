import { relative, resolve } from 'node:path';

import { isRecord } from '@repo/utils';
import { describe, expect, it } from 'vitest';

import { committedJsonUnder } from '../../../__test__/load-corpus.js';
import { capturedRequestBodySchema } from './capture-fixture.js';
import { fixturesPresent, REDFISH_FIXTURES } from './corpus-document.js';

const SRC_FIXTURES = resolve(__dirname, '..', 'fixtures');
const SRC_FIXTURE_FLOOR = 6;
const TEST_CORPUS_FIXTURE_FLOOR = 20;

function rawRequestBodies(value: unknown, at: string): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => rawRequestBodies(item, `${at}[${index}]`));
  if (!isRecord(value)) return [];
  const exchanges = value['exchanges'];
  const own = Array.isArray(exchanges)
    ? exchanges.flatMap((exchange, index) =>
        isRecord(exchange) && capturedRequestBodySchema.safeParse(exchange['request']).success
          ? []
          : [`${at}.exchanges[${index}]`],
      )
    : [];
  const nested = Object.entries(value)
    .filter(([key]) => key !== 'exchanges')
    .flatMap(([key, inner]) => rawRequestBodies(inner, `${at}.${key}`));
  return [...own, ...nested];
}

function scanFixtures(root: string): { readonly files: number; readonly violations: readonly string[] } {
  const entries = committedJsonUnder(root);
  const violations = entries.flatMap(({ file, text }) => {
    const parsed: unknown = JSON.parse(text);
    return rawRequestBodies(parsed, relative(root, file));
  });
  return { files: entries.length, violations };
}

describe('request-body redaction over committed fixtures', () => {
  it('finds no exchange that stores a raw request body in the fixtures under src', () => {
    const scan = scanFixtures(SRC_FIXTURES);

    expect(scan.files).toBeGreaterThanOrEqual(SRC_FIXTURE_FLOOR);
    expect(scan.violations).toEqual([]);
  });

  it.skipIf(!fixturesPresent())('finds none in the fixtures under test-corpus', () => {
    const scan = scanFixtures(REDFISH_FIXTURES.directory);

    expect(scan.files).toBeGreaterThanOrEqual(TEST_CORPUS_FIXTURE_FLOOR);
    expect(scan.violations).toEqual([]);
  });

  it('flags a raw multipart body, a digest that keeps text, and an exchange without a request', () => {
    const transcript = {
      exchanges: [
        { method: 'POST', path: '/u', request: { kind: 'raw', text: '--XyZ\r\nBINARY' } },
        {
          method: 'POST',
          path: '/u',
          request: { kind: 'digest', contentType: 'x', bytes: 1, sha256: 'a'.repeat(64), parts: [], text: 'x' },
        },
        { method: 'GET', path: '/u' },
        { method: 'GET', path: '/u', request: { kind: 'none' } },
        { method: 'PATCH', path: '/u', request: { kind: 'json', value: { Attributes: {} } } },
      ],
    };
    expect(rawRequestBodies(transcript, 'synthetic')).toEqual([
      'synthetic.exchanges[0]',
      'synthetic.exchanges[1]',
      'synthetic.exchanges[2]',
    ]);
  });

  it('finds exchanges nested anywhere in a fixture document', () => {
    expect(rawRequestBodies({ captures: [{ exchanges: [{ request: { kind: 'raw' } }] }] }, 'nested')).toEqual([
      'nested.captures[0].exchanges[0]',
    ]);
  });
});
