import { describe, expect, it } from 'vitest';
import { hasTemplate, readTemplate, readTemplateIfPresent } from './env-template-test-helpers';

const VAULT_PATH = 'etc/data/boss/project-registry/sentry';
const DESTINATION = 'secrets/sentry.env';

function groupBody(job: string, name: string): string {
  const start = job.indexOf(`group "${name}"`);
  const next = job.indexOf('\n  group "', start + 1);
  return job.slice(start, next === -1 ? undefined : next);
}

describe.skipIf(!hasTemplate('hub.hcl'))('hub.hcl sentry.env template', () => {
  const job = readTemplateIfPresent('hub.hcl');
  const appGroup = groupBody(job, 'app');
  const adminGroup = groupBody(job, 'admin');

  it('renders apps.hub.env from the boss sentry-config secret into secrets/sentry.env on the app task', () => {
    expect(appGroup).toContain(`destination = "${DESTINATION}"`);
    expect(appGroup).toContain(`secret "${VAULT_PATH}"`);
    expect(appGroup).toContain('with .Data.data.apps');
    expect(appGroup).toContain('with index . "hub"');
    expect(appGroup).toContain('range $k, $v := .env');
  });

  it('keeps the sentry-config template out of the admin task', () => {
    expect(adminGroup).not.toContain(DESTINATION);
    expect(adminGroup).not.toContain(VAULT_PATH);
  });

  it.skipIf(!hasTemplate('instance.hcl'))('keeps the sentry-config secret out of the instance spec', () => {
    const instance = readTemplate('instance.hcl');
    expect(instance).not.toContain(DESTINATION);
    expect(instance).not.toContain(VAULT_PATH);
  });

  it.each([
    'brokkr.env.tpl',
    'admin.env.tpl',
    'sandbox.env.tpl',
    'nomad.env.tpl',
    'netbird.env.tpl',
    'rediscloud.env.tpl',
    'hub-crypto.env.tpl',
  ])('keeps the sentry-config secret out of %s', (name) => {
    const other = readTemplateIfPresent(name);
    expect(other).not.toContain(VAULT_PATH);
  });
});
