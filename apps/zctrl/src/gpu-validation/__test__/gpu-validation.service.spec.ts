import { GPU_VALIDATION_RESULT_STEP, gpuvalReport, type GpuvalReport } from '@repo/zctrl-agent-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  GpuValidationService,
  runBudgetS,
  type GpuValidationDispatchFn,
  type GpuValidationResultProducer,
  type GpuValidationServiceLogger,
  type RunGpuvalArgs,
} from '../gpu-validation.service';
import type { HfCacheConfig } from '../hf-cache.config';

function makeService(hf: HfCacheConfig = { endpoint: null, token: null }, zoneRunnerTag: string | null = null) {
  const enqueueResult = vi.fn<GpuValidationResultProducer['enqueueResult']>().mockResolvedValue(true);
  const dispatch = vi.fn<GpuValidationDispatchFn>().mockResolvedValue({});
  const logger: GpuValidationServiceLogger = {
    info: vi.fn().mockResolvedValue(undefined),
    warning: vi.fn().mockResolvedValue(undefined),
  };
  const service = new GpuValidationService('job-1', dispatch, { enqueueResult }, logger, hf, zoneRunnerTag);
  return { service, enqueueResult, dispatch, logger };
}

const RUN_ARGS: RunGpuvalArgs = {
  deviceId: 'dev-1',
  testRunId: 'run-1',
  profile: 'standard',
  imagePrefix: 'brokkr.lan:5000/project/',
  runnerTag: 'v1.0.0',
};

function loggedText(logger: GpuValidationServiceLogger): string {
  return JSON.stringify([vi.mocked(logger.info).mock.calls, vi.mocked(logger.warning).mock.calls]);
}

describe('runBudgetS', () => {
  it.each([
    ['quick', 2 * 3600],
    ['standard', 4 * 3600],
    ['full', 16 * 3600],
  ] as const)('gives the %s profile %i seconds', (profile, seconds) => {
    expect(runBudgetS(profile)).toBe(seconds);
  });

  it('budgets a selection by the tiers it touches, once per tier', () => {
    expect(runBudgetS('full', ['health'])).toBe(30 * 60);
    expect(runBudgetS('quick', ['primitives.gemm', 'primitives.hbm'])).toBe(90 * 60);
    expect(runBudgetS('quick', ['health', 'burnin.dcgm'])).toBe(30 * 60 + 2 * 3600);
  });

  it('never budgets less than the health tier', () => {
    expect(runBudgetS('quick', ['unknown'])).toBe(30 * 60);
  });
});

describe('GpuValidationService.checkGpus', () => {
  it('reports the GPUs found and lets the run go ahead', async () => {
    const { service, dispatch, logger } = makeService();
    dispatch.mockResolvedValue({ gpu_count: 2, gpus: ['NVIDIA A100', 'NVIDIA A100'], skip_benchmarks: false });

    const result = await service.checkGpus('dev-1');

    expect(dispatch).toHaveBeenCalledWith('dev-1', 'benchmark.checkGpus', {}, { jobId: 'job-1', timeoutS: 120 });
    expect(result).toEqual({ gpu_count: 2, gpus: ['NVIDIA A100', 'NVIDIA A100'], skip_benchmarks: false });
    expect(logger.warning).not.toHaveBeenCalled();
  });

  it('skips the run when the agent reports no GPUs, with the probe error', async () => {
    const { service, dispatch } = makeService();
    dispatch.mockResolvedValue({ gpu_count: 0, gpus: [], skip_benchmarks: true, gpu_check_error: 'exit=9' });

    expect(await service.checkGpus('dev-1')).toEqual({
      gpu_count: 0,
      gpus: [],
      skip_benchmarks: true,
      gpu_check_error: 'exit=9',
    });
  });

  it('skips the run when the dispatch itself fails', async () => {
    const { service, dispatch } = makeService();
    dispatch.mockRejectedValue(new Error('agent not connected'));

    expect(await service.checkGpus('dev-1')).toEqual({
      gpu_count: 0,
      gpus: [],
      skip_benchmarks: true,
      gpu_check_error: 'agent not connected',
    });
  });
});

describe('GpuValidationService.checkCcMode', () => {
  it('skips the run when Confidential Compute is enabled', async () => {
    const { service, dispatch } = makeService();
    dispatch.mockResolvedValue({ cc_enabled: true });

    expect(await service.checkCcMode('dev-1')).toEqual({ cc_enabled: true, skip_benchmarks: true });
    expect(dispatch).toHaveBeenCalledWith('dev-1', 'benchmark.checkCcMode', {}, { jobId: 'job-1', timeoutS: 180 });
  });

  it('goes ahead with the probe error when the probe could not run', async () => {
    const { service, dispatch } = makeService();
    dispatch.mockResolvedValue({ cc_enabled: false, cc_check_error: 'pip failed' });

    expect(await service.checkCcMode('dev-1')).toEqual({ cc_enabled: false, cc_check_error: 'pip failed' });
  });

  it('goes ahead when the dispatch fails', async () => {
    const { service, dispatch } = makeService();
    dispatch.mockRejectedValue(new Error('agent not connected'));

    expect(await service.checkCcMode('dev-1')).toEqual({ cc_enabled: false, cc_check_error: 'agent not connected' });
  });
});

describe('GpuValidationService.prepareScratch', () => {
  const allowlist = [{ serial: 'S1', wwn: null }];

  it('dispatches storage.prepareScratch with the allowlist', async () => {
    const { service, dispatch } = makeService();
    const disk = { device: 'nvme1n1', serial: 'S1', wwn: null, size_bytes: 1, reused: true };
    dispatch.mockResolvedValue(disk);

    expect(await service.prepareScratch({ deviceId: 'dev-1', allowlist })).toEqual(disk);
    expect(dispatch).toHaveBeenCalledWith(
      'dev-1',
      'storage.prepareScratch',
      { allowlist },
      { jobId: 'job-1', timeoutS: 1200 },
    );
  });

  it('returns the error instead of throwing so the run is still reported', async () => {
    const { service, dispatch } = makeService();
    dispatch.mockRejectedValue(new Error('no empty disk for scratch'));

    expect(await service.prepareScratch({ deviceId: 'dev-1', allowlist })).toEqual({
      error: 'no empty disk for scratch',
    });
  });

  it('returns an error without dispatching when the hub sent no allowlist', async () => {
    const { service, dispatch } = makeService();

    expect(await service.prepareScratch({ deviceId: 'dev-1', allowlist: [] })).toEqual({
      error: 'the hub sent no scratch allowlist',
    });
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('GpuValidationService.run', () => {
  it('dispatches the pinned runner with the profile, the run id and a deadline past the run budget', async () => {
    const { service, dispatch } = makeService();
    dispatch.mockRejectedValue(new Error('stop'));

    await service.run({ ...RUN_ARGS, tests: ['health'], expectGpus: 8 });

    expect(dispatch).toHaveBeenCalledWith(
      'dev-1',
      'benchmark.runGpuval',
      {
        runner_image: 'brokkr.lan:5000/project/gpuval-runner:v1.0.0',
        image_prefix: 'brokkr.lan:5000/project/',
        profile: 'standard',
        tests: ['health'],
        expect_gpus: 8,
        run_id: 'run-1',
        timeout_s: 1800,
      },
      { jobId: 'job-1', timeoutS: 1800 + 1800 + 160 },
    );
  });

  // a deploy with an empty tag renders GPUVAL_RUNNER_TAG="", which must run the hub's tag and not `gpuval-runner:`
  it.each([
    ['1.0.3-rc1 ', 'gpuval-runner:1.0.3-rc1'],
    ['  ', 'gpuval-runner:v1.0.0'],
  ])('takes the zone tag from GPUVAL_RUNNER_TAG=%j, a blank one meaning the tag the hub sends', async (env, image) => {
    const { dispatch, enqueueResult, logger } = makeService();
    vi.stubEnv('GPUVAL_RUNNER_TAG', env);
    const service = new GpuValidationService('job-1', dispatch, { enqueueResult }, logger, {
      endpoint: null,
      token: null,
    });
    vi.unstubAllEnvs();
    dispatch.mockRejectedValue(new Error('stop'));

    await service.run(RUN_ARGS);

    expect(dispatch.mock.calls[0]?.[2]).toMatchObject({ runner_image: `brokkr.lan:5000/project/${image}` });
  });

  it("runs the zone's runner tag instead of the release the hub pins", async () => {
    const { service, dispatch, logger } = makeService(undefined, 'latest-abc123');
    dispatch.mockRejectedValue(new Error('stop'));

    await service.run(RUN_ARGS);

    expect(dispatch.mock.calls[0]?.[2]).toMatchObject({
      runner_image: 'brokkr.lan:5000/project/gpuval-runner:latest-abc123',
    });
    expect(loggedText(logger)).toContain('gpuval-runner:latest-abc123');
  });

  it('leaves the selection and the GPU count out when the hub sent none', async () => {
    const { service, dispatch } = makeService();
    dispatch.mockRejectedValue(new Error('stop'));

    await service.run(RUN_ARGS);

    const input = dispatch.mock.calls[0]?.[2];
    expect(input).not.toHaveProperty('tests');
    expect(input).not.toHaveProperty('expect_gpus');
    expect(input).toMatchObject({ timeout_s: 4 * 3600 });
  });

  it('sends the Hugging Face endpoint and token the zone controller has, and never logs the token', async () => {
    const { service, dispatch, logger } = makeService({ endpoint: 'http://brokkr.lan:8095', token: 'hf_secret' });
    dispatch.mockRejectedValue(new Error('stop'));

    await service.run(RUN_ARGS);

    expect(dispatch.mock.calls[0]?.[2]).toMatchObject({ hf_endpoint: 'http://brokkr.lan:8095', hf_token: 'hf_secret' });
    expect(loggedText(logger)).not.toContain('hf_secret');
  });

  it('returns an error without dispatching when HF_ENDPOINT is not an http URL', async () => {
    const { service, dispatch } = makeService({ endpoint: 'ftp://cache', token: null });

    expect(await service.run(RUN_ARGS)).toEqual({ error: 'HF_ENDPOINT is not an http or https URL' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('returns the dispatch error instead of throwing so the report step still runs', async () => {
    const { service, dispatch } = makeService();
    dispatch.mockRejectedValue(new Error('gpuval wrote no report.json (exit 3)'));

    expect(await service.run(RUN_ARGS)).toEqual({ error: 'gpuval wrote no report.json (exit 3)' });
  });
});

describe('GpuValidationService.report without a report', () => {
  const gpuCheck = { gpu_count: 0, gpus: [], skip_benchmarks: true };

  it('closes the test run as a failed skip with the skip reason', async () => {
    const { service, enqueueResult } = makeService();

    const out = await service.report({
      planId: 'plan-1',
      deviceId: 'dev-1',
      testRunId: 'run-1',
      runResult: { skipped: true, reason: 'No usable NVIDIA GPUs' },
      gpuCheck,
    });

    expect(enqueueResult).toHaveBeenCalledWith({
      planId: 'plan-1',
      stepName: GPU_VALIDATION_RESULT_STEP,
      status: 'completed',
      deviceId: 'dev-1',
      eventType: 'stage_changed',
      actionType: 'gpu_validation',
      result: {
        test_type: 'GpuValidation',
        test_run_id: 'run-1',
        test_passed: false,
        data: { skipped: true, reason: 'No usable NVIDIA GPUs', gpu_check: gpuCheck },
      },
    });
    expect(out).toEqual({ reported: true, verdict: null, skipped: true });
  });

  it('gives the run error as the reason', async () => {
    const { service, enqueueResult } = makeService();

    await service.report({
      planId: 'plan-1',
      deviceId: 'dev-1',
      testRunId: 'run-1',
      runResult: { error: 'scratch disk: no empty disk for scratch' },
      gpuCheck: null,
    });

    expect(enqueueResult.mock.calls[0]?.[0].result).toMatchObject({
      test_passed: false,
      data: { skipped: false, reason: 'scratch disk: no empty disk for scratch', gpu_check: null },
    });
  });

  it('says gpuval produced no report when the run left neither a report nor an error', async () => {
    const { service, enqueueResult } = makeService();

    await service.report({ planId: 'p', deviceId: 'd', testRunId: 'r', runResult: {}, gpuCheck: null });

    expect(enqueueResult.mock.calls[0]?.[0].result).toMatchObject({
      test_passed: false,
      data: { skipped: false, reason: 'gpuval produced no report' },
    });
  });

  it('fails the step instead of claiming success when the result cannot be sent to the hub', async () => {
    const { service, enqueueResult, logger } = makeService();
    enqueueResult.mockResolvedValue(false);

    await expect(
      service.report({ planId: 'p', deviceId: 'd', testRunId: 'run-1', runResult: {}, gpuCheck: null }),
    ).rejects.toThrow('the GPU validation result for test run run-1 could not be sent to the hub');
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('reported to hub'), expect.anything());
  });

  it('treats a report that is not a gpuval v1 report as no report', async () => {
    const { service, enqueueResult } = makeService();

    await service.report({
      planId: 'p',
      deviceId: 'd',
      testRunId: 'r',
      runResult: { report: { verdict: { status: 'pass' } } },
      gpuCheck: null,
    });

    expect(enqueueResult.mock.calls[0]?.[0].result).toMatchObject({ test_passed: false });
  });
});

describe('GpuValidationService.report with a report', () => {
  // The parse is stubbed with only the fields that report() reads: the repo keeps no made-up gpuval reports, and
  // @repo/zctrl-agent-protocol tests the schema.
  function stubReport(finishedAt: string | null): GpuvalReport {
    const report = { run: { finished_at: finishedAt }, verdict: { status: 'pass' } } as unknown as GpuvalReport;
    vi.spyOn(gpuvalReport, 'safeParse').mockReturnValue({ success: true, data: report });
    return report;
  }

  afterEach(() => vi.restoreAllMocks());

  it('passes a run that gpuval finished with exit 0 and keeps its verdict', async () => {
    const { service, enqueueResult, logger } = makeService();
    const report = stubReport('2026-11-18T22:05:00Z');

    const out = await service.report({
      planId: 'p',
      deviceId: 'd',
      testRunId: 'r',
      runResult: { report, exit_code: 0 },
      gpuCheck: null,
    });

    expect(enqueueResult.mock.calls[0]?.[0].result).toMatchObject({
      test_passed: true,
      data: { report: { verdict: { status: 'pass' } }, exit_code: 0 },
    });
    expect(out).toMatchObject({ reported: true, verdict: 'pass' });
    expect(logger.warning).not.toHaveBeenCalled();
  });

  it('stores the pass of a run that did not finish as incomplete and does not pass the device', async () => {
    const { service, enqueueResult, logger } = makeService();
    const report = stubReport(null);

    const out = await service.report({
      planId: 'p',
      deviceId: 'd',
      testRunId: 'r',
      runResult: { report, exit_code: -1 },
      gpuCheck: null,
    });

    expect(enqueueResult.mock.calls[0]?.[0].result).toMatchObject({
      test_passed: false,
      data: { report: { run: { finished_at: null }, verdict: { status: 'incomplete' } }, exit_code: -1 },
    });
    expect(out).toMatchObject({ reported: true, verdict: 'incomplete' });
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining('its verdict pass counts as incomplete'), {
      jobId: 'job-1',
    });
  });
});
