import { getPluginConfigToken, PLUGIN_PRISMA_CLIENT, type PluginSecretActor } from '@hydrahost/plugin-sdk';
import { Inject, Injectable } from '@nestjs/common';
import type { PrismaClient } from '@repo/database';
import { getErrorMessage } from '@repo/utils';

import type { ReconcileResult, RedisCloudZoneAclConfig, Run, ZoneAclDriftKind } from '../schemas';
import { RedisCloudDatabaseNotActiveError } from './rediscloud-api-client';
import { ZoneAclLedgerRepository } from './zone-acl-ledger.repository';
import type { LedgerRow } from './zone-acl-ledger.schemas';
import {
  isZoneAclRuleOutdated,
  ZoneAclProvisionerService,
  type ExistingZoneAcl,
  type ZoneAclProvisionTarget,
} from './zone-acl-provisioner.service';

const REDISCLOUD_ZONE_ACL_CONFIG_TOKEN = getPluginConfigToken('rediscloud-zone-acl');

function findDrift(
  ledger: LedgerRow[],
  existingAcls: Map<string, ExistingZoneAcl>,
  zoneId: string | undefined,
): { zoneId: string; kind: ZoneAclDriftKind }[] {
  const inScope = (id: string): boolean => zoneId === undefined || id === zoneId;
  const rows = new Map(ledger.map((row) => [row.zoneId, row]));
  const drift: { zoneId: string; kind: ZoneAclDriftKind }[] = [];
  for (const row of ledger) {
    if (!inScope(row.zoneId)) continue;
    const hasUser = existingAcls.get(row.zoneId)?.userId !== undefined;
    if (row.state === 'active' && !hasUser) drift.push({ zoneId: row.zoneId, kind: 'active_without_user' });
    if (row.state === 'torn_down' && hasUser) drift.push({ zoneId: row.zoneId, kind: 'torn_down_with_user' });
  }
  for (const [id, acl] of existingAcls) {
    if (inScope(id) && acl.userId !== undefined && !rows.has(id))
      drift.push({ zoneId: id, kind: 'user_without_ledger' });
  }
  return drift;
}

export type ReconcileProgress = Pick<Run, 'phase' | 'done' | 'total'>;

// Thrown instead of the normal result when a run is asked to stop (cancel, or the run service
// lost its lock); `partial` is what finished before the stop so the caller can still record it.
export class ReconcileStoppedError extends Error {
  constructor(
    message: string,
    readonly partial: ReconcileResult,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export interface ReconcileOptions {
  /** Limits the pass to one zone's provisioning; teardown of deleted zones only runs over every zone, so it is skipped. */
  zoneId?: string;
  onProgress?: (progress: ReconcileProgress) => Promise<void>;
  signal?: AbortSignal;
  /** Attributes the zone-secret write to a real identity; omitted skips the `secret` phase
   * entirely (the nightly cron and the `zone.registration-approved` path have no actor to supply). */
  actor?: PluginSecretActor;
}

@Injectable()
export class ZoneAclReconciler {
  constructor(
    @Inject(PLUGIN_PRISMA_CLIENT) private readonly db: PrismaClient,
    @Inject(ZoneAclProvisionerService) private readonly provisioner: ZoneAclProvisionerService,
    @Inject(ZoneAclLedgerRepository) private readonly repository: ZoneAclLedgerRepository,
    @Inject(REDISCLOUD_ZONE_ACL_CONFIG_TOKEN) private readonly config: RedisCloudZoneAclConfig,
  ) {}

  async reconcile(options: ReconcileOptions = {}): Promise<ReconcileResult> {
    const createdZoneIds: string[] = [];
    const adoptedZoneIds: string[] = [];
    const deactivatedZoneIds: string[] = [];
    const ruleUpdatedZoneIds: string[] = [];
    const onRuleUpdated = (zoneId: string): void => {
      ruleUpdatedZoneIds.push(zoneId);
    };
    const errors: { zoneId: string; message: string }[] = [];
    const drift: { zoneId: string; kind: ZoneAclDriftKind }[] = [];
    const result = (): ReconcileResult => ({
      createdZoneIds: [...createdZoneIds],
      adoptedZoneIds: [...adoptedZoneIds],
      deactivatedZoneIds: [...deactivatedZoneIds],
      ruleUpdatedZoneIds: [...ruleUpdatedZoneIds],
      mode: this.config.mode,
      errors: [...errors],
      drift: [...drift],
    });
    const stopIfAborted = (): void => {
      if (options.signal?.aborted) {
        throw new ReconcileStoppedError(getErrorMessage(options.signal.reason), result());
      }
    };
    const report = async (progress: ReconcileProgress): Promise<void> => {
      stopIfAborted();
      try {
        await options.onProgress?.(progress);
      } catch (error) {
        throw new ReconcileStoppedError(getErrorMessage(error), result(), { cause: error });
      }
    };

    // Once blocked, skip every remaining zone without another call instead of repeating the wait.
    let databaseBlocked: string | null = null;
    const changeAcl = async (zoneId: string, change: () => Promise<void>): Promise<void> => {
      if (databaseBlocked !== null) {
        errors.push({ zoneId, message: databaseBlocked });
        return;
      }
      try {
        await change();
      } catch (error) {
        stopIfAborted();
        const message = getErrorMessage(error);
        if (error instanceof RedisCloudDatabaseNotActiveError) {
          databaseBlocked = `Skipped: ${message}`;
        }
        errors.push({ zoneId, message });
      }
    };

    const zones = await this.db.zone.findMany({
      where: {
        deletedAt: null,
        approvalState: 'APPROVED',
        organization: { suspendedAt: null },
        ...(options.zoneId ? { id: options.zoneId } : {}),
      },
      select: { id: true },
    });
    const activeZoneIds = new Set(zones.map((zone) => zone.id));
    const registeredZoneIds = new Set(
      (await this.db.zoneRegistrationToken.findMany({ select: { zoneId: true }, distinct: ['zoneId'] })).map(
        (token) => token.zoneId,
      ),
    );

    const ledger = await this.repository.listAll();
    const alreadyActive = new Set(ledger.filter((row) => row.state === 'active').map((row) => row.zoneId));
    const tracked = ledger.filter((row) => row.state !== 'torn_down').map((row) => row.zoneId);

    const pendingZones = zones.filter((zone) => registeredZoneIds.has(zone.id) && !alreadyActive.has(zone.id));
    await report({ phase: 'provision', done: 0, total: pendingZones.length });

    let target: ZoneAclProvisionTarget | null = null;
    if (pendingZones.length > 0) {
      try {
        target = await this.provisioner.resolveTarget();
      } catch (error) {
        const message = getErrorMessage(error);
        for (const zone of pendingZones) errors.push({ zoneId: zone.id, message });
      }
    }

    const existingAcls: Map<string, ExistingZoneAcl> | null =
      pendingZones.length > 0 && target === null
        ? null
        : await this.provisioner.listExistingZoneAcls().catch((error: unknown) => {
            const message = getErrorMessage(error);
            for (const zone of pendingZones) errors.push({ zoneId: zone.id, message });
            if (pendingZones.length === 0) {
              errors.push({
                zoneId: options.zoneId ?? '*',
                message: `Could not list RedisCloud ACLs for drift: ${message}`,
              });
            }
            return null;
          });

    if (existingAcls !== null) {
      drift.push(...findDrift(ledger, existingAcls, options.zoneId));
      const isOutdated = (zone: { id: string }): boolean => isZoneAclRuleOutdated(zone.id, existingAcls.get(zone.id));
      // provisionZone returns early for an active zone, so its outdated rule is rewritten here; a pending zone's is
      // rewritten inside provisionZone. No zone is handled twice.
      const outdatedActiveZones = zones.filter((zone) => alreadyActive.has(zone.id) && isOutdated(zone));
      for (const zone of [...outdatedActiveZones, ...pendingZones.filter(isOutdated)]) {
        drift.push({ zoneId: zone.id, kind: 'rule_outdated' });
      }
      const total = outdatedActiveZones.length + pendingZones.length;
      let done = 0;
      for (const zone of outdatedActiveZones) {
        await changeAcl(zone.id, () =>
          this.provisioner.updateOutdatedRule(zone.id, existingAcls.get(zone.id), options.signal, onRuleUpdated),
        );
        done += 1;
        await report({ phase: 'provision', done, total });
      }
      for (const zone of pendingZones) {
        await changeAcl(zone.id, async () => {
          const outcome = await this.provisioner.provisionZone(
            zone.id,
            existingAcls.get(zone.id),
            options.signal,
            onRuleUpdated,
          );
          if (outcome === 'created') createdZoneIds.push(zone.id);
          if (outcome === 'adopted') adoptedZoneIds.push(zone.id);
        });
        done += 1;
        await report({ phase: 'provision', done, total });
      }
    }

    // Every live zone in scope (a real backfill, not just this pass — ensureZoneSecret is
    // get-or-create), only with an actor; `no_credential` (e.g. adopted) is not an error.
    if (options.actor !== undefined) {
      const actor = options.actor;
      // `zones`/`activeZoneIds` are already scoped to options.zoneId by the query above.
      const secretZoneIds = [...activeZoneIds];
      await report({ phase: 'secret', done: 0, total: secretZoneIds.length });
      for (const [index, zoneId] of secretZoneIds.entries()) {
        await changeAcl(zoneId, () => this.provisioner.ensureZoneSecret(zoneId, actor).then(() => undefined));
        await report({ phase: 'secret', done: index + 1, total: secretZoneIds.length });
      }
    }

    if (!options.zoneId) {
      const goneZoneIds = tracked.filter((zoneId) => !activeZoneIds.has(zoneId));
      await report({ phase: 'teardown', done: 0, total: goneZoneIds.length });
      for (const [index, zoneId] of goneZoneIds.entries()) {
        await changeAcl(zoneId, async () => {
          await this.provisioner.deactivateZone(zoneId, options.signal);
          deactivatedZoneIds.push(zoneId);
        });
        await report({ phase: 'teardown', done: index + 1, total: goneZoneIds.length });
      }
    }

    return result();
  }
}
