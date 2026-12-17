// Proves the TUI picks its credential through findCredential, so it acts as the same identity as
// authedFetch, the ts-rest clients and both whoami surfaces.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const API_URL = 'https://hydraos.test';
const STORED_COOKIE = 'better-auth.session_token=stored';
const CONFIG_KEY = 'brk_config_key';
const ORG = { id: 'org-1', name: 'Hydra Host', tenantType: 'SupplyCustomer', role: 'Owner' };

describe('launchTui credential', () => {
  let home: string;

  function configFile(name: string, body: unknown): void {
    writeFileSync(join(home, '.config', 'hydraos', name), JSON.stringify(body));
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'hydraos-tui-launch-'));
    mkdirSync(join(home, '.config', 'hydraos'), { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('BROKKR_BRIDGE', undefined);
    vi.stubEnv('HYDRAOS_API_KEY', undefined);
    vi.resetModules();
    vi.doMock('ink', async (importOriginal) => ({
      ...(await importOriginal<typeof import('ink')>()),
      render: vi.fn(),
    }));
    vi.doMock('../../core/organizations.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../core/organizations.js')>()),
      setActiveOrganization: vi.fn(async () => {}),
    }));
    vi.doMock('../../core/client.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../../core/client.js')>();
      return { ...actual, createCliClient: vi.fn(actual.createCliClient) };
    });
  });

  afterEach(() => {
    vi.doUnmock('ink');
    vi.doUnmock('../../core/organizations.js');
    vi.doUnmock('../../core/client.js');
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('uses the session cookie over a config apiKey', async () => {
    configFile('config.json', { activeEnv: 'spec', environments: { spec: { apiUrl: API_URL, apiKey: CONFIG_KEY } } });
    configFile('session-spec.json', { cookie: STORED_COOKIE, email: 'user@example.com', userId: 'user-1' });
    configFile('org-spec.json', ORG);
    const { createCliClient } = await import('../../core/client.js');
    const { setActiveOrganization } = await import('../../core/organizations.js');
    const { launchTui } = await import('../launch.js');

    await launchTui();

    expect(vi.mocked(setActiveOrganization)).toHaveBeenCalledWith(ORG.id);
    expect(vi.mocked(createCliClient).mock.calls).toEqual([[API_URL, { cookie: STORED_COOKIE }]]);
  });

  it('uses the config apiKey when there is no session', async () => {
    configFile('config.json', { activeEnv: 'spec', environments: { spec: { apiUrl: API_URL, apiKey: CONFIG_KEY } } });
    const { createCliClient } = await import('../../core/client.js');
    const { launchTui } = await import('../launch.js');

    await launchTui();

    expect(vi.mocked(createCliClient).mock.calls).toEqual([[API_URL, { apiKey: CONFIG_KEY }]]);
  });
});
