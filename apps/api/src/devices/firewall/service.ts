import { BadRequestException, Injectable } from '@nestjs/common';
import type { DeviceFirewallRulesResponse } from '@repo/api-client';
import { DeviceRole } from '@repo/database';
import { Logger } from 'src/common/decorators/logger.decorator';
import { LoggerService } from 'src/logger/logger.service';
import { DeviceContextBuilder } from '../device-context/device-context.builder';
import {
  buildFirewallApplyPayload,
  type FirewallApplyMissingCode,
  type FirewallApplyMissingInput,
  type FirewallApplyPayloadResult,
} from './apply-payload';
import { serializeRule } from './builders';
import { planFirewallRuleset, planOptionsFor, rolelessFallbackNetworkCount } from './planner';
import type { FirewallFormat, FirewallRule } from './types';

/** Inventory gaps warn; defects no inventory edit fixes (the planner or protocol disagrees with the mapper) error. */
const REFUSAL_LOG_LEVEL: Record<FirewallApplyMissingCode, 'warn' | 'error'> = {
  no_zctrl_networks: 'warn',
  vpc_oob_upstream_interface_untagged: 'warn',
  vpc_oob_prefix_missing: 'warn',
  no_hub_path_interface: 'warn',
  unmappable_rule: 'error',
  default_unset: 'error',
  forwarding_unset: 'error',
  payload_schema_invalid: 'error',
};

/** Renders a device's firewall ruleset in-process from its `DeviceContext`, serialized per dialect. */
@Injectable()
export class FirewallService {
  constructor(
    private readonly contextBuilder: DeviceContextBuilder,
    @Logger(FirewallService.name) private readonly logger: LoggerService,
  ) {}

  async renderForDevice(deviceId: string, format: FirewallFormat): Promise<DeviceFirewallRulesResponse> {
    this.logger.debug(`Rendering ${format} ruleset for device ${deviceId}`);
    // subnets follow the device's network graph, not prefix org ownership
    const ctx = await this.contextBuilder.build(deviceId, { orgAgnosticPrefixes: true });
    // a zone controller renders what its apply payload carries; the Firewall tab never differs from Apply
    const ruleset = planFirewallRuleset(ctx, planOptionsFor(ctx));

    return {
      deviceId: ruleset.deviceId,
      isVpc: ruleset.isVpc,
      format,
      blocks: ruleset.blocks.map((block) => ({
        id: block.id,
        title: block.title,
        description: block.description,
        vpcOnly: block.vpcOnly,
        commands: block.rules.map((rule) => ({
          command: serializeRule(rule, format),
          comment: ruleComment(rule),
        })),
      })),
    };
  }

  /** The typed apply payload for the device, or the inputs that block it; never a partial plan. */
  async renderApplyPayloadForDevice(deviceId: string): Promise<FirewallApplyPayloadResult> {
    this.logger.debug(`Rendering firewall apply payload for device ${deviceId}`);
    const ctx = await this.contextBuilder.build(deviceId, { orgAgnosticPrefixes: true });
    if (ctx.device.role !== DeviceRole.Bridge) {
      throw new BadRequestException('The firewall apply payload is only available for zone controllers');
    }
    const result = buildFirewallApplyPayload(ctx);
    if ('missing' in result) this.logRefusal(deviceId, result.missing);
    else this.logFallback(deviceId, rolelessFallbackNetworkCount(ctx));
    return result;
  }

  /** A count only, so a payload built from the fallback can be told from one built from roles. */
  private logFallback(deviceId: string, networks: number): void {
    if (networks > 0)
      this.logger.log(`Firewall apply payload for device ${deviceId} built from ${networks} roleless zone networks`);
  }

  /** Codes, paths and details only: a refusal's message and the plan's values never reach the log. */
  private logRefusal(deviceId: string, missing: FirewallApplyMissingInput[]): void {
    const gaps = missing
      .map((m) => `${m.code}${m.path ? `@${m.path}` : ''}${m.detail ? `#${m.detail}` : ''}`)
      .join(', ');
    const message = `Firewall apply payload refused for device ${deviceId}: ${gaps}`;
    if (missing.some((m) => REFUSAL_LOG_LEVEL[m.code] === 'error')) this.logger.error(message);
    else this.logger.warn(message);
  }
}

/** Rule comment, when the variant carries one (default/enable have none). */
function ruleComment(rule: FirewallRule): string | undefined {
  return 'comment' in rule ? rule.comment : undefined;
}
