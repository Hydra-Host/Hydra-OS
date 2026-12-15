import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { GPUVAL_RUNNER_TAG } from '@repo/api-client';
import { JobType } from '@repo/database';
import { LifecycleService } from 'src/lifecycle/lifecycle.service';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { ZctrlQueueService } from '../../queue/zctrl-queue.service';
import { BenchmarksRepository } from '../benchmarks.repository';
import { GpuValidationService } from '../gpu-validation.service';

const DEVICE_UUID = '550e8400-e29b-41d4-a716-446655440099';
const ZONE_ID = '1-1-1';
const LIFECYCLE_JOB_ID = 'lifecycle-job-1';

describe('GpuValidationService', () => {
  let service: GpuValidationService;
  let mockFindDevice: Mock;
  let mockCountGpus: Mock;
  let mockCreateRun: Mock;
  let mockDeleteRun: Mock;
  let mockEnqueueSagaJob: Mock;
  let mockRunSystem: Mock;
  let mockConfigGet: Mock;
  let mockScratchEvidence: Mock;

  beforeEach(async () => {
    mockFindDevice = vi.fn().mockResolvedValue({ role: 'Server', zoneId: ZONE_ID });
    mockCountGpus = vi.fn().mockResolvedValue(8);
    mockCreateRun = vi.fn().mockResolvedValue({ id: 'run-1' });
    mockDeleteRun = vi.fn().mockResolvedValue({ id: 'run-1' });
    mockEnqueueSagaJob = vi.fn().mockResolvedValue({ id: 'bullmq-job-1' });
    mockConfigGet = vi.fn().mockReturnValue(undefined);
    mockRunSystem = vi.fn(async (params: { dispatch: (jobId: string) => Promise<void> }) => {
      await params.dispatch(LIFECYCLE_JOB_ID);
      return { data: { id: LIFECYCLE_JOB_ID } };
    });
    mockScratchEvidence = vi.fn().mockResolvedValue({
      lifecycleStatus: 'INVENTORY',
      latestReport: {
        actionType: 'deprovision',
        result: 'pass',
        recordedAt: new Date('2026-10-01T00:00:00Z'),
        report: { disks: [{ serial: 'S1', wwn: 'eui.0001', result: 'pass' }] },
      },
      latestDeploymentStart: null,
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GpuValidationService,
        {
          provide: BenchmarksRepository,
          useValue: {
            findDevice: mockFindDevice,
            countNvidiaGpus: mockCountGpus,
            createRunningDeviceTestRun: mockCreateRun,
            deleteDeviceTestRun: mockDeleteRun,
            getScratchWipeEvidence: mockScratchEvidence,
          },
        },
        { provide: ZctrlQueueService, useValue: { enqueueSagaJob: mockEnqueueSagaJob } },
        { provide: LifecycleService, useValue: { runSystem: mockRunSystem } },
        { provide: ConfigService, useValue: { get: mockConfigGet } },
        {
          provide: `LoggerService${GpuValidationService.name}`,
          useValue: {
            log: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
            verbose: vi.fn(),
            setContext: vi.fn().mockReturnThis(),
          },
        },
      ],
    }).compile();

    service = module.get(GpuValidationService);
  });

  afterEach(() => vi.clearAllMocks());

  it('creates one GpuValidation test run and enqueues the gpu_validation saga with the pinned runner', async () => {
    const result = await service.runGpuValidation(DEVICE_UUID, { profile: 'standard' });

    expect(mockCreateRun).toHaveBeenCalledWith(DEVICE_UUID, 'GpuValidation');
    expect(mockRunSystem).toHaveBeenCalledWith(
      expect.objectContaining({
        jobType: JobType.GpuValidation,
        deviceId: DEVICE_UUID,
        zoneId: ZONE_ID,
        source: 'manual',
      }),
    );
    const [zoneId, sagaName, planId, payload, jobKey] = mockEnqueueSagaJob.mock.calls[0];
    expect([zoneId, sagaName, planId, jobKey]).toEqual([ZONE_ID, 'gpu_validation', LIFECYCLE_JOB_ID, DEVICE_UUID]);
    expect(payload).toEqual({
      device_id: DEVICE_UUID,
      test_run_id: 'run-1',
      profile: 'standard',
      expect_gpus: 8,
      image_prefix: 'brokkr.lan:5000/inference-benchmarks/',
      runner_tag: GPUVAL_RUNNER_TAG,
      scratch_allowlist: [{ serial: 'S1', wwn: 'eui.0001' }],
    });
    expect(result).toEqual({ enqueued: true, plan_id: LIFECYCLE_JOB_ID, test_run_id: 'run-1' });
  });

  it('pins a released gpuval version', () => {
    expect(GPUVAL_RUNNER_TAG).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('sends each requested tier once', async () => {
    await service.runGpuValidation(DEVICE_UUID, { profile: 'full', tiers: ['health', 'burnin', 'health'] });

    expect(mockEnqueueSagaJob.mock.calls[0][3].tests).toEqual(['health', 'burnin']);
  });

  it('leaves the tiers out for an empty selection', async () => {
    await service.runGpuValidation(DEVICE_UUID, { profile: 'quick', tiers: [] });

    expect(mockEnqueueSagaJob.mock.calls[0][3]).not.toHaveProperty('tests');
  });

  it('leaves the expected GPU count out when the inventory lists no NVIDIA GPU', async () => {
    mockCountGpus.mockResolvedValue(0);

    await service.runGpuValidation(DEVICE_UUID, { profile: 'quick' });

    expect(mockEnqueueSagaJob.mock.calls[0][3]).not.toHaveProperty('expect_gpus');
  });

  it('takes the image prefix and a runner tag override from the configuration', async () => {
    mockConfigGet.mockImplementation(
      (key: string) =>
        ({ INFERENCE_BENCHMARKS_IMAGE_PREFIX: 'registry.example/bench/', GPUVAL_RUNNER_TAG: 'latest-abc123' })[key],
    );

    await service.runGpuValidation(DEVICE_UUID, { profile: 'quick' });

    expect(mockEnqueueSagaJob.mock.calls[0][3]).toMatchObject({
      image_prefix: 'registry.example/bench/',
      runner_tag: 'latest-abc123',
    });
  });

  it('rejects an unknown device', async () => {
    mockFindDevice.mockResolvedValue(null);

    await expect(service.runGpuValidation(DEVICE_UUID, { profile: 'quick' })).rejects.toThrow('not found');
  });

  it('skips a device with no role without creating a test run', async () => {
    mockFindDevice.mockResolvedValue({ role: null, zoneId: ZONE_ID });

    await expect(service.runGpuValidation(DEVICE_UUID, { profile: 'quick' })).resolves.toEqual({ skipped: true });
    expect(mockCreateRun).not.toHaveBeenCalled();
    expect(mockEnqueueSagaJob).not.toHaveBeenCalled();
  });

  it('rejects a device without a zone', async () => {
    mockFindDevice.mockResolvedValue({ role: 'Server', zoneId: null });

    await expect(service.runGpuValidation(DEVICE_UUID, { profile: 'quick' })).rejects.toThrow(
      'is not assigned to a zone',
    );
  });

  it('rejects a device whose disks were not wiped since its last deployment, before creating a test run', async () => {
    mockScratchEvidence.mockResolvedValue({
      lifecycleStatus: 'INVENTORY',
      latestReport: {
        actionType: 'deprovision',
        result: 'pass',
        recordedAt: new Date('2026-08-01T00:00:00Z'),
        report: { disks: [{ serial: 'S1', wwn: null, result: 'pass' }] },
      },
      latestDeploymentStart: new Date('2026-09-01T00:00:00Z'),
    });

    await expect(service.runGpuValidation(DEVICE_UUID, { profile: 'quick' })).rejects.toThrow(
      'deployed after its latest disk wipe',
    );
    expect(mockCreateRun).not.toHaveBeenCalled();
    expect(mockEnqueueSagaJob).not.toHaveBeenCalled();
  });

  it('rejects a device with no server record', async () => {
    mockScratchEvidence.mockResolvedValue(null);

    await expect(service.runGpuValidation(DEVICE_UUID, { profile: 'quick' })).rejects.toThrow('has no server record');
    expect(mockCreateRun).not.toHaveBeenCalled();
  });

  it('deletes the test run and keeps the error when the saga cannot be enqueued', async () => {
    mockEnqueueSagaJob.mockRejectedValue(new Error('queue unavailable'));

    await expect(service.runGpuValidation(DEVICE_UUID, { profile: 'quick' })).rejects.toThrow('queue unavailable');
    expect(mockDeleteRun).toHaveBeenCalledWith('run-1');
  });

  it('keeps the test run when the job fails after the saga was queued', async () => {
    mockRunSystem.mockImplementation(async (params: { dispatch: (jobId: string) => Promise<void> }) => {
      await params.dispatch(LIFECYCLE_JOB_ID);
      throw new Error('job row update failed');
    });

    await expect(service.runGpuValidation(DEVICE_UUID, { profile: 'quick' })).rejects.toThrow('job row update failed');
    expect(mockDeleteRun).not.toHaveBeenCalled();
  });

  it('keeps the enqueue error when the test run cannot be deleted', async () => {
    mockEnqueueSagaJob.mockRejectedValue(new Error('queue unavailable'));
    mockDeleteRun.mockRejectedValue(new Error('database down'));

    await expect(service.runGpuValidation(DEVICE_UUID, { profile: 'quick' })).rejects.toThrow('queue unavailable');
  });
});
