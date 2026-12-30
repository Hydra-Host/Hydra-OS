import type {
  PluginActivateRescueModeRequest,
  PluginDeactivateRescueModeRequest,
  PluginDeviceOpsRequests,
  PluginForceDiscoveryRequest,
  PluginForceDiscoveryResult,
  PluginRequestDeviceHealthCheckRequest,
  PluginRequestDeviceHealthCheckResult,
  PluginRunGpuValidationRequest,
  PluginRunGpuValidationResult,
} from '@hydrahost/plugin-sdk';
import { Inject, Injectable } from '@nestjs/common';
import { HealthCheckDispatcher } from 'src/heartbeat-monitor/health-check-dispatcher';

import { RequestSourceSchema } from './host-plugin-lifecycle-requests';
import { OperatorDeviceOpsService } from './operator-device-ops.service';

// No authz here by design: plugins gate their own callers (operator-only) — the
// trust boundary is documented on the `PLUGIN_DEVICE_OPS_REQUESTS` SDK token.
@Injectable()
export class HostPluginDeviceOpsRequests implements PluginDeviceOpsRequests {
  constructor(
    private readonly deviceOps: OperatorDeviceOpsService,
    @Inject(HealthCheckDispatcher) private readonly healthChecks: Pick<HealthCheckDispatcher, 'dispatch'>,
  ) {}

  async requestForceDiscovery(input: PluginForceDiscoveryRequest): Promise<PluginForceDiscoveryResult> {
    return this.deviceOps.forceDiscovery(input.deviceId);
  }

  async requestRunGpuValidation(input: PluginRunGpuValidationRequest): Promise<PluginRunGpuValidationResult> {
    const result = await this.deviceOps.runGpuValidation(input.deviceId, {
      profile: input.profile,
      tiers: input.tiers,
    });
    if ('skipped' in result) {
      return { enqueued: false, skipped: true };
    }
    return { enqueued: true, planId: result.plan_id, testRunId: result.test_run_id };
  }

  async requestActivateRescueMode(input: PluginActivateRescueModeRequest): Promise<void> {
    await this.deviceOps.activateRescueMode(
      input.deviceId,
      {
        userId: input.userId,
        source: RequestSourceSchema.parse(input.source),
        triggeredByEmail: input.triggeredByEmail,
      },
      input.rescueOsSlug,
    );
  }

  async requestDeactivateRescueMode(input: PluginDeactivateRescueModeRequest): Promise<void> {
    await this.deviceOps.deactivateRescueMode(input.deviceId, {
      userId: input.userId,
      source: RequestSourceSchema.parse(input.source),
      triggeredByEmail: input.triggeredByEmail,
    });
  }

  async requestDeviceHealthCheck(
    input: PluginRequestDeviceHealthCheckRequest,
  ): Promise<PluginRequestDeviceHealthCheckResult> {
    return this.healthChecks.dispatch(input.deviceId);
  }
}
