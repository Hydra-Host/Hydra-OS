import { describe, expect, it } from 'vitest';
import { groupBody, hasTemplate, readTemplate, readTemplateIfPresent } from './env-template-test-helpers';

const VAULT_PATH = 'etc/data/boss/netris';
const KEYS = ['NETRIS_API_URL', 'NETRIS_USERNAME', 'NETRIS_PASSWORD'];

describe.skipIf(!hasTemplate('netris.env.tpl'))('netris.env.tpl', () => {
  const template = readTemplateIfPresent('netris.env.tpl');

  it('reads the netris credentials from the boss netris secret', () => {
    expect(template).toContain(`secret "${VAULT_PATH}"`);
  });

  it.each(KEYS)('renders %s only when the secret holds it, so a missing key leaves the setting default', (key) => {
    expect(template).toContain(`{{- with index .Data.data "${key}" }}\n${key}={{ . | toJSON }}\n{{- end }}`);
  });

  it('is rendered by the app task and the staff task of the hub job and not by the admin task', () => {
    const job = readTemplate('hub.hcl');
    expect(groupBody(job, 'app')).toContain('file("nomad/netris.env.tpl")');
    expect(groupBody(job, 'staff')).toContain('file("nomad/netris.env.tpl")');
    expect(groupBody(job, 'admin')).not.toContain('netris.env.tpl');
  });

  it.each([
    'brokkr.env.tpl',
    'admin.env.tpl',
    'connect.env.tpl',
    'hub-crypto.env.tpl',
    'hubspot.env.tpl',
    'netbird.env.tpl',
    'nomad.env.tpl',
    'rediscloud.env.tpl',
    'sandbox.env.tpl',
    'staff.env.tpl',
    'preview.env.tpl',
  ])('is the only template that names the netris password: %s does not', (name) => {
    const other = readTemplateIfPresent(name);
    expect(other).not.toContain('NETRIS_PASSWORD');
    expect(other).not.toContain(VAULT_PATH);
  });
});
