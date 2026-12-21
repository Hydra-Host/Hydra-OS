import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  forwardRef,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ZONE_SNMP_DEFAULT_PURPOSES } from '@repo/api-client';
import {
  DeviceRole,
  DeviceSecretActorType,
  DeviceSecretAuditEventType,
  DeviceSecretKind,
  Prisma,
  ZoneSecretPurpose,
} from '@repo/database';
import { zoneSnmpDefaultKey } from '@repo/monitoring-common';
import { Redis } from 'ioredis';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { ConfigAtomWriter, REDIS_CLIENT, TTL_DEVICE_SECRET_SECONDS } from 'src/common/redis';
import type { DelegatedSecretActor } from 'src/device-secret/device-secret-access.service';
import { DeviceSecretAtomSchema, type DeviceSecretAtom } from 'src/device-secret/device-secret-atom.schema';
import {
  DeviceSecretAuditService,
  toAuditActor,
  type DeviceSecretActor,
  type RevealTerminalEvent,
} from 'src/device-secret/device-secret-audit.service';
import { sealDeviceSecret } from 'src/device-secret/device-secret.crypto';
import { resolveUserEmails } from 'src/device-secret/resolve-user-emails';
import { consumeRevealStash } from 'src/device-secret/reveal-stash.crypto';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { ZctrlQueueService } from 'src/zctrl/queue/zctrl-queue.service';
import { ZoneCryptoConfig } from 'src/zone-crypto/zone-crypto.config';
import { ZoneCryptoRepository } from 'src/zone-crypto/zone-crypto.repository';
import { zoneSecretAadDeviceId } from './zone-secret-aad';

type RevealStatus =
  | { status: 'pending'; secret: null }
  | { status: 'ready'; secret: Record<string, string> }
  | { status: 'unavailable'; secret: null };

export interface ZoneSecretVersion {
  version: number;
  purpose: ZoneSecretPurpose;
  kind: DeviceSecretKind;
  createdAt: string;
  createdBy: string;
  invalidatedAt: string | null;
}

const VERSION_META_SELECT = {
  version: true,
  purpose: true,
  kind: true,
  createdAt: true,
  createdById: true,
  invalidatedAt: true,
} satisfies Prisma.ZoneSecretSelect;

type VersionRow = Prisma.ZoneSecretGetPayload<{ select: typeof VERSION_META_SELECT }>;

export const ZONE_SNMP_PURPOSES: Partial<Record<DeviceRole, ZoneSecretPurpose>> = ZONE_SNMP_DEFAULT_PURPOSES;

// Callers gate access (the plugin seam admits only the operator org). Only the SNMP defaults reach a zone controller, as one zone atom per purpose.
@Injectable()
export class ZoneSecretService implements OnApplicationBootstrap {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly zoneCryptoConfig: ZoneCryptoConfig,
    private readonly zoneCryptoRepository: ZoneCryptoRepository,
    private readonly audit: DeviceSecretAuditService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Inject(forwardRef(() => ZctrlQueueService)) private readonly zctrlQueue: ZctrlQueueService,
    @Logger(ZoneSecretService.name) private readonly logger: LoggerService,
    private readonly atomWriter: ConfigAtomWriter,
  ) {}

  /** `ifAbsent` returns the newest live current-generation version of the purpose (any kind) instead of writing. */
  async writeFor(
    actor: DelegatedSecretActor,
    zoneId: string,
    input: { purpose: ZoneSecretPurpose; kind: DeviceSecretKind; secret: Record<string, string>; ifAbsent: boolean },
  ): Promise<{ created: boolean; version: ZoneSecretVersion }> {
    await this.assertZoneExists(zoneId);
    const hubPriv = this.zoneCryptoConfig.privateKey;
    if (hubPriv === null) {
      throw new ConflictException('Cannot store secret: hub crypto dormant (HYDRAOS_HUB_PRIVATE_KEY not set)');
    }
    if (!(await this.zoneCryptoRepository.findEnrollmentByZoneId(zoneId))) {
      throw this.notEnrolled(zoneId);
    }

    // Same lock, re-read, seal, version and audit order as DeviceSecretService.write; change the two together.
    // Serialised per (zone, purpose) so versions are contiguous and racing `ifAbsent` writes create one version.
    const { row, created } = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`zone_secret:${zoneId}:${input.purpose}`}))`;
      // FOR SHARE makes a concurrent re-key wait for this commit, so its invalidation sweep sees the new row.
      const [enrollment] = await tx.$queryRaw<{ id: string; zonePub: Uint8Array; generation: number }[]>`
        SELECT "id", "zonePub", "generation" FROM "ZoneEnrollment" WHERE "zoneId" = ${zoneId} FOR SHARE`;
      if (!enrollment) throw this.notEnrolled(zoneId);
      if (input.ifAbsent) {
        const live = await tx.zoneSecret.findFirst({
          where: { zoneId, purpose: input.purpose, invalidatedAt: null, keyGen: enrollment.generation },
          orderBy: { version: 'desc' },
          select: VERSION_META_SELECT,
        });
        if (live) return { row: live, created: false };
      }
      const sealed = sealDeviceSecret(
        hubPriv,
        Buffer.from(enrollment.zonePub),
        Buffer.from(JSON.stringify(input.secret), 'utf8'),
        {
          zoneId,
          zoneKeyId: enrollment.id,
          deviceId: zoneSecretAadDeviceId(zoneId),
          purpose: input.purpose,
          kind: input.kind,
          keyGen: enrollment.generation,
        },
      );
      const latest = await tx.zoneSecret.findFirst({
        where: { zoneId, purpose: input.purpose },
        orderBy: { version: 'desc' },
        select: { version: true },
      });
      const version = (latest?.version ?? 0) + 1;
      const createdRow = await tx.zoneSecret.create({
        data: {
          zoneId,
          purpose: input.purpose,
          kind: input.kind,
          version,
          ephPub: sealed.ephPub,
          ciphertext: sealed.ciphertext,
          tag: sealed.tag,
          zoneKeyId: enrollment.id,
          keyGen: enrollment.generation,
          createdById: actor.userId,
        },
        select: VERSION_META_SELECT,
      });
      await this.audit.record(
        {
          zoneId,
          event: latest ? DeviceSecretAuditEventType.UPDATE : DeviceSecretAuditEventType.WRITE,
          zoneSecretPurpose: input.purpose,
          kind: input.kind,
          version,
          actor: { type: DeviceSecretActorType.USER, id: actor.userId },
          payload: { keyGen: enrollment.generation, ...(actor.apiKeyId ? { apiKeyId: actor.apiKeyId } : {}) },
        },
        tx,
      );
      return { row: createdRow, created: true };
    });

    this.logger.log(
      `Zone secret ${created ? 'WRITTEN' : 'REUSED'}: zone=${zoneId} ${row.purpose}/${row.kind} v${row.version} ` +
        `actor=${actor.email} (${actor.userId})${actor.apiKeyId ? ` apiKey=${actor.apiKeyId}` : ''}`,
    );
    const emails = created
      ? new Map([[actor.userId, actor.email]])
      : await resolveUserEmails(this.prisma, [row.createdById]);
    return { created, version: toVersion(row, emails) };
  }

  /** Marks stale-key versions invalidated first, so the list reflects a re-keyed zone immediately. */
  async listVersionsFor(zoneId: string): Promise<ZoneSecretVersion[]> {
    await this.assertZoneExists(zoneId);
    await this.invalidateStale(zoneId);
    const rows = await this.prisma.zoneSecret.findMany({
      where: { zoneId },
      orderBy: [{ purpose: 'asc' }, { version: 'desc' }],
      select: VERSION_META_SELECT,
    });
    const emails = await resolveUserEmails(
      this.prisma,
      rows.map((row) => row.createdById),
    );
    return rows.map((row) => toVersion(row, emails));
  }

  /** Makes the zone's `config:snmp-default:<purpose>` atom match the newest live default, or withdraws it when
   * there is none. Writes only on a difference and audits only what it wrote. */
  async publishSnmpDefaultAtom(
    zoneId: string,
    purpose: ZoneSecretPurpose,
    actor: DeviceSecretActor,
  ): Promise<'written' | 'withdrawn' | 'unchanged'> {
    await this.invalidateStale(zoneId);
    const row = await this.prisma.zoneSecret.findFirst({
      where: { zoneId, purpose, invalidatedAt: null },
      orderBy: { version: 'desc' },
    });
    const key = zoneSnmpDefaultKey(purpose);
    let current: DeviceSecretAtom | null = null;
    try {
      current = await this.atomWriter.readAtom(zoneId, key, DeviceSecretAtomSchema);
    } catch {
      // an unreadable atom is rewritten or withdrawn below, like a missing one
    }
    if (!row) {
      if (current === null) return 'unchanged';
      await this.atomWriter.delKey(zoneId, key);
      return 'withdrawn';
    }
    const value: DeviceSecretAtom = DeviceSecretAtomSchema.parse({
      zoneId: row.zoneId,
      zoneKeyId: row.zoneKeyId,
      deviceId: zoneSecretAadDeviceId(row.zoneId),
      purpose,
      kind: row.kind,
      keyGen: row.keyGen,
      ephPub: Buffer.from(row.ephPub).toString('base64'),
      ciphertext: Buffer.from(row.ciphertext).toString('base64'),
      tag: Buffer.from(row.tag).toString('base64'),
    });
    if (current !== null && JSON.stringify(current) === JSON.stringify(value)) return 'unchanged';
    const result = await this.atomWriter.writeAtomJson(
      zoneId,
      key,
      value,
      DeviceSecretAtomSchema,
      TTL_DEVICE_SECRET_SECONDS,
      { request_id: null },
    );
    // a refused write lost to a newer envelope, which carries this default or a later one: nothing was dispatched
    if (!result.written) return 'unchanged';
    await this.audit.record({
      zoneId: row.zoneId,
      event: DeviceSecretAuditEventType.DISPATCH,
      zoneSecretPurpose: purpose,
      kind: row.kind,
      version: row.version,
      actor,
      payload: { keyGen: row.keyGen },
    });
    return 'written';
  }

  onApplicationBootstrap(): void {
    void this.reconcileSnmpDefaultAtoms();
  }

  // a default whose publish failed, an atom lost from redis, or one a zone re-key invalidated; never rejects.
  // No announcement follows: a zone controller notices the difference on its backstop re-read.
  @Cron(CronExpression.EVERY_HOUR, { name: 'zone-snmp-default-reconciler' })
  async reconcileSnmpDefaultAtoms(): Promise<void> {
    try {
      const pairs = await this.prisma.zoneSecret.findMany({
        where: { purpose: { in: [...new Set(Object.values(ZONE_SNMP_PURPOSES))] } },
        distinct: ['zoneId', 'purpose'],
        select: { zoneId: true, purpose: true },
      });
      let corrected = 0;
      for (const { zoneId, purpose } of pairs) {
        const outcome = await this.publishSnmpDefaultAtom(zoneId, purpose, {
          type: DeviceSecretActorType.SYSTEM,
          id: 'zone-snmp-default-reconciler',
        });
        if (outcome !== 'unchanged') corrected += 1;
      }
      if (corrected > 0) this.logger.log(`zone SNMP default reconcile corrected ${corrected} atom(s)`);
    } catch (error) {
      this.logger.warn(`zone SNMP default reconcile failed: ${getErrorMessage(error)}`);
    }
  }

  // Flips only rows still live and audits only what it flipped, so concurrent lists never double-audit a row.
  private async invalidateStale(zoneId: string): Promise<void> {
    const enrollment = await this.zoneCryptoRepository.findEnrollmentByZoneId(zoneId);
    const live = await this.prisma.zoneSecret.findMany({
      where: { zoneId, invalidatedAt: null },
      select: { id: true, purpose: true, kind: true, version: true, keyGen: true },
    });
    const stale = live.filter((row) => row.keyGen !== enrollment?.generation);
    if (stale.length === 0) return;
    const flipped = await this.prisma.$transaction(async (tx) => {
      const ids = (
        await tx.zoneSecret.updateManyAndReturn({
          where: { id: { in: stale.map((row) => row.id) }, invalidatedAt: null },
          data: { invalidatedAt: new Date() },
          select: { id: true },
        })
      ).map((row) => row.id);
      for (const row of stale.filter((candidate) => ids.includes(candidate.id))) {
        await this.audit.record(
          {
            zoneId,
            event: DeviceSecretAuditEventType.INVALIDATED,
            zoneSecretPurpose: row.purpose,
            kind: row.kind,
            version: row.version,
            actor: { type: DeviceSecretActorType.SYSTEM, id: null },
            payload: {
              cause: 'STALE_ZONE_KEY',
              sealedKeyGen: row.keyGen,
              currentKeyGen: enrollment?.generation ?? null,
            },
          },
          tx,
        );
      }
      return ids.length;
    });
    if (flipped > 0) {
      this.logger.warn(`Invalidated ${flipped} stale-key zone secret(s) for zone ${zoneId} (zone re-keyed)`);
    }
  }

  /** Queues the version to the zone controller to open; poll getRevealStatusFor with the returned id. */
  async requestRevealFor(
    actor: DelegatedSecretActor,
    zoneId: string,
    purpose: ZoneSecretPurpose,
    version: number,
  ): Promise<{ requestId: string; status: 'pending' }> {
    // The stash needs the hub key, so a reveal could never complete while crypto is dormant.
    if (this.zoneCryptoConfig.privateKey === null) {
      throw new ConflictException('Hub crypto is dormant (HYDRAOS_HUB_PRIVATE_KEY not set); cannot reveal a secret');
    }
    await this.assertZoneExists(zoneId);
    const row = await this.prisma.zoneSecret.findUnique({
      where: { zoneId_purpose_version: { zoneId, purpose, version } },
    });
    if (!row) throw new NotFoundException(`No ${purpose} secret version ${version} for zone ${zoneId}`);
    const enrollment = await this.zoneCryptoRepository.findEnrollmentByZoneId(zoneId);
    if (!enrollment) throw this.notEnrolled(zoneId);
    if (row.invalidatedAt !== null || row.keyGen !== enrollment.generation) {
      await this.invalidateStale(zoneId);
      throw new ConflictException(
        `${purpose} secret version ${version} was sealed to a superseded zone key and cannot be revealed`,
      );
    }
    const aadDeviceId = zoneSecretAadDeviceId(zoneId);
    const envelope = {
      zoneId,
      zoneKeyId: row.zoneKeyId,
      deviceId: aadDeviceId,
      purpose,
      kind: row.kind,
      keyGen: row.keyGen,
      ephPub: Buffer.from(row.ephPub).toString('base64'),
      ciphertext: Buffer.from(row.ciphertext).toString('base64'),
      tag: Buffer.from(row.tag).toString('base64'),
    };
    const requestId = randomUUID();
    this.logger.log(
      `Zone secret REVEAL requested: zone=${zoneId} ${purpose} v${version} request=${requestId} ` +
        `actor=${actor.email} (${actor.userId})${actor.apiKeyId ? ` apiKey=${actor.apiKeyId}` : ''}`,
    );
    // Hard, not fail-soft: a reveal produces plaintext, so it must never proceed without a durable request record.
    await this.prisma.$transaction((tx) =>
      this.audit.record(
        {
          zoneId,
          event: DeviceSecretAuditEventType.REVEAL_REQUESTED,
          zoneSecretPurpose: purpose,
          kind: row.kind,
          version,
          requestId,
          actor: toAuditActor(actor),
          payload: { keyGen: row.keyGen, ...(actor.apiKeyId ? { apiKeyId: actor.apiKeyId } : {}) },
        },
        tx,
      ),
    );
    await this.zctrlQueue.enqueueSagaJob(
      zoneId,
      'secret_reveal',
      requestId,
      { request_id: requestId, device_id: aadDeviceId, secret: envelope },
      aadDeviceId,
    );
    return { requestId, status: 'pending' };
  }

  async getRevealStatusFor(actor: DelegatedSecretActor, zoneId: string, requestId: string): Promise<RevealStatus> {
    const requested = await this.prisma.deviceSecretAuditEvent.findFirst({
      where: { zoneId, requestId, event: DeviceSecretAuditEventType.REVEAL_REQUESTED },
      select: { actor: true, zoneSecretPurpose: true, kind: true, version: true, createdAt: true },
    });
    // Every operator-org caller shares one plugin channel, so the request id alone must not unlock the plaintext.
    if (!requested?.zoneSecretPurpose || requested.actor !== actor.userId) {
      throw new NotFoundException('Reveal request not found');
    }
    const hubPriv = this.zoneCryptoConfig.privateKey;
    if (hubPriv === null) {
      this.logger.error(`Cannot open reveal stash for ${requestId}: hub crypto dormant`);
      return { status: 'unavailable', secret: null };
    }
    const stash = await consumeRevealStash(
      this.redis,
      hubPriv,
      zoneSecretAadDeviceId(zoneId),
      requestId,
      requested.createdAt,
    );
    if (stash.kind === 'pending') return { status: 'pending', secret: null };
    if (stash.kind === 'consumed') return { status: 'unavailable', secret: null };

    const record = (event: RevealTerminalEvent, extra?: Prisma.InputJsonObject) =>
      this.audit.record({
        zoneId,
        event,
        zoneSecretPurpose: requested.zoneSecretPurpose,
        kind: requested.kind,
        version: requested.version,
        requestId,
        actor: toAuditActor(actor),
        ...(extra ? { payload: extra } : {}),
      });
    const fail = async (cause: 'EXPIRED' | 'STASH_UNREADABLE') => {
      try {
        if (!(await this.audit.hasUserTerminalReveal({ zoneId }, requestId))) {
          await record(DeviceSecretAuditEventType.REVEAL_FAILED, { cause });
        }
      } catch (error) {
        this.logger.error(`Failed to record REVEAL_FAILED for zone ${zoneId}/${requestId}: ${getErrorMessage(error)}`);
      }
    };
    if (stash.kind === 'expired') {
      this.logger.warn(
        `Zone reveal ${zoneId}/${requestId} passed its deadline without a readable zone controller reply`,
      );
      await fail('EXPIRED');
      return { status: 'unavailable', secret: null };
    }
    if (stash.kind === 'unreadable') {
      this.logger.error(`Unreadable reveal stash for zone ${zoneId}/${requestId}: ${getErrorMessage(stash.error)}`);
      await fail('STASH_UNREADABLE');
      return { status: 'unavailable', secret: null };
    }
    // DeviceSecretAuditService.record without a tx fails soft, so audit bookkeeping never drops the delivered secret.
    await record(DeviceSecretAuditEventType.REVEAL_DELIVERED);
    return { status: 'ready', secret: stash.secret };
  }

  private async assertZoneExists(zoneId: string): Promise<void> {
    const zone = await this.prisma.zone.findUnique({ where: { id: zoneId }, select: { id: true, deletedAt: true } });
    if (!zone || zone.deletedAt) throw new NotFoundException('Zone not found');
  }

  private notEnrolled(zoneId: string): ConflictException {
    return new ConflictException(`Cannot store secret: zone ${zoneId} is not enrolled; cannot seal a secret to it`);
  }
}

function toVersion(row: VersionRow, emails: Map<string, string>): ZoneSecretVersion {
  return {
    version: row.version,
    purpose: row.purpose,
    kind: row.kind,
    createdAt: row.createdAt.toISOString(),
    createdBy: emails.get(row.createdById) ?? row.createdById,
    invalidatedAt: row.invalidatedAt ? row.invalidatedAt.toISOString() : null,
  };
}
