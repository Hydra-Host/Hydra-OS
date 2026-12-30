import { existsSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { AGENT_PROTO_INCLUDE_DIRS, AGENT_PROTO_PATH } from '../agent-proto-path';

// Pins the __dirname-relative path budget: a change to swc-cli.json outDir,
// a bundler switch, or a directory-depth change must fail here, not at first boot.
describe('agent-proto-path resolution', () => {
  it('AGENT_PROTO_PATH resolves to a real file in the workspace layout', () => {
    expect(existsSync(AGENT_PROTO_PATH)).toBe(true);
  });

  it('every AGENT_PROTO_INCLUDE_DIRS entry resolves to a real directory', () => {
    expect(AGENT_PROTO_INCLUDE_DIRS.length).toBeGreaterThan(0);
    for (const dir of AGENT_PROTO_INCLUDE_DIRS) {
      expect(existsSync(dir)).toBe(true);
    }
  });
});
