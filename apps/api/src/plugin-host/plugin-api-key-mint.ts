import type { PluginApiKeyMint, PluginCreateApiKeyBody, PluginMintedApiKey } from '@hydrahost/plugin-sdk';
import { Logger } from '@nestjs/common';
import { sanitizeForLog } from '@repo/utils';

import { deniedPluginToken } from './plugin-db-proxies';

interface HostMintApi {
  createApiKey(args: { body: PluginCreateApiKeyBody }): Promise<{
    id: string;
    key: string;
    name?: string | null;
    rateLimitEnabled: boolean;
    expiresAt: Date | null;
    createdAt: Date;
  } | null>;
  deleteApiKey(args: { body: { keyId: string } }): Promise<{ success: boolean }>;
}

export function deniedApiKeyMint(pluginId: string): PluginApiKeyMint {
  return deniedPluginToken(
    `Plugin "${pluginId}" injects PLUGIN_API_KEY_MINT without dataAccess: 'full' in its manifest and the db:full grant`,
  );
}

export function createPluginApiKeyMint(authClient: { api: HostMintApi }, pluginId: string): PluginApiKeyMint {
  const logger = new Logger('PluginApiKeyMint');
  const id = sanitizeForLog(pluginId);
  return {
    async createApiKey(args: { body: PluginCreateApiKeyBody }): Promise<PluginMintedApiKey | null> {
      logger.log(`plugin=${id} createApiKey`);
      const result = await authClient.api.createApiKey({ body: args.body });
      if (!result) return null;
      return {
        id: result.id,
        key: result.key,
        name: result.name ?? null,
        rateLimitEnabled: result.rateLimitEnabled,
        expiresAt: result.expiresAt,
        createdAt: result.createdAt,
      };
    },
    async deleteApiKey(args: { body: { keyId: string } }): Promise<{ success: boolean }> {
      logger.log(`plugin=${id} deleteApiKey id=${sanitizeForLog(args.body.keyId)}`);
      return authClient.api.deleteApiKey({ body: args.body });
    },
  };
}
