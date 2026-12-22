// proves the comparison of a packed sdk with the tarball that npm has, the changelog heading rule, the version step and the registry lookups.
// each fingerprint case writes two unpacked package dirs into a temp dir, and each lookup case stubs fetch.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  changelogHeadingFailure,
  latestPublishedVersion,
  manifestFieldFailure,
  publishedTarballUrl,
  releaseDrift,
  releaseFingerprint,
  versionStepFailure,
} from '../../scripts/published-release.mjs';

const dirs: string[] = [];

const BASE_MANIFEST = {
  name: '@hydrahost/plugin-sdk',
  version: '1.0.0',
  main: './dist/index.js',
  exports: { '.': './dist/index.js' },
  peerDependencies: { zod: '^3.25.0' },
  devDependencies: { vitest: '^4.0.17' },
  scripts: { build: 'tsc' },
};

const BASE_FILES: Record<string, string> = {
  'src/index.ts': 'export const a = 1;\n',
  'CHANGELOG.md': '# Changelog\n\n## 1.0.0\n',
  'README.md': 'readme\n',
  'dist/index.js': 'exports.a = 1;\n',
};

function packageWith(manifest: Record<string, unknown>, files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'published-release-')));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

function driftOf(
  manifest: Record<string, unknown> = BASE_MANIFEST,
  files: Record<string, string> = BASE_FILES,
): string[] {
  return releaseDrift(
    releaseFingerprint(packageWith(BASE_MANIFEST, BASE_FILES)),
    releaseFingerprint(packageWith(manifest, files)),
  );
}

function response(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('changelogHeadingFailure', () => {
  it('passes when the first version heading is the version', () => {
    expect(changelogHeadingFailure('# Changelog\n\ntext\n\n## 1.1.0\n\n## 1.0.0\n', '1.1.0')).toBeUndefined();
  });

  it.each(['## Unreleased', '## [1.1.0]', '## 1.1.0 - 2026-12-15', '## 1.0.0'])('fails on %s', (heading) => {
    const failure = changelogHeadingFailure(`# Changelog\n\n${heading}\n\n## 1.0.0\n`, '1.1.0');
    expect(failure).toContain('"## 1.1.0"');
    expect(failure).toContain(JSON.stringify(heading));
  });

  it('fails on a changelog with no version heading', () => {
    expect(changelogHeadingFailure('# Changelog\n', '1.1.0')).toContain('"## 1.1.0"');
  });

  it('does not read a third-level heading as the version heading', () => {
    expect(changelogHeadingFailure('# Changelog\n\n### Added\n\n## 1.1.0\n', '1.1.0')).toBeUndefined();
  });
});

describe('manifestFieldFailure', () => {
  it('passes a manifest whose fields are all compared or ignored', () => {
    expect(manifestFieldFailure({ ...BASE_MANIFEST, publishConfig: { access: 'public' } })).toBeUndefined();
  });

  it('names each field that is neither compared nor ignored', () => {
    const failure = manifestFieldFailure({ ...BASE_MANIFEST, bin: { sdk: './dist/cli.js' }, imports: {} });
    expect(failure).toContain('bin, imports');
    expect(failure).toContain('scripts/published-release.mjs');
  });
});

describe('releaseDrift', () => {
  it('is empty for equal packages', () => {
    expect(driftOf()).toEqual([]);
  });

  it('names a changed src file', () => {
    expect(driftOf(BASE_MANIFEST, { ...BASE_FILES, 'src/index.ts': 'export const a = 2;\n' })).toEqual([
      'src/index.ts',
    ]);
  });

  it('names a changed CHANGELOG.md', () => {
    expect(driftOf(BASE_MANIFEST, { ...BASE_FILES, 'CHANGELOG.md': '# Changelog\n\n## 1.0.0\n\n- more\n' })).toEqual([
      'CHANGELOG.md',
    ]);
  });

  it('names a changed runtime field of the manifest', () => {
    expect(driftOf({ ...BASE_MANIFEST, peerDependencies: { zod: '^3.26.0' } })).toEqual([
      'package.json#peerDependencies',
    ]);
  });

  it('names a runtime field that only one side has', () => {
    expect(driftOf({ ...BASE_MANIFEST, dependencies: { zod: '^3.25.0' } })).toEqual(['package.json#dependencies']);
  });

  it('names a changed order of the export conditions', () => {
    const published = packageWith(
      { ...BASE_MANIFEST, exports: { '.': { import: './dist/index.mjs', require: './dist/index.js' } } },
      BASE_FILES,
    );
    const packed = packageWith(
      { ...BASE_MANIFEST, exports: { '.': { require: './dist/index.js', import: './dist/index.mjs' } } },
      BASE_FILES,
    );
    expect(releaseDrift(releaseFingerprint(published), releaseFingerprint(packed))).toEqual(['package.json#exports']);
  });

  it('ignores the key order of a dependency map', () => {
    const published = packageWith({ ...BASE_MANIFEST, peerDependencies: { a: '^1.0.0', b: '^1.0.0' } }, BASE_FILES);
    const packed = packageWith({ ...BASE_MANIFEST, peerDependencies: { b: '^1.0.0', a: '^1.0.0' } }, BASE_FILES);
    expect(releaseDrift(releaseFingerprint(published), releaseFingerprint(packed))).toEqual([]);
  });

  it('ignores version, devDependencies and scripts in the manifest', () => {
    expect(
      driftOf({ ...BASE_MANIFEST, version: '1.1.0', devDependencies: {}, scripts: { build: 'tsc6' } }),
    ).toEqual([]);
  });

  it('throws on a manifest field that is neither compared nor ignored', () => {
    expect(() => driftOf({ ...BASE_MANIFEST, bin: { sdk: './dist/cli.js' } })).toThrow(/package\.json has bin/);
  });

  it('ignores the content of dist and README.md', () => {
    expect(driftOf(BASE_MANIFEST, { ...BASE_FILES, 'dist/index.js': 'exports.a = 1 ;\n', 'README.md': 'new\n' })).toEqual(
      [],
    );
  });

  it('names a dist path that one side lacks', () => {
    expect(driftOf(BASE_MANIFEST, { ...BASE_FILES, 'dist/extra.js': '' })).toEqual(['dist/extra.js']);
  });

  it('names a src file that one side lacks', () => {
    const published = packageWith(BASE_MANIFEST, { ...BASE_FILES, 'src/nested/gone.ts': 'export {};\n' });
    const packed = packageWith(BASE_MANIFEST, BASE_FILES);
    expect(releaseDrift(releaseFingerprint(published), releaseFingerprint(packed))).toEqual(['src/nested/gone.ts']);
  });
});

describe('versionStepFailure', () => {
  it.each(['1.4.3', '1.5.0', '2.0.0'])('passes %s after 1.4.2', (version) => {
    expect(versionStepFailure(version, '1.4.2')).toBeUndefined();
  });

  it.each(['1.4.4', '1.5.1', '1.6.0', '2.0.1', '2.1.0', '3.0.0'])('fails on %s, a skip after 1.4.2', (version) => {
    const failure = versionStepFailure(version, '1.4.2');
    expect(failure).toContain(version);
    expect(failure).toContain('1.4.3, 1.5.0 or 2.0.0');
  });

  it.each(['1.4.1', '1.3.0', '1.5.0-beta.1'])('fails on %s, which does not follow 1.4.2', (version) => {
    expect(versionStepFailure(version, '1.4.2')).toContain('1.4.3, 1.5.0 or 2.0.0');
  });

  it('compares the parts as numbers', () => {
    expect(versionStepFailure('1.10.0', '1.9.0')).toBeUndefined();
  });
});

describe('latestPublishedVersion', () => {
  it('returns the version of the latest tag', async () => {
    const fetch = vi.fn().mockResolvedValue(response(200, { version: '1.4.0' }));
    await expect(latestPublishedVersion('@hydrahost/plugin-sdk', { fetch, waitMs: 0 })).resolves.toBe('1.4.0');
    expect(fetch).toHaveBeenCalledWith('https://registry.npmjs.org/@hydrahost/plugin-sdk/latest', expect.anything());
  });

  it('returns undefined for a package that npm does not have', async () => {
    const fetch = vi.fn().mockResolvedValue(response(404));
    await expect(latestPublishedVersion('@hydrahost/plugin-sdk', { fetch, waitMs: 0 })).resolves.toBeUndefined();
  });

  it('throws after three failures', async () => {
    const fetch = vi.fn().mockImplementation(async () => response(503));
    await expect(latestPublishedVersion('@hydrahost/plugin-sdk', { fetch, waitMs: 0 })).rejects.toThrow(/latest.*503/);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([{}, { version: '1.5.0-beta.1' }])('throws on a 200 body with no X.Y.Z version: %j', async (body) => {
    const fetch = vi.fn().mockImplementation(async () => response(200, body));
    await expect(latestPublishedVersion('@hydrahost/plugin-sdk', { fetch, waitMs: 0 })).rejects.toThrow(/X\.Y\.Z/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('publishedTarballUrl', () => {
  const tarball = 'https://registry.npmjs.org/@hydrahost/plugin-sdk/-/plugin-sdk-1.0.0.tgz';

  it('returns undefined on 404', async () => {
    const fetch = vi.fn().mockResolvedValue(response(404));
    await expect(publishedTarballUrl('@hydrahost/plugin-sdk', '9.9.9', { fetch, waitMs: 0 })).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('https://registry.npmjs.org/@hydrahost/plugin-sdk/9.9.9', expect.anything());
  });

  it('returns dist.tarball on 200', async () => {
    const fetch = vi.fn().mockResolvedValue(response(200, { dist: { tarball } }));
    await expect(publishedTarballUrl('@hydrahost/plugin-sdk', '1.0.0', { fetch, waitMs: 0 })).resolves.toBe(tarball);
  });

  it('retries and then returns', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response(500))
      .mockResolvedValueOnce(response(502))
      .mockResolvedValueOnce(response(200, { dist: { tarball } }));
    await expect(publishedTarballUrl('@hydrahost/plugin-sdk', '1.0.0', { fetch, waitMs: 0 })).resolves.toBe(tarball);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('throws after three failures and names the registry and the status', async () => {
    const fetch = vi.fn().mockImplementation(async () => response(503));
    await expect(publishedTarballUrl('@hydrahost/plugin-sdk', '1.0.0', { fetch, waitMs: 0 })).rejects.toThrow(
      /registry\.npmjs\.org.*503/,
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('throws when a try rejects three times', async () => {
    const fetch = vi.fn().mockRejectedValue(new Error('ENOTFOUND'));
    await expect(publishedTarballUrl('@hydrahost/plugin-sdk', '1.0.0', { fetch, waitMs: 0 })).rejects.toThrow(
      /registry\.npmjs\.org.*ENOTFOUND/,
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('throws on a 200 body with no dist.tarball and does not retry', async () => {
    const fetch = vi.fn().mockImplementation(async () => response(200, { name: '@hydrahost/plugin-sdk' }));
    await expect(publishedTarballUrl('@hydrahost/plugin-sdk', '1.0.0', { fetch, waitMs: 0 })).rejects.toThrow(
      /dist\.tarball/,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
