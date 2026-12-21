// Proves the discovery input page states the serial rule, the ownership setting and the held-row code of the code.
// Setup: reads docs/architecture/discovery-input.md, which the public mirror does not carry; the test skips when it is absent.
import { SERIAL_BAUD_RATES, SERIAL_PORT_NAME_PATTERN } from '@repo/utils';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  DISCOVERY_NETWORK_ROWS_MODE_ENV,
  DISCOVERY_NETWORK_ROWS_MODES,
  NETWORK_ROW_HELD_CODE,
} from '../../discovery/apply-mutations';
import { IDENTIFIER_OWNERSHIP_MODE_ENV, IDENTIFIER_OWNERSHIP_MODES } from '../identifier-ownership.service';

const page = resolve(__dirname, '../../../../../../docs/architecture/discovery-input.md');
const text = existsSync(page) ? readFileSync(page, 'utf8') : '';

describe('discovery input page', () => {
  it.skipIf(!existsSync(page))('states the serial port pattern', () => {
    expect(text).toContain(`\`${SERIAL_PORT_NAME_PATTERN.source}\``);
  });
  it.skipIf(!existsSync(page))('lists the baud rates in order', () => {
    expect(text).toContain(SERIAL_BAUD_RATES.join(', '));
  });
  it.skipIf(!existsSync(page))('names the ownership setting and its modes, default first', () => {
    const row = new RegExp(
      `\\| \`${IDENTIFIER_OWNERSHIP_MODE_ENV}\` +\\| \`${IDENTIFIER_OWNERSHIP_MODES.join('`, `')}\` +\\|`,
    );
    expect(text).toMatch(row);
  });
  it.skipIf(!existsSync(page))('names the held-row issue code', () => {
    expect(text).toContain(`\`${NETWORK_ROW_HELD_CODE}\``);
  });
  it.skipIf(!existsSync(page))('names the network rows setting and its modes, default first', () => {
    const row = new RegExp(
      `\\| \`${DISCOVERY_NETWORK_ROWS_MODE_ENV}\` +\\| \`${DISCOVERY_NETWORK_ROWS_MODES.join('`, `')}\` +\\|`,
    );
    expect(text).toMatch(row);
  });
});
