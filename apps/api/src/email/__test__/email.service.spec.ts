import type { PluginNotificationAlertSeverity } from '@hydrahost/plugin-sdk';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { EMAIL_SENDER, type EmailSender } from '../email-sender';
import { EmailService } from '../email.service';

type Env = Record<string, string | undefined>;

const send = vi.fn();

async function buildService(
  env: Env,
  senderEnabled = true,
): Promise<{ service: EmailService; logger: Record<string, ReturnType<typeof vi.fn>> }> {
  const mockConfigService = { get: vi.fn((key: string) => env[key]) };
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const sender: EmailSender = { enabled: senderEnabled, send };

  const module: TestingModule = await Test.createTestingModule({
    providers: [
      EmailService,
      { provide: ConfigService, useValue: mockConfigService },
      { provide: EMAIL_SENDER, useValue: sender },
      { provide: `LoggerService${EmailService.name}`, useValue: logger },
    ],
  }).compile();

  const service = module.get(EmailService);
  await module.init();
  return { service, logger };
}

const reset = (service: EmailService) =>
  service.send.passwordReset({ email: 'a@example.com', firstName: 'A', url: 'https://x' });

describe('EmailService transport gating', () => {
  beforeEach(() => vi.clearAllMocks());

  it('warns at boot when the transport is disabled (non-local)', async () => {
    const { logger } = await buildService({ IS_LOCAL: 'false' }, false);
    expect(logger.warn).toHaveBeenCalled();
  });

  it('does not warn at boot when running locally', async () => {
    const { logger } = await buildService({ IS_LOCAL: 'true' }, false);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('EmailService BASE_URL guard', () => {
  beforeEach(() => vi.clearAllMocks());

  it('throws when the transport is enabled but BASE_URL is unset', async () => {
    await expect(buildService({ IS_LOCAL: 'false' }, true)).rejects.toThrow(/BASE_URL is required/);
  });

  it('does not require BASE_URL when the transport is disabled', async () => {
    const { service } = await buildService({ IS_LOCAL: 'false' }, false);
    expect(service['baseUrl']).toBe('');
  });
});

describe('EmailService send gating', () => {
  beforeEach(() => vi.clearAllMocks());

  it('skips sending (without throwing) and warns when the transport is disabled', async () => {
    const { service, logger } = await buildService({ IS_LOCAL: 'false' }, false);
    await reset(service);
    expect(send).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Email not sent'));
  });

  it('delegates to the sender when enabled', async () => {
    const { service } = await buildService({ IS_LOCAL: 'false', BASE_URL: 'https://app.example.com' }, true);
    await reset(service);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: 'a@example.com', subject: 'Reset your password' }));
  });

  it('skips (logs, does not warn) when running locally even if enabled', async () => {
    const { service, logger } = await buildService({ IS_LOCAL: 'true', BASE_URL: 'https://app.example.com' }, true);
    await reset(service);
    expect(send).not.toHaveBeenCalled();
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('Email not sent (local)'));
  });

  it('delivers locally when EMAIL_LOCAL_DELIVERY is set', async () => {
    const { service } = await buildService(
      { IS_LOCAL: 'true', EMAIL_LOCAL_DELIVERY: 'true', BASE_URL: 'https://app.example.com' },
      true,
    );
    await reset(service);
    expect(send).toHaveBeenCalledOnce();
  });
});

describe('EmailService organization invite', () => {
  beforeEach(() => vi.clearAllMocks());

  it('links the invitee to the accept page for their invitation', async () => {
    const { service } = await buildService({ IS_LOCAL: 'false', BASE_URL: 'https://app.example.com' }, true);
    await service.send.organizationInvite({
      email: 'a+b@example.com',
      invitationId: 'inv_1',
      inviterName: 'Ada',
      organizationName: 'Acme',
    });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: 'a+b@example.com', subject: 'Join your team!' }));
    const html = String(send.mock.calls[0]?.[0]?.html ?? '');
    expect(html).toContain('href="https://app.example.com/accept-invitation/inv_1?email=a%2Bb%40example.com"');
  });
});

describe('EmailService existing-account sign-up notice', () => {
  beforeEach(() => vi.clearAllMocks());

  it('links the account owner to sign-in and to password reset', async () => {
    const { service } = await buildService({ IS_LOCAL: 'false', BASE_URL: 'https://app.example.com' }, true);
    await service.send.existingAccountSignUp({ email: 'a@example.com', firstName: 'Ada' });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'a@example.com', subject: 'You already have an account' }),
    );
    const html = String(send.mock.calls[0]?.[0]?.html ?? '');
    expect(html).toContain('href="https://app.example.com/auth/login"');
    expect(html).toContain('href="https://app.example.com/auth/forgot-password"');
  });
});

describe('EmailService in-app notification links', () => {
  beforeEach(() => vi.clearAllMocks());

  it('prefers WEB_BASE_URL over BASE_URL for the absolute href', async () => {
    const { service } = await buildService(
      {
        IS_LOCAL: 'true',
        EMAIL_LOCAL_DELIVERY: 'true',
        BASE_URL: 'http://localhost:3000',
        WEB_BASE_URL: 'http://localhost:5173',
      },
      true,
    );
    await service.send.inAppNotification({
      email: 'a@example.com',
      title: 'Approval needed',
      body: 'A request awaits approval.',
      alertSeverity: 'warning',
      organizationName: 'Acme Corp',
      href: '/plugins/operator-hub/provision-approvals',
    });
    expect(send).toHaveBeenCalledOnce();
    const sent = send.mock.calls[0]?.[0];
    const html = String(sent?.html ?? '');
    const text = String(sent?.text ?? '');
    expect(html).toContain('http://localhost:5173/plugins/operator-hub/provision-approvals');
    expect(html).toContain('http://localhost:5173/account/notifications');
    expect(html).toContain('Acme Corp');
    expect(html).toContain('#d97706');
    expect(html).not.toContain('http://localhost:3000/plugins/operator-hub/provision-approvals');
    expect(html).not.toContain('The Hydra OS Team');
    expect(text).toContain('A request awaits approval.');
    expect(text).toContain('http://localhost:5173/plugins/operator-hub/provision-approvals');
    expect(text).toContain('http://localhost:5173/account/notifications');
  });

  it('falls back to BASE_URL when WEB_BASE_URL is unset', async () => {
    const { service } = await buildService(
      {
        IS_LOCAL: 'false',
        BASE_URL: 'https://app.example.com',
      },
      true,
    );
    await service.send.inAppNotification({
      email: 'a@example.com',
      title: 'Approval needed',
      body: 'A request awaits approval.',
      href: '/plugins/operator-hub/provision-approvals',
    });
    expect(send).toHaveBeenCalledOnce();
    const html = String(send.mock.calls[0]?.[0]?.html ?? '');
    expect(html).toContain('https://app.example.com/plugins/operator-hub/provision-approvals');
  });

  it('strips a trailing slash on WEB_BASE_URL to avoid a double slash', async () => {
    const { service } = await buildService(
      {
        IS_LOCAL: 'false',
        BASE_URL: 'http://localhost:3000',
        WEB_BASE_URL: 'http://localhost:5173/',
      },
      true,
    );
    await service.send.inAppNotification({
      email: 'a@example.com',
      title: 'Approval needed',
      body: 'A request awaits approval.',
      href: '/plugins/operator-hub/provision-approvals',
    });
    expect(send).toHaveBeenCalledOnce();
    const html = String(send.mock.calls[0]?.[0]?.html ?? '');
    expect(html).toContain('http://localhost:5173/plugins/operator-hub/provision-approvals');
    expect(html).not.toContain('http://localhost:5173//plugins');
  });

  it.each<readonly [PluginNotificationAlertSeverity | undefined, string]>([
    ['error', '#dc2626'],
    ['warning', '#d97706'],
    [undefined, 'border-top:1px solid #e5e7eb'],
  ])('derives the email status accent strictly from alertSeverity (%s)', async (alertSeverity, expected) => {
    const { service } = await buildService({ IS_LOCAL: 'false', BASE_URL: 'https://app.example.com' }, true);
    await service.send.inAppNotification({
      email: 'a@example.com',
      title: 'Provisioning failed notice',
      body: 'Status update.',
      ...(alertSeverity ? { alertSeverity } : {}),
    });
    const html = String(send.mock.calls[0]?.[0]?.html ?? '');
    expect(html).toContain(expected);
  });

  it('renders structured details with word-wrapping in HTML and plain text', async () => {
    const { service } = await buildService({ IS_LOCAL: 'false', BASE_URL: 'https://app.example.com' }, true);
    await service.send.inAppNotification({
      email: 'a@example.com',
      title: 'Provisioning failed',
      body: 'Provisioning of host-1 failed: zone controller timed out',
      alertSeverity: 'error',
      details: [
        { label: 'Server', value: 'host-1' },
        { label: 'Deployment', value: 'dep-1' },
        { label: 'Reason', value: 'zone controller timed out' },
      ],
      href: '/deployments/dep-1',
    });
    const sent = send.mock.calls[0]?.[0];
    const html = String(sent?.html ?? '');
    const text = String(sent?.text ?? '');
    expect(html).toContain('#f9fafb');
    expect(html).toContain('overflow-wrap:anywhere');
    expect(html).toContain('word-break:break-word');
    expect(html).toContain('Server: ');
    expect(html).toContain('host-1');
    expect(text).toContain('Server: host-1');
    expect(text).toContain('Deployment: dep-1');
    expect(text).toContain('Reason: zone controller timed out');
  });
});

describe('EmailService.canDeliver', () => {
  it('is true for an enabled transport outside local', async () => {
    const { service } = await buildService({ IS_LOCAL: 'false', BASE_URL: 'https://hub.example.com' }, true);
    expect(service.canDeliver()).toBe(true);
  });

  it('is false when no transport is configured', async () => {
    const { service } = await buildService({ IS_LOCAL: 'false' }, false);
    expect(service.canDeliver()).toBe(false);
  });

  it('is false locally unless local delivery is on', async () => {
    const env = { BASE_URL: 'http://localhost:3000' };
    const off = await buildService({ ...env, IS_LOCAL: 'true' }, true);
    const on = await buildService({ ...env, IS_LOCAL: 'true', EMAIL_LOCAL_DELIVERY: 'true' }, true);
    expect(off.service.canDeliver()).toBe(false);
    expect(on.service.canDeliver()).toBe(true);
  });

  it.each([
    { IS_LOCAL: 'false', enabled: true },
    { IS_LOCAL: 'false', enabled: false },
    { IS_LOCAL: 'true', enabled: true },
    { IS_LOCAL: 'true', EMAIL_LOCAL_DELIVERY: 'true', enabled: true },
    { IS_LOCAL: 'true', EMAIL_LOCAL_DELIVERY: 'true', enabled: false },
  ])('agrees with whether a message is actually sent for %o', async ({ enabled, ...env }) => {
    send.mockClear();
    const { service } = await buildService({ ...env, BASE_URL: 'https://hub.example.com' }, enabled);
    await reset(service);
    expect(service.canDeliver()).toBe(send.mock.calls.length > 0);
  });

  it('sends the sign-up code through the transport', async () => {
    send.mockClear();
    const { service } = await buildService({ IS_LOCAL: 'false', BASE_URL: 'https://hub.example.com' }, true);
    await service.send.signUpCode({
      email: 'a@example.com',
      code: '123456',
      expirationDate: 'Wed, 23 Sep 2026 12:05:00 GMT',
    });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: 'a@example.com', subject: 'Your sign-up code' }));
    const html = send.mock.calls[0]?.[0]?.html;
    expect(html).toContain('123456');
    expect(html).toContain('Wed, 23 Sep 2026 12:05:00 GMT');
    expect(html).toContain('finish creating your');
    expect(html).not.toContain('2FA');
  });
});
