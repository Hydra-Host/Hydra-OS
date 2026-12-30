import { describe, expect, it } from 'vitest';

import { JobType, LifecycleJobPhase } from '../generated/js/client.js';
import { fabricHoldWhere, isBrokkrInfinibandZone, isFabricHold } from './index.js';

const hold = { phase: LifecycleJobPhase.DEFERRED, deferredBy: null, jobType: JobType.Provision };
const brokkrZone = { eastWestNetworkType: 'INFINIBAND', infinibandPartitionManager: 'BROKKR' } as const;

describe('isBrokkrInfinibandZone', () => {
  it('matches an InfiniBand zone whose partitions brokkr manages', () => {
    expect(isBrokkrInfinibandZone(brokkrZone)).toBe(true);
  });

  it.each([
    ['a NETRIS-managed zone', { ...brokkrZone, infinibandPartitionManager: 'NETRIS' }],
    ['an InfiniBand zone with no partition manager', { ...brokkrZone, infinibandPartitionManager: null }],
    ['a ROCE zone', { ...brokkrZone, eastWestNetworkType: 'ROCE' }],
    ['no zone', null],
    ['a zone that was not read', undefined],
  ] as const)('does not match %s', (_name, zone) => {
    expect(isBrokkrInfinibandZone(zone)).toBe(false);
  });
});

describe('isFabricHold', () => {
  it('matches a provision the hub holds in a zone whose partitions brokkr manages', () => {
    expect(isFabricHold(hold, brokkrZone)).toBe(true);
  });

  it.each([
    ['a plugin deferral', { ...hold, deferredBy: 'operator-hub' }, brokkrZone],
    ['a reprovision', { ...hold, jobType: JobType.Reprovision }, brokkrZone],
    ['a dispatched provision', { ...hold, phase: LifecycleJobPhase.DISPATCHED }, brokkrZone],
    ['a NETRIS-managed zone', hold, { ...brokkrZone, infinibandPartitionManager: 'NETRIS' }],
    ['a ROCE zone', hold, { eastWestNetworkType: 'ROCE', infinibandPartitionManager: null }],
    ['a device with no zone', hold, null],
  ] as const)('does not match %s', (_name, job, zone) => {
    expect(isFabricHold(job, zone)).toBe(false);
  });

  it('agrees with the where clause the queries use', () => {
    expect(fabricHoldWhere).toEqual({
      phase: LifecycleJobPhase.DEFERRED,
      deferredBy: null,
      jobType: JobType.Provision,
      device: { zone: brokkrZone },
    });
  });
});
