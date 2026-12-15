import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hasTemplate, nomadDir, readTemplate } from './env-template-test-helpers';

const APP_NAMESPACE = 'boss';
const namespaceOf = (template: string) => (/^connect[.-]/.test(template) ? 'connect' : APP_NAMESPACE);
const THOR_DB_RECORD = /^etc\/data\/record\/thor-db\/databases\/([^/"\s]+)$/;
const SECRET_READERS = hasTemplate('hub.hcl') ? readdirSync(nomadDir).filter((name) => /\.(tpl|hcl)$/.test(name)) : [];
const JOB_SPECS = SECRET_READERS.filter((name) => name.endsWith('.hcl') && !name.endsWith('.vars.hcl'));
const terraformDir = resolve(nomadDir, '../terraform');
const etcPaths = (text: string) => [...text.matchAll(/etc\/data\/([^/"\s]+)\/([^"\s}]*)/g)];

describe.skipIf(!hasTemplate('hub.hcl'))('Vault read paths of the nomad templates', () => {
  it.each(SECRET_READERS)('reads etc secrets from its own app namespace only in %s', (name) => {
    for (const match of etcPaths(readTemplate(name))) {
      const owner = THOR_DB_RECORD.exec(match[0])?.[1] ?? match[1];
      expect(owner, match[0]).toBe(namespaceOf(name));
    }
  });

  it.each(JOB_SPECS)('delivers no Vault token file or env token in %s', (name) => {
    const blocks = [...readTemplate(name).matchAll(/^\s*vault \{\n([^}]*)\}/gm)].map((match) => match[1]);
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      expect(block).toMatch(/^\s*disable_file\s*=\s*true$/m);
      expect(block).toMatch(/^\s*env\s*=\s*false$/m);
    }
  });

  it('reads at least one etc secret in the release env template', () => {
    expect(etcPaths(readTemplate('brokkr.env.tpl')).length).toBeGreaterThan(0);
  });

  it.skipIf(!existsSync(resolve(terraformDir, 'admin-oidc.tf')))(
    'reads each admin_oidc_path at a secret that terraform writes',
    () => {
      const terraform = readFileSync(resolve(terraformDir, 'admin-oidc.tf'), 'utf8');
      const metas = ['hub.hcl', 'instance.hcl'].flatMap((name) =>
        [...readTemplate(name).matchAll(/"etc\/data\/([^"]*admin-oidc)"/g)].map((match) => match[1]),
      );
      expect(metas.length).toBeGreaterThan(0);
      for (const path of metas) {
        expect(terraform, path).toContain(`"${path}"`);
      }
    },
  );

  it('reads the admin client of the hub from the project-registry record, and names no other source', () => {
    const hub = readTemplate('hub.hcl');
    const metaOf = (key: string) =>
      [...hub.matchAll(new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"$`, 'gm'))].map((match) => match[1]);

    expect(metaOf('admin_oidc_path')).toEqual(['etc/data/boss/project-registry/oidc']);
    expect(metaOf('admin_oidc_app')).toEqual(['boss-admin']);
    expect(metaOf('admin_breakglass_path')).toEqual(['etc/data/boss/admin-oidc']);
    const literals = [...readTemplate('instance.hcl').matchAll(/"(etc\/data\/[^"]*)"/g)]
      .map((match) => match[1])
      .filter((path) => path !== 'etc/data/boss/deploy-token');
    expect(literals).toEqual(['etc/data/boss/sandbox/admin-oidc']);
  });
});
