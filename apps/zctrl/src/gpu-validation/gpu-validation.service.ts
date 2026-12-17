import type { JobResultEnvelopeInput } from '@repo/hub-zctrl-protocol';
import {
  GPU_VALIDATION_RESULT_STEP,
  GPUVAL_TIERS,
  gpuvalReport,
  gpuvalRunVerdict,
  operations,
  type GpuvalProfile,
  type OperationDispatchInput,
  type OperationName,
  type OperationOutput,
} from '@repo/zctrl-agent-protocol';
import { getErrorMessage } from '../common/error-utils';

import type { ScratchDiskId } from './gpu-validation.schema';
import { readHfCacheConfig, type HfCacheConfig } from './hf-cache.config';

export interface GpuValidationServiceLogger {
  info(message: string, context?: { jobId?: string }): Promise<void>;
  warning(message: string, context?: { jobId?: string }): Promise<void>;
}

export type GpuValidationDispatchFn = <N extends OperationName>(
  deviceId: string,
  operation: N,
  input: OperationDispatchInput<N>,
  options?: { jobId?: string; timeoutS?: number },
) => Promise<OperationOutput<N>>;

export interface GpuValidationResultProducer {
  enqueueResult(args: {
    planId: string;
    stepName: string;
    status: string;
    deviceId: unknown;
    eventType: JobResultEnvelopeInput['event_type'];
    actionType: string;
    result: Record<string, unknown>;
  }): Promise<boolean>;
}

export interface RunGpuvalArgs {
  deviceId: string;
  testRunId: string;
  profile: GpuvalProfile;
  tests?: string[] | undefined;
  expectGpus?: number | undefined;
  imagePrefix: string;
  runnerTag: string;
}

export interface ReportGpuvalArgs {
  planId: string;
  deviceId: unknown;
  testRunId: string;
  runResult: Record<string, unknown>;
  gpuCheck: Record<string, unknown> | null;
}

export interface PrepareScratchArgs {
  deviceId: string;
  allowlist: ScratchDiskId[];
}

type GpuvalTier = (typeof GPUVAL_TIERS)[number];

const PROFILE_TIERS: Record<GpuvalProfile, readonly GpuvalTier[]> = {
  quick: ['health', 'primitives'],
  standard: ['health', 'primitives', 'burnin'],
  full: ['health', 'primitives', 'burnin', 'inference'],
};
// Includes the first pull of each tier's images through the zone cache; inference also downloads its models.
const TIER_BUDGET_S: Record<GpuvalTier, number> = {
  health: 30 * 60,
  primitives: 90 * 60,
  burnin: 2 * 3600,
  inference: 12 * 3600,
};
// Agent budgets the dispatch deadline must outlast: the runner pull, and a runner stop after a timeout.
const RUNNER_PULL_S = 30 * 60;
const RUNNER_STOP_S = 160;
const PREPARE_SCRATCH_TIMEOUT_S = 20 * 60;
const INVALID_HF_ENDPOINT = 'HF_ENDPOINT is not an http or https URL';
const NO_SCRATCH_ALLOWLIST = 'the hub sent no scratch allowlist';

function isTier(value: string): value is GpuvalTier {
  return (GPUVAL_TIERS as readonly string[]).includes(value);
}

export function runBudgetS(profile: GpuvalProfile, tests?: string[]): number {
  const tiers = tests ? tests.map((test) => test.split('.')[0] ?? '').filter(isTier) : [...PROFILE_TIERS[profile]];
  const budget = [...new Set(tiers)].reduce((sum, tier) => sum + TIER_BUDGET_S[tier], 0);
  return Math.max(budget, TIER_BUDGET_S.health);
}

// Read per call so a stale protocol dist fails this run, not the zone controller's startup.
function isHfEndpoint(endpoint: string): boolean {
  return operations['benchmark.runGpuval'].input.shape.hf_endpoint.safeParse(endpoint).success;
}

export class GpuValidationService {
  constructor(
    public readonly jobId: string,
    private readonly dispatch: GpuValidationDispatchFn,
    private readonly results: GpuValidationResultProducer,
    private readonly logger: GpuValidationServiceLogger,
    private readonly hf: HfCacheConfig = readHfCacheConfig(),
    // the zone's deploy-time pin; it wins over the release the hub sends
    private readonly zoneRunnerTag: string | null = process.env.GPUVAL_RUNNER_TAG?.trim() || null,
  ) {}

  async checkGpus(deviceId: string): Promise<Record<string, unknown>> {
    await this.logger.info(`Checking for NVIDIA GPUs on device ${deviceId}`, { jobId: this.jobId });
    try {
      const result = await this.dispatch(deviceId, 'benchmark.checkGpus', {}, { jobId: this.jobId, timeoutS: 120 });
      if (result.skip_benchmarks) {
        await this.logger.warning(
          `No usable NVIDIA GPUs on device ${deviceId}, GPU validation will be skipped` +
            (result.gpu_check_error ? ` (${result.gpu_check_error})` : ''),
          { jobId: this.jobId },
        );
        return {
          gpu_count: result.gpu_count,
          gpus: result.gpus,
          skip_benchmarks: true,
          gpu_check_error: result.gpu_check_error,
        };
      }
      await this.logger.info(`Found ${result.gpu_count} NVIDIA GPU(s): ${result.gpus.join(', ')}`, {
        jobId: this.jobId,
      });
      return { gpu_count: result.gpu_count, gpus: result.gpus, skip_benchmarks: false };
    } catch (error) {
      await this.logger.warning(
        `GPU check dispatch failed, GPU validation will be skipped: ${getErrorMessage(error)}`,
        {
          jobId: this.jobId,
        },
      );
      return { gpu_count: 0, gpus: [], skip_benchmarks: true, gpu_check_error: getErrorMessage(error) };
    }
  }

  async checkCcMode(deviceId: string): Promise<Record<string, unknown>> {
    await this.logger.info(`Checking CC mode on device ${deviceId}`, { jobId: this.jobId });
    try {
      const result = await this.dispatch(deviceId, 'benchmark.checkCcMode', {}, { jobId: this.jobId, timeoutS: 180 });
      if (result.cc_enabled) {
        await this.logger.warning('Confidential Compute is enabled, GPU validation will be skipped', {
          jobId: this.jobId,
        });
        return { cc_enabled: true, skip_benchmarks: true };
      }
      if (result.cc_check_error) {
        await this.logger.warning(`CC check failed (proceeding anyway): ${result.cc_check_error}`, {
          jobId: this.jobId,
        });
        return { cc_enabled: false, cc_check_error: result.cc_check_error };
      }
      await this.logger.info('Confidential Compute is not enabled', { jobId: this.jobId });
      return { cc_enabled: false };
    } catch (error) {
      await this.logger.warning(`CC check dispatch failed (proceeding anyway): ${getErrorMessage(error)}`, {
        jobId: this.jobId,
      });
      return { cc_enabled: false, cc_check_error: getErrorMessage(error) };
    }
  }

  async prepareScratch(args: PrepareScratchArgs): Promise<Record<string, unknown>> {
    if (args.allowlist.length === 0) {
      await this.logger.warning(
        `Scratch disk could not be prepared on device ${args.deviceId}: ${NO_SCRATCH_ALLOWLIST}`,
        { jobId: this.jobId },
      );
      return { error: NO_SCRATCH_ALLOWLIST };
    }
    try {
      const result = await this.dispatch(
        args.deviceId,
        'storage.prepareScratch',
        { allowlist: args.allowlist },
        { jobId: this.jobId, timeoutS: PREPARE_SCRATCH_TIMEOUT_S },
      );
      await this.logger.info(
        `Scratch disk ${result.device} ready on device ${args.deviceId} (${result.reused ? 'reused' : 'formatted'})`,
        { jobId: this.jobId },
      );
      return { ...result };
    } catch (error) {
      const message = getErrorMessage(error);
      await this.logger.warning(`Scratch disk could not be prepared on device ${args.deviceId}: ${message}`, {
        jobId: this.jobId,
      });
      return { error: message };
    }
  }

  async run(args: RunGpuvalArgs): Promise<Record<string, unknown>> {
    const { endpoint, token } = this.hf;
    if (endpoint && !isHfEndpoint(endpoint)) {
      await this.logger.warning(`GPU validation could not run on device ${args.deviceId}: ${INVALID_HF_ENDPOINT}`, {
        jobId: this.jobId,
      });
      return { error: INVALID_HF_ENDPOINT };
    }
    const timeoutS = runBudgetS(args.profile, args.tests);
    const runnerImage = `${args.imagePrefix}gpuval-runner:${this.zoneRunnerTag ?? args.runnerTag}`;
    await this.logger.info(
      `Running gpuval ${args.profile}${args.tests ? ` (${args.tests.join(', ')})` : ''} with ${runnerImage} on device ${args.deviceId}`,
      { jobId: this.jobId },
    );
    try {
      const result = await this.dispatch(
        args.deviceId,
        'benchmark.runGpuval',
        {
          runner_image: runnerImage,
          image_prefix: args.imagePrefix,
          profile: args.profile,
          ...(args.tests ? { tests: args.tests } : {}),
          ...(args.expectGpus ? { expect_gpus: args.expectGpus } : {}),
          run_id: args.testRunId,
          timeout_s: timeoutS,
          ...(endpoint ? { hf_endpoint: endpoint } : {}),
          ...(token ? { hf_token: token } : {}),
        },
        { jobId: this.jobId, timeoutS: timeoutS + RUNNER_PULL_S + RUNNER_STOP_S },
      );
      const { status, counts } = result.report.verdict;
      await this.logger.info(
        `gpuval verdict ${status}: ${counts.pass} pass, ${counts.warn} warn, ${counts.fail} fail, ${counts.error} error`,
        { jobId: this.jobId },
      );
      return { exit_code: result.exit_code, report: result.report };
    } catch (error) {
      const message = getErrorMessage(error);
      await this.logger.warning(`GPU validation could not run on device ${args.deviceId}: ${message}`, {
        jobId: this.jobId,
      });
      return { error: message };
    }
  }

  async report(args: ReportGpuvalArgs): Promise<Record<string, unknown>> {
    const parsed = gpuvalReport.safeParse(args.runResult.report);
    const runError = typeof args.runResult.error === 'string' ? args.runResult.error : null;
    const skipReason = typeof args.runResult.reason === 'string' ? args.runResult.reason : null;
    const exitCode = typeof args.runResult.exit_code === 'number' ? args.runResult.exit_code : null;
    const verdict = parsed.success
      ? gpuvalRunVerdict(parsed.data.verdict.status, parsed.data.run.finished_at, exitCode)
      : null;
    if (parsed.success && verdict !== parsed.data.verdict.status) {
      await this.logger.warning(
        `The gpuval run did not finish (finished_at ${parsed.data.run.finished_at ?? 'null'}, exit ${exitCode ?? 'none'}), ` +
          `so its verdict ${parsed.data.verdict.status} counts as incomplete`,
        { jobId: this.jobId },
      );
    }
    const data = parsed.success
      ? {
          // The stored report has the verdict that the device gets, so the test-run panel shows the same one.
          report: { ...parsed.data, verdict: { ...parsed.data.verdict, status: verdict } },
          exit_code: args.runResult.exit_code,
          gpu_check: args.gpuCheck,
        }
      : {
          skipped: skipReason !== null,
          reason: skipReason ?? runError ?? 'gpuval produced no report',
          gpu_check: args.gpuCheck,
        };
    const delivered = await this.results.enqueueResult({
      planId: args.planId,
      stepName: GPU_VALIDATION_RESULT_STEP,
      status: 'completed',
      deviceId: args.deviceId,
      eventType: 'stage_changed',
      actionType: 'gpu_validation',
      result: {
        test_type: 'GpuValidation',
        test_run_id: args.testRunId,
        test_passed: verdict === 'pass' || verdict === 'warn',
        data,
      },
    });
    if (!delivered) {
      throw new Error(`the GPU validation result for test run ${args.testRunId} could not be sent to the hub`);
    }
    await this.logger.info(`GPU validation result reported to hub (verdict ${verdict ?? 'none'})`, {
      jobId: this.jobId,
    });
    return { reported: true, verdict, skipped: skipReason !== null };
  }
}
