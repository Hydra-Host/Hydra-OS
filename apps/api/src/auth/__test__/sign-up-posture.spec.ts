// Proves: only the literal 'true' opts a hub into unverified sign-up, and buildAuthClient passes the posture through.
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { buildAuthClient, isUnverifiedSignUpAllowed } from 'src/auth/auth-client.module';

describe('isUnverifiedSignUpAllowed', () => {
  it.each([
    ['true', true],
    ['TRUE', false],
    ['1', false],
    ['yes', false],
    ['false', false],
    [undefined, false],
  ])('maps AUTH_ALLOW_UNVERIFIED_SIGNUP=%s to %s', (value, expected) => {
    expect(isUnverifiedSignUpAllowed({ AUTH_ALLOW_UNVERIFIED_SIGNUP: value })).toBe(expected);
  });
});

describe('buildAuthClient sign-up posture wiring', () => {
  beforeEach(() => {
    vi.stubEnv('BETTER_AUTH_SECRET', 'test-better-auth-secret-at-least-32-chars-long');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const modeFor = async (canDeliver: boolean) => {
    const prismaClient = new PrismaClient({
      adapter: new PrismaPg({ connectionString: 'postgresql://test:test@127.0.0.1:5432/test' }),
    });
    const authClient = buildAuthClient(
      prismaClient,
      { canDeliver: () => canDeliver },
      { enqueue: vi.fn(async () => {}) },
      null,
      { provision: vi.fn(async () => {}) },
      { recordBestEffort: vi.fn(async () => {}) } as never,
      { requestFields: vi.fn(() => ({})), requestId: null } as never,
      { findStrictByBreakGlassUser: vi.fn(async () => []), findOrganizationIdOfProvider: vi.fn(async () => null) },
    );
    const response = await authClient.handler(new Request('http://localhost:3000/api/v1/auth/sign-up/mode'));
    return z.object({ mode: z.string() }).parse(await response.json()).mode;
  };

  it('is verify-first by default when email can be delivered', async () => {
    expect(await modeFor(true)).toBe('verify-first');
  });

  it('passes AUTH_ALLOW_UNVERIFIED_SIGNUP=true through as unverified', async () => {
    vi.stubEnv('AUTH_ALLOW_UNVERIFIED_SIGNUP', 'true');
    expect(await modeFor(true)).toBe('unverified');
  });

  it('maps email delivery availability into unavailable', async () => {
    expect(await modeFor(false)).toBe('unavailable');
  });
});
