import { IpStatus } from '@repo/database';
import { describe, expect, it } from 'vitest';
import type { DeviceContext } from '../../device-context/device-context.types';
import { ownHostIps } from '../netplan-planner';

function ctxWith(ips: { address: string; status: IpStatus }[][]): DeviceContext {
  const interfaces = ips.map((ipAddresses) => ({ ipAddresses }));
  return { device: { interfaces } } as unknown as DeviceContext;
}

const ctx = ctxWith([
  [
    { address: '10.0.0.5/24', status: IpStatus.ACTIVE },
    { address: '10.0.1.5/24', status: IpStatus.DEPRECATED },
  ],
  [
    { address: '2001:db8::5/64', status: IpStatus.ACTIVE },
    { address: '10.0.2.5/24', status: IpStatus.RESERVED },
  ],
]);

describe('ownHostIps', () => {
  it('keeps every family and status when neither narrowing is on, as bare hosts', () => {
    expect(ownHostIps(ctx, { ipv4Only: false, skipDeprecated: false })).toEqual(
      new Set(['10.0.0.5', '10.0.1.5', '2001:db8::5', '10.0.2.5']),
    );
  });

  it('drops IPv6 and keeps DEPRECATED in the netplan mode (ipv4Only)', () => {
    expect(ownHostIps(ctx, { ipv4Only: true, skipDeprecated: false })).toEqual(
      new Set(['10.0.0.5', '10.0.1.5', '10.0.2.5']),
    );
  });

  it('drops DEPRECATED and keeps IPv6 in the firewall mode (skipDeprecated)', () => {
    expect(ownHostIps(ctx, { ipv4Only: false, skipDeprecated: true })).toEqual(
      new Set(['10.0.0.5', '2001:db8::5', '10.0.2.5']),
    );
  });

  it('applies both narrowings together', () => {
    expect(ownHostIps(ctx, { ipv4Only: true, skipDeprecated: true })).toEqual(new Set(['10.0.0.5', '10.0.2.5']));
  });
});
