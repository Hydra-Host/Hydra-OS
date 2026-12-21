import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from 'commander';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const home = mkdtempSync(join(tmpdir(), 'hydraos-cli-home-'));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => home, default: { ...actual, homedir: () => home } };
});

vi.mock('../../core/fetch.js', () => ({
  authedSessionFetch: vi.fn(),
  authedSessionFetchWithBody: vi.fn().mockResolvedValue(new Response('{}', { status: 200 })),
  authedFetch: vi.fn(),
  authedFetchWithBody: vi.fn().mockResolvedValue(new Response('{}', { status: 200 })),
}));

const { registerOrgSelectCommand } = await import('../org/select.js');
const { saveConfig, invalidateConfigCache } = await import('../../config/env.js');
const { getActiveOrg, saveSession, invalidateSessionCaches } = await import('../../config/store.js');
const { requireManagePermission } = await import('../../core/permissions.js');
const fetchCore = await import('../../core/fetch.js');

const BOSS_ID = '00000000-0000-0000-0000-000000000000';

async function runSelect(orgId: string): Promise<void> {
  const parent = new Command('org');
  parent.exitOverride();
  registerOrgSelectCommand(parent);
  await parent.parseAsync(['select', orgId, '--json'], { from: 'user' });
}

describe('org select', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    delete process.env['BROKKR_BRIDGE'];
    delete process.env['HYDRAOS_API_KEY'];
    saveConfig({ activeEnv: 'local', environments: { local: { apiUrl: 'http://localhost:3000' } } });
    invalidateConfigCache();
    invalidateSessionCaches();
    saveSession({ cookie: 'cookie-abc', email: 'hydraos-2@hydraos.local', userId: 'u1' });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.mocked(fetchCore.authedSessionFetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            {
              id: BOSS_ID,
              name: 'BoSS',
              tenantType: 'SupplyCustomer',
              role: 'Ops Engineer',
              permissions: ['organization:read', 'organization:update'],
            },
          ],
          meta: { page: 1, totalPages: 1 },
        }),
        { status: 200 },
      ),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('stores the granted permissions so a private-catalog session passes the command gate', async () => {
    await runSelect(BOSS_ID);

    expect(getActiveOrg()).toMatchObject({
      id: BOSS_ID,
      role: 'Ops Engineer',
      permissions: ['organization:read', 'organization:update'],
    });
    invalidateSessionCaches();
    expect(() => requireManagePermission('organization:update')).not.toThrow();
  });
});
