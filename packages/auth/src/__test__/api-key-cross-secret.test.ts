// Proves: an API key minted by an auth client signed with one secret verifies on a client signed with another.
// Setup: two real auth clients over one in-memory fake Prisma client; a library change that keys the hash fails here.
import { describe, expect, it } from 'vitest';

import { createAuthClient } from '../index';
import { buildDatabase, type Tables, userRow } from './sso-fake-database';

const SECRET_A = 'secret-a-secret-a-secret-a-secret-a-1234';
const SECRET_B = 'secret-b-secret-b-secret-b-secret-b-5678';

const setup = () => {
  const tables: Tables = {
    user: [userRow('key-owner', 'owner@example.com')],
    account: [],
    session: [],
    verification: [],
    member: [],
    ssoProvider: [],
    invitation: [],
    apiKey: [],
  };
  const prismaClient = buildDatabase(tables, { user: { image: null, twoFactorEnabled: false } });
  const clientFor = (secret: string) =>
    createAuthClient({ prismaClient, secret, relaxRateLimit: true, relaxBreachCheck: true });
  return { minter: clientFor(SECRET_A), verifier: clientFor(SECRET_B) };
};

describe('api key verification across signing secrets', () => {
  it('verifies on a client with a different secret the key that another client minted', async () => {
    const { minter, verifier } = setup();
    const minted = await minter.api.createApiKey({ body: { userId: 'key-owner', name: 'cross-secret' } });
    expect(minted?.key).toMatch(/^brk_/);

    const verified = await verifier.api.verifyApiKey({ body: { key: minted?.key ?? '' } });
    expect(verified.valid).toBe(true);
    expect(verified.key?.id).toBe(minted?.id);
  });

  it('verifies in the other direction too', async () => {
    const { minter, verifier } = setup();
    const minted = await verifier.api.createApiKey({ body: { userId: 'key-owner', name: 'cross-secret' } });

    const verified = await minter.api.verifyApiKey({ body: { key: minted?.key ?? '' } });
    expect(verified.valid).toBe(true);
  });

  it('rejects a key that was never minted', async () => {
    const { verifier } = setup();
    const verified = await verifier.api.verifyApiKey({ body: { key: 'brk_not-a-real-key' } });
    expect(verified.valid).toBe(false);
  });
});
