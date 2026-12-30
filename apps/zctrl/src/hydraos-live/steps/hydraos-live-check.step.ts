import { Injectable } from '@nestjs/common';
import { getErrorMessage } from '../../common/error-utils';

import type { ResultTrustMode, SessionBootReader } from '../../saga-framework/saga-boot';
import type { SagaContext } from '../../saga-framework/saga.types';

export { HYDRAOS_LIVE_CHECK_OPERATION, HYDRAOS_LIVE_CHECK_STEP } from '@repo/utils';

interface HydraOsLiveServiceLike {
  testDeviceConnectivity(deviceId: string): Promise<{ connected: boolean }>;
}

interface HydraOsLiveServiceFactoryLike {
  create(jobId: string): Promise<HydraOsLiveServiceLike>;
}

interface DispatchCheckLike {
  canDispatch(deviceId: string): Promise<boolean>;
}

interface LoggerLike {
  info(message: string, context?: { jobId?: string }): Promise<void>;
  warning(message: string, context?: { jobId?: string }): Promise<void>;
}

@Injectable()
export class HydraOsLiveCheckStep {
  constructor(
    private readonly factory: HydraOsLiveServiceFactoryLike,
    private readonly logger: LoggerLike,
    private readonly reader: SessionBootReader,
    private readonly mode: ResultTrustMode,
    private readonly dispatcher: DispatchCheckLike,
  ) {}

  async execute(ctx: SagaContext): Promise<{ ready: boolean; reason?: string; session_of_other_plan?: boolean }> {
    const deviceId = String(ctx.deviceId);
    const { jobId } = ctx;

    let connectivity: { connected: boolean };
    try {
      const service = await this.factory.create(jobId);
      connectivity = await service.testDeviceConnectivity(deviceId);
    } catch (error) {
      await this.logger.warning(
        `Hydra OS Live readiness probe failed for device ${deviceId}: ${getErrorMessage(error)}`,
        { jobId },
      );
      return { ready: false };
    }

    if (connectivity.connected) {
      const session = this.reader.read(deviceId);
      const otherPlan = session !== null && session.planId !== ctx.planId;
      if (otherPlan && this.mode === 'enforce') {
        await this.logger.warning(
          `Hydra OS Live session on device ${deviceId} belongs to another plan, starting a new boot`,
          { jobId },
        );
        return { ready: false, reason: 'session_of_other_plan' };
      }
      // the dispatcher has its own mode: a session that it refuses stalls every later agent step
      if (!(await this.dispatcher.canDispatch(deviceId))) {
        await this.logger.warning(
          `Hydra OS Live session on device ${deviceId} is refused by the dispatcher, starting a new boot`,
          { jobId },
        );
        return { ready: false, reason: 'session_refused' };
      }
      if (otherPlan) {
        await this.logger.warning(`WOULD REFUSE hydraos_live_check result for device ${deviceId}: plan_mismatch`, {
          jobId,
        });
        return { ready: true, session_of_other_plan: true };
      }
      await this.logger.info(`Hydra OS Live running on device ${deviceId}`, { jobId });
      return { ready: true };
    }

    await this.logger.warning(`Hydra OS Live not ready: agent unreachable on device ${deviceId}`, { jobId });
    return { ready: false };
  }
}
