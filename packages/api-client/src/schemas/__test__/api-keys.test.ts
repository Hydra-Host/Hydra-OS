import { describe, expect, it } from 'vitest';
import {
  API_KEY_EMPTY_PERMISSIONS_CREATE_MESSAGE,
  API_KEY_EMPTY_PERMISSIONS_UPDATE_MESSAGE,
  API_KEY_MAX_EXPIRES_IN_MILLISECONDS,
  API_KEY_MIN_EXPIRES_IN_MILLISECONDS,
  CreateApiKeyRequestSchema,
  UpdateApiKeyRequestSchema,
} from '../api-keys';

const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;

describe('CreateApiKeyRequestSchema.expiresIn', () => {
  const base = { name: 'ci-key' };

  it('pins the limits to one and 365 days', () => {
    expect(API_KEY_MIN_EXPIRES_IN_MILLISECONDS).toBe(DAY_MILLISECONDS);
    expect(API_KEY_MAX_EXPIRES_IN_MILLISECONDS).toBe(365 * DAY_MILLISECONDS);
  });

  it('accepts the exact minimum of one day', () => {
    expect(
      CreateApiKeyRequestSchema.safeParse({ ...base, expiresIn: API_KEY_MIN_EXPIRES_IN_MILLISECONDS }).success,
    ).toBe(true);
  });

  it('accepts an omitted expiresIn (non-expiring key)', () => {
    expect(CreateApiKeyRequestSchema.safeParse(base).success).toBe(true);
  });

  it('accepts the exact maximum of 365 days', () => {
    expect(
      CreateApiKeyRequestSchema.safeParse({ ...base, expiresIn: API_KEY_MAX_EXPIRES_IN_MILLISECONDS }).success,
    ).toBe(true);
  });

  it.each([
    ['negative', -1],
    ['zero', 0],
    ['non-integer', API_KEY_MIN_EXPIRES_IN_MILLISECONDS + 0.5],
    ['below one day', API_KEY_MIN_EXPIRES_IN_MILLISECONDS - 1],
    ['above 365 days', API_KEY_MAX_EXPIRES_IN_MILLISECONDS + 1],
    ['ten years', 10 * 365 * DAY_MILLISECONDS],
  ])('rejects %s', (_label, value) => {
    expect(CreateApiKeyRequestSchema.safeParse({ ...base, expiresIn: value }).success).toBe(false);
  });

  it('states the allowed range when it rejects a duration', () => {
    const result = CreateApiKeyRequestSchema.safeParse({ ...base, expiresIn: 400 * DAY_MILLISECONDS });
    expect(result.error?.issues.map((issue) => issue.message)).toEqual(['Expiration must be between 1 and 365 days']);
  });
});

describe('CreateApiKeyRequestSchema.name', () => {
  const nameIssues = (name: string): string[] => {
    const result = CreateApiKeyRequestSchema.safeParse({ name });
    return result.success ? [] : result.error.issues.map((issue) => issue.message);
  };

  it('trims surrounding whitespace', () => {
    expect(CreateApiKeyRequestSchema.parse({ name: '  ci-key  ' }).name).toBe('ci-key');
  });

  it.each([
    ['empty', ''],
    ['whitespace only', '   '],
  ])('rejects an %s name as required', (_label, name) => {
    expect(nameIssues(name)).toEqual(['API key name is required']);
  });

  it('accepts 32 characters', () => {
    expect(CreateApiKeyRequestSchema.safeParse({ name: 'a'.repeat(32) }).success).toBe(true);
  });

  it('accepts 32 characters with surrounding whitespace', () => {
    expect(nameIssues(` ${'a'.repeat(32)} `)).toEqual([]);
  });

  it('rejects 33 characters', () => {
    expect(CreateApiKeyRequestSchema.safeParse({ name: 'a'.repeat(33) }).success).toBe(false);
  });

  it('parses a plain name', () => {
    expect(CreateApiKeyRequestSchema.parse({ name: 'ci-key' }).name).toBe('ci-key');
  });

  it('rejects a short name that contains html metacharacters', () => {
    const result = CreateApiKeyRequestSchema.safeParse({ name: 'a05-key-<b>x</b>' });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([
      'API key name contains characters that are not allowed: < > /',
    ]);
  });

  it('rejects an html payload', () => {
    expect(CreateApiKeyRequestSchema.safeParse({ name: '<img src=x onerror=window.__a05fired=1>' }).success).toBe(
      false,
    );
  });

  it.each([
    ['an html entity', 'a&amp;b', '&amp;'],
    ['a bidi control', 'a\u202Eb', 'U+202E'],
  ])('rejects %s', (_label, name, token) => {
    expect(nameIssues(name)).toEqual([`API key name contains characters that are not allowed: ${token}`]);
  });
});

// A key the caller flagged as restricted must never fall back to the owner's full permission set,
// so the only ways to ask for inheritance are omitting the field (create) and sending null (update).
describe('API key permission scope', () => {
  const base = { name: 'ci-key' };

  it('accepts an omitted scope on create as inheritance', () => {
    expect(CreateApiKeyRequestSchema.parse(base).permissions).toBeUndefined();
  });

  it('accepts a null scope on update as inheritance', () => {
    expect(UpdateApiKeyRequestSchema.parse({ permissions: null }).permissions).toBeNull();
  });

  it('accepts a non-empty scope on create and on update', () => {
    expect(CreateApiKeyRequestSchema.parse({ ...base, permissions: ['device:read'] }).permissions).toEqual([
      'device:read',
    ]);
    expect(UpdateApiKeyRequestSchema.parse({ permissions: ['device:read'] }).permissions).toEqual(['device:read']);
  });

  it('rejects an empty scope on create rather than silently inheriting', () => {
    const result = CreateApiKeyRequestSchema.safeParse({ ...base, permissions: [] });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([API_KEY_EMPTY_PERMISSIONS_CREATE_MESSAGE]);
  });

  it('rejects an empty scope on update rather than silently inheriting', () => {
    const result = UpdateApiKeyRequestSchema.safeParse({ permissions: [] });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([API_KEY_EMPTY_PERMISSIONS_UPDATE_MESSAGE]);
  });

  it('drops an operator-scope grant that a request names', () => {
    const create = CreateApiKeyRequestSchema.parse({ ...base, operatorScopeGranted: true });
    const update = UpdateApiKeyRequestSchema.parse({ permissions: null, operatorScopeGranted: true });

    expect(create).not.toHaveProperty('operatorScopeGranted');
    expect(update).not.toHaveProperty('operatorScopeGranted');
  });
});
