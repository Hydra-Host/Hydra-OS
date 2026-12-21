import type { PrismaClient } from '@repo/database';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createAuthClient } from '../index';
import { SCREENED_PASSWORD_PATHS } from '../password-policy';
import { SIGN_UP_COMPLETE_PATH, SIGN_UP_PASSWORD_ERROR_CODES } from '../sign-up-schemas';

const VERIFIES_EXISTING_PASSWORD = new Set([
  '/sign-in/email',
  '/verify-password',
  '/delete-user',
  '/two-factor/get-totp-uri',
  '/two-factor/generate-backup-codes',
  '/two-factor/enable',
  '/two-factor/disable',
]);

const endpointSchema = z.object({
  path: z.string().optional(),
  options: z.object({
    method: z.unknown().optional(),
    body: z.object({ shape: z.record(z.string(), z.unknown()) }).optional(),
  }),
});

const mountedPasswordWriters = () => {
  const auth = createAuthClient({
    prismaClient: {} as PrismaClient,
    isEmailDeliveryAvailable: () => true,
    sendSignUpCode: async () => {},
  });
  return Object.values(auth.api)
    .map((endpoint) =>
      endpointSchema.safeParse({ path: Reflect.get(endpoint, 'path'), options: Reflect.get(endpoint, 'options') }),
    )
    .flatMap((parsed) => (parsed.success ? [parsed.data] : []))
    .filter((endpoint) => endpoint.options.method === 'POST' && endpoint.path)
    .filter((endpoint) => {
      const fields = Object.keys(endpoint.options.body?.shape ?? {});
      return fields.includes('password') || fields.includes('newPassword');
    })
    .map((endpoint) => endpoint.path)
    .filter(
      (path): path is string =>
        path !== undefined && !VERIFIES_EXISTING_PASSWORD.has(path) && !auth.options.disabledPaths?.includes(path),
    );
};

describe('screened password paths', () => {
  it('lists every mounted endpoint that sets a password', () => {
    const writers = mountedPasswordWriters();
    expect(writers).toContain(SIGN_UP_COMPLETE_PATH);
    expect(SCREENED_PASSWORD_PATHS).toEqual(expect.arrayContaining(writers));
  });
});

describe('sign-up password error codes', () => {
  it('covers the length and breach rejections the form maps to the password field', () => {
    expect([...SIGN_UP_PASSWORD_ERROR_CODES].sort()).toEqual([
      'PASSWORD_COMPROMISED',
      'PASSWORD_TOO_LONG',
      'PASSWORD_TOO_SHORT',
    ]);
  });
});
