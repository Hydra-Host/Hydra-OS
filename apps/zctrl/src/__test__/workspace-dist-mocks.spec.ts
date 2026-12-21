// lists the mocks that a dist package does not see, each with the check that no spec needs it there, and the packages
// that load twice. A new pair fails: list it with its check, mock the package, or keep the package on source.
import path from 'node:path';

import { twiceLoadedPackages, unreviewedMockPairs } from '@repo/vite-config/workspace-dist';
import { describe, expect, it } from 'vitest';

import { KEEP_SOURCE } from '../../test/setup/workspace-keep-source';

const REVIEWED: Record<string, string> = {
  '@repo/agent-channel-server x crypto': 'calls randomUUID only as the default work id of a dispatch, and the probe spec passes its own dispatch',
  '@repo/agent-channel-server x http': 'calls createServer, not request, which the spec replaces',
  '@repo/agent-channel-server x net': 'calls isIP, not the Socket class, which the spec replaces',
  '@repo/monitoring-common x crypto': 'calls timingSafeEqual, not randomUUID, which the spec replaces',
  '@repo/monitoring-common x net': 'calls isIP, not the Socket class, which the spec replaces',
};

const appDir = path.resolve(__dirname, '../..');

describe('mocks of modules that dist packages import', () => {
  it('holds no pair that was not reviewed', () => {
    expect(unreviewedMockPairs(appDir, { keepSource: KEEP_SOURCE, reviewed: Object.keys(REVIEWED) })).toEqual([]);
  });

  it('keeps on source each package whose internals a spec mocks', () => {
    expect(unreviewedMockPairs(appDir)).toEqual(
      expect.arrayContaining(['@repo/ipmi x child_process', '@repo/ipmi x fs']),
    );
    expect(
      unreviewedMockPairs(appDir, { keepSource: KEEP_SOURCE }).filter((pair) => pair.startsWith('@repo/ipmi ')),
    ).toEqual([]);
  });
});

describe('packages that load twice in dist mode', () => {
  it('loads no package twice', () => {
    expect(twiceLoadedPackages(appDir, { keepSource: KEEP_SOURCE })).toEqual([]);
  });
});
