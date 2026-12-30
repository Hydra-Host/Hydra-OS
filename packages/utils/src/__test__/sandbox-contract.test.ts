import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SANDBOX_REFUSED_KEYS } from '../sandbox';

const secretspec = resolve(__dirname, '../../../../secretspec.toml');

const CREDENTIAL_KEY = /(_KEY|_SECRET|_TOKEN|_PASSWORD|_PASS|_SECRET_ID|_ROLE_ID|_PEPPER)$/;

const INTERNAL_OR_INBOUND = new Set([
  'BETTER_AUTH_SECRET',
  'ADMIN_BETTER_AUTH_SECRET',
  'DEVICE_TOKEN_PEPPER',
  'ADMIN_OIDC_CLIENT_SECRET',
  'ADMIN_HYDRAOS_API_KEY',
  'HYDRAOS_BOOTSTRAP_API_KEY',
  'HYDRAOS_EGRESS_READER_API_KEY',
  'HYDRAOS_BOOTSTRAP_SSO_CLIENT_SECRET',
]);

function defaultProfileKeys(toml: string): string[] {
  const section = /^\[profiles\.default\]\n([\s\S]*?)(?=^\[profiles\.|(?![\s\S]))/m.exec(toml)?.[1] ?? '';
  return [...section.matchAll(/^([A-Z0-9_]+)\s*=/gm)].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));
}

describe.skipIf(!existsSync(secretspec))('SANDBOX_REFUSED_KEYS covers secretspec.toml', () => {
  const keys = defaultProfileKeys(readFileSync(secretspec, 'utf8'));

  it('reads the production contract', () => {
    expect(keys.length).toBeGreaterThan(20);
  });

  it('refuses every credential of the production contract that reaches a third party', () => {
    const refused = new Set<string>(SANDBOX_REFUSED_KEYS);
    const missing = keys.filter(
      (key) => CREDENTIAL_KEY.test(key) && !INTERNAL_OR_INBOUND.has(key) && !refused.has(key),
    );
    expect(missing).toEqual([]);
  });

  it('keeps the allow list to keys the contract declares', () => {
    const declared = new Set(keys);
    for (const key of INTERNAL_OR_INBOUND) expect(declared.has(key), key).toBe(true);
  });
});
