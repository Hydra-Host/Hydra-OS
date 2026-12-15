import { assertSandboxEnvSafe, envTemplateKeys, envTemplateStaticKeys, SANDBOX_REFUSED_KEYS } from '@repo/utils';
import { describe, expect, it } from 'vitest';
import {
  expectCarriesAllReleaseKeys,
  hasTemplate,
  readTemplate,
  readTemplateIfPresent,
} from './env-template-test-helpers';

describe.skipIf(!hasTemplate('sandbox.env.tpl'))('nomad/sandbox.env.tpl', () => {
  const template = readTemplateIfPresent('sandbox.env.tpl');
  const env = envTemplateStaticKeys(template);

  it('turns the mode on', () => {
    expect(env.BROKKR_SANDBOX).toBe('true');
  });

  it('leaves every refused key empty', () => {
    for (const key of SANDBOX_REFUSED_KEYS) {
      expect(env[key] ?? '', key).toBe('');
    }
  });

  it('passes the boot gate once the instance secrets are rendered', () => {
    const rendered = {
      ...env,
      DATABASE_URL: 'postgresql://u:p@db.example:5432/x',
      REDIS_URL: 'redis://127.0.0.1:6379',
    };
    expect(() => assertSandboxEnvSafe(rendered)).not.toThrow();
  });

  it('runs the production posture with no local simulation and no auth bypass', () => {
    expect(env.NODE_ENV).toBe('production');
    const keys = envTemplateKeys(template);
    for (const key of ['LOCAL_SIMULATION_ENABLED', 'AUTH_BYPASS_ENABLED', 'AUTH_BYPASS_ALLOWED_ENVS', 'IS_LOCAL']) {
      expect(keys.has(key), key).toBe(false);
    }
  });

  it.skipIf(!hasTemplate('instance.hcl'))('is the one env template of both tasks of every instance', () => {
    const spec = readTemplate('instance.hcl');
    const rendered = [...spec.matchAll(/file\("nomad\/([^"]+\.env\.tpl)"\)/g)].map((match) => match[1]);

    expect(rendered.filter((name) => name === 'sandbox.env.tpl')).toHaveLength(2);
    expect(new Set(rendered)).toEqual(new Set(['sandbox.env.tpl', 'admin.env.tpl']));
    expect(spec).not.toContain('env_template');
    expect(hasTemplate('preview.env.tpl')).toBe(false);
  });

  it('carries every key of brokkr.env.tpl', () => {
    expectCarriesAllReleaseKeys(template);
  });

  it('points the datastores at the allocation and the admin at the local hub', () => {
    expect(env.REDIS_URL).toBe('redis://127.0.0.1:6379');
    expect(env.ADMIN_HYDRAOS_URL).toBe('http://127.0.0.1:3000');
    expect(env.DATABASE_URL).toBe('postgresql://boss@127.0.0.1:5432/boss');
    expect(template).toMatch(/^SEED_PASSWORD=\{\{ .*NOMAD_ALLOC_ID.*\}\}$/m);
    expect(template).toMatch(/^ADMIN_HYDRAOS_API_KEY=brk_\{\{ .*NOMAD_ALLOC_ID.*\}\}$/m);
    expect(template).toMatch(/^BETTER_AUTH_SECRET=\{\{ .*NOMAD_ALLOC_ID.*\}\}$/m);
    expect(template).toMatch(/^DEVICE_TOKEN_PEPPER=\{\{ .*NOMAD_ALLOC_ID.*\}\}$/m);
    expect(template).not.toContain('{{ with secret');
    expect(template).not.toContain('etc/data/boss/');
    expect(template).not.toContain('etc/data/brokkr/');
  });

  const guarded = template.slice(
    template.indexOf('nomadVarExists $jobVar'),
    template.indexOf('PGBOUNCER_CONNECTION_STRING='),
  );

  it('reads the Zitadel clients from the job variable only', () => {
    expect(template).toContain('{{- $jobVar := printf "nomad/jobs/%s" (env "NOMAD_JOB_ID") }}');
    expect(guarded).toContain('{{ if and (index . "oidc_client_id").Value (index . "oidc_client_secret").Value }}');
    expect(guarded).toContain(
      '{{ if and (index . "oidc_boss_admin_client_id").Value (index . "oidc_boss_admin_client_secret").Value }}',
    );
    const unguarded = template.replace(guarded, '');
    for (const key of envTemplateKeys(guarded)) {
      expect(envTemplateKeys(unguarded).has(key), key).toBe(false);
    }
  });

  it('seeds the operator SSO provider from the instance application', () => {
    for (const key of ['ISSUER', 'CLIENT_ID', 'CLIENT_SECRET', 'DOMAIN', 'ROLES_CLAIM', 'ROLE_MAPPINGS']) {
      expect(guarded, key).toMatch(new RegExp(`^HYDRAOS_BOOTSTRAP_SSO_${key}=.+$`, 'm'));
    }
    expect(guarded).toMatch(
      /^HYDRAOS_BOOTSTRAP_SSO_ISSUER=https:\/\/auth\.\{\{ env "NOMAD_META_hh_env" \}\}\.hydra\.host$/m,
    );
    expect(guarded).toMatch(/^HYDRAOS_BOOTSTRAP_SSO_CLIENT_ID=\{\{ \(index \. "oidc_client_id"\)\.Value \}\}$/m);
    expect(guarded).toMatch(
      /^HYDRAOS_BOOTSTRAP_SSO_CLIENT_SECRET=\{\{ \(index \. "oidc_client_secret"\)\.Value \}\}$/m,
    );
    const sandboxMappings = /^HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS='(.+)'$/m.exec(guarded)?.[1];
    const releaseMappings = /^HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS='(.+)'$/m.exec(readTemplate('brokkr.env.tpl'))?.[1];
    expect(sandboxMappings).toBeDefined();
    expect(sandboxMappings).toBe(releaseMappings);
    expect(sandboxMappings).toContain('"hydraos.admin":"admin","hydraos.operator":"operator"');
    expect(sandboxMappings).toContain('"hydraos.reader":"reader"');
    expect(guarded).toMatch(/^HYDRAOS_BOOTSTRAP_API_KEY=brk_\{\{ .*NOMAD_ALLOC_ID.*\}\}$/m);
    expect(envTemplateKeys(readTemplate('brokkr.env.tpl')).has('HYDRAOS_BOOTSTRAP_SSO_ISSUER')).toBe(false);
  });

  it('gives the admin its OIDC client from the instance application', () => {
    for (const key of ['ISSUER', 'CLIENT_ID', 'CLIENT_SECRET', 'ALLOWED_EMAIL_DOMAINS']) {
      expect(guarded, key).toMatch(new RegExp(`^ADMIN_OIDC_${key}=.+$`, 'm'));
    }
    expect(guarded).toMatch(/^ADMIN_OIDC_CLIENT_ID=\{\{ \(index \. "oidc_boss_admin_client_id"\)\.Value \}\}$/m);
    expect(guarded).toMatch(
      /^ADMIN_OIDC_CLIENT_SECRET=\{\{ \(index \. "oidc_boss_admin_client_secret"\)\.Value \}\}$/m,
    );
  });

  it.skipIf(!hasTemplate('instance.hcl'))(
    'puts the redirect of the admin client on the host of the admin router',
    () => {
      const spec = readTemplate('instance.hcl');

      expect(spec).toContain(
        '"valkyrie.oidc=boss-admin@${local.service_name}-admin:/api/v1/admin/auth/oauth2/callback/oidc"',
      );
      expect(spec).toContain('"traefik.http.routers.${local.service_name}-admin.rule=Host(`${local.admin_hostname}`)"');
      expect(spec).toContain('"valkyrie.oidc=boss:/api/v1/auth/sso/callback"');
    },
  );

  it.skipIf(!hasTemplate('admin.env.tpl'))(
    'declares the same admin role claim, mapping and email domains as admin.env.tpl',
    () => {
      const adminRoleLines = (text: string) =>
        text
          .split('\n')
          .filter((line) =>
            /^ADMIN_OIDC_(ROLES_CLAIM|ROLE_MAPPINGS|ALLOWED_EMAIL_DOMAINS|PROVIDER_NAME="Hydra Host")/.test(line),
          );
      const sandbox = adminRoleLines(template);

      expect(sandbox).toHaveLength(4);
      expect(adminRoleLines(readTemplate('admin.env.tpl')).sort()).toEqual([...sandbox].sort());
      expect(sandbox.join('\n')).not.toMatch(/"(boss|hydraos)\./);
    },
  );
});
