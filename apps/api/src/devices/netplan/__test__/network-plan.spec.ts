import { DeviceRole } from '@repo/database';
import { describe, expect, it } from 'vitest';
import type { DeviceContext } from '../../device-context/device-context.types';
import { isNoZctrlPlan } from '../network-plan';
import { WILDCARD_DHCP, type NetplanNetwork } from '../render/netplan';

const ctxOf = (role: DeviceRole) => ({ device: { role } }) as unknown as DeviceContext;
const REAL_PLAN: NetplanNetwork = { version: 2, ethernets: { eno1: { dhcp4: true } } };

describe('isNoZctrlPlan', () => {
  it('is true for a zone controller whose planner fell through to the catch-all', () => {
    expect(isNoZctrlPlan(ctxOf(DeviceRole.Bridge), WILDCARD_DHCP)).toBe(true);
  });

  it('is false for a server on the catch-all, which keeps its DHCP fallback', () => {
    expect(isNoZctrlPlan(ctxOf(DeviceRole.Server), WILDCARD_DHCP)).toBe(false);
  });

  it('is false for a zone controller with a planned interface', () => {
    expect(isNoZctrlPlan(ctxOf(DeviceRole.Bridge), REAL_PLAN)).toBe(false);
  });

  it('is false for a zone controller plan that merely equals the catch-all by value', () => {
    expect(isNoZctrlPlan(ctxOf(DeviceRole.Bridge), { ...WILDCARD_DHCP })).toBe(false);
  });
});
