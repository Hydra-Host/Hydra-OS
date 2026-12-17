import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Command } from 'commander';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const API_URL = 'https://hydraos.test';
const ENV_KEY = 'brk_env_key';
const STORED_COOKIE = 'better-auth.session_token=stored';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function header(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

// Mirrors the API: get-session only knows cookies (it answers null for an API key),
// and /organizations/active returns the org an API key is bound to.
async function fakeApi(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const { pathname } = new URL(input instanceof Request ? input.url : input);
  switch (pathname) {
    case '/api/v1/auth/get-session':
      if (header(init, 'cookie') !== STORED_COOKIE) return jsonResponse(null);
      return jsonResponse({
        user: { id: 'user-1', email: 'user@example.com', name: 'Ada' },
        session: { activeOrganizationId: 'org-1' },
      });
    case '/api/v1/organizations/active':
      if (header(init, 'x-api-key') !== ENV_KEY) return jsonResponse({ message: 'Unauthorized' }, 401);
      return jsonResponse({ id: 'org-1', name: 'Hydra Host', tenantType: 'SupplyCustomer' });
    default:
      return new Response('not found', { status: 404 });
  }
}

describe('MCP whoami', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'hydraos-mcp-'));
    mkdirSync(join(home, '.config', 'hydraos'), { recursive: true });
    writeFileSync(
      join(home, '.config', 'hydraos', 'config.json'),
      JSON.stringify({ activeEnv: 'spec', environments: { spec: { apiUrl: API_URL } } }),
    );
    vi.stubEnv('HOME', home);
    vi.stubEnv('BROKKR_BRIDGE', undefined);
    vi.stubEnv('HYDRAOS_API_KEY', undefined);
    vi.stubGlobal('fetch', vi.fn(fakeApi));
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock('../../../core/auth.js');
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  async function callWhoami() {
    const { registerOrgTools } = await import('../org.js');
    const server = new McpServer({ name: 'hydraos', version: '0.0.0' });
    registerOrgTools(server);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'spec', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      return await client.callTool({ name: 'whoami', arguments: {} });
    } finally {
      await client.close();
      await server.close();
    }
  }

  function textOf(result: Awaited<ReturnType<typeof callWhoami>>): string {
    const content: unknown = result.content;
    if (!Array.isArray(content)) return '';
    const first: unknown = content[0];
    return first && typeof first === 'object' && 'text' in first && typeof first.text === 'string' ? first.text : '';
  }

  it('reports the API key org when HYDRAOS_API_KEY is the only credential', async () => {
    vi.stubEnv('HYDRAOS_API_KEY', ENV_KEY);

    const result = await callWhoami();

    expect(result.isError, textOf(result)).not.toBe(true);
    expect(JSON.parse(textOf(result))).toEqual({
      authMethod: 'api-key',
      organization: { id: 'org-1', name: 'Hydra Host', tenantType: 'SupplyCustomer' },
      environment: 'spec',
      apiUrl: API_URL,
    });
  });

  async function runCliWhoamiJson(): Promise<unknown> {
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}): ${lines.join(' | ')}`);
    });
    try {
      const { registerAuthCommands } = await import('../../../commands/auth.js');
      const program = new Command();
      registerAuthCommands(program);
      await program.parseAsync(['whoami', '--json'], { from: 'user' });
    } finally {
      log.mockRestore();
      exit.mockRestore();
    }
    return JSON.parse(lines.join('\n'));
  }

  it('returns the same API-key response as `hydraos whoami --json`, both built by formatApiKeyWhoami', async () => {
    vi.stubEnv('HYDRAOS_API_KEY', ENV_KEY);
    // A spy around the real builder proves both paths go through it.
    vi.doMock('../../../core/auth.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../../../core/auth.js')>();
      return { ...actual, formatApiKeyWhoami: vi.fn(actual.formatApiKeyWhoami) };
    });
    const { formatApiKeyWhoami } = await import('../../../core/auth.js');

    const mcp = await callWhoami();
    const cli = await runCliWhoamiJson();

    expect(mcp.isError, textOf(mcp)).not.toBe(true);
    const builder = vi.mocked(formatApiKeyWhoami);
    const verified = { organizationId: 'org-1', organizationName: 'Hydra Host', tenantType: 'SupplyCustomer' };
    expect(builder.mock.calls).toEqual([
      [verified, 'spec', API_URL],
      [verified, 'spec', API_URL],
    ]);
    const built = builder.mock.results.map((result) => result.value);
    expect(JSON.parse(textOf(mcp))).toEqual(built[0]);
    expect(cli).toEqual(built[1]);
    expect(cli).toEqual(JSON.parse(textOf(mcp)));
  });

  it('acts on the session cookie over a config apiKey, as `hydraos whoami --json` does', async () => {
    writeFileSync(
      join(home, '.config', 'hydraos', 'config.json'),
      JSON.stringify({ activeEnv: 'spec', environments: { spec: { apiUrl: API_URL, apiKey: 'brk_config_key' } } }),
    );
    writeFileSync(
      join(home, '.config', 'hydraos', 'session-spec.json'),
      JSON.stringify({ cookie: STORED_COOKIE, email: 'user@example.com', userId: 'user-1', environment: 'spec' }),
    );

    const mcp = await callWhoami();
    const cli = await runCliWhoamiJson();

    expect(mcp.isError, textOf(mcp)).not.toBe(true);
    expect(JSON.parse(textOf(mcp))).toMatchObject({ userId: 'user-1', email: 'user@example.com' });
    expect(cli).toMatchObject({ email: 'user@example.com', environment: 'spec', apiUrl: API_URL });
  });

  it('still reports the session user for a stored cookie login', async () => {
    writeFileSync(
      join(home, '.config', 'hydraos', 'session-spec.json'),
      JSON.stringify({
        cookie: STORED_COOKIE,
        email: 'user@example.com',
        userId: 'user-1',
        environment: 'spec',
        storedAt: '2026-01-01T00:00:00.000Z',
      }),
    );

    const result = await callWhoami();

    expect(result.isError, textOf(result)).not.toBe(true);
    expect(JSON.parse(textOf(result))).toMatchObject({
      userId: 'user-1',
      email: 'user@example.com',
      activeOrganizationId: 'org-1',
    });
  });
});
