import { getPluginConfigToken, PLUGIN_PRISMA_CLIENT, type PluginDb } from '@hydrahost/plugin-sdk';
import { Inject, Injectable } from '@nestjs/common';

import type { RedisCloudZoneAclConfig } from '../schemas';
import { isPlanMode, RedisCloudPlanModeException } from './rediscloud-mode';
import { LedgerRowSchema, LedgerRowsSchema, type LedgerRow } from './zone-acl-ledger.schemas';

const REDISCLOUD_ZONE_ACL_CONFIG_TOKEN = getPluginConfigToken('rediscloud-zone-acl');

const COLUMNS = `
  zone_id          AS "zoneId",
  user_id          AS "userId",
  role_id          AS "roleId",
  rule_id          AS "ruleId",
  wrapped_password AS "wrappedPassword",
  wrapped_enc_key  AS "wrappedEncKey",
  state,
  updated_at       AS "updatedAt"`;

@Injectable()
export class ZoneAclLedgerRepository {
  constructor(
    @Inject(PLUGIN_PRISMA_CLIENT) private readonly db: PluginDb,
    @Inject(REDISCLOUD_ZONE_ACL_CONFIG_TOKEN) private readonly config: RedisCloudZoneAclConfig,
  ) {}

  private refuseInPlanMode(write: string): void {
    if (isPlanMode(this.config)) throw new RedisCloudPlanModeException(`Ledger ${write}`);
  }

  async findByZoneId(zoneId: string): Promise<LedgerRow | null> {
    const rows = await this.db.$queryRawUnsafe<unknown[]>(
      `SELECT ${COLUMNS} FROM plugin_rediscloud_zone_acl.zone_acl_ledger WHERE zone_id = $1`,
      zoneId,
    );
    const row = rows[0];
    return row === undefined ? null : LedgerRowSchema.parse(row);
  }

  async listAll(): Promise<LedgerRow[]> {
    const rows = await this.db.$queryRawUnsafe<unknown[]>(
      `SELECT ${COLUMNS} FROM plugin_rediscloud_zone_acl.zone_acl_ledger ORDER BY zone_id`,
    );
    return LedgerRowsSchema.parse(rows);
  }

  async upsertProvisioned(input: {
    zoneId: string;
    userId: string;
    roleId: string;
    ruleId: string;
    wrappedPassword: string | null;
    wrappedEncKey: string | null;
  }): Promise<void> {
    this.refuseInPlanMode('upsertProvisioned');
    await this.db.$executeRawUnsafe(
      `INSERT INTO plugin_rediscloud_zone_acl.zone_acl_ledger
         (zone_id, user_id, role_id, rule_id, wrapped_password, wrapped_enc_key, state)
       VALUES ($1, $2, $3, $4, $5, $6, 'active')
       ON CONFLICT (zone_id) DO UPDATE SET
         user_id = $2,
         role_id = $3,
         rule_id = $4,
         wrapped_password = $5,
         wrapped_enc_key = $6,
         state = 'active',
         updated_at = now()`,
      input.zoneId,
      input.userId,
      input.roleId,
      input.ruleId,
      input.wrappedPassword,
      input.wrappedEncKey,
    );
  }

  async upsertPending(input: {
    zoneId: string;
    roleId: string;
    ruleId: string;
    wrappedPassword: string;
    wrappedEncKey: string;
  }): Promise<boolean> {
    this.refuseInPlanMode('upsertPending');
    const written = await this.db.$executeRawUnsafe(
      `INSERT INTO plugin_rediscloud_zone_acl.zone_acl_ledger
         (zone_id, user_id, role_id, rule_id, wrapped_password, wrapped_enc_key, state)
       VALUES ($1, NULL, $2, $3, $4, $5, 'pending')
       ON CONFLICT (zone_id) DO UPDATE SET
         user_id = NULL,
         role_id = $2,
         rule_id = $3,
         wrapped_password = $4,
         wrapped_enc_key = $5,
         state = 'pending',
         updated_at = now()
       WHERE zone_acl_ledger.state IN ('torn_down', 'failed')`,
      input.zoneId,
      input.roleId,
      input.ruleId,
      input.wrappedPassword,
      input.wrappedEncKey,
    );
    return written === 1;
  }

  async markFailed(zoneId: string): Promise<void> {
    this.refuseInPlanMode('markFailed');
    await this.db.$executeRawUnsafe(
      `UPDATE plugin_rediscloud_zone_acl.zone_acl_ledger SET
         state = 'failed',
         updated_at = now()
       WHERE zone_id = $1`,
      zoneId,
    );
  }

  async markTornDown(zoneId: string): Promise<void> {
    this.refuseInPlanMode('markTornDown');
    await this.db.$executeRawUnsafe(
      `UPDATE plugin_rediscloud_zone_acl.zone_acl_ledger SET
         state = 'torn_down',
         user_id = NULL,
         role_id = NULL,
         rule_id = NULL,
         wrapped_password = NULL,
         wrapped_enc_key = NULL,
         updated_at = now()
       WHERE zone_id = $1`,
      zoneId,
    );
  }
}
