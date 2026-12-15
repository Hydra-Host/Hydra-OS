// proves a granted plugin mints through the host client, and a plugin without db:full cannot.
import { PLUGIN_API_KEY_MINT } from '@hydrahost/plugin-sdk';
import { Logger, type Provider } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createPluginApiKeyMint } from '../plugin-api-key-mint';

const minted = {
  id: 'key-1',
  key: 'brk_secret',
  name: 'deploy',
  rateLimitEnabled: false,
  expiresAt: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
};

describe('createPluginApiKeyMint', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maps the host mint row and logs the plugin id', async () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const createApiKey = vi.fn().mockResolvedValue({ ...minted, start: 'brk_' });
    const mint = createPluginApiKeyMint({ api: { createApiKey, deleteApiKey: vi.fn() } }, 'hydra-ops');

    await expect(mint.createApiKey({ body: { name: 'deploy', userId: 'user-1' } })).resolves.toEqual(minted);
    expect(createApiKey).toHaveBeenCalledWith({ body: { name: 'deploy', userId: 'user-1' } });
    expect(log).toHaveBeenCalledWith('plugin=hydra-ops createApiKey');
  });

  it('returns null when the host mint returns nothing', async () => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const mint = createPluginApiKeyMint(
      { api: { createApiKey: vi.fn().mockResolvedValue(null), deleteApiKey: vi.fn() } },
      'hydra-ops',
    );

    await expect(mint.createApiKey({ body: { name: 'deploy' } })).resolves.toBeNull();
  });

  it('normalizes a missing mint name to null', async () => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const createApiKey = vi.fn().mockResolvedValue({ ...minted, name: undefined });
    const mint = createPluginApiKeyMint({ api: { createApiKey, deleteApiKey: vi.fn() } }, 'hydra-ops');

    await expect(mint.createApiKey({ body: { name: 'deploy' } })).resolves.toMatchObject({ name: null });
  });

  it('deletes by key id, logs the plugin, and does not forward headers', async () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const deleteApiKey = vi.fn().mockResolvedValue({ success: true });
    const mint = createPluginApiKeyMint({ api: { createApiKey: vi.fn(), deleteApiKey } }, 'hydra-ops');

    await expect(mint.deleteApiKey({ body: { keyId: 'key-1' } })).resolves.toEqual({ success: true });
    expect(deleteApiKey).toHaveBeenCalledWith({ body: { keyId: 'key-1' } });
    expect(log).toHaveBeenCalledWith('plugin=hydra-ops deleteApiKey id=key-1');
  });

  it('strips line breaks from the logged key id', async () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const mint = createPluginApiKeyMint(
      { api: { createApiKey: vi.fn(), deleteApiKey: vi.fn().mockResolvedValue({ success: true }) } },
      'hydra-ops',
    );

    await mint.deleteApiKey({ body: { keyId: 'key-1\nplugin=other' } });

    expect(log).toHaveBeenCalledWith('plugin=hydra-ops deleteApiKey id=key-1plugin=other');
  });
});

describe('scopedApiKeyMintModule', () => {
  it('throws on use without the db:full capability and builds a client when the capability is granted', async () => {
    vi.resetModules();
    vi.doMock('@hydrahost/plugins-config', async (importOriginal) => {
      const actual = await importOriginal<typeof import('@hydrahost/plugins-config')>();
      return {
        ...actual,
        pluginCapabilities: new Map([
          ['granted', { gates: [], csp: {}, dataAccess: true }],
          ['denied', { gates: [], csp: {}, dataAccess: false }],
        ]),
      };
    });
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL ??= 'postgresql://stub:stub@localhost:5432/stub';
    process.env.REDIS_URL ??= 'redis://localhost:6379';
    for (const key of ['BASE_URL', 'S3_ENDPOINT_URL']) process.env[key] ??= 'http://localhost';
    for (const key of ['HH_ENV', 'HYDRAOS_HUB_PRIVATE_KEY', 'S3_ACCESS_KEY_ID', 'S3_BUCKET', 'S3_SECRET_ACCESS_KEY']) {
      process.env[key] ??= 'stub';
    }
    for (const key of ['BETTER_AUTH_SECRET', 'DEVICE_TOKEN_PEPPER']) process.env[key] ??= 'stub';
    const { AppModule } = await import('../../app.module');
    const scoped = AppModule['scopedApiKeyMintModule'];

    const denied = useValue(scoped('denied').providers);
    expect(() => Reflect.get(denied, 'createApiKey')).toThrow(
      'Plugin "denied" injects PLUGIN_API_KEY_MINT without dataAccess: \'full\' in its manifest and the db:full grant',
    );
    expect(scoped('denied').imports).toEqual([]);

    const granted = scoped('granted');
    expect(granted.imports).toHaveLength(1);
    expect(injects(granted.providers)).toEqual(['AUTH_CLIENT']);
  }, 60_000);
});

function useValue(providers: Provider[] | undefined): object {
  for (const item of providers ?? []) {
    if (typeof item !== 'object' || item === null || !('useValue' in item)) continue;
    if (item.provide !== PLUGIN_API_KEY_MINT) continue;
    if (typeof item.useValue === 'object' && item.useValue !== null) return item.useValue;
  }
  throw new Error('missing denied mint provider');
}

function injects(providers: Provider[] | undefined): unknown[] | undefined {
  for (const item of providers ?? []) {
    if (typeof item !== 'object' || item === null || !('inject' in item)) continue;
    if (item.provide !== PLUGIN_API_KEY_MINT) continue;
    return item.inject;
  }
  throw new Error('missing granted mint provider');
}
