import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import semver from 'semver';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { staticallyDisabled } from './assemble.js';
import {
  type DiscoveredPackage,
  discoverPackages,
  type PluginLoadLogger,
  readPackageKeys,
  RECORDS_PACKAGE,
} from './discover.js';
import { loadHydraosConfig } from './hydraos-config.js';
import { type OperatorRoot, readOperatorRoot } from './operator-root.js';

const roots: string[] = [];

const OPERATOR_FILE = '/etc/hydraos/hydraos.config.json';

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(...packages: Array<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'hydraos-discover-'));
  roots.push(root);
  for (const files of packages) {
    for (const [path, content] of Object.entries(files)) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
  }
  return root;
}

function fixturePackage(
  name: string,
  fields: Record<string, unknown>,
  entry = 'module.exports = {};\n',
): Record<string, string> {
  const dir = `node_modules/${name}`;
  return {
    [`${dir}/package.json`]: JSON.stringify({ name, version: '1.0.0', main: 'index.js', ...fields }),
    [`${dir}/index.js`]: entry,
  };
}

function manifestEntry(id: string): string {
  return `exports.default = { id: ${JSON.stringify(id)}, version: '1.0.0' };\n`;
}

function recorder(): { lines: string[]; warnings: string[]; logger: PluginLoadLogger } {
  const lines: string[] = [];
  const warnings: string[] = [];
  const push = (message: string): void => {
    lines.push(message);
  };
  const warn = (message: string): void => {
    warnings.push(message);
    push(message);
  };
  return { lines, warnings, logger: { warn, log: push } };
}

const THROWING_ENTRY = "throw new Error('entry ran\\nsecond line');\n";

function throwingPlugin(key: Record<string, unknown> = {}): Record<string, string> {
  return fixturePackage(
    '@example/plugin-throws',
    { version: '2.3.4', hydraos: { id: 'throws', backend: '.', ...key } },
    THROWING_ENTRY,
  );
}

const disablingBasePreset = {
  'node_modules/@example/base-preset/package.json': JSON.stringify({
    name: '@example/base-preset',
    version: '1.0.0',
    main: 'preset.json',
  }),
  'node_modules/@example/base-preset/preset.json': JSON.stringify({
    plugins: [{ package: '@example/plugin-throws', enabled: false }],
  }),
};

function discoverWithStaticState(
  root: string,
  env: NodeJS.ProcessEnv,
  logger: PluginLoadLogger = recorder().logger,
): DiscoveredPackage[] {
  const requireFn = createRequire(join(root, 'index.js'));
  const config = loadHydraosConfig({ cwd: root, env, requireFn });
  return discoverPackages({
    requireFn,
    dependencyNames: ['@example/plugin-throws'],
    listedPackages: config.plugins,
    logger,
    staticallyDisabled: staticallyDisabled(config, env),
  });
}

function discover(
  root: string,
  dependencyNames: readonly string[],
  listedPackages: readonly string[] = [],
  logger: PluginLoadLogger = recorder().logger,
): DiscoveredPackage[] {
  return discoverPackages({
    requireFn: createRequire(join(root, 'index.js')),
    dependencyNames,
    listedPackages: listedPackages.map((name) => ({ package: name, sources: { package: OPERATOR_FILE } })),
    logger,
  });
}

describe('discoverPackages', () => {
  it('ignores a dependency with no hydraos key without a log line', () => {
    const root = workspace(fixturePackage('@example/plain', {}));
    const { lines, logger } = recorder();
    expect(discover(root, ['@example/plain'], [], logger)).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('fails for a listed package with no hydraos key', () => {
    const root = workspace(fixturePackage('@example/plain', {}));
    expect(() => discover(root, [], ['@example/plain'])).toThrow(
      `@example/plain is listed in ${OPERATOR_FILE} but has no hydraos key`,
    );
  });

  it('ignores the SDK and zod as keyless dependencies', () => {
    const { lines, logger } = recorder();
    const found = discoverPackages({
      requireFn: createRequire(import.meta.url),
      dependencyNames: ['@hydrahost/plugin-sdk', 'zod'],
      listedPackages: [],
      logger,
    });
    expect(found).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('reads the key when the exports map omits package.json', () => {
    const root = workspace(
      fixturePackage(
        '@example/plugin-sealed',
        { exports: { '.': './index.js' }, hydraos: { id: 'sealed', backend: '.' } },
        manifestEntry('sealed'),
      ),
    );
    const requireFn = createRequire(join(root, 'index.js'));
    expect(() => requireFn.resolve('@example/plugin-sealed/package.json')).toThrow(
      expect.objectContaining({ code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }),
    );
    expect(discover(root, ['@example/plugin-sealed'])).toEqual([
      {
        name: '@example/plugin-sealed',
        meta: { id: 'sealed', backend: '.', enable: true },
        version: '1.0.0',
        installedIn: 'plugins-config',
        usesRecords: false,
        manifest: { id: 'sealed', version: '1.0.0' },
      },
    ]);
  });

  it('does not run the package entry while reading the key', () => {
    const throwing = "throw new Error('entry ran\\nsecond line');\n";
    const root = workspace(
      fixturePackage('@example/bridge-throws', { hydraos: { id: 'bridge-throws', bridge: '.' } }, throwing),
      fixturePackage('@example/plugin-throws', { hydraos: { id: 'throws', backend: '.' } }, throwing),
    );
    expect(discover(root, ['@example/bridge-throws']).map((found) => found.meta.id)).toEqual(['bridge-throws']);
    expect(() => discover(root, ['@example/plugin-throws'])).toThrow(
      /^Failed to load plugin @example\/plugin-throws: entry ran$/,
    );
  });

  it.each([
    { source: 'the overlay', env: { HYDRAOS_PLUGIN_THROWS_ENABLED: 'false' }, files: {}, key: {} },
    {
      source: 'the operator file',
      env: {},
      files: {
        'hydraos.config.json': JSON.stringify({ plugins: [{ package: '@example/plugin-throws', enabled: false }] }),
      },
      key: {},
    },
    {
      source: 'the base preset',
      env: { HYDRAOS_BASE_PRESET: '@example/base-preset' },
      files: disablingBasePreset,
      key: {},
    },
    { source: 'the key default', env: {}, files: {}, key: { enable: false } },
  ])('registers a stub and warns once when $source disables a package that throws on load', ({ env, files, key }) => {
    const root = workspace(throwingPlugin(key), files);
    const { warnings, logger } = recorder();
    expect(discoverWithStaticState(root, env, logger)).toEqual([
      {
        name: '@example/plugin-throws',
        meta: expect.objectContaining({ id: 'throws' }),
        version: '2.3.4',
        installedIn: 'plugins-config',
        usesRecords: false,
        manifest: { id: 'throws', version: '2.3.4' },
        stub: true,
      },
    ]);
    expect(warnings).toEqual([
      'Failed to load plugin @example/plugin-throws: entry ran; the plugin is disabled, so boot continues without it',
    ]);
  });

  it('names the package when a disabled package throws while its default export is read', () => {
    const root = workspace(
      fixturePackage(
        '@example/plugin-throws',
        { version: '2.3.4', hydraos: { id: 'throws', backend: '.', enable: false } },
        "Object.defineProperty(exports, 'default', { get() { throw new Error('getter ran\\nsecond line'); } });\n",
      ),
    );
    const { warnings, logger } = recorder();
    expect(discoverWithStaticState(root, {}, logger)).toEqual([
      expect.objectContaining({ manifest: { id: 'throws', version: '2.3.4' }, stub: true }),
    ]);
    expect(warnings).toEqual([
      'Failed to load plugin @example/plugin-throws: getter ran; the plugin is disabled, so boot continues without it',
    ]);
  });

  it('fails naming a when-configured package with no explicit enabled that throws on load', () => {
    const root = workspace(throwingPlugin({ enable: 'when-configured' }));
    expect(() => discoverWithStaticState(root, {})).toThrow(
      /^Failed to load plugin @example\/plugin-throws: entry ran$/,
    );
  });

  it('fails naming the package when its entry exports no manifest', () => {
    const root = workspace(
      fixturePackage('@example/plugin-empty', { hydraos: { id: 'empty', backend: '.' } }, 'exports.other = 1;\n'),
    );
    expect(() => discover(root, ['@example/plugin-empty'])).toThrow(
      'Failed to load plugin @example/plugin-empty: the default export of @example/plugin-empty is not a plugin manifest',
    );
  });

  it('uses the key id when it differs from the package name', () => {
    const root = workspace(
      fixturePackage(
        '@example/plugin-foo',
        { hydraos: { id: 'mail-relay', backend: '.' } },
        manifestEntry('mail-relay'),
      ),
    );
    const [found] = discover(root, ['@example/plugin-foo']);
    expect(found?.name).toBe('@example/plugin-foo');
    expect(found?.meta.id).toBe('mail-relay');
    expect(found?.manifest?.id).toBe('mail-relay');
  });

  it('fails when the key id and the manifest id differ', () => {
    const root = workspace(
      fixturePackage('@example/plugin-foo', { hydraos: { id: 'foo', backend: '.' } }, manifestEntry('bar')),
    );
    expect(() => discover(root, ['@example/plugin-foo'])).toThrow(
      '@example/plugin-foo: hydraos id "foo" does not match manifest id "bar"',
    );
  });

  it('passes the three enable modes through', () => {
    const root = workspace(
      fixturePackage('@example/plugin-on', { hydraos: { id: 'on', backend: '.', enable: true } }, manifestEntry('on')),
      fixturePackage(
        '@example/plugin-off',
        { hydraos: { id: 'off', backend: '.', enable: false } },
        manifestEntry('off'),
      ),
      fixturePackage(
        '@example/plugin-maybe',
        { hydraos: { id: 'maybe', backend: '.', enable: 'when-configured' } },
        manifestEntry('maybe'),
      ),
    );
    const found = discover(
      root,
      ['@example/plugin-on', '@example/plugin-off'],
      ['@example/plugin-off', '@example/plugin-maybe'],
    );
    expect(found.map((entry) => [entry.name, entry.meta.enable])).toEqual([
      ['@example/plugin-on', true],
      ['@example/plugin-off', false],
      ['@example/plugin-maybe', 'when-configured'],
    ]);
  });

  it('skips a dependency that is not installed and logs it', () => {
    const root = workspace();
    const { lines, logger } = recorder();
    expect(discover(root, ['@example/plugin-missing'], [], logger)).toEqual([]);
    expect(lines).toEqual(['plugin @example/plugin-missing not installed — skipped']);
  });

  it('fails for a listed package that is not installed', () => {
    const root = workspace();
    expect(() => discover(root, ['@example/plugin-missing'], ['@example/plugin-missing'])).toThrow(
      `@example/plugin-missing is listed in ${OPERATOR_FILE} but is not installed; set HYDRAOS_PLUGIN_ROOT to an operator root and install it there`,
    );
  });

  it('names the preset that lists a package that is not installed', () => {
    const root = workspace();
    expect(() =>
      discoverPackages({
        requireFn: createRequire(join(root, 'index.js')),
        dependencyNames: [],
        listedPackages: [{ package: '@example/plugin-missing', sources: { package: '@example/base-preset' } }],
        logger: recorder().logger,
      }),
    ).toThrow(
      '@example/plugin-missing is listed in @example/base-preset but is not installed; set HYDRAOS_PLUGIN_ROOT to an operator root and install it there',
    );
  });

  it('returns no manifest for a package with only a zone controller entry', () => {
    const root = workspace(
      fixturePackage(
        '@example/bridge-plugin-foo',
        { hydraos: { id: 'bridge-foo', bridge: '.', agent: './agent' } },
        "throw new Error('entry ran');\n",
      ),
    );
    expect(discover(root, ['@example/bridge-plugin-foo'])).toEqual([
      {
        name: '@example/bridge-plugin-foo',
        meta: { id: 'bridge-foo', bridge: '.', agent: './agent', enable: true },
        version: '1.0.0',
        installedIn: 'plugins-config',
        usesRecords: false,
        manifest: undefined,
      },
    ]);
  });
});

const HUB_SDK_VERSION = z
  .object({ version: z.string() })
  .parse(createRequire(import.meta.url)('@hydrahost/plugin-sdk/package.json')).version;

function operatorRoot(dependencies: readonly string[], ...packages: Array<Record<string, string>>): OperatorRoot {
  const dir = workspace(
    {
      'package.json': JSON.stringify({
        name: 'operator-root',
        private: true,
        dependencies: Object.fromEntries(dependencies.map((name) => [name, '1.0.0'])),
      }),
    },
    ...packages,
  );
  const root = readOperatorRoot(dir);
  if (root === undefined) throw new Error(`no operator root in ${dir}`);
  return root;
}

function sdkPeerPlugin(range: string): Record<string, string> {
  return fixturePackage(
    '@example/plugin-throws',
    { version: '2.3.4', hydraos: { id: 'throws', backend: '.' }, peerDependencies: { '@hydrahost/plugin-sdk': range } },
    THROWING_ENTRY,
  );
}

describe('operator root candidates', () => {
  it('loads a root plugin through the root', () => {
    const root = operatorRoot(
      ['@example/plugin-root'],
      fixturePackage('@example/plugin-root', { hydraos: { id: 'root-one', backend: '.' } }, manifestEntry('root-one')),
    );
    const options = {
      requireFn: createRequire(join(workspace(), 'index.js')),
      dependencyNames: [],
      listedPackages: [],
      logger: recorder().logger,
      root,
    };
    expect(readPackageKeys(options).map((key) => [key.name, key.installedIn])).toEqual([
      ['@example/plugin-root', 'operator-root'],
    ]);
    expect(discoverPackages(options).map((pkg) => pkg.manifest?.id)).toEqual(['root-one']);
  });

  it('refuses a package installed in plugins-config and in the operator root', () => {
    const root = operatorRoot(['@example/plugin-root']);
    expect(() =>
      discoverPackages({
        requireFn: createRequire(join(workspace(), 'index.js')),
        dependencyNames: ['@example/plugin-root'],
        listedPackages: [],
        logger: recorder().logger,
        root,
      }),
    ).toThrow(
      `@example/plugin-root installed in both @hydrahost/plugins-config and the operator root ${root.dir}; keep one`,
    );
  });

  it('names the operator root for a listed package that is not installed', () => {
    expect(() =>
      discoverPackages({
        requireFn: createRequire(join(workspace(), 'index.js')),
        dependencyNames: [],
        listedPackages: [{ package: '@example/plugin-missing', sources: { package: OPERATOR_FILE } }],
        logger: recorder().logger,
        rootDir: '/srv/plugins',
      }),
    ).toThrow(
      `@example/plugin-missing is listed in ${OPERATOR_FILE} but is not installed; install a community plugin in the operator root: pnpm --dir /srv/plugins add --save-exact @example/plugin-missing@<version>`,
    );
  });
});

describe('usesRecords', () => {
  const records = { [RECORDS_PACKAGE]: 'workspace:*' };

  function listing(id: string, fields: Record<string, unknown>): Record<string, string> {
    return fixturePackage(`@example/plugin-${id}`, { hydraos: { id, backend: '.' }, ...fields }, manifestEntry(id));
  }

  it('is true for a dependency, a peer dependency and an optional dependency, and false for a dev dependency', () => {
    const root = workspace(
      listing('dependency', { dependencies: records }),
      listing('peer', { peerDependencies: records }),
      listing('optional', { optionalDependencies: records }),
      listing('dev', { devDependencies: records }),
    );
    const found = discover(root, [
      '@example/plugin-dependency',
      '@example/plugin-peer',
      '@example/plugin-optional',
      '@example/plugin-dev',
    ]);
    expect(found.map((pkg) => [pkg.meta.id, pkg.usesRecords])).toEqual([
      ['dependency', true],
      ['peer', true],
      ['optional', true],
      ['dev', false],
    ]);
  });

  it('is read the same way for a package of the operator root', () => {
    const options = {
      requireFn: createRequire(join(workspace(), 'index.js')),
      dependencyNames: [],
      listedPackages: [],
      logger: recorder().logger,
      root: operatorRoot(
        ['@example/plugin-peer', '@example/plugin-dev'],
        listing('peer', { peerDependencies: records }),
        listing('dev', { devDependencies: records }),
      ),
    };
    expect(readPackageKeys(options).map((key) => [key.installedIn, key.meta.id, key.usesRecords])).toEqual([
      ['operator-root', 'peer', true],
      ['operator-root', 'dev', false],
    ]);
    expect(discoverPackages(options).map((pkg) => pkg.usesRecords)).toEqual([true, false]);
  });
});

describe('the SDK peer range', () => {
  it('refuses a plugin whose range excludes the hub SDK before its manifest loads', () => {
    const root = workspace(sdkPeerPlugin('^99.0.0'));
    expect(() => discover(root, ['@example/plugin-throws'])).toThrow(
      `@example/plugin-throws needs @hydrahost/plugin-sdk ^99.0.0, but this hub has @hydrahost/plugin-sdk ${HUB_SDK_VERSION}`,
    );
  });

  it('refuses a peer value that is not a range', () => {
    const root = workspace(sdkPeerPlugin('the latest one'));
    expect(() => discover(root, ['@example/plugin-throws'])).toThrow(
      `@example/plugin-throws declares @hydrahost/plugin-sdk the latest one, which is not a semver range; this hub has @hydrahost/plugin-sdk ${HUB_SDK_VERSION}`,
    );
  });

  it('loads a plugin whose range includes the hub SDK', () => {
    const root = workspace(
      fixturePackage(
        '@example/plugin-fits',
        {
          hydraos: { id: 'fits', backend: '.' },
          peerDependencies: { '@hydrahost/plugin-sdk': `>=${HUB_SDK_VERSION}` },
        },
        manifestEntry('fits'),
      ),
    );
    expect(discover(root, ['@example/plugin-fits']).map((pkg) => pkg.manifest?.id)).toEqual(['fits']);
  });

  it('loads a plugin that declares the caret range the docs show', () => {
    const root = workspace(
      fixturePackage(
        '@example/plugin-caret',
        { hydraos: { id: 'caret', backend: '.' }, peerDependencies: { '@hydrahost/plugin-sdk': '^2.0.0' } },
        manifestEntry('caret'),
      ),
    );
    expect(discover(root, ['@example/plugin-caret']).map((pkg) => pkg.manifest?.id)).toEqual(['caret']);
  });

  it('names the SDK range before the key schema for a key field from a later SDK', () => {
    const later = `^${semver.major(HUB_SDK_VERSION)}.${semver.minor(HUB_SDK_VERSION) + 1}.0`;
    const root = workspace(
      fixturePackage(
        '@example/plugin-later',
        {
          hydraos: {
            id: 'later',
            backend: '.',
            frontend: { kind: 'bundled', entry: './frontend-manifest', futureSlots: ['later/panel'] },
          },
          peerDependencies: { '@hydrahost/plugin-sdk': later },
        },
        manifestEntry('later'),
      ),
    );
    expect(() => discover(root, ['@example/plugin-later'])).toThrow(
      `@example/plugin-later needs @hydrahost/plugin-sdk ${later}, but this hub has @hydrahost/plugin-sdk ${HUB_SDK_VERSION}`,
    );
  });
});
