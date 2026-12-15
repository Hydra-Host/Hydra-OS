// Pins getErrorMessage() and hasErrnoCode() as the @repo/utils helpers and characterizes their verdicts:
// hasErrnoCode() accepts only an Error instance whose own or inherited `code` is a string.
import { describe, expect, it } from 'vitest';

import { getErrorMessage as utilsGetErrorMessage, hasErrnoCode as utilsHasErrnoCode } from '@repo/utils';

import { getErrorMessage, hasErrnoCode } from '../error-utils';

class CodedError extends Error {
  readonly code = 'EADDRINUSE';
}

describe('getErrorMessage', () => {
  it('is the @repo/utils helper, not a copy', () => {
    expect(getErrorMessage).toBe(utilsGetErrorMessage);
  });

  it.each([
    ['an Error', 'boom', new Error('boom')],
    ['an Error subclass', 'bound', new CodedError('bound')],
    ['an Error with an empty message', '', new Error('')],
    ['a string', 'plain failure', 'plain failure'],
    ['an empty string', '', ''],
    ['an object with a string message', 'from a record', { message: 'from a record' }],
    ['an object with a non-string message', 'An unknown error occurred', { message: 42 }],
    ['an object without a message', 'An unknown error occurred', { code: 'ENOENT' }],
    ['a number', 'An unknown error occurred', 42],
    ['null', 'An unknown error occurred', null],
    ['undefined', 'An unknown error occurred', undefined],
  ])('%s → %j', (_label, expected, value) => {
    expect(getErrorMessage(value)).toBe(expected);
  });
});

describe('hasErrnoCode', () => {
  it('is the @repo/utils helper, not a copy', () => {
    expect(hasErrnoCode).toBe(utilsHasErrnoCode);
  });

  it.each([
    ['an Error with a string code', Object.assign(new Error('missing'), { code: 'ENOENT' }), true],
    ['an Error subclass with a code field', new CodedError('bound'), true],
    ['an Error with an empty-string code', Object.assign(new Error('x'), { code: '' }), true],
    ['an Error with a numeric code', Object.assign(new Error('x'), { code: 2 }), false],
    ['an Error with a null code', Object.assign(new Error('x'), { code: null }), false],
    ['an Error without a code', new Error('x'), false],
    ['a plain object with a string code', { code: 'ENOENT', message: 'missing' }, false],
    ['a string', 'ENOENT', false],
    ['null', null, false],
    ['undefined', undefined, false],
  ])('%s → %s', (_label, value, expected) => {
    expect(hasErrnoCode(value)).toBe(expected);
  });

  it('accepts the errno error node:fs throws', async () => {
    const { readFileSync } = await import('node:fs');
    let thrown: unknown;
    try {
      readFileSync('/nonexistent/hydraos-golden-characterization');
    } catch (error) {
      thrown = error;
    }
    expect(hasErrnoCode(thrown)).toBe(true);
    expect(hasErrnoCode(thrown) && thrown.code).toBe('ENOENT');
  });
});
