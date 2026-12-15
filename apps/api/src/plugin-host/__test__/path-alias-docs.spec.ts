// Proves that the plugin guide lists each path alias rule and that the internal page names the deploy parts.
// It reads the two markdown files as text. The internal page is absent on the public mirror, so its case skips there.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pluginsConfig from '@hydrahost/plugins-config';
import { describe, expect, it } from 'vitest';

import { PATH_ALIAS_RULES, PATH_ALIAS_SOURCE_ROOT } from '../path-alias-table';

const repoRoot = join(__dirname, '../../../../..');
const pagePath = join(repoRoot, 'docs/architecture/admin-path-aliases.md');

describe('path alias docs', () => {
  const guide = readFileSync(join(repoRoot, 'CONTRIBUTING-PLUGINS.md'), 'utf8');

  it.each(Object.keys(PATH_ALIAS_RULES))('lists the rule %s in the plugin guide', (code) => {
    expect(guide).toMatch(new RegExp(`^\\| ${code} +\\|`, 'm'));
  });

  it('lists the warning for entries of two plugins in the plugin guide, with the start of its log line', () => {
    expect(guide).toMatch(/^\| PAW1 +\| no +\|/m);
    expect(guide).toContain('Path aliases of two plugins fit one URL');
  });

  it('names the manifest field and the source root in the plugin guide', () => {
    expect(guide).toContain('pathAliases');
    expect(guide).toContain(PATH_ALIAS_SOURCE_ROOT);
  });

  it.skipIf(!existsSync(pagePath))('names the map, the counter and the router in the internal page', () => {
    const page = readFileSync(pagePath, 'utf8');

    expect(page).toContain('moved_admin_domains');
    expect(page).toContain('hydraos.path_alias.hits');
    expect(page).toContain('hydraos-admin-moved-');
  });

  it.skipIf(!existsSync(pagePath)).each([
    ['outside', false],
    ['below', true],
  ])('lists each path alias %s the admin root in the internal page, with its target', (_side, belowRoot) => {
    const page = readFileSync(pagePath, 'utf8');
    const entries = pluginsConfig.flatMap(({ plugin }) =>
      (plugin.pathAliases ?? [])
        .filter(({ from }) => from.startsWith(PATH_ALIAS_SOURCE_ROOT) === belowRoot)
        .map((entry) => ({ ...entry, pluginId: plugin.id })),
    );

    expect(entries.length).toBeGreaterThan(0);
    for (const { method, from, to, pluginId } of entries) {
      expect(page, `${method} ${from}`).toMatch(
        new RegExp(`^\\| ${method} +\\| \`${from}\` +\\| \`${pluginId}\` +\\| \`${to}\` +\\|$`, 'm'),
      );
    }
  });
});
