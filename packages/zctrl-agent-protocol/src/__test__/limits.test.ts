// Pins the agent-channel caps: changing either is a wire-contract change for every agent and zone controller.
import { describe, expect, it } from 'vitest';

import { REPORTLOGS_MAX_ENTRIES, REPORTTRACES_MAX_BYTES } from '../index.js';

describe('agent-channel limits', () => {
  it('keeps the ReportLogs entry cap and the ReportTraces byte cap', () => {
    expect(REPORTLOGS_MAX_ENTRIES).toBe(1000);
    expect(REPORTTRACES_MAX_BYTES).toBe(1024 * 1024);
  });
});
