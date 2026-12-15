// Verifies NotificationEmailProcessor atomic emailSentAt claims, fresh DB notification reads, and retry claim release.
import { Test } from '@nestjs/testing';
import { UserKind } from '@repo/database';
import { EmailService } from 'src/email/email.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { NotificationEmailProcessor } from '../notification-email.processor';
import { SEND_NOTIFICATION_EMAIL_JOB } from '../notification-email.types';

describe('NotificationEmailProcessor', () => {
  let processor: NotificationEmailProcessor;

  const mockPrisma = {
    notification: {
      updateMany: vi.fn(),
      findUnique: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
    },
    organization: {
      findUnique: vi.fn(),
    },
  };

  const mockEmail = {
    send: {
      inAppNotification: vi.fn().mockResolvedValue(undefined),
    },
  };

  const mockLogger = {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };

  const storedNotification = {
    userId: 'user-1',
    organizationId: 'org-1',
    title: 'Provisioning failed',
    body: 'Timed out waiting for agent',
    href: '/deployments/dep-1',
    severity: 'error',
    details: [{ label: 'Server', value: 'srv-01' }],
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    mockPrisma.notification.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.notification.findUnique.mockResolvedValue(storedNotification);
    mockPrisma.user.findUnique.mockResolvedValue({ email: 'ops@example.com', kind: UserKind.Human });
    mockPrisma.organization.findUnique.mockResolvedValue({ name: 'Acme Infra', deletedAt: null });
    mockEmail.send.inAppNotification.mockResolvedValue(undefined);

    const moduleRef = await Test.createTestingModule({
      providers: [
        NotificationEmailProcessor,
        { provide: PrismaClient, useValue: mockPrisma },
        { provide: EmailService, useValue: mockEmail },
        { provide: `LoggerService${NotificationEmailProcessor.name}`, useValue: mockLogger },
      ],
    }).compile();

    processor = moduleRef.get(NotificationEmailProcessor);
  });

  it('claims emailSentAt atomically, loads the fresh notification row, and sends the email with active org context', async () => {
    await processor.process({
      name: SEND_NOTIFICATION_EMAIL_JOB,
      data: { notificationId: 'notif-1' },
    });

    expect(mockPrisma.notification.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'notif-1', emailSentAt: null },
      data: { emailSentAt: expect.any(Date) },
    });
    expect(mockPrisma.notification.findUnique).toHaveBeenCalledWith({
      where: { id: 'notif-1' },
      select: {
        userId: true,
        organizationId: true,
        title: true,
        body: true,
        href: true,
        severity: true,
        details: true,
      },
    });
    expect(mockEmail.send.inAppNotification).toHaveBeenCalledExactlyOnceWith({
      email: 'ops@example.com',
      title: 'Provisioning failed',
      body: 'Timed out waiting for agent',
      alertSeverity: 'error',
      organizationName: 'Acme Infra',
      details: [{ label: 'Server', value: 'srv-01' }],
      href: '/deployments/dep-1',
    });
  });

  it('skips sending when another worker already claimed notification emailSentAt or the row was removed', async () => {
    mockPrisma.notification.updateMany.mockResolvedValueOnce({ count: 0 });

    await processor.process({
      name: SEND_NOTIFICATION_EMAIL_JOB,
      data: { notificationId: 'notif-1' },
    });

    expect(mockPrisma.notification.findUnique).not.toHaveBeenCalled();
    expect(mockEmail.send.inAppNotification).not.toHaveBeenCalled();

    mockPrisma.notification.findUnique.mockResolvedValueOnce(null);

    await processor.process({
      name: SEND_NOTIFICATION_EMAIL_JOB,
      data: { notificationId: 'notif-gone' },
    });

    expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
    expect(mockEmail.send.inAppNotification).not.toHaveBeenCalled();
  });

  it('skips non-human users without releasing the terminal notification claim', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce({ email: 'bot@example.com', kind: UserKind.Service });

    await processor.process({
      name: SEND_NOTIFICATION_EMAIL_JOB,
      data: { notificationId: 'notif-1' },
    });

    expect(mockEmail.send.inAppNotification).not.toHaveBeenCalled();
    expect(mockPrisma.notification.updateMany).toHaveBeenCalledTimes(1);
  });

  it('omits organizationName when soft-deleted and ignores empty or malformed stored details', async () => {
    mockPrisma.notification.findUnique.mockResolvedValueOnce({
      ...storedNotification,
      organizationId: 'org-deleted',
      href: null,
      severity: null,
      details: { invalid: true },
    });
    mockPrisma.organization.findUnique.mockResolvedValueOnce({
      name: 'Deleted Org',
      deletedAt: new Date('2026-11-01T00:00:00.000Z'),
    });

    await processor.process({
      name: SEND_NOTIFICATION_EMAIL_JOB,
      data: { notificationId: 'notif-1' },
    });

    expect(mockEmail.send.inAppNotification).toHaveBeenCalledExactlyOnceWith({
      email: 'ops@example.com',
      title: 'Provisioning failed',
      body: 'Timed out waiting for agent',
    });

    mockPrisma.notification.findUnique.mockResolvedValueOnce({
      ...storedNotification,
      organizationId: null,
      href: null,
      severity: null,
      details: [],
    });

    await processor.process({
      name: SEND_NOTIFICATION_EMAIL_JOB,
      data: { notificationId: 'notif-empty-details' },
    });

    expect(mockEmail.send.inAppNotification).toHaveBeenLastCalledWith({
      email: 'ops@example.com',
      title: 'Provisioning failed',
      body: 'Timed out waiting for agent',
    });
  });

  it('releases the notification emailSentAt claim and rethrows so BullMQ retries when SMTP fails', async () => {
    mockEmail.send.inAppNotification.mockRejectedValueOnce(new Error('smtp connection refused'));

    await expect(
      processor.process({
        name: SEND_NOTIFICATION_EMAIL_JOB,
        data: { notificationId: 'notif-1' },
      }),
    ).rejects.toThrow('smtp connection refused');

    expect(mockPrisma.notification.updateMany).toHaveBeenCalledTimes(2);
    const claimedAt = mockPrisma.notification.updateMany.mock.calls[0]?.[0]?.data?.emailSentAt;
    expect(mockPrisma.notification.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: 'notif-1', emailSentAt: claimedAt },
      data: { emailSentAt: null },
    });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to send notification email notif-1: smtp connection refused'),
    );
  });

  it('logs an error and still rethrows the SMTP failure if releasing the claim fails', async () => {
    mockEmail.send.inAppNotification.mockRejectedValueOnce(new Error('smtp down'));
    mockPrisma.notification.updateMany.mockResolvedValueOnce({ count: 1 }).mockRejectedValueOnce(new Error('db down'));

    await expect(
      processor.process({
        name: SEND_NOTIFICATION_EMAIL_JOB,
        data: { notificationId: 'notif-1' },
      }),
    ).rejects.toThrow('smtp down');

    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to release notification email claim notif-1'),
    );
  });

  it('skips unrecognized job names and rejects malformed job payloads', async () => {
    await processor.process({
      name: 'unexpected-job',
      data: {},
    });

    expect(mockLogger.warn).toHaveBeenCalledWith('[notification-email] Unknown job name "unexpected-job" — skipping.');
    expect(mockEmail.send.inAppNotification).not.toHaveBeenCalled();

    await expect(
      processor.process({
        name: SEND_NOTIFICATION_EMAIL_JOB,
        data: { notificationId: '' },
      }),
    ).rejects.toThrow();
  });
});
