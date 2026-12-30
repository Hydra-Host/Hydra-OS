// Proves the 429 answer states the limit and the retry time of the budget that refused, keeps the fixed answer for a
// throttle exception without details, and fits the typed 429 of the SSO routes. Setup: the filter on a stand-in response.
import type { ArgumentsHost } from '@nestjs/common';
import { contract, RateLimitedResponseSchema, type RateLimitedResponse } from '@repo/api-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RATE_LIMITS, ThrottlerExceptionFilter } from '../throttler-exception.filter';
import { ThrottlerException } from '../throttler.exception';

const NOW = new Date('2026-12-22T10:00:00.000Z');

function run(exception: ThrottlerException) {
  const headers = new Map<string, string>();
  const json = vi.fn();
  const response = {
    getHeader: (name: string) => headers.get(name),
    setHeader: (name: string, value: string) => headers.set(name, value),
    status: vi.fn().mockReturnThis(),
    json,
  };
  const request = { headers: {}, ip: '203.0.113.7', url: '/api/v1/organizations/sso-provider' };
  const host = {
    switchToHttp: () => ({ getResponse: () => response, getRequest: () => request }),
  } as unknown as ArgumentsHost;

  new ThrottlerExceptionFilter().catch(exception, host);

  return { headers, status: response.status, body: json.mock.calls[0]?.[0] };
}

describe('ThrottlerExceptionFilter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('states the real limit, window and retry time of the budget that refused', () => {
    const { headers, status, body } = run(
      new ThrottlerException({ limit: 30, windowSeconds: 3600, retryAfterSeconds: 1234, firstRefusal: false }),
    );

    expect(status).toHaveBeenCalledWith(429);
    expect(headers.get('Retry-After')).toBe('1234');
    expect(body).toEqual({
      statusCode: 429,
      message: 'Too many requests, please try again later.',
      error: 'Rate limit exceeded',
      rateLimit: {
        limit: 30,
        timeWindow: '3600 seconds',
        remainingTime: '1234 seconds',
        resetAt: new Date(NOW.getTime() + 1234 * 1000).toISOString(),
      },
      timestamp: NOW.toISOString(),
      path: '/api/v1/organizations/sso-provider',
    });
  });

  it('keeps the fixed answer and sets no Retry-After when the exception has no details', () => {
    const { headers, body } = run(new ThrottlerException());

    expect(headers.has('Retry-After')).toBe(false);
    expect(body.rateLimit).toEqual({
      limit: RATE_LIMITS.limit,
      timeWindow: '60 seconds',
      remainingTime: '60 seconds',
      resetAt: new Date(NOW.getTime() + 60_000).toISOString(),
    });
    expect(body.error).toBe('Rate limit exceeded');
  });

  it.each([
    ['checkSsoDomain', contract.checkSsoDomain],
    ['upsertOrganizationSsoProvider', contract.upsertOrganizationSsoProvider],
    ['verifyOrganizationSsoDomain', contract.verifyOrganizationSsoDomain],
    ['testOrganizationSsoConnection', contract.testOrganizationSsoConnection],
  ])('answers a 429 whose rateLimit the %s contract types and keeps', (_name, route) => {
    const answers = [
      run(new ThrottlerException({ limit: 20, windowSeconds: 60, retryAfterSeconds: 42, firstRefusal: true })).body,
      run(new ThrottlerException()).body,
    ];

    expect(route.responses[429]).toBe(RateLimitedResponseSchema);
    for (const body of answers) {
      const parsed: RateLimitedResponse = RateLimitedResponseSchema.parse(body);
      expect(parsed).toMatchObject({ rateLimit: body.rateLimit });
    }
    expect(route.responses[429].safeParse({ ...answers[0], rateLimit: { limit: '20' } }).success).toBe(false);
  });
});
