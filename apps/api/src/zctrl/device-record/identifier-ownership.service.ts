import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { OBSERVE_ENFORCE_MODES, ObserveEnforceMode, parseObserveEnforceMode } from 'src/common/observe-enforce-mode';
import { ConfigAtomWriter } from 'src/common/redis';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';

export const IDENTIFIER_OWNERSHIP_MODE_ENV = 'HYDRAOS_IDENTIFIER_OWNERSHIP_MODE';
export const IDENTIFIER_OWNERSHIP_MODES = OBSERVE_ENFORCE_MODES;
export type IdentifierOwnershipMode = ObserveEnforceMode;

export interface IdentifierConflict {
  pointerKey: string;
  ownerDeviceId: string;
}

export interface OwnershipDecision {
  mode: IdentifierOwnershipMode;
  writableKeys: string[];
  conflicts: IdentifierConflict[];
}

@Injectable()
export class IdentifierOwnershipService {
  private readonly mode: IdentifierOwnershipMode;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly atomWriter: ConfigAtomWriter,
    configService: ConfigService,
    @Logger(IdentifierOwnershipService.name) private readonly logger: LoggerService,
  ) {
    this.mode = parseObserveEnforceMode(
      IDENTIFIER_OWNERSHIP_MODE_ENV,
      configService.get<string>(IDENTIFIER_OWNERSHIP_MODE_ENV),
    );
  }

  async decide(zoneId: string, claimantDeviceId: string, pointerKeys: string[]): Promise<OwnershipDecision> {
    if (pointerKeys.length === 0) return { mode: this.mode, writableKeys: [], conflicts: [] };

    let owners: Array<string | null>;
    try {
      owners = await this.atomWriter.readStrings(zoneId, pointerKeys);
    } catch (error) {
      if (this.mode === 'enforce') throw error;
      this.logger.warn(
        `Could not read lookup pointer owners for device ${claimantDeviceId} (zone=${zoneId}); writing each pointer: ${getErrorMessage(error)}`,
      );
      return { mode: this.mode, writableKeys: [...pointerKeys], conflicts: [] };
    }

    const candidateIds = [
      ...new Set(owners.filter((owner): owner is string => owner !== null && owner !== claimantDeviceId)),
    ];
    const liveOwnerIds = new Set<string>();
    if (candidateIds.length > 0) {
      const rows = await this.prisma.device.findMany({
        where: { id: { in: candidateIds }, zoneId, deletedAt: null },
        select: { id: true },
      });
      for (const row of rows) liveOwnerIds.add(row.id);
    }

    const conflicts: IdentifierConflict[] = [];
    pointerKeys.forEach((pointerKey, index) => {
      const owner = owners[index];
      if (owner !== null && owner !== claimantDeviceId && liveOwnerIds.has(owner)) {
        conflicts.push({ pointerKey, ownerDeviceId: owner });
      }
    });

    const enforced = this.mode === 'enforce';
    await this.recordConflicts(zoneId, claimantDeviceId, conflicts, enforced);

    const refused = new Set(enforced ? conflicts.map((conflict) => conflict.pointerKey) : []);
    return { mode: this.mode, writableKeys: pointerKeys.filter((key) => !refused.has(key)), conflicts };
  }

  private async recordConflicts(
    zoneId: string,
    claimantDeviceId: string,
    conflicts: IdentifierConflict[],
    enforced: boolean,
  ): Promise<void> {
    const verdict = enforced ? 'REFUSED' : 'WOULD REFUSE';
    try {
      for (const { pointerKey, ownerDeviceId } of conflicts) {
        this.logger.warn(
          `${verdict}: device ${claimantDeviceId} (zone=${zoneId}) claims ${pointerKey}, owned by live device ${ownerDeviceId}`,
        );
        await this.prisma.deviceIdentifierConflict.upsert({
          where: { zoneId_pointerKey_claimantDeviceId: { zoneId, pointerKey, claimantDeviceId } },
          create: { zoneId, pointerKey, claimantDeviceId, ownerDeviceId, enforced },
          update: { ownerDeviceId, enforced, lastSeenAt: new Date(), resolvedAt: null },
        });
      }
      await this.prisma.deviceIdentifierConflict.updateMany({
        where: {
          zoneId,
          claimantDeviceId,
          enforced: true,
          resolvedAt: null,
          pointerKey: { notIn: conflicts.map((conflict) => conflict.pointerKey) },
        },
        data: { resolvedAt: new Date() },
      });
    } catch (error) {
      this.logger.warn(
        `Could not record identifier conflicts for device ${claimantDeviceId} (zone=${zoneId}): ${getErrorMessage(error)}`,
      );
    }
  }
}
