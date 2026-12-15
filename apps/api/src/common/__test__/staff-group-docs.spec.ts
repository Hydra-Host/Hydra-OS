// Proves: the staff group guide names what the hub job holds.
// Setup: reads nomad/hub.hcl and docs/architecture/staff-group.md as text.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { groupBody, hasTemplate, nomadDir, readTemplate } from './env-template-test-helpers';

const guide = () => readFileSync(resolve(nomadDir, '../docs/architecture/staff-group.md'), 'utf8');

describe.skipIf(!hasTemplate('hub.hcl'))('staff group guide', () => {
  it('names each env template that the staff task renders', () => {
    const names = [...groupBody(readTemplate('hub.hcl'), 'staff').matchAll(/file\("(nomad\/[^"]+)"\)/g)].flatMap(
      (match) => (match[1] === undefined ? [] : [match[1]]),
    );
    expect(names).toHaveLength(10);
    for (const name of names) expect(guide(), name).toContain(name);
  });

  it('names the count rule, the plugin variable, the checks after a deploy and one figure', () => {
    expect(guide()).toContain('resources.staff.count');
    expect(guide()).toContain('HYDRAOS_PLUGIN_<ID>_ENABLED');
    expect(guide()).toContain('nomad service info -namespace=brokkr');
    expect(guide()).toContain('```mermaid');
  });
});
