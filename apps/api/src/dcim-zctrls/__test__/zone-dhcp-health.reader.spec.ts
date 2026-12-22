import { describe, expect, it } from 'vitest';
import { readZoneDhcpHealth } from '../zone-dhcp-health.reader';
import { fakePresenceRedis, fresh } from './fake-presence-redis';

const ZONE = '550e8400-e29b-41d4-a716-446655440000';

function setup(hashes: Record<string, Record<string, string>> | Error) {
  return { redis: fakePresenceRedis(hashes) };
}

const standby = JSON.stringify({
  is_leader: true,
  hydrated: true,
  answering: true,
  pxe_port_bound: true,
  claim_failure_count: 0,
  last_claim_error: null,
  hydrate_stalled_since: null,
});

describe('readZoneDhcpHealth', () => {
  it('reads every instance of the zone in key order with its standby health', async () => {
    const { redis } = setup({
      [`${ZONE}:bridge:instance:zctrl-b`]: { instance_id: 'zctrl-b', registered_at: fresh(), is_leader: 'False' },
      [`${ZONE}:bridge:instance:zctrl-a`]: {
        instance_id: 'zctrl-a',
        registered_at: fresh(),
        is_leader: 'True',
        dhcp_standby_health: standby,
      },
    });
    await expect(readZoneDhcpHealth(redis as never, ZONE)).resolves.toEqual([
      {
        instanceId: 'zctrl-a',
        online: true,
        isLeader: true,
        dhcp: { isLeader: true, hydrated: true, answering: true, pxePortBound: true },
      },
      { instanceId: 'zctrl-b', online: true, isLeader: false, dhcp: null },
    ]);
    expect(redis.scan).toHaveBeenCalledWith('0', 'MATCH', `${ZONE}:bridge:instance:*`, 'COUNT', expect.any(Number));
  });

  it('reports a stale presence as offline and a health field it cannot parse as no report', async () => {
    const { redis } = setup({
      [`${ZONE}:bridge:instance:zctrl-a`]: {
        instance_id: 'zctrl-a',
        registered_at: String(Date.now() / 1000 - 600),
        dhcp_standby_health: '{not json',
      },
      [`${ZONE}:bridge:instance:zctrl-b`]: {
        instance_id: 'zctrl-b',
        registered_at: fresh(),
        dhcp_standby_health: JSON.stringify({ answering: 'yes' }),
      },
    });
    const out = await readZoneDhcpHealth(redis as never, ZONE);
    expect(out.map((b) => [b.instanceId, b.online, b.dhcp])).toEqual([
      ['zctrl-a', false, null],
      ['zctrl-b', true, null],
    ]);
  });

  it('skips a hash with no instance id and answers an empty list for a zone with no zone controller', async () => {
    const { redis } = setup({ [`${ZONE}:bridge:instance:ghost`]: { registered_at: fresh() } });
    await expect(readZoneDhcpHealth(redis as never, ZONE)).resolves.toEqual([]);
    await expect(readZoneDhcpHealth(setup({}).redis as never, ZONE)).resolves.toEqual([]);
  });

  it('throws when redis cannot be scanned', async () => {
    const { redis } = setup(new Error('ECONNREFUSED'));
    await expect(readZoneDhcpHealth(redis as never, ZONE)).rejects.toThrow('ECONNREFUSED');
  });
});
