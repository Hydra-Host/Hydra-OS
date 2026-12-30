import { readHydraosPackageMeta, type HydraosPackageMeta } from '@hydrahost/plugin-sdk';
import * as ts from '@typescript/native/ast';
import { API } from '@typescript/native/sync';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { PackageKey } from './discover.js';
import { frontendPackages } from './generate.js';

const typescript = new API();

const require = createRequire(import.meta.url);

const SDK = '@hydrahost/plugin-sdk';

const RECOMMENDED_PRESET = '@hydrahost/preset-recommended';

const SIDEBAR_ORDER = [
  'helpdesk-pylon',
  'analytics',
  'webvm-terminal',
  'operator-hub',
  'hubspot-leads',
  'salesforce-leads',
  'lender-device-associations',
  'commerce',
  'bid-ask',
  'device-monitoring',
  'netbird-zone-access',
];

const ownPackageJson = z
  .object({
    dependencies: z.record(z.string()).default({}),
    optionalDependencies: z.record(z.string()).default({}),
  })
  .parse(require('../package.json'));

const errorCode = z.object({ code: z.string() });

function isInstalled(name: string): boolean {
  try {
    require.resolve(`${name}/package.json`);
  } catch (error) {
    const parsed = errorCode.safeParse(error);
    return !(parsed.success && parsed.data.code === 'MODULE_NOT_FOUND');
  }
  return true;
}

const installed = [...Object.keys(ownPackageJson.dependencies), ...Object.keys(ownPackageJson.optionalDependencies)]
  .filter((name) => name.startsWith('@hydrahost/'))
  .filter(isInstalled);

const pluginPackages = installed.filter((name) => name !== SDK && name !== RECOMMENDED_PRESET);

function packageJsonOf(name: string): unknown {
  return require(`${name}/package.json`);
}

function metaOf(name: string): HydraosPackageMeta | undefined {
  return readHydraosPackageMeta(packageJsonOf(name), name);
}

const pluginsDir = fileURLToPath(new URL('../../plugins/', import.meta.url));

function pluginDirectories(): string[] {
  return readdirSync(pluginsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

function manifestPluginDirectories(): string[] {
  return pluginDirectories().filter((dir) => existsSync(join(pluginsDir, dir, 'manifest.ts')));
}

const pluginPackageJson = z.object({
  name: z.string(),
  files: z.array(z.string()).default([]),
  exports: z.record(z.unknown()).default({}),
});

const typesExport = z.object({ types: z.string() });
const esmOnlyExport = z.object({ import: z.string().startsWith('./dist/esm/'), require: z.undefined() });

const RECORDS_PACKAGE = '@repo/active-record';
const DATABASE_PACKAGE = '@repo/database';

const dependencyFields = z.object({
  dependencies: z.record(z.string()).default({}),
  optionalDependencies: z.record(z.string()).default({}),
  peerDependencies: z.record(z.string()).default({}),
  devDependencies: z.record(z.string()).default({}),
});

function recordsFormProblems(packageJson: unknown): string[] {
  const pkg = dependencyFields.parse(packageJson);
  const problems: string[] = [];
  if (RECORDS_PACKAGE in pkg.dependencies) problems.push(`lists ${RECORDS_PACKAGE} in dependencies`);
  if (RECORDS_PACKAGE in pkg.optionalDependencies) problems.push(`lists ${RECORDS_PACKAGE} in optionalDependencies`);
  if (RECORDS_PACKAGE in pkg.peerDependencies) {
    for (const name of [RECORDS_PACKAGE, DATABASE_PACKAGE]) {
      if (name in pkg.devDependencies) continue;
      problems.push(`has the ${RECORDS_PACKAGE} peer and no ${name} dev dependency`);
    }
  }
  return problems;
}

const lockfilePath = fileURLToPath(new URL('../../../pnpm-lock.yaml', import.meta.url));

function workspaceFileCopies(text: string): string[] {
  return [...new Set([...text.matchAll(/file:(?:packages|apps)\/[^\s'"()]+/g)].map((match) => match[0]))];
}

function parseSource(file: string): ts.SourceFile {
  return typescript.createSourceFile(file, readFileSync(file, 'utf8')).sourceFile;
}

function propertyName(name: ts.PropertyName): string {
  return ts.isStringLiteral(name) || ts.isIdentifier(name) ? name.text : name.getText();
}

function declaresConfigSchema(manifestFile: string): boolean {
  let declared = false;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'definePlugin') {
      const [manifest] = node.arguments;
      if (manifest !== undefined && ts.isObjectLiteralExpression(manifest)) {
        declared ||= manifest.properties.some(
          (property) => ts.isPropertyAssignment(property) && propertyName(property.name) === 'configSchema',
        );
      }
    }
    node.forEachChild(visit);
  };
  visit(parseSource(manifestFile));
  return declared;
}

function pluginSettingsKeys(configTypesFile: string): string[] {
  if (!existsSync(configTypesFile)) return [];
  const keys: string[] = [];
  for (const statement of parseSource(configTypesFile).statements) {
    if (!ts.isModuleDeclaration(statement) || statement.name.text !== SDK) continue;
    if (statement.body === undefined || !ts.isModuleBlock(statement.body)) continue;
    for (const declaration of statement.body.statements) {
      if (!ts.isInterfaceDeclaration(declaration) || declaration.name.text !== 'PluginSettings') continue;
      for (const member of declaration.members) {
        if (ts.isPropertySignatureDeclaration(member)) keys.push(propertyName(member.name));
      }
    }
  }
  return keys;
}

const CONTRACT_FIELDS: readonly ('defines' | 'provides' | 'requires' | 'optional')[] = [
  'defines',
  'provides',
  'requires',
  'optional',
];

const manifestModule = z.object({
  pluginManifest: z
    .object({
      id: z.string(),
      version: z.string(),
      operatorOnly: z.boolean().optional(),
      defines: z.array(z.unknown()).optional(),
      provides: z.array(z.unknown()).optional(),
      requires: z.array(z.unknown()).optional(),
      optional: z.array(z.unknown()).optional(),
    })
    .strict(),
});

const manifestPackageJson = z.object({ version: z.string(), files: z.array(z.string()).default([]) });

const MANIFEST_FIELDS = ['id', 'version', 'operatorOnly'];

interface ManifestHalf {
  file: string;
  callee: string;
}

const MANIFEST_HALVES: readonly ManifestHalf[] = [
  { file: 'plugin.ts', callee: 'definePlugin' },
  { file: 'plugin-frontend.ts', callee: 'defineFrontendPlugin' },
];

function defineArgument(source: ts.SourceFile, callee: string): ts.ObjectLiteralExpression | undefined {
  const found: ts.ObjectLiteralExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === callee) {
      const [manifest] = node.arguments;
      if (manifest !== undefined && ts.isObjectLiteralExpression(manifest)) found.push(manifest);
    }
    node.forEachChild(visit);
  };
  visit(source);
  return found[0];
}

function manifestUse(
  file: string,
  callee: string,
): { spreads: string[]; ownFields: string[]; importsManifest: boolean } {
  const source = parseSource(file);
  const properties: readonly ts.ObjectLiteralElementLike[] = defineArgument(source, callee)?.properties ?? [];
  return {
    spreads: properties.flatMap((property) =>
      ts.isSpreadAssignment(property) ? [property.expression.getText(source)] : [],
    ),
    ownFields: properties.flatMap((property) =>
      (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
      MANIFEST_FIELDS.includes(propertyName(property.name))
        ? [propertyName(property.name)]
        : [],
    ),
    importsManifest: source.statements.some(
      (statement) =>
        ts.isImportDeclaration(statement) &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text === './manifest',
    ),
  };
}

describe('hydraos package keys', () => {
  it('exports package.json from every installed hydrahost dependency', () => {
    expect(installed).toContain(SDK);
    for (const name of installed) {
      expect(() => packageJsonOf(name), name).not.toThrow();
    }
  });

  it('gives every installed plugin dependency and managed-edition a hydraos key', () => {
    expect(pluginPackages.length).toBeGreaterThan(0);
    for (const name of pluginPackages) {
      expect(metaOf(name)?.id, name).toBe(name.replace(/^@hydrahost\/(plugin-)?/, ''));
    }
  });

  it('gives the SDK and the recommended preset no hydraos key', () => {
    expect(installed).toContain(RECOMMENDED_PRESET);
    expect(metaOf(SDK)).toBeUndefined();
    expect(metaOf(RECOMMENDED_PRESET)).toBeUndefined();
  });

  it("ranks the frontends in today's sidebar order", () => {
    const keys = pluginPackages.flatMap((name): PackageKey[] => {
      const meta = metaOf(name);
      return meta === undefined
        ? []
        : [
            {
              name,
              meta,
              packageJson: require.resolve(`${name}/package.json`),
              installedIn: 'plugins-config',
              usesRecords: false,
            },
          ];
    });
    const installedIds = keys.map((key) => key.meta.id);
    const ordered = frontendPackages(keys).map((key) => key.meta.id);

    expect(ordered.filter((id) => SIDEBAR_ORDER.includes(id))).toEqual(
      SIDEBAR_ORDER.filter((id) => installedIds.includes(id)),
    );
  });

  it('uses each id once', () => {
    const ids = pluginPackages.map((name) => metaOf(name)?.id);

    expect(new Set(ids).size).toBe(ids.length);
  });

  it('gives every plugin directory a hydraos key whose id is the directory name', () => {
    const dirs = pluginDirectories();

    expect(dirs.length).toBeGreaterThan(0);
    for (const dir of dirs) {
      const pkgJson: unknown = JSON.parse(readFileSync(join(pluginsDir, dir, 'package.json'), 'utf8'));
      expect(readHydraosPackageMeta(pkgJson, dir)?.id, dir).toBe(dir);
    }
  });

  it('ships every plugin frontend manifest as ESM only', () => {
    const frontends: string[] = [];
    const notEsm: string[] = [];
    for (const dir of pluginDirectories()) {
      const pkgJson: unknown = JSON.parse(readFileSync(join(pluginsDir, dir, 'package.json'), 'utf8'));
      const entry = readHydraosPackageMeta(pkgJson, dir)?.frontend?.entry;
      if (entry === undefined) continue;
      frontends.push(dir);
      if (!esmOnlyExport.safeParse(pluginPackageJson.parse(pkgJson).exports[entry]).success) notEsm.push(dir);
    }

    expect(frontends).toContain('hello-world');
    expect(notEsm.sort()).toEqual([]);
  });

  it('types the settings of exactly the plugins whose manifest declares a config schema', () => {
    const typed: string[] = [];
    for (const dir of manifestPluginDirectories()) {
      const pkg = pluginPackageJson.parse(JSON.parse(readFileSync(join(pluginsDir, dir, 'package.json'), 'utf8')));
      const manifestFile = join(pluginsDir, dir, typesExport.parse(pkg.exports['.']).types);
      const hasConfigSchema = declaresConfigSchema(manifestFile);
      if (hasConfigSchema) typed.push(dir);

      expect(
        {
          configExport: pkg.exports['./config'],
          shipsConfigTypes: pkg.files.includes('config.d.ts'),
          settingsKeys: pluginSettingsKeys(join(pluginsDir, dir, 'config.d.ts')),
        },
        dir,
      ).toEqual({
        configExport: hasConfigSchema ? { types: './config.d.ts' } : undefined,
        shipsConfigTypes: hasConfigSchema,
        settingsKeys: hasConfigSchema ? [pkg.name] : [],
      });
    }

    expect(typed).toContain('nomad');
  });
});

describe('record package form and the lockfile', () => {
  const range = 'workspace:*';

  it(`no plugin lists ${RECORDS_PACKAGE} as a dependency or an optional dependency, and a peer has its two dev dependencies`, () => {
    const dirs = pluginDirectories();
    const problems = dirs.flatMap((dir) => {
      const pkgJson: unknown = JSON.parse(readFileSync(join(pluginsDir, dir, 'package.json'), 'utf8'));
      return recordsFormProblems(pkgJson).map((problem) => `${dir} ${problem}`);
    });

    expect(dirs.length).toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });

  it('accepts the peer with its two dev dependencies and a dev-only use, and names each other form', () => {
    expect(
      recordsFormProblems({
        peerDependencies: { [RECORDS_PACKAGE]: range },
        devDependencies: { [RECORDS_PACKAGE]: range, [DATABASE_PACKAGE]: range },
      }),
    ).toEqual([]);
    expect(recordsFormProblems({ devDependencies: { [RECORDS_PACKAGE]: range } })).toEqual([]);
    expect(recordsFormProblems({ dependencies: { [RECORDS_PACKAGE]: range } })).toEqual([
      `lists ${RECORDS_PACKAGE} in dependencies`,
    ]);
    expect(recordsFormProblems({ optionalDependencies: { [RECORDS_PACKAGE]: range } })).toEqual([
      `lists ${RECORDS_PACKAGE} in optionalDependencies`,
    ]);
    expect(
      recordsFormProblems({
        peerDependencies: { [RECORDS_PACKAGE]: range },
        devDependencies: { [RECORDS_PACKAGE]: range },
      }),
    ).toEqual([`has the ${RECORDS_PACKAGE} peer and no ${DATABASE_PACKAGE} dev dependency`]);
    expect(recordsFormProblems({ peerDependencies: { [RECORDS_PACKAGE]: range } })).toEqual([
      `has the ${RECORDS_PACKAGE} peer and no ${RECORDS_PACKAGE} dev dependency`,
      `has the ${RECORDS_PACKAGE} peer and no ${DATABASE_PACKAGE} dev dependency`,
    ]);
  });

  it('finds a file: copy of a workspace package in lockfile text, and ignores package names that hold "file"', () => {
    const copy = 'file:packages/active-record';

    expect(workspaceFileCopies(`        version: ${copy}(@nestjs/common@11.2.7)`)).toEqual([copy]);
    expect(workspaceFileCopies(`  '${RECORDS_PACKAGE}@${copy}':`)).toEqual([copy]);
    expect(workspaceFileCopies(`      '${RECORDS_PACKAGE}': ${copy}(@nestjs/common@11.2.7)`)).toEqual([copy]);
    expect(workspaceFileCopies('        version: file:apps/api(@nestjs/common@11.2.7)')).toEqual(['file:apps/api']);
    expect(
      workspaceFileCopies(
        [
          '      vfile: 6.0.3',
          "  'vfile@6.0.3':",
          '      jsonfile: 6.2.1',
          '      proper-lockfile: 4.1.2',
          '        version: link:../../packages/active-record',
          '        version: link:packages/eslint-config',
        ].join('\n'),
      ),
    ).toEqual([]);
  });

  it('pnpm-lock.yaml holds no file: copy of a workspace package', () => {
    const lockfile = readFileSync(lockfilePath, 'utf8');

    expect(lockfile).toContain('version: link:');
    expect(workspaceFileCopies(lockfile)).toEqual([]);
  });
});

describe('plugin manifests', () => {
  it.each(manifestPluginDirectories())('%s takes its id, version and operatorOnly from manifest.ts', async (dir) => {
    const root = join(pluginsDir, dir);
    const pkgJson: unknown = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const pkg = manifestPackageJson.parse(pkgJson);
    const loaded: unknown = await import(join(root, 'manifest.ts'));
    const { pluginManifest } = manifestModule.parse(loaded);

    expect(pluginManifest.id).toBe(readHydraosPackageMeta(pkgJson, dir)?.id);
    expect(pluginManifest.version).toBe(pkg.version);
    expect(pkg.files).toContain('manifest.ts');
    expect(
      readHydraosPackageMeta(pkgJson, dir)?.backend !== undefined ||
        CONTRACT_FIELDS.every((field) => pluginManifest[field] === undefined),
      `${dir} sets a contract field in manifest.ts, but its hydraos key has no backend, so the hub never reads it`,
    ).toBe(true);
    for (const half of MANIFEST_HALVES.filter(({ file }) => existsSync(join(root, file)))) {
      expect(manifestUse(join(root, half.file), half.callee), `${dir}/${half.file}`).toEqual({
        spreads: ['pluginManifest'],
        ownFields: [],
        importsManifest: true,
      });
    }
  });

  it('declares full data access in every plugin that names PLUGIN_PRISMA_CLIENT', () => {
    const naming: string[] = [];
    const undeclared: string[] = [];
    for (const dir of pluginDirectories()) {
      const root = join(pluginsDir, dir);
      const backend = join(root, 'backend');
      if (!existsSync(join(root, 'plugin.ts')) || !existsSync(backend)) continue;
      const namesFullClient = readdirSync(backend, { recursive: true, encoding: 'utf8' })
        .filter((file) => file.endsWith('.ts') && !file.includes('__test__'))
        .some((file) => readFileSync(join(backend, file), 'utf8').includes('PLUGIN_PRISMA_CLIENT'));
      if (!namesFullClient) continue;
      naming.push(dir);
      const manifest = defineArgument(parseSource(join(root, 'plugin.ts')), 'definePlugin');
      const properties: readonly ts.ObjectLiteralElementLike[] = manifest?.properties ?? [];
      const declared = properties.some(
        (property) => ts.isPropertyAssignment(property) && propertyName(property.name) === 'dataAccess',
      );
      if (!declared) undeclared.push(dir);
    }

    expect(naming).not.toEqual([]);
    expect(undeclared).toEqual([]);
  });
});
