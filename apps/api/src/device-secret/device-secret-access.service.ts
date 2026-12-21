import type { PluginSecretActor } from '@hydrahost/plugin-sdk';
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  forwardRef,
} from '@nestjs/common';
import {
  PersistedDeviceSecretPurposeSchema,
  StoredDeviceSecretPurposeSchema,
  contract,
  type PersistedDeviceSecretPurpose,
  type StoredDeviceSecretPurpose,
  type ZoneSnmpCredentialsRequest,
} from '@repo/api-client';
import {
  DeviceRole,
  DeviceSecretActorType,
  DeviceSecretAuditEventType,
  DeviceSecretKind,
  DeviceSecretPurpose,
  Prisma,
  type DeviceSecretAuditEvent,
  type ZoneSecretPurpose,
} from '@repo/database';
import { createPaginationConfig, paginateQuery, type ModelFieldPaths } from '@repo/database/pagination';
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { AuthType } from 'src/auth/identity-context';
import { ContextService, type PermissionIntentHandle } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { REDIS_CLIENT } from 'src/common/redis';
import { EventLogService } from 'src/event-log/event-log.service';
import type { EventLogMetadata } from 'src/event-log/event-log.types';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { ZctrlQueueService } from 'src/zctrl/queue/zctrl-queue.service';
import { ZoneCryptoConfig } from 'src/zone-crypto/zone-crypto.config';
import { ZONE_SNMP_PURPOSES, ZoneSecretService } from 'src/zone-secret/zone-secret.service';
import { ZONE_TELEMETRY_POLICY, type ZoneTelemetryPolicy } from 'src/zones/zone-telemetry-policy';
import { z } from 'zod';
import { DeviceSecretAtomPublisher, type DeletedZoneAtoms } from './device-secret-atom-publisher.service';
import { DeviceSecretAuditService, toAuditActor, type RevealTerminalEvent } from './device-secret-audit.service';
import {
  DeviceSecretService,
  SecretStorageUnavailableError,
  type DeviceSecretVersionMeta,
} from './device-secret.service';
import { resolveUserEmails } from './resolve-user-emails';
import { consumeRevealStash } from './reveal-stash.crypto';
import { REVEAL_REQUESTED_ZONE_KEY, SecretRevealLimitService } from './secret-reveal-limit.service';

type VersionMeta = z.infer<(typeof contract.listDeviceSecretVersions.responses)[200]>[number];
export type StoredVersionMeta = Omit<VersionMeta, 'purpose'> & { purpose: StoredDeviceSecretPurpose };

/** The user a delegated write or reveal is attributed to; audit rows name them, never the calling operator key. */
export type DelegatedSecretActor = PluginSecretActor;
type RevealStatus = z.infer<(typeof contract.getDeviceSecretRevealStatus.responses)[200]>;
type AuditListResponse = z.infer<(typeof contract.listDeviceSecretAuditEvents.responses)[200]>;
type AuditEventEntry = AuditListResponse['data'][number];
type AuditQuery = z.infer<typeof contract.listDeviceSecretAuditEvents.query>;

const SECRET_WRITTEN = { resource: 'device-secret', action: 'written', actionKey: 'device-secret.written' };
const REVEAL_REQUESTED = {
  resource: 'device-secret',
  action: 'reveal-requested',
  actionKey: 'device-secret.reveal-requested',
};
const SECRET_REVEALED = { resource: 'device-secret', action: 'revealed', actionKey: 'device-secret.revealed' };

export interface RevealRequestContext {
  grantId?: string;
  intent?: PermissionIntentHandle;
}

interface RevealCorrelation {
  purpose: DeviceSecretPurpose | null;
  kind: DeviceSecretKind | null;
  version: number | null;
}

const auditPaginationConfig = createPaginationConfig<ModelFieldPaths<DeviceSecretAuditEvent>>({
  searchableFields: ['requestId'],
  filterFields: {},
  sortableFields: { createdAt: 'createdAt' },
  defaultSort: [
    { field: 'createdAt', direction: 'desc' },
    { field: 'id', direction: 'desc' },
  ],
});

@Injectable()
export class DeviceSecretAccessService {
  constructor(
    private readonly deviceSecretService: DeviceSecretService,
    private readonly contextService: ContextService,
    private readonly prisma: PrismaClient,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Inject(forwardRef(() => ZctrlQueueService)) private readonly zctrlQueue: ZctrlQueueService,
    private readonly zoneCryptoConfig: ZoneCryptoConfig,
    private readonly audit: DeviceSecretAuditService,
    private readonly atomPublisher: DeviceSecretAtomPublisher,
    private readonly eventLog: EventLogService,
    @Inject(forwardRef(() => ZoneSecretService)) private readonly zoneSecretService: ZoneSecretService,
    @Inject(ZONE_TELEMETRY_POLICY) private readonly zoneTelemetryPolicy: ZoneTelemetryPolicy,
    private readonly revealLimit: SecretRevealLimitService,
    @Logger(DeviceSecretAccessService.name) private readonly logger: LoggerService,
  ) {}

  async listVersions(deviceId: string): Promise<VersionMeta[]> {
    this.assertInteractiveAdmin('Listing device secrets');
    const versions = await this.listVersionsFor(deviceId);
    // The hub's own routes list only the purposes they accept.
    return versions.flatMap((v) => {
      const purpose = PersistedDeviceSecretPurposeSchema.safeParse(v.purpose);
      return purpose.success ? [{ ...v, purpose: purpose.data }] : [];
    });
  }

  async listVersionsFor(deviceId: string): Promise<StoredVersionMeta[]> {
    await this.assertDeviceExists(deviceId);
    const rows = await this.deviceSecretService.listVersions(deviceId);
    const emails = await resolveUserEmails(
      this.prisma,
      rows.map((r) => r.createdById),
    );
    // DeviceSecretService.write never stores token purposes; the parse only narrows the row type.
    return rows.flatMap((r) => {
      const purpose = StoredDeviceSecretPurposeSchema.safeParse(r.purpose);
      if (!purpose.success) return [];
      return [
        {
          version: r.version,
          purpose: purpose.data,
          kind: r.kind,
          createdAt: r.createdAt.toISOString(),
          createdBy: emails.get(r.createdById) ?? r.createdById,
          invalidatedAt: r.invalidatedAt ? r.invalidatedAt.toISOString() : null,
        },
      ];
    });
  }

  async listAuditEvents(deviceId: string, query: AuditQuery): Promise<AuditListResponse> {
    this.assertInteractiveAdmin('Viewing the device-secret audit trail');
    await this.assertDeviceExists(deviceId);
    const page = await paginateQuery<Omit<AuditEventEntry, 'actorDisplay'>>(
      this.prisma.deviceSecretAuditEvent,
      query,
      auditPaginationConfig,
      {
        where: { deviceId },
        select: {
          id: true,
          deviceId: true,
          zoneId: true,
          event: true,
          purpose: true,
          kind: true,
          version: true,
          actorType: true,
          actor: true,
          requestId: true,
          createdAt: true,
        },
      },
    );

    const userIds = new Set<string>();
    const zctrlIds = new Set<string>();
    for (const row of page.data) {
      if (!row.actor) continue;
      if (row.actorType === DeviceSecretActorType.USER) userIds.add(row.actor);
      if (row.actorType === DeviceSecretActorType.BRIDGE) zctrlIds.add(row.actor);
    }
    const [emailByUserId, zoneNameById] = await Promise.all([
      resolveUserEmails(this.prisma, [...userIds]),
      this.resolveZoneNames([...zctrlIds]),
    ]);

    return {
      ...page,
      data: page.data.map((row) => {
        let actorDisplay: string | null = null;
        if (row.actor) {
          if (row.actorType === DeviceSecretActorType.USER) actorDisplay = emailByUserId.get(row.actor) ?? null;
          if (row.actorType === DeviceSecretActorType.BRIDGE) actorDisplay = zoneNameById.get(row.actor) ?? null;
        }
        return { ...row, actorDisplay };
      }),
    };
  }

  async write(
    deviceId: string,
    input: { purpose: PersistedDeviceSecretPurpose; kind: DeviceSecretKind; secret: Record<string, string> },
  ): Promise<VersionMeta> {
    const handle = this.assertInteractiveAdmin('Writing a device secret');
    const meta = await this.writeFor(this.sessionActor(), deviceId, input);
    await this.projectRevealEvent(SECRET_WRITTEN, deviceId, {
      outcome: 'SUCCEEDED',
      metadata: { purpose: input.purpose, version: meta.version },
      intent: handle,
    });
    return { ...meta, purpose: input.purpose };
  }

  /** No permission check: callers gate access (the hub route by session RBAC, the plugin seam by operator org). */
  async writeFor(
    actor: DelegatedSecretActor,
    deviceId: string,
    input: { purpose: StoredDeviceSecretPurpose; kind: DeviceSecretKind; secret: Record<string, string> },
  ): Promise<StoredVersionMeta> {
    await this.assertDeviceExists(deviceId);
    let meta: DeviceSecretVersionMeta;
    try {
      meta = await this.deviceSecretService.write(deviceId, input.purpose, input.kind, input.secret, actor.userId, {
        apiKeyId: actor.apiKeyId,
      });
    } catch (error) {
      if (error instanceof SecretStorageUnavailableError) {
        throw new ConflictException(`Cannot store secret: ${error.message}`);
      }
      throw error;
    }
    this.logger.log(
      `Device secret WRITTEN: device=${deviceId} ${input.purpose}/${input.kind} v${meta.version} ` +
        `actor=${actor.email} (${actor.userId})${actor.apiKeyId ? ` apiKey=${actor.apiKeyId}` : ''}`,
    );

    if (PersistedDeviceSecretPurposeSchema.safeParse(input.purpose).success) {
      await this.refreshAtom(deviceId, input.purpose, input.kind, actor.userId, meta.version);
    }

    return {
      version: meta.version,
      purpose: input.purpose,
      kind: meta.kind,
      createdAt: meta.createdAt.toISOString(),
      createdBy: actor.email,
      invalidatedAt: null,
    };
  }

  // The secret is already committed, so a Redis/DB failure here must degrade to a warning rather
  // than a 500 that would read as a failed write and invite a retry.
  private async refreshAtom(
    deviceId: string,
    purpose: DeviceSecretPurpose,
    kind: DeviceSecretKind,
    userId: string,
    version: number,
  ): Promise<void> {
    let unrefreshed: string | null = null;
    try {
      const published = await this.atomPublisher.publishCurrent(deviceId, purpose, kind, {
        type: DeviceSecretActorType.USER,
        id: userId,
      });
      if (!published.written) unrefreshed = published.reason ?? 'unknown';
    } catch (error) {
      unrefreshed = getErrorMessage(error);
    }
    if (unrefreshed !== null) {
      this.logger.warn(
        `Device secret v${version} written but its Redis atom was not refreshed ` +
          `(${unrefreshed}): device=${deviceId} ${purpose}/${kind} — ` +
          `the zone controller will keep using the previous credential until the atom updates`,
      );
    }
  }

  async requestReveal(
    deviceId: string,
    purpose: PersistedDeviceSecretPurpose,
    version: number,
  ): Promise<{ requestId: string; status: 'pending' }> {
    const intent = this.assertInteractiveAdmin('Revealing a device secret');
    return this.requestRevealFor(this.sessionActor(), deviceId, purpose, version, { intent });
  }

  /** No permission check: callers gate access (the hub route by session RBAC, the plugin seam by operator org). */
  async requestRevealFor(
    actor: DelegatedSecretActor,
    deviceId: string,
    purpose: StoredDeviceSecretPurpose,
    version: number,
    context?: RevealRequestContext,
  ): Promise<{ requestId: string; status: 'pending' }> {
    // Reject up front when hub crypto is dormant: the stash needs the hub key, so the reveal could never complete.
    if (this.zoneCryptoConfig.privateKey === null) {
      throw new ConflictException('Hub crypto is dormant (HYDRAOS_HUB_PRIVATE_KEY not set); cannot reveal a secret');
    }
    await this.assertDeviceExists(deviceId);
    const sealed = await this.deviceSecretService.getRevealableVersion(deviceId, purpose, version);
    if (sealed === 'missing') {
      throw new NotFoundException(`No ${purpose} secret version ${version} for device ${deviceId}`);
    }
    if (sealed === 'invalidated') {
      throw new ConflictException(
        `${purpose} secret version ${version} was sealed to a superseded zone key and cannot be revealed`,
      );
    }
    const requestId = randomUUID();
    this.logger.log(
      `Device secret REVEAL requested: device=${deviceId} ${purpose} v${version} request=${requestId} ` +
        `actor=${actor.email} (${actor.userId})${actor.apiKeyId ? ` apiKey=${actor.apiKeyId}` : ''}; ` +
        `sealed blob keyGen=${sealed.keyGen}`,
    );
    // Hard, not fail-soft: a reveal produces plaintext, so it must never proceed without a durable
    // request record. Mirrors sealEphemeral — a failed insert propagates and skips the enqueue.
    const decision = await this.prisma.$transaction(async (tx) => {
      const checked = await this.revealLimit.check(
        { actorUserId: actor.userId, deviceId, zoneId: sealed.zoneId, grantId: context?.grantId },
        tx,
      );
      if (checked.allowed) {
        await this.audit.record(
          {
            deviceId,
            event: DeviceSecretAuditEventType.REVEAL_REQUESTED,
            purpose,
            kind: sealed.kind,
            version,
            requestId,
            grantId: checked.grantId,
            actor: toAuditActor(actor),
            payload: {
              [REVEAL_REQUESTED_ZONE_KEY]: sealed.zoneId,
              keyGen: sealed.keyGen,
              ...(actor.apiKeyId ? { apiKeyId: actor.apiKeyId } : {}),
            },
          },
          tx,
        );
      }
      return checked;
    });
    if (decision.allowed === false) {
      await this.projectRevealEvent(REVEAL_REQUESTED, deviceId, {
        outcome: 'DENIED',
        metadata: {
          purpose,
          version,
          actorUserId: actor.userId,
          grantId: context?.grantId ?? null,
          devicesInWindow: decision.devicesInWindow,
          limit: decision.limit,
          windowMinutes: decision.windowMinutes,
        },
        errorCode: decision.reason,
        intent: context?.intent,
      });
      if (decision.reason === 'GRANT_INVALID') {
        throw new ForbiddenException('The bulk reveal grant is not valid for this actor and zone');
      }
      throw new HttpException(
        `Reveal limit reached: ${decision.limit} devices in ${decision.windowMinutes} minutes. A larger reveal needs an approved bulk grant.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    await this.zctrlQueue.enqueueSagaJob(
      sealed.zoneId,
      'secret_reveal',
      requestId,
      { request_id: requestId, device_id: deviceId, secret: sealed },
      deviceId,
    );
    await this.projectRevealEvent(REVEAL_REQUESTED, deviceId, {
      outcome: 'SUCCEEDED',
      metadata: {
        purpose,
        version,
        revealRequestId: requestId,
        phase: 'requested',
        actorUserId: actor.userId,
        grantId: decision.grantId,
        assertedByUserId: actor.assertedBy?.userId ?? null,
      },
      intent: context?.intent,
    });
    return { requestId, status: 'pending' };
  }

  async getRevealStatus(deviceId: string, requestId: string): Promise<RevealStatus> {
    const intent = this.assertInteractiveAdmin('Reading a device secret reveal');
    const actor = this.sessionActor();
    const requested = await this.findOwnRevealRequest(deviceId, requestId, actor.userId);
    return (await this.openReveal(deviceId, requestId, actor, requested.createdAt, intent)).status;
  }

  /** No permission check (see requestRevealFor). Only the actor who requested the reveal can read it. */
  async getRevealStatusFor(actor: DelegatedSecretActor, deviceId: string, requestId: string): Promise<RevealStatus> {
    const requested = await this.findOwnRevealRequest(deviceId, requestId, actor.userId);
    return (await this.openReveal(deviceId, requestId, actor, requested.createdAt)).status;
  }

  // Runs before any Redis access, so a foreign poll can never consume the requester's stash.
  private async findOwnRevealRequest(
    deviceId: string,
    requestId: string,
    userId: string,
  ): Promise<{ createdAt: Date }> {
    const requested = await this.prisma.deviceSecretAuditEvent.findFirst({
      where: { deviceId, requestId, event: DeviceSecretAuditEventType.REVEAL_REQUESTED },
      select: { actor: true, createdAt: true },
    });
    // Every operator-org caller shares one plugin channel, so the request id alone must not unlock the plaintext.
    if (!requested || requested.actor !== userId) {
      throw new NotFoundException('Reveal request not found');
    }
    return requested;
  }

  private async openReveal(
    deviceId: string,
    requestId: string,
    actor: DelegatedSecretActor,
    requestedAt: Date,
    intent?: PermissionIntentHandle,
  ): Promise<{ status: RevealStatus; correlated: RevealCorrelation | null }> {
    const hubPriv = this.zoneCryptoConfig.privateKey;
    if (hubPriv === null) {
      this.logger.error(`Cannot open reveal stash for ${requestId}: hub crypto dormant`);
      return { status: { status: 'unavailable', secret: null }, correlated: null };
    }
    const stash = await consumeRevealStash(this.redis, hubPriv, deviceId, requestId, requestedAt);
    if (stash.kind === 'pending') {
      return { status: { status: 'pending', secret: null }, correlated: null };
    }
    if (stash.kind === 'consumed') {
      return { status: { status: 'unavailable', secret: null }, correlated: null };
    }
    if (stash.kind === 'expired') {
      this.logger.warn(`Reveal ${deviceId}/${requestId} passed its deadline without a readable zone controller reply`);
      await this.failReveal(deviceId, requestId, actor, 'EXPIRED', 'REVEAL_EXPIRED', intent);
      return { status: { status: 'unavailable', secret: null }, correlated: null };
    }
    if (stash.kind === 'unreadable') {
      this.logger.error(`Unreadable reveal stash for ${deviceId}/${requestId}: ${getErrorMessage(stash.error)}`);
      await this.failReveal(deviceId, requestId, actor, 'STASH_UNREADABLE', 'STASH_UNREADABLE', intent);
      return { status: { status: 'unavailable', secret: null }, correlated: null };
    }
    // The stash is already getdel'd and successfully decrypted — audit correlation is bookkeeping
    // and must never drop the delivered secret, so it fails soft.
    const delivered = await this.recordRevealTerminal(
      deviceId,
      requestId,
      actor,
      DeviceSecretAuditEventType.REVEAL_DELIVERED,
    ).catch((error: unknown) => {
      this.logger.error(`Failed to record REVEAL_DELIVERED for ${deviceId}/${requestId}: ${getErrorMessage(error)}`);
      return null;
    });
    const correlated = delivered?.correlated ?? null;
    await this.projectRevealEvent(SECRET_REVEALED, deviceId, {
      outcome: 'SUCCEEDED',
      metadata: {
        purpose: correlated?.purpose ?? null,
        version: correlated?.version ?? null,
        revealRequestId: requestId,
        actorUserId: actor.userId,
        assertedByUserId: actor.assertedBy?.userId ?? null,
      },
      intent,
    });
    return { status: { status: 'ready', secret: stash.secret }, correlated };
  }

  // getdel already consumed an unreadable stash, so the REVEAL_REQUESTED is closed here; an audit failure never throws.
  private async failReveal(
    deviceId: string,
    requestId: string,
    actor: DelegatedSecretActor,
    cause: 'EXPIRED' | 'STASH_UNREADABLE',
    errorCode: 'REVEAL_EXPIRED' | 'STASH_UNREADABLE',
    intent?: PermissionIntentHandle,
  ): Promise<void> {
    const failed = await this.recordRevealTerminal(
      deviceId,
      requestId,
      actor,
      DeviceSecretAuditEventType.REVEAL_FAILED,
      { cause },
    ).catch((error: unknown) => {
      this.logger.error(`Failed to record REVEAL_FAILED for ${deviceId}/${requestId}: ${getErrorMessage(error)}`);
      return null;
    });
    if (failed !== null && !failed.written) return;
    const correlated = failed?.correlated ?? null;
    await this.projectRevealEvent(SECRET_REVEALED, deviceId, {
      outcome: 'FAILED',
      metadata: {
        purpose: correlated?.purpose ?? null,
        version: correlated?.version ?? null,
        revealRequestId: requestId,
        actorUserId: actor.userId,
        assertedByUserId: actor.assertedBy?.userId ?? null,
      },
      errorCode,
      intent,
    });
  }

  private async recordRevealTerminal(
    deviceId: string,
    requestId: string,
    actor: DelegatedSecretActor,
    event: RevealTerminalEvent,
    payload?: Prisma.InputJsonObject,
  ): Promise<{ correlated: RevealCorrelation | null; written: boolean }> {
    if (event === DeviceSecretAuditEventType.REVEAL_FAILED) {
      if (await this.audit.hasUserTerminalReveal({ deviceId }, requestId)) return { correlated: null, written: false };
    }
    const requested = await this.prisma.deviceSecretAuditEvent.findFirst({
      where: { deviceId, requestId, event: DeviceSecretAuditEventType.REVEAL_REQUESTED },
      orderBy: { createdAt: 'desc' },
      select: { purpose: true, kind: true, version: true },
    });
    if (!requested) {
      await this.audit.record({
        deviceId,
        event,
        requestId,
        actor: toAuditActor(actor),
        payload: { correlationMissing: true, ...payload },
      });
      return { correlated: null, written: true };
    }
    await this.audit.record({
      deviceId,
      event,
      purpose: requested.purpose,
      kind: requested.kind,
      version: requested.version,
      requestId,
      actor: toAuditActor(actor),
      ...(payload ? { payload } : {}),
    });
    return { correlated: requested, written: true };
  }

  /** Class C: neither this row nor its preferred DeviceSecretAuditEvent is guaranteed, so it supersedes
   *  the access intent only once the row lands — a failed insert must leave tier 2 to record the access. */
  private async projectRevealEvent(
    event: { resource: string; action: string; actionKey: string },
    deviceId: string,
    options: {
      outcome: 'SUCCEEDED' | 'FAILED' | 'DENIED';
      metadata: EventLogMetadata;
      errorCode?: string;
      intent?: PermissionIntentHandle;
    },
  ): Promise<void> {
    const { outcome, metadata, errorCode, intent } = options;
    try {
      await this.eventLog.record({
        organizationId: this.contextService.organizationId,
        tier: 'EVIDENCE',
        durability: 'MIRROR',
        ...event,
        ...this.contextService.actorFields(),
        ...this.contextService.requestFields(),
        targetId: deviceId,
        // No device name is loaded on any of these paths, and the reveal poll reads no device row at all.
        targetLabel: null,
        outcome,
        ...(errorCode === undefined ? {} : { errorCode }),
        requestId: this.contextService.requestId ?? null,
        metadata,
      });
    } catch (error) {
      this.logger.error(
        `Failed to project ${event.actionKey} for device ${deviceId}: ${getErrorMessage(error)} — ` +
          'the DeviceSecretAuditEvent row, if it landed, is the only record left',
      );
      return;
    }
    if (intent) this.contextService.finalizeIntents([intent]);
  }

  private sessionActor(): DelegatedSecretActor {
    const audit = this.contextService.buildAuditPayload();
    return { userId: this.contextService.userId, email: audit.triggeredByEmail };
  }

  /** Only for a soft-deleted zone: a live zone's atoms are its zone controllers' working set. */
  async withdrawDeletedZoneAtomsFor(zoneId: string, atoms: DeletedZoneAtoms): Promise<{ withdrawn: number }> {
    const zone = await this.prisma.zone.findUnique({ where: { id: zoneId }, select: { deletedAt: true } });
    if (zone?.deletedAt == null) throw new NotFoundException('Zone not found or not deleted');
    return { withdrawn: await this.atomPublisher.withdrawDeletedZone(zoneId, atoms) };
  }

  // saves the zone default for each chosen role; a device's own SNMP secret is never touched
  async writeZoneSnmpCredentials(
    zoneId: string,
    { roles, credentials }: ZoneSnmpCredentialsRequest,
  ): Promise<{ written: number; failed: string[] }> {
    if (!this.zoneTelemetryPolicy.hubTabEnabled()) throw new NotFoundException();
    this.assertInteractiveAdmin('Writing zone SNMP credentials');
    const zone = await this.prisma.zone.findUnique({ where: { id: zoneId, deletedAt: null }, select: { id: true } });
    if (!zone) throw new NotFoundException('Zone not found');

    const actor = this.sessionActor();
    let written = 0;
    const purposes: ZoneSecretPurpose[] = [...new Set(roles.flatMap((role) => ZONE_SNMP_PURPOSES[role] ?? []))];
    for (const purpose of purposes) {
      await this.zoneSecretService.writeFor(actor, zoneId, {
        purpose,
        kind: credentials.kind,
        secret: credentials.secret,
        ifAbsent: false,
      });
      written += await this.applyZoneSnmpDefault(zoneId, purpose, actor.userId);
    }
    // nothing is pushed per device any more, so no device can be left behind
    return { written, failed: [] };
  }

  /** Publishes the zone default atom and tells zone controllers which devices use it; returns that count. The row is
   * already committed, so a failure is logged, not thrown: the hourly reconcile republishes. */
  async applyZoneSnmpDefault(zoneId: string, purpose: ZoneSecretPurpose, userId: string): Promise<number> {
    let deviceIds: string[];
    try {
      const devices = await this.prisma.device.findMany({
        where: {
          zoneId,
          role: { in: Object.values(DeviceRole).filter((role) => ZONE_SNMP_PURPOSES[role] === purpose) },
          deletedAt: null,
          deviceSecrets: { none: { purpose: DeviceSecretPurpose.SNMP, invalidatedAt: null } },
        },
        select: { id: true },
      });
      deviceIds = devices.map(({ id }) => id);
    } catch (error) {
      this.logger.warn(
        `Zone SNMP default ${purpose} stored for zone ${zoneId} but not announced: ${getErrorMessage(error)}`,
      );
      return 0;
    }
    try {
      await this.zoneSecretService.publishSnmpDefaultAtom(zoneId, purpose, {
        type: DeviceSecretActorType.USER,
        id: userId,
      });
      // copies of the default the hub used to keep under each device's own keys would shadow nothing now, but go
      await this.atomPublisher.withdrawSnmp(zoneId, deviceIds);
      await this.atomPublisher.announceChanged(zoneId, deviceIds);
    } catch (error) {
      this.logger.warn(`Zone SNMP default ${purpose} publish failed for zone ${zoneId}: ${getErrorMessage(error)}`);
    }
    return deviceIds.length;
  }

  private async assertDeviceExists(deviceId: string): Promise<void> {
    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
      select: { id: true, deletedAt: true },
    });
    if (!device || device.deletedAt) throw new NotFoundException('Device not found');
  }

  private async resolveZoneNames(zoneIds: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(zoneIds)];
    if (unique.length === 0) return new Map();
    const zones = await this.prisma.zone.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } });
    return new Map(zones.map((zone) => [zone.id, zone.name]));
  }

  private assertInteractiveAdmin(operation: string): PermissionIntentHandle | undefined {
    const identity = this.contextService.identity;
    if (identity === undefined) {
      throw new ForbiddenException(`${operation} requires an authenticated admin session`);
    }
    if (identity.authType === AuthType.ApiKey) {
      throw new ForbiddenException(`${operation} requires an interactive admin session`);
    }
    return this.contextService.requirePermission('device-secret', 'access');
  }
}
