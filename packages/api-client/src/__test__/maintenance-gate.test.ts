import { JobType } from '@repo/database/enums';
import { describe, expect, it } from 'vitest';
import {
  MAINTENANCE_GATED_JOB_TYPES,
  maintenanceGatedActions,
  RESCUE_MODE_MAINTENANCE_GATE,
} from '../contract/maintenance-gate';

describe('maintenance gate policy', () => {
  it('gates provision, reprovision and the power family but not deprovision', () => {
    expect(MAINTENANCE_GATED_JOB_TYPES).toEqual(
      new Set([JobType.Provision, JobType.Reprovision, JobType.Reboot, JobType.PowerOn, JobType.PowerOff]),
    );
    expect(MAINTENANCE_GATED_JOB_TYPES.has(JobType.Deprovision)).toBe(false);
  });

  it('collects the actions annotated across a route map', () => {
    expect(
      maintenanceGatedActions({
        a: [JobType.Provision],
        b: [JobType.Reboot, RESCUE_MODE_MAINTENANCE_GATE],
      }),
    ).toEqual(new Set([JobType.Provision, JobType.Reboot, RESCUE_MODE_MAINTENANCE_GATE]));
  });
});
