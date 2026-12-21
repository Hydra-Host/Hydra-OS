// lists the mocks that a dist package does not see, each with the check that no spec needs it there, and the packages
// that load twice. A new pair fails: list it with its check, mock the package, or keep the package on source.
import path from 'node:path';

import { twiceLoadedPackages, unreviewedMockPairs } from '@repo/vite-config/workspace-dist';
import { describe, expect, it } from 'vitest';

import { KEEP_SOURCE } from '../../test/setup/workspace-keep-source';

const NO_DATABASE_MEMBER = 'calls no isDeploymentNicknameTaken, createPrismaClient or PrismaClient constructor, which the specs replace';
const NO_SLEEP = 'calls no sleep, the one member that the specs replace';

const REVIEWED: Record<string, string> = {
  '@repo/active-record x @repo/database': NO_DATABASE_MEMBER,
  '@repo/database x @prisma/adapter-pg': 'the one spec that replaces PrismaPg replaces @repo/database too, and no dist package builds a client',
  '@repo/database x @repo/utils': NO_SLEEP,
  '@repo/global-catalogs x @repo/database': NO_DATABASE_MEMBER,
  '@repo/global-catalogs x @repo/utils': NO_SLEEP,
  '@repo/lifecycle x @repo/database': NO_DATABASE_MEMBER,
  '@repo/lifecycle x @repo/utils': NO_SLEEP,
  '@repo/monitoring-common x @repo/utils': NO_SLEEP,
  '@repo/tags x @repo/database': NO_DATABASE_MEMBER,
  '@repo/tags x @repo/utils': NO_SLEEP,
  '@repo/zctrl-agent-protocol x @repo/utils': NO_SLEEP,
};

const appDir = path.resolve(__dirname, '../..');

describe('mocks of modules that dist packages import', () => {
  it('holds no pair that was not reviewed', () => {
    expect(unreviewedMockPairs(appDir, { keepSource: KEEP_SOURCE, reviewed: Object.keys(REVIEWED) })).toEqual([]);
  });
});

describe('packages that load twice in dist mode', () => {
  it('loads twice only @repo/api-client, which has a build for each condition', () => {
    expect(twiceLoadedPackages(appDir, { keepSource: KEEP_SOURCE })).toEqual(['@repo/api-client']);
  });
});
