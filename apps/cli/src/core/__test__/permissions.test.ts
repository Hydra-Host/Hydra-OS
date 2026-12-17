import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const home = mkdtempSync(join(tmpdir(), 'hydraos-cli-home-'));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => home, default: { ...actual, homedir: () => home } };
});

const { saveConfig, invalidateConfigCache } = await import('../../config/env.js');
const { saveActiveOrg, saveSession, invalidateSessionCaches } = await import('../../config/store.js');
const { requireManagePermission } = await import('../permissions.js');

class ExitError extends Error {}

describe('requireManagePermission', () => {
  let stderr: string[];

  beforeEach(() => {
    vi.unstubAllEnvs();
    delete process.env['BROKKR_BRIDGE'];
    delete process.env['HYDRAOS_API_KEY'];
    saveConfig({ activeEnv: 'local', environments: { local: { apiUrl: 'http://localhost:3000' } } });
    invalidateConfigCache();
    invalidateSessionCaches();
    saveSession({ cookie: 'cookie-abc', email: 'you@example.com', userId: 'u1' });
    stderr = [];
    vi.spyOn(console, 'error').mockImplementation((msg: string) => {
      stderr.push(msg);
    });
    vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new ExitError();
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  // The API labels a private-catalog assignment "Managed role", so the role name says nothing about
  // what the session may do; the granted permission keys do.
  it('allows a "Managed role" session that holds the permission', () => {
    saveActiveOrg({
      id: 'org-1',
      name: 'BoSS',
      tenantType: 'SupplyCustomer',
      role: 'Managed role',
      permissions: ['organization:read', 'organization:update'],
    });

    expect(() => requireManagePermission('organization:update')).not.toThrow();
  });

  it('refuses an Admin-named session that lacks the permission', () => {
    saveActiveOrg({
      id: 'org-1',
      name: 'Acme',
      tenantType: 'DemandCustomer',
      role: 'Admin',
      permissions: ['organization:read'],
    });

    expect(() => requireManagePermission('organization:update')).toThrow(ExitError);
    expect(stderr.join('\n')).toContain('This command requires Admin role or higher');
  });

  it('asks for an org selection when the stored org carries no permissions', () => {
    saveActiveOrg({ id: 'org-1', name: 'Acme', tenantType: 'DemandCustomer', role: 'Owner' });

    expect(() => requireManagePermission('organization:update')).toThrow(ExitError);
    expect(stderr.join('\n')).toContain('No active organization. Run: hydraos org select');
  });
});
