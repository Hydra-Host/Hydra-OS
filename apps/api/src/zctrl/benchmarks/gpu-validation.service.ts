import type { GpuValidationProfile, GpuValidationTier } from '@hydrahost/plugin-sdk';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GPUVAL_RUNNER_TAG } from '@repo/api-client';
import { DeviceTestType, JobType } from '@repo/database';
import { SYSTEM_JOB_SAGAS } from '@repo/lifecycle';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { LifecycleService, type SystemJobSource } from 'src/lifecycle/lifecycle.service';
import { LoggerService } from 'src/logger/logger.service';
import { ZctrlQueueService } from '../queue/zctrl-queue.service';
import { BenchmarksRepository } from './benchmarks.repository';
import { scratchAllowlist } from './scratch-allowlist';

// A placeholder that does not resolve: the real prefix comes from deployment config, because the public tree must not name the org.
const DEFAULT_IMAGE_PREFIX = 'brokkr.lan:5000/inference-benchmarks/';

export interface GpuValidationOptions {
  profile: GpuValidationProfile;
  tiers?: GpuValidationTier[] | undefined;
}

@Injectable()
export class GpuValidationService {
  constructor(
    private readonly benchmarksRepository: BenchmarksRepository,
    private readonly zctrlQueueService: ZctrlQueueService,
    @Inject(LifecycleService) private readonly lifecycleService: Pick<LifecycleService, 'runSystem'>,
    private readonly configService: ConfigService,
    @Logger(GpuValidationService.name) private readonly logger: LoggerService,
  ) {}

  async runGpuValidation(deviceId: string, options: GpuValidationOptions, source: SystemJobSource = 'manual') {
    const device = await this.benchmarksRepository.findDevice(deviceId);
    if (!device) {
      throw new BadRequestException(`Device ${deviceId} not found`);
    }
    if (!device.role) {
      this.logger.log(`Skipping GPU validation for device ${deviceId} — no role assigned yet`);
      return { skipped: true };
    }
    const zoneId = device.zoneId;
    if (!zoneId) {
      throw new BadRequestException(`Device ${deviceId} is not assigned to a zone`);
    }
    const evidence = await this.benchmarksRepository.getScratchWipeEvidence(deviceId);
    if (!evidence) {
      throw new BadRequestException(`Device ${deviceId} has no server record`);
    }
    const scratch = scratchAllowlist(evidence);
    if (scratch.ok === false) {
      throw new BadRequestException(`Device ${deviceId} cannot run GPU tests: ${scratch.reason}`);
    }
    const tiers = options.tiers && options.tiers.length > 0 ? [...new Set(options.tiers)] : undefined;
    const expectGpus = await this.benchmarksRepository.countNvidiaGpus(deviceId);
    const testRun = await this.benchmarksRepository.createRunningDeviceTestRun(deviceId, DeviceTestType.GpuValidation);
    let queued = false;
    const job = await this.lifecycleService
      .runSystem({
        jobType: JobType.GpuValidation,
        deviceId,
        zoneId,
        source,
        dispatch: async (planId) => {
          const enqueued = await this.zctrlQueueService.enqueueSagaJob(
            zoneId,
            SYSTEM_JOB_SAGAS[JobType.GpuValidation],
            planId,
            {
              device_id: deviceId,
              test_run_id: testRun.id,
              profile: options.profile,
              ...(tiers ? { tests: tiers } : {}),
              ...(expectGpus > 0 ? { expect_gpus: expectGpus } : {}),
              image_prefix: this.configService.get<string>('INFERENCE_BENCHMARKS_IMAGE_PREFIX') || DEFAULT_IMAGE_PREFIX,
              runner_tag: this.configService.get<string>('GPUVAL_RUNNER_TAG') || GPUVAL_RUNNER_TAG,
              scratch_allowlist: scratch.allowlist,
            },
            deviceId,
          );
          queued = true;
          this.logger.log(
            `GPU validation enqueued for device ${deviceId}: profile=${options.profile}${tiers ? ` tiers=${tiers.join(',')}` : ''} planId=${planId} bullmqJobId=${enqueued.id}`,
            planId,
          );
        },
      })
      .catch(async (error: unknown) => {
        if (!queued) await this.discardUnqueuedTestRun(testRun.id);
        throw error;
      });
    return { enqueued: true, plan_id: job.data.id, test_run_id: testRun.id };
  }

  // No zone controller ever got the run, so no result would close it; a failed row would wrongly mark the device unhealthy.
  private async discardUnqueuedTestRun(testRunId: string): Promise<void> {
    try {
      await this.benchmarksRepository.deleteDeviceTestRun(testRunId);
    } catch (error) {
      this.logger.warn(`Could not delete unqueued test run ${testRunId}: ${getErrorMessage(error)}`);
    }
  }
}
