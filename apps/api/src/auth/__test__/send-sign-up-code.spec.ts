// Proves: the sign-up code callback derives the emailed expiry from expiresIn and surfaces send failures.
import { buildSendSignUpCode } from 'src/auth/auth-client.module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const enqueue = vi.fn(async () => {});
const send = buildSendSignUpCode({ enqueue });

beforeEach(() => {
  enqueue.mockReset().mockResolvedValue(undefined);
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-23T12:00:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('buildSendSignUpCode', () => {
  it('emails the code with an expiry derived from expiresIn', async () => {
    await send({ email: 'ada@example.com', code: '123456', expiresIn: 300 });

    expect(enqueue).toHaveBeenCalledWith(
      {
        kind: 'signUpCode',
        email: 'ada@example.com',
        code: '123456',
        expirationDate: new Date('2026-09-23T12:05:00.000Z').toUTCString(),
      },
      {
        attempts: 3,
        backoff: { type: 'exponential', delay: 1_000 },
        removeOnComplete: true,
        removeOnFail: { age: 3_600 },
      },
    );
  });

  it('queues nothing for an address the email domain policy refuses', async () => {
    const guarded = buildSendSignUpCode({ enqueue }, { isAllowed: (email) => email !== 'probe@euploading.com' });

    await guarded({ email: 'probe@euploading.com', code: '123456', expiresIn: 300 });
    expect(enqueue).not.toHaveBeenCalled();

    await guarded({ email: 'ada@example.com', code: '123456', expiresIn: 300 });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('rejects when the email send fails', async () => {
    enqueue.mockRejectedValue(new Error('smtp unavailable'));

    await expect(send({ email: 'ada@example.com', code: '123456', expiresIn: 300 })).rejects.toThrow(
      'smtp unavailable',
    );
  });
});
