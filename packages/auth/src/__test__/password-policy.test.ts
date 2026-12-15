import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { runWithEndpointContext } from '@better-auth/core/context';
import type { PrismaClient } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAuthClient, MIN_PASSWORD_LENGTH } from '../index';
import { breachedPasswordCheck } from '../password-policy';

const BREACHED = 'Password123!';
const UNSCREENED_HASH = 'unscreened-hash';

type BreachedPasswordPlugin = ReturnType<typeof breachedPasswordCheck>;
type PluginAuthContext = Parameters<BreachedPasswordPlugin['init']>[0];

function sha1(password: string): string {
  return createHash('sha1').update(password).digest('hex').toUpperCase();
}

function screenedHash(): (password: string) => Promise<string> {
  const ctx = {
    password: {
      hash: async () => UNSCREENED_HASH,
      verify: async () => true,
      config: { minPasswordLength: MIN_PASSWORD_LENGTH, maxPasswordLength: 72 },
      checkPassword: async () => true,
    },
  } as unknown as PluginAuthContext;
  return breachedPasswordCheck().init(ctx).context.password.hash;
}

async function hashAt(path: string, password: string): Promise<string> {
  return runWithEndpointContext({ path } as never, () => screenedHash()(password));
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async () => new Response(`${sha1(BREACHED).slice(5)}:12345\n`, { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('minimum password length', () => {
  it('sets the minimum explicitly rather than inheriting the Better Auth default', () => {
    const auth = createAuthClient({ prismaClient: {} as PrismaClient });
    expect(MIN_PASSWORD_LENGTH).toBe(12);
    expect(auth.options.emailAndPassword?.minPasswordLength).toBe(MIN_PASSWORD_LENGTH);
  });

  it('honours a caller-supplied minimum', () => {
    const auth = createAuthClient({ prismaClient: {} as PrismaClient, minPasswordLength: 6 });
    expect(auth.options.emailAndPassword?.minPasswordLength).toBe(6);
  });
});

describe('breached password screening', () => {
  it('sends only the first five hex characters of the SHA-1 hash', async () => {
    await expect(hashAt('/sign-up/email', 'a-long-unique-passphrase')).resolves.toBe(UNSCREENED_HASH);

    const url = String(fetchMock.mock.calls[0]?.[0]);
    expect(url).toBe(`https://api.pwnedpasswords.com/range/${sha1('a-long-unique-passphrase').slice(0, 5)}`);
    expect(url).not.toContain('a-long-unique-passphrase');
    expect(url).not.toContain(sha1('a-long-unique-passphrase').slice(5));
    expect(JSON.stringify(fetchMock.mock.calls[0])).not.toContain('a-long-unique-passphrase');
  });

  it('rejects a breached password on sign-up', async () => {
    await expect(hashAt('/sign-up/email', BREACHED)).rejects.toThrow(/known data breach/);
  });

  it('rejects a breached password on sign-up completion', async () => {
    await expect(hashAt('/sign-up/complete', BREACHED)).rejects.toThrow(/known data breach/);
  });

  it('rejects a breached password on password change', async () => {
    await expect(hashAt('/change-password', BREACHED)).rejects.toThrow(/known data breach/);
  });

  it('rejects a breached password on password reset', async () => {
    await expect(hashAt('/reset-password', BREACHED)).rejects.toThrow(/known data breach/);
  });

  it('does not screen on sign-in', async () => {
    await expect(hashAt('/sign-in/email', BREACHED)).resolves.toBe(UNSCREENED_HASH);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('breach service unavailable', () => {
  it('accepts the password and warns when the lookup connection fails', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(hashAt('/sign-up/email', 'a-long-unique-passphrase')).resolves.toBe(UNSCREENED_HASH);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('breach lookup failed'));
  });

  it('accepts the password and warns when the lookup returns an error status', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    fetchMock.mockResolvedValue(new Response('upstream down', { status: 503 }));
    await expect(hashAt('/sign-up/email', 'a-long-unique-passphrase')).resolves.toBe(UNSCREENED_HASH);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('breach lookup failed'));
  });

  it('still rejects a breached password once the lookup recovers', async () => {
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(hashAt('/sign-up/email', BREACHED)).resolves.toBe(UNSCREENED_HASH);
    await expect(hashAt('/sign-up/email', BREACHED)).rejects.toThrow(/known data breach/);
  });
});

describe('breach lookup hangs', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('falls back to the unscreened hash once the timeout elapses', async () => {
    fetchMock.mockReturnValue(new Promise<Response>(() => {}));
    const pending = hashAt('/sign-up/email', 'a-long-unique-passphrase');
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toBe(UNSCREENED_HASH);
  });
});
