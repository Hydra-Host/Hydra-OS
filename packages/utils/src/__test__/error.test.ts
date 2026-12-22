import { describe, expect, it } from 'vitest';
import {
  describeError,
  ensureError,
  getErrorMessage,
  hasErrnoCode,
  isError,
  isTlsCertVerificationError,
  unwrapErrorMessage,
} from '../error';

describe('isError', () => {
  it('returns true for Error instances and subclasses', () => {
    expect(isError(new Error('boom'))).toBe(true);
    expect(isError(new TypeError('bad'))).toBe(true);
  });

  it('returns false for non-error values', () => {
    expect(isError('boom')).toBe(false);
    expect(isError({ message: 'boom' })).toBe(false);
    expect(isError(null)).toBe(false);
    expect(isError(undefined)).toBe(false);
  });
});

describe('hasErrnoCode', () => {
  it('accepts an Error carrying a string code', () => {
    expect(hasErrnoCode(Object.assign(new Error('missing'), { code: 'ENOENT' }))).toBe(true);
  });

  it('rejects an Error with no code or a non-string code', () => {
    expect(hasErrnoCode(new Error('plain'))).toBe(false);
    expect(hasErrnoCode(Object.assign(new Error('numeric'), { code: 2 }))).toBe(false);
    expect(hasErrnoCode(Object.assign(new Error('nullish'), { code: undefined }))).toBe(false);
  });

  it('rejects values that are not Error instances, even with a string code', () => {
    expect(hasErrnoCode({ message: 'fake', code: 'ENOENT' })).toBe(false);
    expect(hasErrnoCode('ENOENT')).toBe(false);
    expect(hasErrnoCode(null)).toBe(false);
    expect(hasErrnoCode(undefined)).toBe(false);
  });

  it('narrows to a string code', () => {
    const error: unknown = Object.assign(new Error('busy'), { code: 'EBUSY' });
    if (!hasErrnoCode(error)) throw new Error('expected an errno error');
    expect(error.code.toLowerCase()).toBe('ebusy');
  });
});

describe('isTlsCertVerificationError', () => {
  it('recognizes each certificate-verification code on the error itself', () => {
    for (const code of [
      'UNABLE_TO_GET_ISSUER_CERT',
      'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'CERT_UNTRUSTED',
      'SELF_SIGNED_CERT_IN_CHAIN',
      'DEPTH_ZERO_SELF_SIGNED_CERT',
      'CERT_HAS_EXPIRED',
      'CERT_NOT_YET_VALID',
      'ERR_TLS_CERT_ALTNAME_INVALID',
    ]) {
      expect(isTlsCertVerificationError(Object.assign(new Error('tls'), { code }))).toBe(true);
    }
  });

  it('reads the cause code when the error has no code property', () => {
    const cause = Object.assign(new Error('self signed'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    expect(isTlsCertVerificationError(new TypeError('fetch failed', { cause }))).toBe(true);
    expect(isTlsCertVerificationError(new Error('fetch failed', { cause: { code: 'CERT_HAS_EXPIRED' } }))).toBe(true);
  });

  it('ignores the cause code when the error has its own code property', () => {
    const cause = Object.assign(new Error('expired'), { code: 'CERT_HAS_EXPIRED' });
    const withOtherCode = Object.assign(new Error('refused', { cause }), { code: 'ECONNREFUSED' });
    const withUndefinedCode = Object.assign(new Error('wrapped', { cause }), { code: undefined });
    const withNumericCode = Object.assign(new Error('wrapped', { cause }), { code: 2 });
    expect(isTlsCertVerificationError(withOtherCode)).toBe(false);
    expect(isTlsCertVerificationError(withUndefinedCode)).toBe(false);
    expect(isTlsCertVerificationError(withNumericCode)).toBe(false);
  });

  it('does not flag other codes, a missing code or an unrelated cause', () => {
    expect(isTlsCertVerificationError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))).toBe(false);
    expect(isTlsCertVerificationError(new Error('no code'))).toBe(false);
    expect(isTlsCertVerificationError(new Error('fetch failed', { cause: { code: 'ECONNRESET' } }))).toBe(false);
    expect(isTlsCertVerificationError(new Error('fetch failed', { cause: 'CERT_HAS_EXPIRED' }))).toBe(false);
    expect(isTlsCertVerificationError(new Error('fetch failed', { cause: { code: 2 } }))).toBe(false);
  });

  it('rejects values that are not Error instances, even with a matching code', () => {
    expect(isTlsCertVerificationError({ code: 'CERT_HAS_EXPIRED' })).toBe(false);
    expect(isTlsCertVerificationError({ cause: { code: 'CERT_HAS_EXPIRED' } })).toBe(false);
    expect(isTlsCertVerificationError('SELF_SIGNED_CERT_IN_CHAIN')).toBe(false);
    expect(isTlsCertVerificationError(null)).toBe(false);
    expect(isTlsCertVerificationError(undefined)).toBe(false);
  });
});

describe('getErrorMessage', () => {
  it('returns the message from an Error instance', () => {
    expect(getErrorMessage(new Error('boom'))).toBe('boom');
  });

  it('returns the outer message from an Error with a nested cause', () => {
    expect(getErrorMessage(new Error('outer', { cause: new Error('inner') }))).toBe('outer');
  });

  it('returns a string error as-is', () => {
    expect(getErrorMessage('raw failure')).toBe('raw failure');
  });

  it('returns the message from an object with a string message', () => {
    expect(getErrorMessage({ message: 'object failure' })).toBe('object failure');
  });

  it('falls back for values without a usable message', () => {
    expect(getErrorMessage({ message: 42 })).toBe('An unknown error occurred');
    expect(getErrorMessage(null)).toBe('An unknown error occurred');
    expect(getErrorMessage(undefined)).toBe('An unknown error occurred');
    expect(getErrorMessage(7)).toBe('An unknown error occurred');
  });
});

describe('ensureError', () => {
  it('returns the same Error instance unchanged', () => {
    const error = new Error('boom', { cause: new Error('inner') });
    expect(ensureError(error)).toBe(error);
  });

  it('wraps a string in an Error', () => {
    const error = ensureError('raw failure');
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('raw failure');
  });

  it('wraps an object and preserves it as the cause', () => {
    const cause = { message: 'object failure', code: 'ECONNREFUSED' };
    const error = ensureError(cause);

    expect(error.message).toBe('object failure');
    expect(error.cause).toBe(cause);
  });

  it('wraps unusable values in a fallback Error', () => {
    expect(ensureError(null).message).toBe('An unknown error occurred');
    expect(ensureError({ message: 42 }).message).toBe('An unknown error occurred');
  });
});

describe('unwrapErrorMessage', () => {
  it('extracts the message from a ts-rest error envelope ({ body: { message } })', () => {
    expect(unwrapErrorMessage({ status: 500, body: { message: 'Server exploded' } })).toBe('Server exploded');
  });

  it('extracts the message from a plain Error instance', () => {
    expect(unwrapErrorMessage(new Error('boom'))).toBe('boom');
  });

  it('extracts a top-level error string ({ error })', () => {
    expect(unwrapErrorMessage({ error: 'not allowed' })).toBe('not allowed');
  });

  it('extracts the message from an axios-style envelope ({ response: { data: { message } } })', () => {
    expect(unwrapErrorMessage({ response: { data: { message: 'nested failure' } } })).toBe('nested failure');
  });

  it('prefers body.message over top-level message, error, and response.data.message', () => {
    const error = {
      body: { message: 'from body' },
      message: 'from message',
      error: 'from error',
      response: { data: { message: 'from response' } },
    };
    expect(unwrapErrorMessage(error)).toBe('from body');
  });

  it('falls through an empty-string candidate to the next shape', () => {
    expect(unwrapErrorMessage({ body: { message: '' }, message: 'fallback message' })).toBe('fallback message');
  });

  it('skips non-string message values', () => {
    expect(unwrapErrorMessage({ message: 42 }, 'default')).toBe('default');
  });

  it('returns the default for a bare string (strings are not unwrapped)', () => {
    expect(unwrapErrorMessage('raw string error', 'default')).toBe('default');
  });

  it('returns the default for an object without any message-bearing field', () => {
    expect(unwrapErrorMessage({ status: 404 }, 'Thing not found')).toBe('Thing not found');
  });

  it('returns the default for null and undefined', () => {
    expect(unwrapErrorMessage(null, 'custom default')).toBe('custom default');
    expect(unwrapErrorMessage(undefined, 'custom default')).toBe('custom default');
  });

  it('falls back to the built-in message when no default is provided', () => {
    expect(unwrapErrorMessage(null)).toBe('An unknown error occurred');
    expect(unwrapErrorMessage({})).toBe('An unknown error occurred');
  });

  it('ignores a body that is not an object (JSON-ish string body)', () => {
    expect(unwrapErrorMessage({ body: '{"message":"still json"}' }, 'default')).toBe('default');
  });

  describe('describeError', () => {
    it('returns the plain message when there is no cause', () => {
      expect(describeError(new Error('boom'))).toBe('boom');
      expect(describeError('text')).toBe('text');
    });

    it('appends the cause chain with codes, deepest last', () => {
      const tls = Object.assign(new Error('unable to verify the first certificate'), {
        code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      });
      const fetchFailed = Object.assign(new TypeError('fetch failed'), { cause: tls });
      expect(describeError(fetchFailed)).toBe(
        'fetch failed: unable to verify the first certificate [UNABLE_TO_VERIFY_LEAF_SIGNATURE]',
      );
    });

    it('reads causes off plain objects and stops at a bounded depth', () => {
      let chain: Record<string, unknown> = { message: 'leaf' };
      for (let i = 0; i < 10; i += 1) chain = { message: `level${i}`, cause: chain };
      const described = describeError(chain);
      expect(described.startsWith('level9: level8: level7: level6: level5: level4')).toBe(true);
      expect(described.split(': ')).toHaveLength(6);
    });
  });
});
