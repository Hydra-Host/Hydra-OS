import { Injectable } from '@nestjs/common';
import { DeviceSecretActorType, DeviceSecretAuditEventType, Prisma } from '@repo/database';
import { SecretRevealConfig } from './secret-reveal.config';

export const REVEAL_REQUESTED_ZONE_KEY = 'zoneId';

export type RevealLimitDecision =
  | { allowed: true; grantId: string | null }
  | {
      allowed: false;
      reason: 'REVEAL_LIMIT' | 'GRANT_INVALID';
      devicesInWindow: number;
      limit: number;
      windowMinutes: number;
    };

interface RevealLimitInput {
  actorUserId: string;
  deviceId: string;
  zoneId: string;
  grantId?: string;
}

@Injectable()
export class SecretRevealLimitService {
  constructor(private readonly config: SecretRevealConfig) {}

  /** Reads only through `tx`, so the advisory lock held to the end of `tx` covers the caller's request row too. */
  async check(input: RevealLimitInput, tx: Prisma.TransactionClient): Promise<RevealLimitDecision> {
    const { limitDevices, windowMinutes } = this.config;
    if (input.grantId !== undefined) {
      if (await this.grantCovers(input, input.grantId, tx)) return { allowed: true, grantId: input.grantId };
      return { allowed: false, reason: 'GRANT_INVALID', devicesInWindow: 0, limit: limitDevices, windowMinutes };
    }
    if (limitDevices === 0) return { allowed: true, grantId: null };

    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`reveal-limit:${input.actorUserId}:${input.zoneId}`}))`;
    const windowStart = new Date(Date.now() - windowMinutes * 60_000);
    // a device already in the window adds no new device, so a retry of it never trips the limit
    const others = await tx.deviceSecretAuditEvent.findMany({
      where: {
        event: DeviceSecretAuditEventType.REVEAL_REQUESTED,
        actorType: DeviceSecretActorType.USER,
        actor: input.actorUserId,
        deviceId: { not: input.deviceId },
        createdAt: { gte: windowStart },
        payload: { path: [REVEAL_REQUESTED_ZONE_KEY], equals: input.zoneId },
      },
      distinct: ['deviceId'],
      select: { deviceId: true },
      take: limitDevices,
    });
    if (others.length >= limitDevices) {
      return {
        allowed: false,
        reason: 'REVEAL_LIMIT',
        devicesInWindow: others.length,
        limit: limitDevices,
        windowMinutes,
      };
    }
    return { allowed: true, grantId: null };
  }

  private async grantCovers(input: RevealLimitInput, grantId: string, tx: Prisma.TransactionClient): Promise<boolean> {
    const grant = await tx.secretRevealGrant.findUnique({
      where: { id: grantId },
      select: {
        zoneId: true,
        requestedById: true,
        approvedById: true,
        approvedAt: true,
        expiresAt: true,
        revokedAt: true,
      },
    });
    if (!grant) return false;
    return (
      grant.approvedAt !== null &&
      grant.approvedById !== null &&
      grant.approvedById !== grant.requestedById &&
      grant.expiresAt !== null &&
      grant.expiresAt.getTime() > Date.now() &&
      grant.revokedAt === null &&
      grant.zoneId === input.zoneId &&
      grant.requestedById === input.actorUserId
    );
  }
}
