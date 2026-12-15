import { describe, expect, it } from 'vitest';
import {
  BOOT_STEP_BUDGET_MS,
  ENRICH_CLIENT_TIMEOUT_MS,
  ENRICH_HUB_GRACE_MS,
  ENRICH_PLAN_TTL_S,
  ENRICH_PRE_BOOT_ALLOWANCE_MS,
  ENRICH_WALL_CLOCK_MS,
} from '../boot-budget';

const MINUTE = 60_000;

describe('boot budget', () => {
  it('authors the three wait steps in seconds the zctrl can wait', () => {
    expect(BOOT_STEP_BUDGET_MS).toEqual({
      wait_for_dhcp_offer: 5 * MINUTE,
      wait_for_ipxe_chain: 4 * MINUTE,
      wait_for_live_contact: 4 * MINUTE,
    });
    expect(ENRICH_PRE_BOOT_ALLOWANCE_MS).toBe(2 * MINUTE);
  });

  it('derives the wall clock, plan ttl, hub grace and client timeout a minute apart', () => {
    expect(ENRICH_WALL_CLOCK_MS).toBe(15 * MINUTE);
    expect(ENRICH_PLAN_TTL_S).toBe(16 * 60);
    expect(ENRICH_HUB_GRACE_MS).toBe(17 * MINUTE);
    expect(ENRICH_CLIENT_TIMEOUT_MS).toBe(18 * MINUTE);
  });

  it('orders client timeout above hub grace above plan ttl above wall clock', () => {
    expect(ENRICH_CLIENT_TIMEOUT_MS).toBeGreaterThan(ENRICH_HUB_GRACE_MS);
    expect(ENRICH_HUB_GRACE_MS).toBeGreaterThan(ENRICH_PLAN_TTL_S * 1000);
    expect(ENRICH_PLAN_TTL_S * 1000).toBeGreaterThan(ENRICH_WALL_CLOCK_MS);
  });

  it('keeps the plan ttl a whole number of seconds', () => {
    expect(Number.isInteger(ENRICH_PLAN_TTL_S)).toBe(true);
  });
});
