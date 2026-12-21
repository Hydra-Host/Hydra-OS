import { Injectable } from '@nestjs/common';
import { DeviceSecretActorType, DeviceSecretAuditEventType, Prisma } from '@repo/database';
import { PrismaClient } from 'src/prisma/prisma.client';

export type ConsumeTokenAndEnrollInput = {
  tokenId: string;
  zoneId: string;
  zonePublicKey: Buffer<ArrayBuffer>;
};

export type BridgeCryptoBackupRow = {
  zoneId: string;
  generation: number;
  bridgeCryptoBlob: string | null;
};

export type SaveZctrlCryptoBackupInput = {
  zoneId: string;
  generation: number;
  blob: string;
  capturedAt: Date;
};

@Injectable()
export class ZoneCryptoRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findTokenByHash(tokenHash: string) {
    return this.prisma.zoneRegistrationToken.findUnique({
      where: { tokenHash },
    });
  }

  /** The `consumedAt: null` guard makes a concurrent consume surface as P2025 → TokenConsumeRaceError.
   * Re-enrollment rotates the zone key (generation++), so the tx also invalidates secrets sealed under earlier generations. */
  async consumeTokenAndUpsertEnrollment({ tokenId, zoneId, zonePublicKey }: ConsumeTokenAndEnrollInput) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const now = new Date();
        await tx.zoneRegistrationToken.update({
          where: { id: tokenId, consumedAt: null },
          data: { consumedAt: now, consumedZonePub: zonePublicKey },
        });
        const previous = await tx.zoneEnrollment.findUnique({
          where: { zoneId },
          select: { generation: true, zonePub: true, enrolledAt: true, consumedTokenId: true },
        });
        if (previous) {
          await tx.zoneEnrollmentGeneration.create({
            data: {
              zoneId,
              generation: previous.generation,
              zonePub: previous.zonePub,
              enrolledAt: previous.enrolledAt,
              consumedTokenId: previous.consumedTokenId,
            },
          });
        }
        const enrollment = await tx.zoneEnrollment.upsert({
          where: { zoneId },
          update: {
            zonePub: zonePublicKey,
            enrolledAt: now,
            consumedTokenId: tokenId,
            generation: { increment: 1 },
            bridgeCryptoBlob: null,
            bridgeCryptoBlobCapturedAt: null,
          },
          create: {
            zoneId,
            zonePub: zonePublicKey,
            consumedTokenId: tokenId,
          },
        });
        const stale = await tx.deviceSecret.findMany({
          where: { zoneId, keyGen: { lt: enrollment.generation }, invalidatedAt: null },
          select: { id: true, deviceId: true, purpose: true, kind: true, version: true, keyGen: true },
        });
        if (stale.length > 0) {
          await tx.deviceSecret.updateMany({
            where: { id: { in: stale.map((row) => row.id) } },
            data: { invalidatedAt: now },
          });
          // Invalidations are SECURITY records — one INVALIDATED audit row per secret, same tx.
          await tx.deviceSecretAuditEvent.createMany({
            data: stale.map((row) => ({
              deviceId: row.deviceId,
              event: DeviceSecretAuditEventType.INVALIDATED,
              purpose: row.purpose,
              kind: row.kind,
              version: row.version,
              actorType: DeviceSecretActorType.SYSTEM,
              payload: { cause: 'ZONE_REENROLLED', sealedKeyGen: row.keyGen, currentKeyGen: enrollment.generation },
            })),
          });
        }
        const staleZoneSecrets = await tx.zoneSecret.findMany({
          where: { zoneId, keyGen: { lt: enrollment.generation }, invalidatedAt: null },
          select: { id: true, purpose: true, kind: true, version: true, keyGen: true },
        });
        if (staleZoneSecrets.length > 0) {
          await tx.zoneSecret.updateMany({
            where: { id: { in: staleZoneSecrets.map((row) => row.id) } },
            data: { invalidatedAt: now },
          });
          await tx.deviceSecretAuditEvent.createMany({
            data: staleZoneSecrets.map((row) => ({
              zoneId,
              event: DeviceSecretAuditEventType.INVALIDATED,
              zoneSecretPurpose: row.purpose,
              kind: row.kind,
              version: row.version,
              actorType: DeviceSecretActorType.SYSTEM,
              payload: { cause: 'ZONE_REENROLLED', sealedKeyGen: row.keyGen, currentKeyGen: enrollment.generation },
            })),
          });
        }
        return enrollment;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw new TokenConsumeRaceError();
      }
      throw error;
    }
  }

  async findEnrollmentByZoneId(zoneId: string, tx?: Prisma.TransactionClient) {
    return (tx ?? this.prisma).zoneEnrollment.findUnique({
      where: { zoneId },
      omit: { bridgeCryptoBlob: true, bridgeCryptoBlobCapturedAt: true },
    });
  }

  async listZctrlCryptoBackups(): Promise<BridgeCryptoBackupRow[]> {
    return this.prisma.zoneEnrollment.findMany({
      where: { zone: { deletedAt: null } },
      select: { zoneId: true, generation: true, bridgeCryptoBlob: true },
      orderBy: { zoneId: 'asc' },
    });
  }

  async findZctrlCryptoBackup(zoneId: string): Promise<BridgeCryptoBackupRow | null> {
    return this.prisma.zoneEnrollment.findUnique({
      where: { zoneId, zone: { deletedAt: null } },
      select: { zoneId: true, generation: true, bridgeCryptoBlob: true },
    });
  }

  async saveZctrlCryptoBackup({ zoneId, generation, blob, capturedAt }: SaveZctrlCryptoBackupInput): Promise<boolean> {
    const { count } = await this.prisma.zoneEnrollment.updateMany({
      where: { zoneId, generation },
      data: { bridgeCryptoBlob: blob, bridgeCryptoBlobCapturedAt: capturedAt },
    });
    return count === 1;
  }

  // Selects only audit-safe metadata — never tokenHash or consumedZonePub.
  async findRegistrationTokensByZoneId(zoneId: string) {
    return this.prisma.zoneRegistrationToken.findMany({
      where: { zoneId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        zoneId: true,
        expiresAt: true,
        consumedAt: true,
        createdAt: true,
        createdById: true,
        createdBy: { select: { id: true, email: true } },
      },
    });
  }
}

export class TokenConsumeRaceError extends Error {
  constructor() {
    super('zone registration token already consumed by a concurrent request');
    this.name = 'TokenConsumeRaceError';
  }
}
