import {
  getPluginConfigToken,
  PLUGIN_REQUEST_CONTEXT,
  PLUGIN_SEALED_SECRETS,
  PLUGIN_ZONE_REDIS_CREDENTIAL_RECORD,
  type PluginRequestContext,
  type PluginSealedSecrets,
  type PluginSecretActor,
  type PluginZoneRedisCredentialRecord,
} from '@hydrahost/plugin-sdk';
import { Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { DeviceSecretKind, ZoneSecretPurpose } from '@repo/database';
import { getErrorMessage, zoneAclRedisCloudRuleTokens, zoneIdFromAclUsername } from '@repo/utils';

import type { RedisCloudZoneAclConfig, ZoneAclCredential } from '../schemas';
import {
  aclUserName,
  generateEncryptionKey,
  generateSpokePassword,
  spokeRedisUrl,
  zoneAclRuleCommands,
} from './credentials';
import { unwrapSecret, wrapSecret } from './crypto';
import {
  type DatabaseRef,
  RedisCloudApiClient,
  RedisCloudDatabaseNotActiveError,
  type ResolvedDatabase,
} from './rediscloud-api-client';
import type { AclRole, AclRule, AclUser } from './rediscloud-api.schemas';
import { isPlanMode } from './rediscloud-mode';
import { ZoneAclLedgerRepository } from './zone-acl-ledger.repository';
import type { LedgerRow } from './zone-acl-ledger.schemas';

const REDISCLOUD_ZONE_ACL_CONFIG_TOKEN = getPluginConfigToken('rediscloud-zone-acl');

const TARGET_CACHE_TTL_MS = 10 * 60 * 1000;

export type ZoneAclProvisionTarget = DatabaseRef & Pick<ResolvedDatabase, 'publicEndpoint' | 'tls'>;

export type ZoneAclProvisionOutcome = 'created' | 'adopted' | 'unchanged';

export type EnsureZoneSecretOutcome = 'written' | 'unchanged' | 'no_credential' | 'planned';

export interface ExistingZoneAcl {
  userId?: number;
  roleId?: number;
  ruleId?: number;
  ruleAcl?: string;
  roleDatabases?: { subscriptionId: number; databaseId: number }[];
}

/** Token order and spacing of the rule text are not drift; a rule with no known text counts as outdated. */
export function isZoneAclRuleOutdated(zoneId: string, existing: ExistingZoneAcl | undefined): boolean {
  if (existing?.ruleId === undefined) return false;
  const actual = new Set((existing.ruleAcl ?? '').split(/\s+/).filter((token) => token !== ''));
  const expected = new Set(zoneAclRedisCloudRuleTokens(zoneId));
  return actual.size !== expected.size || [...expected].some((token) => !actual.has(token));
}

function optionalId(id: string | null): number | undefined {
  return id === null ? undefined : Number(id);
}

/** The spoke password and zone encryption key a ACL user is made with; plaintext, memory only. */
interface SpokeCredential {
  password: string;
  encryptionKey: string;
}

// The record keeps the whole redis_url the zone controller reads; the ACL user's password is its password part.
function credentialFromRecord(credential: { redisUrl: string; redisEncryptionKey: string }): SpokeCredential {
  const password = decodeURIComponent(new URL(credential.redisUrl).password);
  if (password === '') {
    throw new Error('the stored zone Redis credential has no password');
  }
  return { password, encryptionKey: credential.redisEncryptionKey };
}

@Injectable()
export class ZoneAclProvisionerService {
  private readonly logger = new Logger(ZoneAclProvisionerService.name);

  private cachedTarget: { value: ZoneAclProvisionTarget; expiresAt: number } | null = null;

  constructor(
    @Inject(RedisCloudApiClient) private readonly client: RedisCloudApiClient,
    @Inject(ZoneAclLedgerRepository) private readonly ledger: ZoneAclLedgerRepository,
    @Inject(REDISCLOUD_ZONE_ACL_CONFIG_TOKEN) private readonly config: RedisCloudZoneAclConfig,
    @Inject(PLUGIN_REQUEST_CONTEXT) private readonly ctx: PluginRequestContext,
    @Inject(PLUGIN_SEALED_SECRETS) private readonly secrets: PluginSealedSecrets,
    // The host's zone Redis credential record, when the host has one. Without it (or for a zone with no live
    // record) the credential lives only in this plugin's ledger, as before.
    @Optional()
    @Inject(PLUGIN_ZONE_REDIS_CREDENTIAL_RECORD)
    private readonly record: PluginZoneRedisCredentialRecord | null = null,
  ) {}

  async resolveTarget(): Promise<ZoneAclProvisionTarget> {
    if (this.cachedTarget !== null && this.cachedTarget.expiresAt > Date.now()) {
      return this.cachedTarget.value;
    }
    const subscription = await this.client.resolveSubscription(this.config.subscriptionName);
    const database = await this.client.resolveDatabase(subscription, this.config.databaseName);
    const value: ZoneAclProvisionTarget = {
      subscriptionId: subscription.id,
      databaseId: database.databaseId,
      planType: subscription.planType,
      publicEndpoint: database.publicEndpoint,
      tls: database.tls,
    };
    this.cachedTarget = { value, expiresAt: Date.now() + TARGET_CACHE_TTL_MS };
    return value;
  }

  private planned(action: string): boolean {
    if (!isPlanMode(this.config)) return false;
    this.logger.log(`Plan mode: would ${action}, sent none of its writes`);
    return true;
  }

  async databaseStatus(): Promise<string> {
    return this.client.getDatabaseStatus(await this.resolveTarget());
  }

  // ACL names are account-wide, so a prior run or a zone-service-managed ACL can precede us.
  async listExistingZoneAcls(): Promise<Map<string, ExistingZoneAcl>> {
    const [users, roles, rules] = await Promise.all([
      this.client.listAclUsers(),
      this.client.listAclRoles(),
      this.client.listAclRules(),
    ]);
    const existing = new Map<string, ExistingZoneAcl>();
    const collect = <R extends AclUser | AclRole | AclRule>(
      resources: R[],
      fields: (resource: R, zoneId: string) => ExistingZoneAcl,
    ): void => {
      for (const resource of resources) {
        const zoneId = zoneIdFromAclUsername(resource.name);
        if (zoneId === null) continue;
        existing.set(zoneId, { ...existing.get(zoneId), ...fields(resource, zoneId) });
      }
    };
    collect(users, (user) => ({ userId: user.id }));
    collect(roles, (role) => ({
      roleId: role.id,
      roleDatabases: role.redisRules.flatMap((rule) =>
        rule.databases.map(({ subscriptionId, databaseId }) => ({ subscriptionId, databaseId })),
      ),
    }));
    collect(rules, (rule) => ({ ruleId: rule.id, ruleAcl: rule.acl }));
    return existing;
  }

  async provisionZone(
    zoneId: string,
    existing: ExistingZoneAcl = {},
    signal?: AbortSignal,
    onRuleUpdated?: (zoneId: string) => void,
  ): Promise<ZoneAclProvisionOutcome> {
    try {
      const row = await this.ledger.findByZoneId(zoneId);
      if (row?.state === 'active') {
        return 'unchanged';
      }

      const target = await this.resolveTarget();
      if (existing.roleId !== undefined) {
        this.assertRoleBoundToTarget(zoneId, existing.roleDatabases ?? [], target);
      }
      await this.updateOutdatedRule(zoneId, existing, signal, onRuleUpdated);
      if (
        row !== null &&
        (row.state === 'pending' || (row.state === 'failed' && (await this.hasStoredCredential(row))))
      ) {
        await this.resumePendingAcl(row, existing, target, signal);
        return 'created';
      }
      if (existing.userId !== undefined) {
        await this.adoptZone(zoneId, existing);
        return 'adopted';
      }
      await this.createMissingAcl(zoneId, existing, target, signal);
      return 'created';
    } catch (error) {
      if (error instanceof RedisCloudDatabaseNotActiveError) throw error;
      const message = getErrorMessage(error);
      throw new Error(`Failed to provision RedisCloud ACL for zone ${zoneId}: ${message}`);
    }
  }

  /** The only code that rewrites a rule. `onRuleUpdated` also fires in plan mode, for the rewrite it would have sent. */
  async updateOutdatedRule(
    zoneId: string,
    existing: ExistingZoneAcl = {},
    signal?: AbortSignal,
    onRuleUpdated?: (zoneId: string) => void,
  ): Promise<void> {
    if (existing.ruleId === undefined || !isZoneAclRuleOutdated(zoneId, existing)) return;
    // Resolved here, not passed in: a pass with no pending zone has no target.
    const target = await this.resolveTarget();
    if (existing.roleId !== undefined) {
      this.assertRoleBoundToTarget(zoneId, existing.roleDatabases ?? [], target);
    }
    if (!this.planned(`rewrite the outdated RedisCloud ACL rule of zone ${zoneId}`)) {
      const name = aclUserName(zoneId);
      await this.client.updateAclRule(existing.ruleId, name, zoneAclRuleCommands(zoneId), target, signal);
      this.logger.log(`Rewrote the outdated RedisCloud ACL rule ${name} of zone ${zoneId}`);
    }
    onRuleUpdated?.(zoneId);
  }

  private assertRoleBoundToTarget(
    zoneId: string,
    roleDatabases: NonNullable<ExistingZoneAcl['roleDatabases']>,
    target: ZoneAclProvisionTarget,
  ): void {
    const bound = roleDatabases.some(
      (database) => database.subscriptionId === target.subscriptionId && database.databaseId === target.databaseId,
    );
    if (!bound) {
      const databases = roleDatabases.map((database) => `${database.subscriptionId}/${database.databaseId}`).join(',');
      throw new Error(
        `RedisCloud ACL role ${aclUserName(zoneId)} is bound to ${databases || 'no database'}, not ${target.subscriptionId}/${target.databaseId}; resolve it in RedisCloud before it can be provisioned`,
      );
    }
  }

  // Adopting rotates nothing: the role is already bound to this target (checked by the caller),
  // so the existing credential (wherever it lives) keeps working untouched.
  private async adoptZone(zoneId: string, existing: ExistingZoneAcl): Promise<void> {
    const { userId, roleId, ruleId } = existing;
    if (userId === undefined || roleId === undefined || ruleId === undefined) {
      throw new Error(
        `RedisCloud has user ${userId ?? '-'} for zone ${zoneId} without its role (${roleId ?? '-'}) or rule (${ruleId ?? '-'}); resolve it in RedisCloud before it can be provisioned`,
      );
    }
    if (this.planned(`adopt the RedisCloud ACL of zone ${zoneId}`)) return;
    await this.ledger.upsertProvisioned({
      zoneId,
      userId: String(userId),
      roleId: String(roleId),
      ruleId: String(ruleId),
      wrappedPassword: null,
      wrappedEncKey: null,
    });
    this.logger.log(`Adopted existing RedisCloud ACL for zone ${zoneId} as ${aclUserName(zoneId)}`);
  }

  private async ensureRuleAndRole(
    zoneId: string,
    existing: ExistingZoneAcl,
    target: ZoneAclProvisionTarget,
    signal?: AbortSignal,
  ): Promise<{ ruleId: number; roleId: number }> {
    const name = aclUserName(zoneId);
    const ruleId = existing.ruleId ?? (await this.client.createAclRule(name, zoneAclRuleCommands(zoneId)));
    const roleId = existing.roleId ?? (await this.client.createAclRole(name, name, target, signal));
    return { ruleId, roleId };
  }

  private async createMissingAcl(
    zoneId: string,
    existing: ExistingZoneAcl,
    target: ZoneAclProvisionTarget,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.planned(`provision the RedisCloud ACL of zone ${zoneId}`)) return;
    const name = aclUserName(zoneId);
    const { ruleId, roleId } = await this.ensureRuleAndRole(zoneId, existing, target, signal);
    // The host's record takes the credential before anything is created with it, so a crash after the user exists
    // can resume from the record. A record that already holds one wins: the credential is minted once per zone.
    const { password, encryptionKey } = await this.credentialForNewUser(zoneId, target);
    const credential = {
      wrappedPassword: wrapSecret(this.config.kek, zoneId, 'password', password),
      wrappedEncKey: wrapSecret(this.config.kek, zoneId, 'encKey', encryptionKey),
    };

    const recorded = await this.ledger.upsertPending({
      zoneId,
      roleId: String(roleId),
      ruleId: String(ruleId),
      ...credential,
    });
    if (!recorded) {
      throw new Error(`the ledger row for zone ${zoneId} changed while its ACL was being provisioned`);
    }

    const userId = await this.client.createAclUser(name, name, password, target, signal);
    await this.ledger.upsertProvisioned({
      zoneId,
      userId: String(userId),
      roleId: String(roleId),
      ruleId: String(ruleId),
      ...credential,
    });

    const resumed = existing.ruleId !== undefined || existing.roleId !== undefined;
    this.logger.log(`${resumed ? 'Completed' : 'Provisioned'} RedisCloud ACL for zone ${zoneId} as ${name}`);
  }

  // Reuses the record's credential, or mints one and stores it in the record first. A zone with no live record, or a
  // host whose record is not configured, gets a fresh credential that only the ledger keeps.
  private async credentialForNewUser(zoneId: string, target: ZoneAclProvisionTarget): Promise<SpokeCredential> {
    if (this.record === null) {
      return { password: generateSpokePassword(), encryptionKey: generateEncryptionKey() };
    }
    const stored = await this.record.read(zoneId);
    if (stored !== null) {
      return credentialFromRecord(stored);
    }
    const fresh = { password: generateSpokePassword(), encryptionKey: generateEncryptionKey() };
    const outcome = await this.record.writeIfEmpty(zoneId, {
      redisUrl: spokeRedisUrl(target, zoneId, fresh.password),
      redisPrefix: zoneId,
      redisEncryptionKey: fresh.encryptionKey,
    });
    if (outcome === 'not_configured') {
      // The hub has no Redis credential key or the feature is off: today's behaviour, with the ledger as the only copy.
      this.logger.warn(
        `the zone Redis credential record is not configured on the host; the credential of zone ${zoneId} is kept only in the plugin ledger`,
      );
      return fresh;
    }
    if (outcome !== 'exists') {
      return fresh;
    }
    // A second writer stored one between the read and the write; theirs is the one in use.
    const winner = await this.record.read(zoneId);
    if (winner === null) {
      throw new Error(`the zone Redis credential record of zone ${zoneId} changed while its ACL was being provisioned`);
    }
    return credentialFromRecord(winner);
  }

  private async hasStoredCredential(row: LedgerRow): Promise<boolean> {
    if (row.wrappedPassword !== null && row.wrappedEncKey !== null) return true;
    return this.record !== null && (await this.record.read(row.zoneId)) !== null;
  }

  private async resumePendingAcl(
    row: LedgerRow,
    existing: ExistingZoneAcl,
    target: ZoneAclProvisionTarget,
    signal?: AbortSignal,
  ): Promise<void> {
    const { zoneId } = row;
    // The record is the credential of record when it holds one; the ledger copy is the fallback.
    const recorded = this.record === null ? null : await this.record.read(zoneId);
    if (recorded === null && (row.wrappedPassword === null || row.wrappedEncKey === null)) {
      throw new Error(
        `pending ledger row for zone ${zoneId} has no stored credential; tear the zone down and provision it again`,
      );
    }
    if (this.planned(`finish the pending RedisCloud ACL of zone ${zoneId}`)) return;
    const name = aclUserName(zoneId);
    // The ledger keeps a wrapped copy either way, so a reader of the ledger sees the credential the user is made with.
    const { password, wrappedPassword, wrappedEncKey } =
      recorded === null
        ? {
            password: unwrapSecret(this.config.kek, zoneId, 'password', row.wrappedPassword as string),
            wrappedPassword: row.wrappedPassword as string,
            wrappedEncKey: row.wrappedEncKey as string,
          }
        : (() => {
            const credential = credentialFromRecord(recorded);
            return {
              password: credential.password,
              wrappedPassword: wrapSecret(this.config.kek, zoneId, 'password', credential.password),
              wrappedEncKey: wrapSecret(this.config.kek, zoneId, 'encKey', credential.encryptionKey),
            };
          })();
    const { ruleId, roleId } = await this.ensureRuleAndRole(zoneId, existing, target, signal);

    if (existing.userId !== undefined) {
      await this.client.updateAclUser(existing.userId, name, password, target, signal);
    }
    const userId = existing.userId ?? (await this.client.createAclUser(name, name, password, target, signal));
    await this.ledger.upsertProvisioned({
      zoneId,
      userId: String(userId),
      roleId: String(roleId),
      ruleId: String(ruleId),
      wrappedPassword,
      wrappedEncKey,
    });

    this.logger.log(
      `Finished pending RedisCloud ACL for zone ${zoneId} as ${name}, ${
        existing.userId === undefined ? 'creating the user' : "resetting the existing user's password"
      } with the stored credential`,
    );
  }

  async deactivateZone(zoneId: string, signal?: AbortSignal): Promise<void> {
    try {
      const row = await this.ledger.findByZoneId(zoneId);
      if (!row || row.state === 'torn_down') {
        return;
      }

      const kept = { userId: optionalId(row.userId), roleId: optionalId(row.roleId), ruleId: optionalId(row.ruleId) };
      // a pending row stores no ids, and a pending row that failed teardown keeps none
      const idsUnknown = row.state === 'pending' || (row.state === 'failed' && kept.userId === undefined);
      const { userId, roleId, ruleId } = idsUnknown ? ((await this.listExistingZoneAcls()).get(zoneId) ?? {}) : kept;
      if (this.planned(`tear down the RedisCloud ACL of zone ${zoneId}`)) return;
      if (userId !== undefined || roleId !== undefined) {
        const target = await this.resolveTarget();
        if (userId !== undefined) {
          await this.client.deleteAclUser(userId, target, signal);
        }
        if (roleId !== undefined) {
          await this.client.deleteAclRole(roleId, target, signal);
        }
      }
      if (ruleId !== undefined) {
        await this.client.deleteAclRule(ruleId);
      }

      await this.ledger.markTornDown(zoneId);
      this.logger.log(`Tore down RedisCloud ACL for zone ${zoneId}`);
    } catch (error) {
      if (error instanceof RedisCloudDatabaseNotActiveError) throw error;
      const message = getErrorMessage(error);
      await this.markTeardownFailed(zoneId);
      throw new Error(`Failed to deactivate RedisCloud ACL for zone ${zoneId}: ${message}`);
    }
  }

  private async markTeardownFailed(zoneId: string): Promise<void> {
    if (isPlanMode(this.config)) return;
    try {
      await this.ledger.markFailed(zoneId);
    } catch (error) {
      const message = getErrorMessage(error);
      this.logger.error(`Could not mark the RedisCloud ACL teardown of zone ${zoneId} as failed: ${message}`);
    }
  }

  async fetchCredential(zoneId: string): Promise<ZoneAclCredential> {
    const existing = await this.ledger.findByZoneId(zoneId);
    if (existing?.state === 'pending') {
      throw new NotFoundException(
        `The RedisCloud ACL credential for zone ${zoneId} is not ready; its provisioning has not finished`,
      );
    }
    const credential = await this.loadActiveCredential(zoneId);
    if (credential === null) {
      throw new NotFoundException(`No active RedisCloud ACL credential for zone ${zoneId}`);
    }

    this.logger.log(
      `RedisCloud ACL credential disclosed for zone ${zoneId} to operator ${this.ctx.userId} <${this.ctx.email}> via ${this.ctx.authType}`,
    );

    return credential;
  }

  /** Writes the zone's RedisCloud ACL credential as a `REDISCLOUD_ZONE_ACL` zone secret, get-or-create.
   * `no_credential` (not an error) covers an adopted zone, whose password boss never learned. */
  async ensureZoneSecret(zoneId: string, actor: PluginSecretActor): Promise<EnsureZoneSecretOutcome> {
    const credential = await this.loadActiveCredential(zoneId);
    if (credential === null) {
      return 'no_credential';
    }
    if (this.planned(`write the RedisCloud zone secret of zone ${zoneId}`)) return 'planned';
    const target = await this.resolveTarget();
    const written = await this.secrets.writeZoneSecret({
      zoneId,
      purpose: ZoneSecretPurpose.REDISCLOUD_ZONE_ACL,
      kind: DeviceSecretKind.USER,
      secret: {
        redis_url: spokeRedisUrl(target, zoneId, credential.password),
        prefix: zoneId,
        encryption_key: credential.encryptionKey,
      },
      ifAbsent: true,
      actor,
    });
    if (written.created) {
      this.logger.log(`Wrote the RedisCloud zone secret for zone ${zoneId} (v${written.version.version})`);
    }
    return written.created ? 'written' : 'unchanged';
  }

  private async loadActiveCredential(zoneId: string): Promise<ZoneAclCredential | null> {
    const existing = await this.ledger.findByZoneId(zoneId);
    if (
      !existing ||
      existing.state !== 'active' ||
      existing.wrappedPassword === null ||
      existing.wrappedEncKey === null
    ) {
      return null;
    }
    return {
      zoneId,
      userName: aclUserName(zoneId),
      password: unwrapSecret(this.config.kek, zoneId, 'password', existing.wrappedPassword),
      encryptionKey: unwrapSecret(this.config.kek, zoneId, 'encKey', existing.wrappedEncKey),
    };
  }
}
