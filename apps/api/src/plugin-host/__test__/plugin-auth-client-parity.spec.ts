// proves the plugin mint body is accepted by Better Auth, and the mint result matches the summary.
import type { PluginCreateApiKeyBody, PluginMintedApiKey } from '@hydrahost/plugin-sdk';
import type { MintApiKeyBody, MintedApiKeySummary } from '@repo/auth';
import { expect, it } from 'vitest';

type Extends<A, B> = A extends B ? true : false;
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

export const createBodyAcceptedByBetterAuth: Extends<PluginCreateApiKeyBody, MintApiKeyBody> = true;
export const mintedKeyMatches: Equals<PluginMintedApiKey, MintedApiKeySummary> = true;

it('is verified by tsc, not at runtime', () => {
  expect(createBodyAcceptedByBetterAuth).toBe(true);
  expect(mintedKeyMatches).toBe(true);
});
