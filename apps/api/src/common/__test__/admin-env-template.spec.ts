// Proves that only the managed hub gives the admin surface the break glass provider, from the record that terraform writes.
// Reads nomad/admin.env.tpl, nomad/sandbox.env.tpl, nomad/hub.hcl and nomad/instance.hcl as text.
import { envTemplateKeys } from '@repo/utils';
import { describe, expect, it } from 'vitest';
import { hasTemplate, readTemplateIfPresent } from './env-template-test-helpers';

const BREAKGLASS_KEYS = [
  'ADMIN_BREAKGLASS_OIDC_ISSUER',
  'ADMIN_BREAKGLASS_OIDC_CLIENT_ID',
  'ADMIN_BREAKGLASS_OIDC_CLIENT_SECRET',
];

describe.skipIf(!hasTemplate('admin.env.tpl'))('nomad/admin.env.tpl break glass provider', () => {
  const template = readTemplateIfPresent('admin.env.tpl');
  const guard = '{{- with env "NOMAD_META_admin_breakglass_path" }}{{ with secret . }}';
  const guarded = template.slice(template.indexOf(guard), template.indexOf('NOMAD_META_plugin_api_token_path'));

  it('renders the three variables from the record that the meta names, and from no other place', () => {
    expect(template).toContain(guard);
    expect(guarded).toMatch(/^ADMIN_BREAKGLASS_OIDC_ISSUER=\{\{ \.Data\.data\.issuer \}\}$/m);
    expect(guarded).toMatch(/^ADMIN_BREAKGLASS_OIDC_CLIENT_ID=\{\{ \.Data\.data\.client_id \}\}$/m);
    expect(guarded).toMatch(/^ADMIN_BREAKGLASS_OIDC_CLIENT_SECRET=\{\{ \.Data\.data\.client_secret \}\}$/m);
    const unguarded = template.replace(guarded, '');
    for (const key of BREAKGLASS_KEYS) expect(envTemplateKeys(unguarded).has(key), key).toBe(false);
  });

  it('renders them inside the block of the first provider, which sets the shared email domains', () => {
    const first = template.indexOf('{{- with env "NOMAD_META_admin_oidc_path" }}');
    const domains = template.indexOf('ADMIN_OIDC_ALLOWED_EMAIL_DOMAINS=');

    expect(first).toBeGreaterThanOrEqual(0);
    expect(domains).toBeGreaterThan(first);
    expect(template.indexOf(guard)).toBeGreaterThan(domains);
  });

  it('names the break glass record in the managed hub job only', () => {
    expect(readTemplateIfPresent('hub.hcl')).toMatch(/^\s*admin_breakglass_path\s*=\s*"etc\/data\/boss\/admin-oidc"$/m);
    expect(readTemplateIfPresent('instance.hcl')).not.toContain('breakglass');
  });

  it('gives a preview, a release candidate and a sandbox no break glass provider', () => {
    const instance = readTemplateIfPresent('sandbox.env.tpl');

    expect(instance).not.toContain('BREAKGLASS');
    for (const key of BREAKGLASS_KEYS) expect(envTemplateKeys(instance).has(key), key).toBe(false);
  });
});
