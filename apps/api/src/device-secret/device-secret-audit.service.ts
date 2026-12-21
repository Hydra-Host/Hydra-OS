import type { PluginSecretActor, PluginSecretActorAssertion } from '@hydrahost/plugin-sdk';
import { Injectable } from '@nestjs/common';
import {
  DeviceSecretActorType,
  DeviceSecretAuditEventType,
  DeviceSecretKind,
  DeviceSecretPurpose,
  Prisma,
  ZoneSecretPurpose,
} from '@repo/database';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';

export type RevealTerminalEvent = Extract<DeviceSecretAuditEventType, 'REVEAL_DELIVERED' | 'REVEAL_FAILED'>;

export interface DeviceSecretActor {
  type: DeviceSecretActorType;
  id: string | null;
  ip?: string | null;
  userAgent?: string | null;
  onBehalfOf?: PluginSecretActorAssertion | null;
}

export function toAuditActor(actor: PluginSecretActor): DeviceSecretActor {
  return {
    type: DeviceSecretActorType.USER,
    id: actor.userId,
    ip: actor.ip,
    userAgent: actor.userAgent,
    onBehalfOf: actor.assertedBy ?? null,
  };
}

export interface DeviceSecretAuditInput {
  deviceId?: string | null;
  zoneId?: string | null;
  event: DeviceSecretAuditEventType;
  purpose?: DeviceSecretPurpose | null;
  zoneSecretPurpose?: ZoneSecretPurpose | null;
  actor: DeviceSecretActor;
  kind?: DeviceSecretKind | null;
  version?: number | null;
  requestId?: string | null;
  grantId?: string | null;
  /** Structured cause/context — MUST NEVER contain secret material. */
  payload?: Prisma.InputJsonValue;
}

@Injectable()
export class DeviceSecretAuditService {
  constructor(
    private readonly prisma: PrismaClient,
    @Logger(DeviceSecretAuditService.name) private readonly logger: LoggerService,
    private readonly contextService: ContextService,
  ) {}

  async record(input: DeviceSecretAuditInput, client?: Prisma.TransactionClient): Promise<void> {
    // Scope invariant (also a DB CHECK): device OR zone, never neither — caller bug, throw on both paths.
    if (!input.deviceId && !input.zoneId) {
      throw new Error(`DeviceSecretAuditEvent ${input.event} requires a deviceId or zoneId scope`);
    }
    const request = input.actor.type === DeviceSecretActorType.USER ? this.contextService.requestFields() : null;
    const data: Prisma.DeviceSecretAuditEventCreateInput = {
      ...(input.deviceId ? { deviceId: input.deviceId } : { zoneId: input.zoneId ?? null }),
      event: input.event,
      purpose: input.purpose ?? null,
      zoneSecretPurpose: input.zoneSecretPurpose ?? null,
      kind: input.kind ?? null,
      version: input.version ?? null,
      actorType: input.actor.type,
      actor: input.actor.id,
      requestId: input.requestId ?? null,
      ip: input.actor.ip ?? request?.ipAddress ?? null,
      userAgent: input.actor.userAgent ?? request?.userAgent ?? null,
      onBehalfOf: input.actor.onBehalfOf ?? undefined,
      grantId: input.grantId ?? null,
      ...(input.payload === undefined ? {} : { payload: input.payload }),
    };

    if (client) {
      await client.deviceSecretAuditEvent.create({ data });
      return;
    }

    try {
      await this.prisma.deviceSecretAuditEvent.create({ data });
    } catch (error) {
      this.logger.error(
        `Failed to persist device-secret audit event ${input.event} for ${input.deviceId ? `device ${input.deviceId}` : `zone ${input.zoneId}`} ` +
          `(${input.purpose ?? input.zoneSecretPurpose ?? 'unknown-purpose'}${input.version != null ? ` v${input.version}` : ''}): ${getErrorMessage(error)}`,
      );
    }
  }

  async hasUserTerminalReveal(scope: { deviceId: string } | { zoneId: string }, requestId: string): Promise<boolean> {
    const terminal = await this.prisma.deviceSecretAuditEvent.findFirst({
      where: {
        ...scope,
        requestId,
        // the zone controller result consumer also writes a BRIDGE REVEAL_DELIVERED when it stashes a reply
        actorType: DeviceSecretActorType.USER,
        event: { in: [DeviceSecretAuditEventType.REVEAL_DELIVERED, DeviceSecretAuditEventType.REVEAL_FAILED] },
      },
      select: { id: true },
    });
    return terminal !== null;
  }
}
