import { isGrantableApiKeyPermission } from '@repo/auth';
import { permissionKey } from '@repo/auth/rbac';
import { describe, expect, it } from 'vitest';
import { MAIN_APP_PERMISSIONS } from '../../permissions/permissions.constants';
import { EGRESS_READER_PERMISSIONS } from '../bootstrap/seed-operator-automation-key';
import { hasTemplate, readTemplate, readTemplateIfPresent } from './env-template-test-helpers';

const permissionsOf = (template: string) =>
  (/^HYDRAOS_BOOTSTRAP_API_KEY_PERMISSIONS=(.*)$/m.exec(template)?.[1] ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');

describe.each(['brokkr.env.tpl', 'sandbox.env.tpl'])('Automation key permissions of %s', (name) => {
  const listed = hasTemplate(name) ? permissionsOf(readTemplate(name)) : [];
  const known = new Set(MAIN_APP_PERMISSIONS.map(({ resource, action }) => permissionKey(resource, action)));

  it.skipIf(!hasTemplate(name))('lists at least one permission', () => {
    expect(listed.length).toBeGreaterThan(0);
  });

  it.each(listed)('%s is a permission the hub knows and an API key can hold', (permission) => {
    expect(known.has(permission)).toBe(true);
    expect(isGrantableApiKeyPermission(permission)).toBe(true);
  });
});

describe.skipIf(!hasTemplate('brokkr.env.tpl'))('Automation key of the release template', () => {
  const template = readTemplateIfPresent('brokkr.env.tpl');

  it('lists the two permissions that terraform-config needs for the SSO provider of the hub organization', () => {
    expect(permissionsOf(template)).toEqual(
      expect.arrayContaining(['organization:configure-sso', 'organization:manage-identity-provider']),
    );
  });

  it('names no role, because no role but the one of the seed can hold an owner-only permission', () => {
    expect(template).not.toMatch(/^HYDRAOS_BOOTSTRAP_API_KEY_ROLE=/m);
  });
});

describe.skipIf(!hasTemplate('sandbox.env.tpl'))('Automation key of the instance template', () => {
  it('does not list the identity provider permission: the boot seed writes the provider of an instance', () => {
    expect(permissionsOf(readTemplateIfPresent('sandbox.env.tpl'))).not.toContain(
      'organization:manage-identity-provider',
    );
  });
});

describe.skipIf(!hasTemplate('brokkr.env.tpl'))('Egress reader key of the release template', () => {
  const template = readTemplateIfPresent('brokkr.env.tpl');

  it('renders the key from the egress reader record that terraform writes', () => {
    expect(template).toMatch(
      /\{\{ with secret "etc\/data\/boss\/egress-reader" \}\}\s*HYDRAOS_EGRESS_READER_API_KEY=\{\{ \.Data\.data\.api_key \}\}\s*\{\{ end \}\}/,
    );
  });

  it.each([...EGRESS_READER_PERMISSIONS])('%s is a permission the hub knows and an API key can hold', (permission) => {
    const known = new Set(MAIN_APP_PERMISSIONS.map(({ resource, action }) => permissionKey(resource, action)));
    expect(known.has(permission)).toBe(true);
    expect(isGrantableApiKeyPermission(permission)).toBe(true);
  });
});

describe.skipIf(!hasTemplate('sandbox.env.tpl'))('Egress reader key of the instance template', () => {
  it('leaves the egress reader key empty: a preview or an rc does not serve the metrics-storage plan', () => {
    expect(readTemplateIfPresent('sandbox.env.tpl')).toMatch(/^HYDRAOS_EGRESS_READER_API_KEY=$/m);
  });
});
