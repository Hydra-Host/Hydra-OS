// Verifies OutboundEmailProcessor dispatches each job kind, skips unknown names, and stops retrying permanent send failures.
import { PermanentEmailSendError } from '@hydrahost/plugin-sdk';
import { Test } from '@nestjs/testing';
import { UnrecoverableError } from 'bullmq';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { EmailService } from '../email.service';
import { OutboundEmailProcessor } from '../outbound-email.processor';
import { SEND_OUTBOUND_EMAIL_JOB, type OutboundEmailJob } from '../outbound-email.types';

type DispatchCase = Exclude<OutboundEmailJob, { kind: 'raw' }>;

const dispatchCases: DispatchCase[] = [
  {
    kind: 'reservationInvite',
    from: 'supplier@example.com',
    emails: ['buyer@example.com'],
    reservationEndDate: '1/1/2027',
  },
  {
    kind: 'organizationInvite',
    email: 'invitee@example.com',
    invitationId: 'inv-1',
    inviterName: 'Ada',
    organizationName: 'Analytical Engines',
  },
  {
    kind: 'emailVerification',
    email: 'ada@example.com',
    code: '123456',
    firstName: 'Ada',
    expirationDate: 'Wed, 23 Sep 2026 12:05:00 GMT',
  },
  {
    kind: 'signUpCode',
    email: 'ada@example.com',
    code: '654321',
    expirationDate: 'Wed, 23 Sep 2026 12:05:00 GMT',
  },
  {
    kind: 'passwordReset',
    email: 'ada@example.com',
    firstName: 'Ada',
    url: 'https://app.example/reset',
  },
  {
    kind: 'existingAccountSignUp',
    email: 'ada@example.com',
    firstName: 'Ada',
  },
];

describe('OutboundEmailProcessor', () => {
  let processor: OutboundEmailProcessor;

  const mockEmail = {
    sendRaw: vi.fn().mockResolvedValue(undefined),
    send: {
      reservationInvite: vi.fn().mockResolvedValue(undefined),
      organizationInvite: vi.fn().mockResolvedValue(undefined),
      emailVerification: vi.fn().mockResolvedValue(undefined),
      signUpCode: vi.fn().mockResolvedValue(undefined),
      passwordReset: vi.fn().mockResolvedValue(undefined),
      existingAccountSignUp: vi.fn().mockResolvedValue(undefined),
    },
  };

  const mockLogger = {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    mockEmail.sendRaw.mockResolvedValue(undefined);

    const moduleRef = await Test.createTestingModule({
      providers: [
        OutboundEmailProcessor,
        { provide: EmailService, useValue: mockEmail },
        { provide: `LoggerService${OutboundEmailProcessor.name}`, useValue: mockLogger },
      ],
    }).compile();

    processor = moduleRef.get(OutboundEmailProcessor);
  });

  it('dispatches raw outbound email jobs via EmailService.sendRaw and propagates send errors for retry', async () => {
    await processor.process({
      name: SEND_OUTBOUND_EMAIL_JOB,
      data: {
        kind: 'raw',
        message: {
          to: ['ops@example.com', 'noc@example.com'],
          subject: 'Maintenance window',
          html: '<p>Scheduled maintenance</p>',
          text: 'Scheduled maintenance',
          from: 'alerts@example.com',
        },
      },
    });

    expect(mockEmail.sendRaw).toHaveBeenCalledExactlyOnceWith({
      to: ['ops@example.com', 'noc@example.com'],
      subject: 'Maintenance window',
      html: '<p>Scheduled maintenance</p>',
      text: 'Scheduled maintenance',
      from: 'alerts@example.com',
    });

    mockEmail.sendRaw.mockRejectedValueOnce(new Error('smtp timeout'));

    await expect(
      processor.process({
        name: SEND_OUTBOUND_EMAIL_JOB,
        data: {
          kind: 'raw',
          message: {
            to: 'ops@example.com',
            subject: 'Retry me',
            html: '<p>Retry me</p>',
          },
        },
      }),
    ).rejects.toThrow('smtp timeout');
  });

  it('skips unrecognized job names and rejects malformed job payloads', async () => {
    await processor.process({
      name: 'unexpected-job',
      data: {},
    });

    expect(mockLogger.warn).toHaveBeenCalledWith('[outbound-email] Unknown job name "unexpected-job" — skipping.');
    expect(mockEmail.sendRaw).not.toHaveBeenCalled();

    await expect(
      processor.process({
        name: SEND_OUTBOUND_EMAIL_JOB,
        data: { kind: 'unknown' },
      }),
    ).rejects.toThrow();
  });

  it.each(dispatchCases)('dispatches $kind', async (data) => {
    vi.clearAllMocks();
    await processor.process({ name: SEND_OUTBOUND_EMAIL_JOB, data });

    switch (data.kind) {
      case 'reservationInvite':
        expect(mockEmail.send.reservationInvite).toHaveBeenCalledExactlyOnceWith({
          from: data.from,
          emails: data.emails,
          reservationEndDate: data.reservationEndDate,
        });
        break;
      case 'organizationInvite':
        expect(mockEmail.send.organizationInvite).toHaveBeenCalledExactlyOnceWith({
          email: data.email,
          invitationId: data.invitationId,
          inviterName: data.inviterName,
          organizationName: data.organizationName,
        });
        break;
      case 'emailVerification':
        expect(mockEmail.send.emailVerification).toHaveBeenCalledExactlyOnceWith({
          email: data.email,
          code: data.code,
          firstName: data.firstName,
          expirationDate: data.expirationDate,
        });
        break;
      case 'signUpCode':
        expect(mockEmail.send.signUpCode).toHaveBeenCalledExactlyOnceWith({
          email: data.email,
          code: data.code,
          expirationDate: data.expirationDate,
        });
        break;
      case 'passwordReset':
        expect(mockEmail.send.passwordReset).toHaveBeenCalledExactlyOnceWith({
          email: data.email,
          firstName: data.firstName,
          url: data.url,
        });
        break;
      case 'existingAccountSignUp':
        expect(mockEmail.send.existingAccountSignUp).toHaveBeenCalledExactlyOnceWith({
          email: data.email,
          firstName: data.firstName,
        });
        break;
      default:
        throw new Error(`untested kind ${String(data.kind)}`);
    }
  });

  it('stops retrying a permanent send failure', async () => {
    mockEmail.send.passwordReset.mockRejectedValueOnce(new PermanentEmailSendError('smtp 550'));

    await expect(
      processor.process({
        name: SEND_OUTBOUND_EMAIL_JOB,
        data: {
          kind: 'passwordReset',
          email: 'ada@example.com',
          firstName: 'Ada',
          url: 'https://app.example/reset',
        },
      }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });
});
