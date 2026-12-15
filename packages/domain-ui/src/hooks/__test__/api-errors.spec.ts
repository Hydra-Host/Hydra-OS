import { describe, expect, it } from 'vitest';

import {
  bodyFor,
  httpStatusOf,
  isForbiddenError,
  isNotFoundError,
  isOk,
  isTsRestErrorResponse,
  okBody,
} from '../api-errors';

describe('api-errors', () => {
  it('reads the status from a ts-rest error', () => {
    expect(httpStatusOf({ status: 403, body: {} })).toBe(403);
    expect(httpStatusOf(new Error('x'))).toBeUndefined();
  });

  it('recognizes 403', () => {
    expect(isForbiddenError({ status: 403 })).toBe(true);
    expect(isForbiddenError({ status: 404 })).toBe(false);
  });

  it('recognizes 404', () => {
    expect(isNotFoundError({ status: 404 })).toBe(true);
    expect(isNotFoundError(null)).toBe(false);
  });
});

describe('isTsRestErrorResponse', () => {
  it('accepts a value with a numeric status and a body', () => {
    expect(isTsRestErrorResponse({ status: 409, body: {} })).toBe(true);
  });

  it.each([[{ status: 409 }], [{ body: {} }], [new Error('boom')], [null]])('refuses %o', (value) => {
    expect(isTsRestErrorResponse(value)).toBe(false);
  });
});

describe('isOk', () => {
  it('accepts only a 200 response', () => {
    expect(isOk({ status: 200 })).toBe(true);
    expect(isOk({ status: 201 })).toBe(false);
    expect(isOk({ status: 404 })).toBe(false);
  });
});

describe('okBody', () => {
  it('returns the body of a 200 response', () => {
    const body = { id: 'a' };

    expect(okBody({ status: 200, body })).toBe(body);
  });

  it('throws any other response whole', () => {
    const response = { status: 403, body: { message: 'Forbidden' } };

    expect(captureThrown(() => okBody(response))).toBe(response);
  });
});

describe('bodyFor', () => {
  it('returns the body of a response with the named status', () => {
    const body = { id: 'a' };

    expect(bodyFor({ status: 201, body }, 201)).toBe(body);
  });

  it('throws a response with another status whole', () => {
    const response = { status: 200, body: { id: 'a' } };

    expect(captureThrown(() => bodyFor(response, 201))).toBe(response);
  });
});

function captureThrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}
