import { ForbiddenException, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { DeviceContextBuilder } from '../device-context/device-context.builder';
import { resolveOperatorNetplanOverride } from './netplan-override';
import { renderNetworkPlanResult, type RenderedNetworkPlan } from './network-plan';

export type NetplanPhase = 'live' | 'deploy';

/** Resolution order: an operator `netplanOverride` wins outright, else `renderNetworkPlanResult` renders from the
 * device context. `phase` selects in-rescue/discovery (`live`) vs post-provision target OS (`deploy`). */
@Injectable()
export class NetplanService {
  constructor(
    private readonly contextBuilder: DeviceContextBuilder,
    private readonly contextService: ContextService,
    private readonly prisma: PrismaClient,
    @Logger(NetplanService.name) private readonly logger: LoggerService,
  ) {}

  // Missing and inaccessible both resolve to 403 to avoid leaking device existence; admins call `renderForDevice` directly.
  async renderForUserDevice(deviceId: string, phase: NetplanPhase = 'live'): Promise<string> {
    const organizationId = this.contextService.organizationId;

    const accessibleDevice = await this.prisma.device.findUnique({
      where: {
        id: deviceId,
        OR: [
          { supplierId: organizationId },
          { server: { deployments: { some: { customerId: organizationId, endDate: null } } } },
        ],
      },
      select: { id: true },
    });

    if (!accessibleDevice) {
      throw new ForbiddenException(`You do not have access to device ${deviceId}`);
    }

    return this.renderForDevice(deviceId, phase);
  }

  /** `ignoreOverride` is for the admin compare view only; every path the spoke consumes leaves it off. */
  async renderForDevice(deviceId: string, phase: NetplanPhase = 'live', ignoreOverride = false): Promise<string> {
    return (await this.resolveForDevice(deviceId, phase, ignoreOverride)).yaml;
  }

  /** Same resolution as `renderForDevice`, plus `noPlan` for a zone controller with nothing to render and no override. */
  async resolveForDevice(
    deviceId: string,
    phase: NetplanPhase = 'live',
    ignoreOverride = false,
  ): Promise<RenderedNetworkPlan> {
    const ctx = await this.contextBuilder.build(deviceId);
    this.logger.debug(`Rendering ${phase} netplan for device ${deviceId}`);

    const netplanOverride = resolveOperatorNetplanOverride(ctx.device);
    if (!ignoreOverride && netplanOverride) {
      return { yaml: netplanOverride, noPlan: false };
    }

    let rendered: RenderedNetworkPlan;
    try {
      rendered = renderNetworkPlanResult(ctx, phase);
    } catch (error) {
      throw new UnprocessableEntityException(`Unable to render ${phase} netplan for device ${deviceId}`, {
        cause: error,
      });
    }

    if (rendered.yaml.trim().length === 0) {
      throw new UnprocessableEntityException(`Unable to render ${phase} netplan for device ${deviceId}`);
    }
    return rendered;
  }
}
