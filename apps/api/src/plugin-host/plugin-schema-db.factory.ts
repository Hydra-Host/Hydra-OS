import type { PluginSchemaTransactionalDb } from '@hydrahost/plugin-sdk';
import { Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient as DatabaseClient } from '@repo/database';
import { z } from 'zod';

import { getErrorMessage } from '../common/error-utils';
import { narrowSchemaDb } from './plugin-db-proxies';

const DEFAULT_POOL_MAX = 2;
// pg waits without limit for a free pooled client by default, so a stuck query would hang each later caller
const POOL_ACQUIRE_TIMEOUT_MS = 10_000;

const searchPathRows = z.array(z.object({ search_path: z.string() }));

interface PinnedClient {
  pluginId: string;
  schema: string;
  client: DatabaseClient;
  narrow: PluginSchemaTransactionalDb;
}

/** One `search_path`-pinned client per plugin schema. The pin is a connection startup option, so a pooler in
 * transaction mode silently drops it; `onApplicationBootstrap` proves it held before any request runs. */
@Injectable()
export class PluginSchemaDbFactory implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly clients = new Map<string, PinnedClient>();

  constructor(private readonly configService: ConfigService) {}

  clientFor(pluginId: string, schema: string): PluginSchemaTransactionalDb {
    const existing = this.clients.get(schema);
    if (existing) return existing.narrow;
    const client = new DatabaseClient({
      adapter: new PrismaPg({
        connectionString: this.configService.getOrThrow<string>('DATABASE_URL'),
        options: `-c search_path=${schema}`,
        max: this.poolMax(),
        connectionTimeoutMillis: POOL_ACQUIRE_TIMEOUT_MS,
      }),
    });
    const narrow = narrowSchemaDb(pluginId, client);
    this.clients.set(schema, { pluginId, schema, client, narrow });
    return narrow;
  }

  async onApplicationBootstrap(): Promise<void> {
    for (const pinned of this.clients.values()) await this.verifyPin(pinned);
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.all([...this.clients.values()].map(({ client }) => client.$disconnect()));
  }

  private poolMax(): number {
    const raw = this.configService.get<string>('HYDRAOS_PLUGIN_SCHEMA_DB_POOL_MAX');
    const parsed = raw === undefined ? NaN : parseInt(raw, 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_POOL_MAX;
  }

  private async verifyPin({ pluginId, schema, client }: PinnedClient): Promise<void> {
    let reported: string;
    try {
      const rows = searchPathRows.parse(await client.$queryRaw`SHOW search_path`);
      reported = rows[0]?.search_path ?? '';
    } catch (error) {
      reported = getErrorMessage(error);
    }
    if (reported === schema) return;
    throw new Error(
      `Plugin "${pluginId}" needs search_path "${schema}", but the connection reports "${reported}". A pooler in transaction mode drops the startup option. Point DATABASE_URL at Postgres directly, or use session mode.`,
    );
  }
}
