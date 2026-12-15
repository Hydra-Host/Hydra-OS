// Verifies EmailQueueService enqueues stateless outbound email jobs with default retry options and best-effort error logging.
import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { EmailQueueService } from '../email-queue.service';
import {
  DEFAULT_OUTBOUND_EMAIL_JOB_OPTIONS,
  OUTBOUND_EMAIL_QUEUE,
  SEND_OUTBOUND_EMAIL_JOB,
  type OutboundEmailJobInput,
} from '../outbound-email.types';

describe('EmailQueueService', () => {
  let service: EmailQueueService;

  const mockQueue = {
    add: vi.fn().mockResolvedValue({ id: 'job-1' }),
  };

  const mockLogger = {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };

  const rawJob: OutboundEmailJobInput = {
    kind: 'raw',
    message: {
      to: 'ops@example.com',
      subject: 'Hello',
      html: '<p>Hello</p>',
    },
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    mockQueue.add.mockResolvedValue({ id: 'job-1' });

    const moduleRef = await Test.createTestingModule({
      providers: [
        EmailQueueService,
        { provide: getQueueToken(OUTBOUND_EMAIL_QUEUE), useValue: mockQueue },
        { provide: `LoggerService${EmailQueueService.name}`, useValue: mockLogger },
      ],
    }).compile();

    service = moduleRef.get(EmailQueueService);
  });

  it('enqueues outbound email jobs with default retry options and allows per-call overrides', async () => {
    await service.enqueue(rawJob);

    expect(mockQueue.add).toHaveBeenCalledExactlyOnceWith(
      SEND_OUTBOUND_EMAIL_JOB,
      rawJob,
      DEFAULT_OUTBOUND_EMAIL_JOB_OPTIONS,
    );

    await service.enqueue(rawJob, { jobId: 'raw-1', attempts: 5 });

    expect(mockQueue.add).toHaveBeenLastCalledWith(SEND_OUTBOUND_EMAIL_JOB, rawJob, {
      ...DEFAULT_OUTBOUND_EMAIL_JOB_OPTIONS,
      jobId: 'raw-1',
      attempts: 5,
    });
  });

  it('logs a warning and swallows queue errors during enqueueBestEffort', async () => {
    mockQueue.add.mockRejectedValueOnce(new Error('socket closed'));

    await expect(service.enqueueBestEffort(rawJob)).resolves.toBeUndefined();

    expect(mockLogger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('Failed to enqueue outbound email (raw): socket closed'),
    );
  });

  it('adds invitation context to an enqueue failure without storing it on the job', async () => {
    mockQueue.add.mockRejectedValueOnce(new Error('socket closed'));
    const job: OutboundEmailJobInput = {
      kind: 'organizationInvite',
      email: 'invitee@example.com',
      invitationId: 'inv-1',
      inviterName: 'Ada',
      organizationName: 'Analytical Engines',
    };

    await expect(
      service.enqueueBestEffort(job, { jobId: 'org-invite-inv-1' }, 'invitationId=inv-1 organizationId=org-1'),
    ).resolves.toBeUndefined();

    expect(mockLogger.warn).toHaveBeenCalledExactlyOnceWith(
      'Failed to enqueue outbound email (organizationInvite) invitationId=inv-1 organizationId=org-1: socket closed',
    );
    expect(mockQueue.add).toHaveBeenCalledExactlyOnceWith(SEND_OUTBOUND_EMAIL_JOB, job, {
      ...DEFAULT_OUTBOUND_EMAIL_JOB_OPTIONS,
      jobId: 'org-invite-inv-1',
    });
  });
});
