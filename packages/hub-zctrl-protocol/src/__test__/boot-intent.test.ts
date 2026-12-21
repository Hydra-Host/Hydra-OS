import { describe, expect, it } from 'vitest';

import { BOOT_INTENT_KINDS, BootIntentSchema, isBootIntentLive } from '../boot-intent.js';
import * as barrel from '../index.js';

const INTENT = { kind: 'provision', plan_id: 'plan-1', not_after: '2026-12-18T12:00:00.000Z' };

describe('BootIntentSchema', () => {
  it('accepts each kind', () => {
    for (const kind of BOOT_INTENT_KINDS) {
      expect(BootIntentSchema.parse({ ...INTENT, kind }).kind).toBe(kind);
    }
    expect(BOOT_INTENT_KINDS).toEqual(['discovery', 'provision', 'deprovision', 'rescue']);
  });

  it('rejects an unknown kind, an empty plan id and a time that is not ISO 8601', () => {
    expect(BootIntentSchema.safeParse({ ...INTENT, kind: 'reboot' }).success).toBe(false);
    expect(BootIntentSchema.safeParse({ ...INTENT, plan_id: '' }).success).toBe(false);
    expect(BootIntentSchema.safeParse({ ...INTENT, not_after: 'tomorrow' }).success).toBe(false);
  });

  it('accepts a time with a UTC offset', () => {
    expect(BootIntentSchema.safeParse({ ...INTENT, not_after: '2026-12-18T12:00:00+05:30' }).success).toBe(true);
  });

  it('drops a key that a newer hub adds', () => {
    expect(BootIntentSchema.parse({ ...INTENT, extra: 1 })).toEqual(INTENT);
  });

  it('is live strictly before not_after', () => {
    const at = Date.parse(INTENT.not_after);
    expect(isBootIntentLive(BootIntentSchema.parse(INTENT), at - 1)).toBe(true);
    expect(isBootIntentLive(BootIntentSchema.parse(INTENT), at)).toBe(false);
  });

  it('is exported from the package index', () => {
    expect(barrel.BootIntentSchema).toBe(BootIntentSchema);
    expect(barrel.BOOT_INTENT_KINDS).toBe(BOOT_INTENT_KINDS);
    expect(barrel.isBootIntentLive).toBe(isBootIntentLive);
  });
});
