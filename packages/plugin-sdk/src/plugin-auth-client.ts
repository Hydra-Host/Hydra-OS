export const PLUGIN_AUTH_CLIENT = Symbol.for('@hydrahost/plugin-sdk/AUTH_CLIENT');

/** Mint and revoke an API key. The host provides this per plugin, and only with the db:full grant. @experimental */
export const PLUGIN_API_KEY_MINT = Symbol.for('@hydrahost/plugin-sdk/API_KEY_MINT');

export interface PluginVerifiedApiKey {
  id: string;
  referenceId: string;
  name?: string | null;
}

export type PluginVerifyApiKeyResult =
  | { valid: true; key: PluginVerifiedApiKey }
  | { valid: false; error?: { code?: string; message?: string } | null };

/** Fields the host mint callers set. @experimental */
export type PluginCreateApiKeyBody = {
  name?: string;
  expiresIn?: number | null;
  metadata?: Record<string, unknown> | null;
  rateLimitEnabled?: boolean;
  permissions?: Record<string, string[]>;
  userId?: string;
};

/** Mint result fields plugins need after createApiKey. @experimental */
export type PluginMintedApiKey = {
  id: string;
  key: string;
  name: string | null;
  rateLimitEnabled: boolean;
  expiresAt: Date | null;
  createdAt: Date;
};

/** @experimental */
export interface PluginApiKeyMint {
  createApiKey(args: { body: PluginCreateApiKeyBody }): Promise<PluginMintedApiKey | null>;
  deleteApiKey(args: { body: { keyId: string } }): Promise<{ success: boolean }>;
}

export interface PluginAuthClient {
  verifyApiKey(key: string): Promise<PluginVerifyApiKeyResult>;
}
