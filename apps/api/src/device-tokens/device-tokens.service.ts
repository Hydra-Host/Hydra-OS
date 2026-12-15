import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { API_PREFIX } from '@repo/api-client';
import {
  DeviceSecretActorType,
  DeviceSecretKind,
  DeviceSecretPurpose,
  DeviceTokenAuditEventType,
  DeviceTokenContext,
  DeviceTokenRevocationReason,
  DeviceTokenStatus,
  Prisma,
} from '@repo/database';
import { getTelemetryMeter } from '@repo/telemetry';
import type Redis from 'ioredis';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { ConfigAtomWriter, REDIS_CLIENT, serverToken } from 'src/common/redis';
import { REDIS_KEYS } from 'src/common/redis/redis-keys';
import { DeviceSecretAtomSchema } from 'src/device-secret/device-secret-atom.schema';
import { DeviceSecretService } from 'src/device-secret/device-secret.service';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { displayIdFromHash, generateDeviceTokenPlaintext, hashDeviceToken } from './device-token.crypto';
import { DeviceTokenRecord } from './device-token.record';
import type {
  DeploymentOsTokenMaterial,
  DeviceIdentityContext,
  HydraOsLiveTokenMaterial,
  IssuedDeviceToken,
} from './device-tokens.types';
import { ServerTokenSchema } from './server-token-atom.schema';

const DEFAULT_HYDRAOS_LIVE_TTL_SECONDS = 24 * 60 * 60;
const LIVE_STATUSES: DeviceTokenStatus[] = [DeviceTokenStatus.ACTIVE, DeviceTokenStatus.PENDING];
const SERVER_TOKEN_ATOM_TTL_SECONDS = 24 * 60 * 60;
const LAST_USED_THROTTLE_SECONDS = 60;

const verifiedTokenInclude = {
  device: {
    select: {
      id: true,
      supplierId: true,
      zoneId: true,
      systemUuid: true,
    },
  },
} satisfies Prisma.DeviceTokenInclude;

type VerifiedDeviceToken = Prisma.DeviceTokenGetPayload<{ include: typeof verifiedTokenInclude }>;
type DeploymentOsIssueArgs = {
  context: typeof DeviceTokenContext.DEPLOYMENT_OS;
  deviceId: string;
  deploymentId: string | null;
  jobId: string | null;
  expiresAt: null;
  issuedBy: string | null;
  revokeExistingReason: DeviceTokenRevocationReason;
};
type HydraOsLiveIssueArgs = {
  context: typeof DeviceTokenContext.BROKKR_LIVE;
  deviceId: string;
  deploymentId: null;
  jobId: null;
  expiresAt: Date;
  issuedBy: string | null;
  revokeExistingReason: DeviceTokenRevocationReason;
};
type IssueTokenArgs = DeploymentOsIssueArgs | HydraOsLiveIssueArgs;
type RevokedPublishedAuthMaterial = {
  deviceId: string;
  context: DeviceTokenContext;
};
type LockedTokenRow = { id: string; status: DeviceTokenStatus; jobId: string | null };

@Injectable()
export class DeviceTokensService {
  private readonly pepper: string;
  // Labelled by route only: never the IP or token id, to keep cardinality bounded.
  private readonly unknownTokens = getTelemetryMeter('brokkr-hub').createCounter('brokkr.device_token.unknown', {
    description: 'Bearer auth attempts with a device token that matches no row, by route',
  });

  constructor(
    private readonly prisma: PrismaClient,
    private readonly configService: ConfigService,
    private readonly contextService: ContextService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly atomWriter: ConfigAtomWriter,
    private readonly deviceSecretService: DeviceSecretService,
    @Logger(DeviceTokensService.name) private readonly logger: LoggerService,
  ) {
    // Dedicated pepper only — no BETTER_AUTH_SECRET fallback; fail closed at init if unset/blank.
    const pepper = this.configService.getOrThrow<string>('DEVICE_TOKEN_PEPPER');
    if (pepper.trim().length === 0) {
      throw new Error('DEVICE_TOKEN_PEPPER must be a non-empty secret');
    }
    this.pepper = pepper;
  }

  /**
   * Mints a PENDING token; the device's ACTIVE token stays valid until {@link promotePending} supersedes it.
   * `jobId` binds it to a provision plan for promotion at deploy_os; null leaves first use as the only promotion.
   */
  async issueDeploymentOsToken(args: {
    deviceId: string;
    deploymentId?: string | null;
    jobId?: string | null;
    issuedBy?: string | null;
  }): Promise<IssuedDeviceToken<DeploymentOsTokenMaterial>> {
    return this.issueToken({
      context: DeviceTokenContext.DEPLOYMENT_OS,
      deviceId: args.deviceId,
      deploymentId: args.deploymentId ?? null,
      jobId: args.jobId ?? null,
      expiresAt: null,
      issuedBy: args.issuedBy ?? this.currentActor(),
      revokeExistingReason: DeviceTokenRevocationReason.REPROVISION,
    });
  }

  async issueHydraOsLiveToken(args: {
    deviceId: string;
    issuedBy?: string | null;
    revokeExistingReason?: DeviceTokenRevocationReason;
  }): Promise<IssuedDeviceToken<HydraOsLiveTokenMaterial>> {
    return this.issueToken({
      context: DeviceTokenContext.BROKKR_LIVE,
      deviceId: args.deviceId,
      deploymentId: null,
      jobId: null,
      expiresAt: this.expiresIn(this.getHydraOsLiveTtlSeconds()),
      issuedBy: args.issuedBy ?? this.currentActor(),
      revokeExistingReason: args.revokeExistingReason ?? DeviceTokenRevocationReason.ROTATION,
    });
  }

  async ensureLiveToken(deviceId: string): Promise<IssuedDeviceToken<HydraOsLiveTokenMaterial>> {
    const existing = await DeviceTokenRecord.findActiveByContext({
      deviceId,
      context: DeviceTokenContext.BROKKR_LIVE,
      deploymentId: null,
    });
    if (existing) {
      return {
        tokenId: existing.id,
        displayId: existing.data.displayId,
        plaintext: null,
        material: null,
        reused: true,
      };
    }

    const issued = await this.issueHydraOsLiveToken({ deviceId, issuedBy: 'system' });
    return { ...issued, reused: false };
  }

  async rotateHydraOsLiveToken(deviceId: string): Promise<IssuedDeviceToken<HydraOsLiveTokenMaterial>> {
    const issued = await this.issueHydraOsLiveToken({
      deviceId,
      issuedBy: `device:${deviceId}`,
      revokeExistingReason: DeviceTokenRevocationReason.ROTATION,
    });
    return { ...issued, reused: false };
  }

  async publishHydraOsLiveTokenMaterial(args: {
    deviceId: string;
    material: HydraOsLiveTokenMaterial;
    requestId?: string | null;
  }): Promise<void> {
    const device = await this.prisma.device.findUnique({
      where: { id: args.deviceId },
      select: { zoneId: true },
    });
    if (!device?.zoneId) {
      return;
    }

    // Sealed to the zone key like a device secret; throws (writes nothing) when the zone is not enrolled or the hub key is dormant.
    const { exp, ...rest } = ServerTokenSchema.parse(args.material);
    const envelope = await this.deviceSecretService.sealEphemeral(
      device.zoneId,
      args.deviceId,
      DeviceSecretPurpose.BROKKR_LIVE,
      DeviceSecretKind.TOKEN,
      { ...rest, exp: String(exp) },
      { type: DeviceSecretActorType.SYSTEM, id: null },
    );
    await this.atomWriter.writeAtomJson(
      device.zoneId,
      serverToken(args.deviceId),
      envelope,
      DeviceSecretAtomSchema,
      SERVER_TOKEN_ATOM_TTL_SECONDS,
      { request_id: args.requestId ?? null },
    );
  }

  async revokeToken(args: {
    tokenId: string;
    reason: DeviceTokenRevocationReason;
    note?: string | null;
    actor?: string | null;
  }): Promise<void> {
    const revokedMaterials = await this.prisma.$transaction(async (tx) =>
      this.revokeWhereTx(
        tx,
        { id: args.tokenId, status: { in: LIVE_STATUSES } },
        args.reason,
        args.note ?? null,
        args.actor ?? this.currentActor(),
      ),
    );
    await this.clearPublishedAuthMaterialForRevokedTokens(revokedMaterials);
  }

  /**
   * Promotes the PENDING token minted by provision plan `jobId` once its OS is on disk. No-op (false) when that
   * plan has no PENDING token: a duplicate or stale result, or a later mint superseded it.
   */
  async promoteDeploymentOsTokenForJob(deviceId: string, jobId: string): Promise<boolean> {
    const pending = await this.prisma.deviceToken.findFirst({
      where: { deviceId, context: DeviceTokenContext.DEPLOYMENT_OS, status: DeviceTokenStatus.PENDING, jobId },
      select: { id: true },
    });
    if (!pending) {
      this.logger.log(`device token promotion skipped: no PENDING token for job context=DEPLOYMENT_OS`, jobId);
      return false;
    }
    return (await this.promotePending(pending.id, { jobId, actor: 'system' })) === DeviceTokenStatus.ACTIVE;
  }

  /** True when a PENDING DEPLOYMENT_OS token other than `tokenId` exists, i.e. `tokenId` belongs to a superseded OS. */
  async hasOtherPendingDeploymentOsToken(deviceId: string, tokenId: string): Promise<boolean> {
    const pending = await this.prisma.deviceToken.findFirst({
      where: {
        deviceId,
        context: DeviceTokenContext.DEPLOYMENT_OS,
        status: DeviceTokenStatus.PENDING,
        id: { not: tokenId },
      },
      select: { id: true },
    });
    return pending !== null;
  }

  async revokeDeploymentTokensForDevice(
    deviceId: string,
    reason: DeviceTokenRevocationReason,
    note?: string | null,
  ): Promise<void> {
    await this.revokeLiveTokensForDeviceContext(deviceId, DeviceTokenContext.DEPLOYMENT_OS, reason, note);
  }

  async revokeHydraOsLiveTokensForDevice(
    deviceId: string,
    reason: DeviceTokenRevocationReason,
    note?: string | null,
  ): Promise<void> {
    await this.revokeLiveTokensForDeviceContext(deviceId, DeviceTokenContext.BROKKR_LIVE, reason, note);
  }

  private async revokeLiveTokensForDeviceContext(
    deviceId: string,
    context: DeviceTokenContext,
    reason: DeviceTokenRevocationReason,
    note?: string | null,
  ): Promise<void> {
    const revokedMaterials = await this.prisma.$transaction(async (tx) =>
      this.revokeTokensForDeviceContextTx(
        tx,
        deviceId,
        context,
        LIVE_STATUSES,
        reason,
        note ?? null,
        this.currentActor(),
      ),
    );
    await this.clearPublishedAuthMaterialForRevokedTokens(revokedMaterials);
  }

  async runWithDeploymentTokenRevocation<T>(
    args: {
      deviceId: string;
      reason: DeviceTokenRevocationReason;
      note?: string | null;
    },
    action: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    const result = await this.prisma.$transaction(async (tx) => {
      const actionResult = await action(tx);
      const revokedMaterials = await this.revokeTokensForDeviceContextTx(
        tx,
        args.deviceId,
        DeviceTokenContext.DEPLOYMENT_OS,
        LIVE_STATUSES,
        args.reason,
        args.note ?? null,
        this.currentActor(),
      );
      return { actionResult, revokedMaterials };
    });
    await this.clearPublishedAuthMaterialForRevokedTokens(result.revokedMaterials);
    return result.actionResult;
  }

  async verifyPlaintextToken(args: {
    plaintext: string;
    allowedContexts: DeviceTokenContext[];
    ip?: string | null;
    userAgent?: string | null;
    route?: string;
    // Set by a caller that already throttles this client, so a revoked/expired token replayed over its budget
    // writes no audit rows.
    skipFailureAudit?: boolean;
  }): Promise<DeviceIdentityContext> {
    const tokenHash = hashDeviceToken(args.plaintext, this.pepper);
    const token = await this.prisma.deviceToken.findUnique({
      where: { tokenHash },
      include: verifiedTokenInclude,
    });

    if (!token) {
      this.logger.warn(
        `device_token.unknown token=${displayIdFromHash(tokenHash)} ip=${args.ip ?? '-'} route=${args.route ?? '-'}`,
      );
      this.unknownTokens.add(1, { route: args.route ?? 'unknown' });
      throw new UnauthorizedException('Unknown device token');
    }

    if (!args.allowedContexts.includes(token.context)) {
      throw new UnauthorizedException('Device token context is not allowed for this route');
    }

    if (token.status === DeviceTokenStatus.REVOKED) {
      return this.rejectRevokedToken(token, args);
    }

    if (token.expiresAt && token.expiresAt.getTime() <= Date.now()) {
      this.logger.warn(`expired device token used context=${token.context}`);
      if (!args.skipFailureAudit) {
        await this.createAuditEvent(this.prisma, token.id, DeviceTokenAuditEventType.USED_AFTER_EXPIRY, {
          actor: this.currentActor(),
          ip: args.ip ?? null,
          userAgent: args.userAgent ?? null,
        });
      }
      throw new UnauthorizedException('Device token has expired');
    }

    // First use of a PENDING token proves its OS is installed: the fallback for a lost deploy_os result and the
    // only promotion path for plan-less (render-on-miss) tokens.
    if (token.status === DeviceTokenStatus.PENDING) {
      const status = await this.promotePending(token.id, { actor: `device:${token.deviceId}` });
      if (status !== DeviceTokenStatus.ACTIVE) {
        this.logger.warn(
          `pending device token revoked during promotion context=${token.context} token=${token.displayId} status=${status ?? 'missing'}`,
        );
        return this.rejectRevokedToken(token, args);
      }
    }

    await this.throttleLastUsedUpdate(token, args.ip ?? null);

    return this.toDeviceIdentity(token);
  }

  private async rejectRevokedToken(
    token: VerifiedDeviceToken,
    args: { ip?: string | null; userAgent?: string | null; skipFailureAudit?: boolean },
  ): Promise<never> {
    this.logger.warn(`revoked device token used context=${token.context}`);
    if (!args.skipFailureAudit) {
      await this.createAuditEvent(this.prisma, token.id, DeviceTokenAuditEventType.USED_AFTER_REVOKE, {
        actor: this.currentActor(),
        ip: args.ip ?? null,
        userAgent: args.userAgent ?? null,
      });
    }
    throw new UnauthorizedException('Device token has been revoked');
  }

  async listForDevice(deviceId: string) {
    return this.prisma.deviceToken.findMany({
      where: { deviceId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        deviceId: true,
        deploymentId: true,
        context: true,
        displayId: true,
        status: true,
        rotationGeneration: true,
        expiresAt: true,
        lastUsedAt: true,
        lastUsedIp: true,
        revokedAt: true,
        revokedReason: true,
        revokedNote: true,
        issuedBy: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  }

  toDeploymentOsMaterial(plaintext: string): DeploymentOsTokenMaterial {
    return {
      deployment_os_token: plaintext,
      endpoint: this.getPhoneHomeEndpoint(),
    };
  }

  toHydraOsLiveMaterial(plaintext: string, expiresAt: Date): HydraOsLiveTokenMaterial {
    return {
      brokkr_live_token: plaintext,
      endpoint: this.getPhoneHomeEndpoint(),
      exp: Math.floor(expiresAt.getTime() / 1000),
    };
  }

  private issueToken(args: DeploymentOsIssueArgs): Promise<IssuedDeviceToken<DeploymentOsTokenMaterial>>;
  private issueToken(args: HydraOsLiveIssueArgs): Promise<IssuedDeviceToken<HydraOsLiveTokenMaterial>>;
  private async issueToken(
    args: IssueTokenArgs,
  ): Promise<IssuedDeviceToken<DeploymentOsTokenMaterial> | IssuedDeviceToken<HydraOsLiveTokenMaterial>> {
    const plaintext = generateDeviceTokenPlaintext();
    const tokenHash = hashDeviceToken(plaintext, this.pepper);
    const displayId = displayIdFromHash(tokenHash);

    // A DEPLOYMENT_OS token reaches the machine only once its OS is written, so it starts PENDING and supersedes
    // only the prior PENDING; the running OS keeps its ACTIVE token until promotePending.
    const status =
      args.context === DeviceTokenContext.DEPLOYMENT_OS ? DeviceTokenStatus.PENDING : DeviceTokenStatus.ACTIVE;

    const result = await this.prisma.$transaction(async (tx) => {
      const revokedMaterials = await this.revokeTokensForDeviceContextTx(
        tx,
        args.deviceId,
        args.context,
        [status],
        args.revokeExistingReason,
        null,
        args.issuedBy,
      );

      const record: DeviceTokenRecord = DeviceTokenRecord.build({
        deviceId: args.deviceId,
        deploymentId: args.deploymentId,
        jobId: args.jobId,
        context: args.context,
        tokenHash,
        displayId,
        status,
        expiresAt: args.expiresAt,
        lastUsedAt: null,
        lastUsedIp: null,
        revokedAt: null,
        revokedReason: null,
        revokedNote: null,
        issuedBy: args.issuedBy,
        rotationGeneration: 0,
      });
      await record.save({ tx });
      await this.createAuditEvent(tx, record.id, DeviceTokenAuditEventType.ISSUED, {
        actor: args.issuedBy,
      });

      if (args.context === DeviceTokenContext.DEPLOYMENT_OS) {
        return {
          revokedMaterials,
          issued: {
            tokenId: record.id,
            displayId,
            plaintext,
            material: this.toDeploymentOsMaterial(plaintext),
            reused: false,
          },
        };
      }

      return {
        revokedMaterials,
        issued: {
          tokenId: record.id,
          displayId,
          plaintext,
          material: this.toHydraOsLiveMaterial(plaintext, args.expiresAt),
          reused: false,
        },
      };
    });
    await this.clearPublishedAuthMaterialForRevokedTokens(result.revokedMaterials);
    this.logger.log(`device token issued context=${args.context}`);
    return result.issued;
  }

  /**
   * Promotes PENDING token `tokenId` to the device's sole ACTIVE token. Returns the token's resulting status: ACTIVE
   * when promoted (here or by a concurrent promoter), otherwise unchanged (REVOKED, or PENDING on a `jobId`
   * mismatch); null when the token does not exist.
   */
  private async promotePending(
    tokenId: string,
    opts: { jobId?: string; actor: string | null },
  ): Promise<DeviceTokenStatus | null> {
    return this.prisma.$transaction(async (tx) => {
      const target = await tx.deviceToken.findUnique({
        where: { id: tokenId },
        select: { deviceId: true, context: true, displayId: true },
      });
      if (!target) {
        return null;
      }

      // Locking the token first serializes concurrent promoters (the loser sees ACTIVE and no-ops) and keeps a
      // concurrent revoke from landing between the two writes below and leaving the device with no valid token.
      const locked = await this.lockTokensTx(tx, target.deviceId, target.context, [DeviceTokenStatus.ACTIVE], tokenId);
      const self = locked.find((row) => row.id === tokenId);
      if (!self || self.status !== DeviceTokenStatus.PENDING) {
        return self?.status ?? null;
      }
      if (opts.jobId !== undefined && self.jobId !== opts.jobId) {
        return self.status;
      }

      await this.revokeWhereTx(
        tx,
        { deviceId: target.deviceId, context: target.context, status: DeviceTokenStatus.ACTIVE, id: { not: tokenId } },
        DeviceTokenRevocationReason.REPROVISION,
        `Superseded by ${target.displayId}`,
        opts.actor,
      );
      const { count } = await tx.deviceToken.updateMany({
        where: { id: tokenId, status: DeviceTokenStatus.PENDING },
        data: { status: DeviceTokenStatus.ACTIVE },
      });
      if (count !== 1) {
        throw new Error(`Device token ${tokenId} left PENDING while locked for promotion`);
      }
      await this.createAuditEvent(tx, tokenId, DeviceTokenAuditEventType.PROMOTED, {
        actor: opts.actor,
        payload: { jobId: opts.jobId ?? null },
      });
      this.logger.log(
        `device token promoted context=${target.context} token=${target.displayId}${opts.jobId ? ` jobId=${opts.jobId}` : ''}`,
      );
      return DeviceTokenStatus.ACTIVE;
    });
  }

  private async revokeTokensForDeviceContextTx(
    tx: Prisma.TransactionClient,
    deviceId: string,
    context: DeviceTokenContext,
    statuses: DeviceTokenStatus[],
    reason: DeviceTokenRevocationReason,
    note: string | null,
    actor: string | null,
  ): Promise<RevokedPublishedAuthMaterial[]> {
    await this.lockTokensTx(tx, deviceId, context, statuses);
    return this.revokeWhereTx(tx, { deviceId, context, status: { in: statuses } }, reason, note, actor);
  }

  /**
   * Row-locks the device+context tokens in `statuses` (plus `includeId`) in id order: the one order every
   * multi-row token transaction locks in, so promotion and bulk revokes cannot deadlock each other.
   */
  private lockTokensTx(
    tx: Prisma.TransactionClient,
    deviceId: string,
    context: DeviceTokenContext,
    statuses: DeviceTokenStatus[],
    includeId?: string,
  ): Promise<LockedTokenRow[]> {
    const includeClause = includeId ? Prisma.sql`id = ${includeId}::uuid OR ` : Prisma.empty;
    return tx.$queryRaw<LockedTokenRow[]>`
      SELECT id, status, "jobId"
      FROM "DeviceToken"
      WHERE ${includeClause}("deviceId" = ${deviceId}
        AND context = ${context}::"DeviceTokenContext"
        AND status = ANY(${statuses}::"DeviceTokenStatus"[]))
      ORDER BY id
      FOR UPDATE
    `;
  }

  /**
   * Revokes the rows matching `where`, which must pin the expected prior status: a conditional update, never
   * load-then-save, so a token a concurrent promotion just made ACTIVE is not overwritten. Audits only rows changed.
   */
  private async revokeWhereTx(
    tx: Prisma.TransactionClient,
    where: Prisma.DeviceTokenWhereInput,
    reason: DeviceTokenRevocationReason,
    note: string | null,
    actor: string | null,
  ): Promise<RevokedPublishedAuthMaterial[]> {
    const revoked = await tx.deviceToken.updateManyAndReturn({
      where,
      data: {
        status: DeviceTokenStatus.REVOKED,
        rotationGeneration: { increment: 1 },
        revokedAt: new Date(),
        revokedReason: reason,
        revokedNote: note,
      },
      select: { id: true, deviceId: true, context: true },
    });
    const auditEvent =
      reason === DeviceTokenRevocationReason.ROTATION
        ? DeviceTokenAuditEventType.ROTATED
        : DeviceTokenAuditEventType.REVOKED;
    for (const row of revoked) {
      await this.createAuditEvent(tx, row.id, auditEvent, { actor, payload: { reason, note } });
      this.logger.log(`device token revoked context=${row.context} reason=${reason}`);
    }
    return revoked.map((row) => ({ deviceId: row.deviceId, context: row.context }));
  }

  private async clearPublishedAuthMaterialForRevokedTokens(tokens: RevokedPublishedAuthMaterial[]): Promise<void> {
    const deviceIds = new Set(
      tokens.filter((token) => token.context === DeviceTokenContext.BROKKR_LIVE).map((token) => token.deviceId),
    );

    await Promise.all([...deviceIds].map((deviceId) => this.clearServerTokenAtom(deviceId)));
  }

  private async clearServerTokenAtom(deviceId: string): Promise<void> {
    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
      select: { zoneId: true },
    });
    if (!device?.zoneId) {
      return;
    }

    await this.atomWriter.delKey(device.zoneId, serverToken(deviceId));
  }

  private async createAuditEvent(
    client: Prisma.TransactionClient | PrismaClient,
    tokenId: string,
    event: DeviceTokenAuditEventType,
    data: {
      actor?: string | null;
      ip?: string | null;
      userAgent?: string | null;
      payload?: Prisma.InputJsonValue;
    },
  ): Promise<void> {
    await client.deviceTokenAuditEvent.create({
      data: {
        tokenId,
        event,
        actor: data.actor ?? null,
        ip: data.ip ?? null,
        userAgent: data.userAgent ?? null,
        ...(data.payload === undefined ? {} : { payload: data.payload }),
      },
    });
  }

  private async throttleLastUsedUpdate(token: VerifiedDeviceToken, ip: string | null): Promise<void> {
    // Last-used tracking is best-effort telemetry — a Redis/DB hiccup here must never deny an
    // otherwise-valid device auth, so swallow and log rather than propagate.
    try {
      const key = REDIS_KEYS.deviceTokenLastUsed(token.id);
      const result = await this.redis.set(key, '1', 'EX', LAST_USED_THROTTLE_SECONDS, 'NX');
      if (result !== 'OK') {
        return;
      }

      const record = DeviceTokenRecord.fromRow(token);
      record.markUsed(ip);
      await record.save();
    } catch (error) {
      this.logger.warn(`device token last-used update failed for ${token.id}: ${getErrorMessage(error)}`);
    }
  }

  private toDeviceIdentity(token: VerifiedDeviceToken): DeviceIdentityContext {
    return {
      deviceId: token.deviceId,
      context: token.context,
      deploymentId: token.deploymentId,
      tokenId: token.id,
      supplierId: token.device.supplierId,
      zoneId: token.device.zoneId,
      systemUuid: token.device.systemUuid,
    };
  }

  private currentActor(): string | null {
    const deviceIdentity = this.contextService.deviceIdentity;
    if (deviceIdentity) {
      return `device:${deviceIdentity.deviceId}`;
    }

    const identity = this.contextService.identity;
    if (!identity) {
      return 'system';
    }

    return this.contextService.userId;
  }

  private getHydraOsLiveTtlSeconds(): number {
    return this.getTtlSeconds('DEVICE_TOKEN_BROKKR_LIVE_TTL_SECONDS', DEFAULT_HYDRAOS_LIVE_TTL_SECONDS);
  }

  private getTtlSeconds(envName: string, fallback: number): number {
    const configuredValue = this.configService.get<string>(envName);
    if (!configuredValue) {
      return fallback;
    }

    const parsedValue = Number(configuredValue);
    return Number.isInteger(parsedValue) && parsedValue > 0 ? parsedValue : fallback;
  }

  private expiresIn(ttlSeconds: number): Date {
    return new Date(Date.now() + ttlSeconds * 1000);
  }

  private getPhoneHomeEndpoint(): string {
    return `${this.getPhoneHomeBaseUrl()}${API_PREFIX}/bmc/phone-home`;
  }

  private getPhoneHomeBaseUrl(): string {
    const port = this.configService.get<string>('PORT') ?? '3000';
    return (
      this.configService.get<string>('PHONE_HOME_BASE_URL') ??
      this.configService.get<string>('BASE_URL') ??
      `http://localhost:${port}`
    );
  }
}
