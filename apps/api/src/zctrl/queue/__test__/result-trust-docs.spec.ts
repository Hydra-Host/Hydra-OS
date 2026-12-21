// Proves the result trust page lists the results with no job row, names the correlation setting and holds one diagram.
// Setup: reads docs/architecture/result-trust.md, which the public mirror does not carry; the test skips when it is absent.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { UNCORRELATED_RESULT_KINDS, UNCORRELATED_SAGA_NAMES } from '@repo/hub-zctrl-protocol';
import { describe, expect, it } from 'vitest';

import { RESULT_CORRELATION_MODE_ENV } from '../result-correlation';

const page = resolve(__dirname, '../../../../../../docs/architecture/result-trust.md');

function sectionRows(text: string, heading: string): string[] {
  const body = text.split(`## ${heading}\n`)[1]?.split(/^## /m)[0] ?? '';
  return [...body.matchAll(/^\| `([a-z_]+)` +\|/gm)].map((match) => match[1]);
}

describe('result trust page', () => {
  const text = existsSync(page) ? readFileSync(page, 'utf8') : '';

  it.skipIf(!existsSync(page))('lists the results with no job row of the protocol list', () => {
    expect(sectionRows(text, 'Results with no job row')).toEqual([
      ...UNCORRELATED_RESULT_KINDS,
      ...UNCORRELATED_SAGA_NAMES,
    ]);
  });

  it.skipIf(!existsSync(page))('names the correlation setting', () => {
    expect(text).toContain(RESULT_CORRELATION_MODE_ENV);
  });

  it.skipIf(!existsSync(page))('holds one mermaid diagram', () => {
    expect(text.match(/^```mermaid$/gm)).toHaveLength(1);
  });
});
