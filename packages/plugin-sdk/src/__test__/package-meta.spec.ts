import { describe, expect, it } from 'vitest';

import { readHydraosPackageMeta } from '../package-meta';

describe('readHydraosPackageMeta', () => {
  it('returns undefined when the package has no hydraos key', () => {
    expect(readHydraosPackageMeta({ name: '@acme/plugin-x', version: '1.0.0' }, '@acme/plugin-x')).toBeUndefined();
  });

  it('reads a full key', () => {
    const hydraos = {
      id: 'acme-widgets',
      backend: '.',
      frontend: { kind: 'bundled', entry: './frontend-manifest' },
      bridge: './bridge',
      agent: './agent',
      enable: 'when-configured',
      rank: 40,
    };

    expect(readHydraosPackageMeta({ name: '@acme/plugin-widgets', hydraos }, '@acme/plugin-widgets')).toEqual(hydraos);
  });

  it('defaults enable to true', () => {
    expect(readHydraosPackageMeta({ hydraos: { id: 'acme', backend: '.' } }, '@acme/plugin')).toEqual({
      id: 'acme',
      backend: '.',
      enable: true,
    });
  });

  it('rejects an id that is not a plugin id', () => {
    expect(() => readHydraosPackageMeta({ hydraos: { id: 'Acme_Widgets' } }, '@acme/plugin')).toThrow('• id:');
  });

  it('rejects a frontend entry without a kind', () => {
    expect(() =>
      readHydraosPackageMeta({ hydraos: { id: 'acme', frontend: { entry: './frontend-manifest' } } }, '@acme/plugin'),
    ).toThrow('frontend.kind');
  });

  it('rejects an unknown frontend kind', () => {
    expect(() =>
      readHydraosPackageMeta(
        { hydraos: { id: 'acme', frontend: { kind: 'remote', entry: './frontend-manifest' } } },
        '@acme/plugin',
      ),
    ).toThrow('frontend.kind');
  });

  it('accepts an id of 56 characters', () => {
    const id = `a${'b'.repeat(55)}`;
    expect(readHydraosPackageMeta({ hydraos: { id } }, '@acme/plugin')).toEqual({ id, enable: true });
  });

  it('rejects an id longer than 56 characters', () => {
    expect(() => readHydraosPackageMeta({ hydraos: { id: `a${'b'.repeat(56)}` } }, '@acme/plugin')).toThrow('• id:');
  });

  it('rejects a preset field', () => {
    expect(() =>
      readHydraosPackageMeta({ hydraos: { id: 'acme', preset: './hydraos-preset.json' } }, '@acme/plugin'),
    ).toThrow(/Unrecognized key\(s\) in object: 'preset'/);
  });

  it('rejects the id hydraos, which core contracts own', () => {
    expect(() => readHydraosPackageMeta({ hydraos: { id: 'hydraos' } }, '@acme/plugin')).toThrow(
      '• id: "hydraos" is reserved: core contracts own the "hydraos/" prefix',
    );
  });

  it.each(['enabled', 'host-context', 'management', 'status'])('rejects the id %s, which is a host path segment', (id) => {
    expect(() => readHydraosPackageMeta({ hydraos: { id } }, '@acme/plugin')).toThrow(
      `• id: "${id}" is reserved: the hub serves its own routes under /api/v1/plugins/${id}`,
    );
  });

  it('accepts an id that only starts with a host path segment', () => {
    expect(readHydraosPackageMeta({ hydraos: { id: 'status-page' } }, '@acme/plugin')).toEqual({
      id: 'status-page',
      enable: true,
    });
  });

  it('accepts an id that only starts with management', () => {
    expect(readHydraosPackageMeta({ hydraos: { id: 'management-tools' } }, '@acme/plugin')).toEqual({
      id: 'management-tools',
      enable: true,
    });
  });

  it('accepts an id that only starts with hydraos', () => {
    expect(readHydraosPackageMeta({ hydraos: { id: 'hydraos-tools' } }, '@acme/plugin')).toEqual({
      id: 'hydraos-tools',
      enable: true,
    });
  });

  it('reads a docs folder with a label', () => {
    const hydraos = { id: 'acme-docs', backend: '.', enable: true, docs: { dir: './docs', label: 'Acme Docs' } };

    expect(readHydraosPackageMeta({ hydraos }, '@acme/plugin')).toEqual(hydraos);
  });

  it('rejects a docs dir that is not package-relative and an empty label', () => {
    expect(() => readHydraosPackageMeta({ hydraos: { id: 'acme', docs: { dir: 'docs' } } }, '@acme/p')).toThrow(
      'docs.dir',
    );
    expect(() =>
      readHydraosPackageMeta({ hydraos: { id: 'acme', docs: { dir: './docs', label: '  ' } } }, '@acme/p'),
    ).toThrow('docs.label');
  });

  it('rejects a docs label over 48 characters and an unknown docs field', () => {
    expect(() =>
      readHydraosPackageMeta({ hydraos: { id: 'acme', docs: { dir: './docs', label: 'a'.repeat(49) } } }, '@acme/p'),
    ).toThrow('docs.label');
    expect(() =>
      readHydraosPackageMeta({ hydraos: { id: 'acme', docs: { dir: './docs', flat: true } } }, '@acme/p'),
    ).toThrow(/• docs: Unrecognized key\(s\) in object: 'flat'/);
  });

  it('reads a brand', () => {
    const hydraos = {
      id: 'brand-acme',
      enable: false,
      brand: { name: 'Acme Cloud', entry: './brand', icons: './icons' },
    };

    expect(readHydraosPackageMeta({ hydraos }, '@acme/brand')).toEqual(hydraos);
  });

  it('trims the brand name', () => {
    const meta = readHydraosPackageMeta(
      { hydraos: { id: 'brand-acme', brand: { name: '  Acme  ', entry: './brand' } } },
      '@acme/brand',
    );
    expect(meta?.brand?.name).toBe('Acme');
  });

  it.each([
    ['an empty name', { name: '  ', entry: './brand' }, 'brand.name'],
    ['a name longer than 64 characters', { name: 'a'.repeat(65), entry: './brand' }, 'brand.name'],
    ['an entry that is not a subpath', { name: 'Acme', entry: 'brand' }, 'brand.entry'],
    ['an icons folder that is not a subpath', { name: 'Acme', entry: './brand', icons: 'icons' }, 'brand.icons'],
  ])('rejects %s', (_case, brand, path) => {
    expect(() => readHydraosPackageMeta({ hydraos: { id: 'brand-acme', brand } }, '@acme/brand')).toThrow(`• ${path}:`);
  });

  it('rejects an unknown brand field', () => {
    expect(() =>
      readHydraosPackageMeta(
        { hydraos: { id: 'brand-acme', brand: { name: 'Acme', entry: './brand', colors: {} } } },
        '@acme/brand',
      ),
    ).toThrow(/• brand: Unrecognized key\(s\) in object: 'colors'/);
  });

  it('rejects a brand with enable "when-configured"', () => {
    expect(() =>
      readHydraosPackageMeta(
        { hydraos: { id: 'brand-acme', enable: 'when-configured', brand: { name: 'Acme', entry: './brand' } } },
        '@acme/brand',
      ),
    ).toThrow('• enable: a brand plugin cannot use enable "when-configured"; use true or false');
  });

  it.each([
    ['true', true],
    ['false', false],
  ])('accepts a brand with enable %s', (_case, enable) => {
    const hydraos = { id: 'brand-acme', enable, brand: { name: 'Acme', entry: './brand' } };
    expect(readHydraosPackageMeta({ hydraos }, '@acme/brand')).toEqual(hydraos);
  });

  it('names the package in the error', () => {
    expect(() => readHydraosPackageMeta({ hydraos: { id: 'acme', enable: 'sometimes' } }, '@acme/plugin-x')).toThrow(
      'Invalid hydraos key in @acme/plugin-x:',
    );
  });

  it('reads the slots a frontend defines', () => {
    const hydraos = {
      id: 'acme',
      frontend: { kind: 'bundled', entry: './frontend-manifest', slots: { defines: ['acme/user-tabs'] } },
    };

    expect(readHydraosPackageMeta({ hydraos }, '@acme/plugin')).toEqual({ ...hydraos, enable: true });
  });

  it('rejects a defined slot id without a plugin id prefix', () => {
    expect(() =>
      readHydraosPackageMeta(
        {
          hydraos: {
            id: 'acme',
            frontend: { kind: 'bundled', entry: './frontend-manifest', slots: { defines: ['user-tabs'] } },
          },
        },
        '@acme/plugin',
      ),
    ).toThrow('frontend.slots.defines.0');
  });

  it('rejects a defined slot under the id of another plugin', () => {
    expect(() =>
      readHydraosPackageMeta(
        {
          hydraos: {
            id: 'acme',
            frontend: { kind: 'bundled', entry: './frontend-manifest', slots: { defines: ['other/user-tabs'] } },
          },
        },
        '@acme/plugin',
      ),
    ).toThrow('• frontend.slots.defines.0: "other/user-tabs" must start with "acme/"');
  });

  it('reads the core slots a frontend replaces', () => {
    const hydraos = {
      id: 'acme',
      frontend: { kind: 'bundled', entry: './frontend-manifest', slots: { replaces: ['dashboard-widget'] } },
    };

    expect(readHydraosPackageMeta({ hydraos }, '@acme/plugin')).toEqual({ ...hydraos, enable: true });
  });

  it('rejects a replaced slot id that is not a bare core id', () => {
    expect(() =>
      readHydraosPackageMeta(
        {
          hydraos: {
            id: 'acme',
            frontend: { kind: 'bundled', entry: './frontend-manifest', slots: { replaces: ['acme/panels'] } },
          },
        },
        '@acme/plugin',
      ),
    ).toThrow('frontend.slots.replaces.0');
  });
});
