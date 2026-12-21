import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  apiKeyRevocationDetail,
  mintApiKeyWithOrgScope,
  revokeApiKeyWithFallback,
  type ApiKeyMintDeps,
  type MintApiKeyWithOrgScopeInput,
  type MintedApiKey,
} from '../api-key-mint.ts';

type AuthApi = ApiKeyMintDeps['authClient']['api'];
type ApiKeyRows = ApiKeyMintDeps['prisma']['apiKey'];

const PLAINTEXT = 'brk_plaintext_secret';

const created: MintedApiKey = {
  id: 'key-1',
  key: PLAINTEXT,
  configId: 'default',
  name: 'site-onboarding',
  start: 'brk_',
  prefix: 'brk_',
  referenceId: 'user-1',
  refillInterval: null,
  refillAmount: null,
  lastRefillAt: null,
  enabled: true,
  rateLimitEnabled: false,
  rateLimitTimeWindow: null,
  rateLimitMax: null,
  requestCount: 0,
  remaining: null,
  lastRequest: null,
  expiresAt: null,
  createdAt: new Date('2026-06-27T00:00:00Z'),
  updatedAt: new Date('2026-06-27T00:00:00Z'),
  metadata: null,
  permissions: null,
};

const createApiKey = vi.fn<AuthApi['createApiKey']>();
const deleteApiKey = vi.fn<AuthApi['deleteApiKey']>();
const apiKeyUpdate = vi.fn<ApiKeyRows['update']>();
const apiKeyDelete = vi.fn<ApiKeyRows['delete']>();
const warn = vi.fn<(message: string) => void>();
const error = vi.fn<(message: string) => void>();

const deps: ApiKeyMintDeps = {
  authClient: { api: { createApiKey, deleteApiKey } },
  prisma: { apiKey: { update: apiKeyUpdate, delete: apiKeyDelete } },
  logger: { warn, error },
};

function logged(): string {
  return [...warn.mock.calls, ...error.mock.calls].map(([message]) => message).join('\n');
}

beforeEach(() => {
  vi.clearAllMocks();
  createApiKey.mockResolvedValue(created);
  deleteApiKey.mockResolvedValue({ success: true });
  apiKeyUpdate.mockResolvedValue(undefined);
  apiKeyDelete.mockResolvedValue(undefined);
});

describe('mintApiKeyWithOrgScope', () => {
  function mint(overrides: Partial<MintApiKeyWithOrgScopeInput> = {}) {
    return mintApiKeyWithOrgScope({
      ...deps,
      body: { name: 'site-onboarding', userId: 'user-1' },
      organizationId: 'org-1',
      operatorScopeGranted: false,
      logLabel: 'deployment key',
      ...overrides,
    });
  }

  it('creates the key then pins it to the organization', async () => {
    await expect(mint()).resolves.toEqual(created);

    expect(createApiKey).toHaveBeenCalledWith({ body: { name: 'site-onboarding', userId: 'user-1' } });
    expect(apiKeyUpdate).toHaveBeenCalledWith({
      where: { id: 'key-1' },
      data: { organizationId: 'org-1', operatorScopeGranted: false },
    });
    expect(deleteApiKey).not.toHaveBeenCalled();
    expect(apiKeyDelete).not.toHaveBeenCalled();
  });

  it('stores the operator-scope grant that the caller names, in the write that pins the organization', async () => {
    await mint({ operatorScopeGranted: true });

    expect(apiKeyUpdate).toHaveBeenCalledTimes(1);
    expect(apiKeyUpdate).toHaveBeenCalledWith({
      where: { id: 'key-1' },
      data: { organizationId: 'org-1', operatorScopeGranted: true },
    });
  });

  it('rethrows the pin error once Better Auth deletes the orphaned key, without a second delete', async () => {
    apiKeyUpdate.mockRejectedValue(new Error('db down'));

    await expect(mint()).rejects.toThrow('db down');

    expect(deleteApiKey).toHaveBeenCalledWith({ body: { keyId: 'key-1' } });
    expect(apiKeyDelete).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('forwards the caller headers on the Better Auth rollback', async () => {
    apiKeyUpdate.mockRejectedValue(new Error('db down'));

    await expect(mint({ headers: { cookie: 'session=abc' } })).rejects.toThrow('db down');

    expect(deleteApiKey).toHaveBeenCalledWith({ body: { keyId: 'key-1' }, headers: { cookie: 'session=abc' } });
  });

  it.each([
    ['rejects', () => deleteApiKey.mockRejectedValue(new Error('no session'))],
    ['reports no success', () => deleteApiKey.mockResolvedValue({ success: false })],
  ])('warns and deletes the row directly when Better Auth %s', async (_label, arrange) => {
    apiKeyUpdate.mockRejectedValue(new Error('db down'));
    arrange();

    await expect(mint({ logLabel: 'API key' })).rejects.toThrow('db down');

    expect(warn).toHaveBeenCalledWith(
      'Better Auth rollback unavailable for orphaned API key key-1; deleting the row directly',
    );
    expect(apiKeyDelete).toHaveBeenCalledWith({ where: { id: 'key-1' } });
    expect(error).not.toHaveBeenCalled();
  });

  it('logs a failed direct delete and still rethrows the pin error', async () => {
    apiKeyUpdate.mockRejectedValue(new Error('db down'));
    deleteApiKey.mockRejectedValue(new Error('no session'));
    apiKeyDelete.mockRejectedValue(new Error('delete failed too'));

    await expect(mint()).rejects.toThrow('db down');

    expect(error).toHaveBeenCalledWith(
      'Failed to roll back orphaned deployment key key-1 after org-scope update failure: delete failed too',
    );
  });

  it('writes no revocation record for the rollback of an orphaned key', async () => {
    apiKeyUpdate.mockRejectedValue(new Error('db down'));
    const recordRevocation = vi.fn<() => Promise<void>>();
    const depsWithRecord = { ...deps, recordRevocation };

    await expect(mint(depsWithRecord)).rejects.toThrow('db down');

    expect(recordRevocation).not.toHaveBeenCalled();
    expect(deleteApiKey).toHaveBeenCalledWith({ body: { keyId: 'key-1' } });
  });

  it('never logs the plaintext key', async () => {
    apiKeyUpdate.mockRejectedValue(new Error('db down'));
    deleteApiKey.mockRejectedValue(new Error('no session'));
    apiKeyDelete.mockRejectedValue(new Error('delete failed too'));

    await expect(mint()).rejects.toThrow('db down');

    expect(logged()).toContain('key-1');
    expect(logged()).not.toContain(PLAINTEXT);
  });
});

describe('revokeApiKeyWithFallback', () => {
  const recordRevocation = vi.fn<() => Promise<void>>();
  const revoke = () =>
    revokeApiKeyWithFallback({ ...deps, keyId: 'key-1', logLabel: 'service user key', recordRevocation });

  beforeEach(() => {
    recordRevocation.mockResolvedValue(undefined);
  });

  it('records the revocation before it deletes', async () => {
    await revoke();

    expect(recordRevocation).toHaveBeenCalledTimes(1);
    expect(recordRevocation.mock.invocationCallOrder[0]).toBeLessThan(deleteApiKey.mock.invocationCallOrder[0] ?? 0);
  });

  it('deletes nothing when the record fails', async () => {
    recordRevocation.mockRejectedValue(new Error('record failed'));

    await expect(revoke()).rejects.toThrow('record failed');

    expect(deleteApiKey).not.toHaveBeenCalled();
    expect(apiKeyDelete).not.toHaveBeenCalled();
  });

  it('records once when Better Auth rejects and the row is deleted directly', async () => {
    deleteApiKey.mockRejectedValue(new Error('no session'));

    await revoke();

    expect(recordRevocation).toHaveBeenCalledTimes(1);
    expect(apiKeyDelete).toHaveBeenCalledWith({ where: { id: 'key-1' } });
  });

  it('deletes through Better Auth only when it succeeds', async () => {
    await revoke();

    expect(deleteApiKey).toHaveBeenCalledWith({ body: { keyId: 'key-1' } });
    expect(apiKeyDelete).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns and deletes the row directly when Better Auth rejects', async () => {
    deleteApiKey.mockRejectedValue(new Error('no session'));

    await revoke();

    expect(warn).toHaveBeenCalledWith(
      'Better Auth delete unavailable for service user key key-1; deleting the row directly',
    );
    expect(apiKeyDelete).toHaveBeenCalledWith({ where: { id: 'key-1' } });
  });

  it('propagates a failed direct delete', async () => {
    deleteApiKey.mockRejectedValue(new Error('no session'));
    apiKeyDelete.mockRejectedValue(new Error('delete failed'));

    await expect(revoke()).rejects.toThrow('delete failed');
  });
});

describe('apiKeyRevocationDetail', () => {
  it('names the owner, the scope text and whether the key was only disabled', () => {
    const row = { userId: 'user-1', name: 'ci', start: 'brk_', permissions: '{"a":["read"]}' };

    expect(apiKeyRevocationDetail(row, 'staff-key', true)).toEqual({
      ownerUserId: 'user-1',
      name: 'ci',
      start: 'brk_',
      permissions: '{"a":["read"]}',
      kind: 'staff-key',
      disabled: true,
    });
  });
});
