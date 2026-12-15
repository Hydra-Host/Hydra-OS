// Proves: the password-reset callback enqueues a web-origin link with short-lived job options.
import { buildSendResetPassword } from 'src/auth/auth-client.module';
import { PASSWORD_RESET_OUTBOUND_EMAIL_JOB_OPTIONS } from 'src/email/outbound-email.types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const enqueue = vi.fn(async () => {});
const send = buildSendResetPassword({ enqueue }, {});

beforeEach(() => {
  enqueue.mockReset().mockResolvedValue(undefined);
});

describe('buildSendResetPassword', () => {
  it('enqueues the reset link with the default backoff and short retention', async () => {
    await send({ user: { email: 'ada@example.com', name: 'Ada Lovelace' }, url: 'https://api.example/reset' });

    expect(enqueue).toHaveBeenCalledWith(
      {
        kind: 'passwordReset',
        email: 'ada@example.com',
        firstName: 'Ada',
        url: 'https://api.example/reset',
      },
      PASSWORD_RESET_OUTBOUND_EMAIL_JOB_OPTIONS,
    );
    expect(PASSWORD_RESET_OUTBOUND_EMAIL_JOB_OPTIONS).toEqual({
      attempts: 3,
      backoff: { type: 'exponential', delay: 2_000 },
      removeOnComplete: true,
      removeOnFail: { age: 3_600 },
    });
  });

  it('falls back to a generic greeting when the account has no name', async () => {
    await send({ user: { email: 'ada@example.com', name: '' }, url: 'https://api.example/reset' });

    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'passwordReset', firstName: 'there' }),
      PASSWORD_RESET_OUTBOUND_EMAIL_JOB_OPTIONS,
    );
  });

  it('rewrites the reset link onto the web origin', async () => {
    const env = { WEB_BASE_URL: 'http://localhost:5173' };
    const url = 'http://localhost:3000/api/v1/auth/reset-password/tok?callbackURL=%2Fauth%2Freset-password';

    await buildSendResetPassword({ enqueue }, env)({ user: { email: 'ada@example.com', name: 'Ada' }, url });

    expect(enqueue).toHaveBeenCalledWith(
      {
        kind: 'passwordReset',
        email: 'ada@example.com',
        firstName: 'Ada',
        url: 'http://localhost:5173/api/v1/auth/reset-password/tok?callbackURL=http%3A%2F%2Flocalhost%3A5173%2Fauth%2Freset-password',
      },
      PASSWORD_RESET_OUTBOUND_EMAIL_JOB_OPTIONS,
    );
  });

  it('rejects when enqueue fails', async () => {
    enqueue.mockRejectedValue(new Error('redis down'));

    await expect(
      send({ user: { email: 'ada@example.com', name: 'Ada' }, url: 'https://api.example/reset' }),
    ).rejects.toThrow('redis down');
  });
});
