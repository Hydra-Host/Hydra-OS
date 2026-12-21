import { JobType, LifecycleJobPhase, RequestSource } from '@repo/database';
import { LifecycleJobRecord } from '@repo/lifecycle';
import { vi } from 'vitest';
import { RESULT_CORRELATION_MODE_ENV, type ResultCorrelationMode } from '../result-correlation';
import { ZctrlQueueService } from '../zctrl-queue.service';
import { ZctrlResultsConsumer, type ProcessableJob } from '../zctrl-results.consumer';

export class TestableConsumer extends ZctrlResultsConsumer {
  invoke(job: ProcessableJob): Promise<void> {
    return this.processResult(job);
  }
}

export function provisionJob(id: string, deviceId: string): LifecycleJobRecord {
  return LifecycleJobRecord.build({
    id,
    jobType: JobType.Provision,
    phase: LifecycleJobPhase.RUNNING,
    deviceId,
    deploymentId: null,
    organizationId: null,
    performedBy: null,
    source: RequestSource.API,
    payload: {},
  });
}

export function zctrlQueueServiceProvider() {
  return {
    provide: ZctrlQueueService,
    useValue: { trackQueueJobsSource: vi.fn(), untrackQueueJobsSource: vi.fn() },
  };
}

export function stubCorrelationMode(mode: ResultCorrelationMode): void {
  vi.stubEnv(RESULT_CORRELATION_MODE_ENV, mode);
}
