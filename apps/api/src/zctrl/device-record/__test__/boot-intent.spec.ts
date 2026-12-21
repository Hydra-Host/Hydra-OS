import { JobType } from '@repo/database';
import { NETWORK_BOOT_JOB_TYPES } from '@repo/device-domain';
import { describe, expect, it } from 'vitest';
import { BOOT_INTENT_KIND_BY_JOB_TYPE, deriveBootIntent, type BootIntentInput } from '../boot-intent';

const NOW = Date.parse('2026-12-18T10:00:00.000Z');
const TTL = 24 * 60 * 60 * 1000;
const NONE: BootIntentInput = { lifecycleJob: null, commissionJob: null, rescue: null };

describe('deriveBootIntent', () => {
  it('returns null with no open job and no rescue', () => {
    expect(deriveBootIntent(NONE, NOW, TTL)).toBeNull();
  });

  it('maps an open provision job to a provision intent that ends 24 hours after the publish', () => {
    const lifecycleJob = { id: 'job-1', jobType: JobType.Provision };
    expect(deriveBootIntent({ ...NONE, lifecycleJob }, NOW, TTL)).toEqual({
      kind: 'provision',
      plan_id: 'job-1',
      not_after: '2026-12-19T10:00:00.000Z',
    });
  });

  it('moves not_after forward when the same open job is published again', () => {
    const lifecycleJob = { id: 'job-1', jobType: JobType.Deprovision };
    const later = NOW + 60 * 60 * 1000;
    expect(deriveBootIntent({ ...NONE, lifecycleJob }, later, TTL)?.not_after).toBe('2026-12-19T11:00:00.000Z');
  });

  it('gives no intent for a job type that does not boot from the network', () => {
    for (const jobType of [JobType.Reboot, JobType.PowerOn, JobType.PowerOff]) {
      expect(deriveBootIntent({ ...NONE, lifecycleJob: { id: 'job-2', jobType } }, NOW, TTL)).toBeNull();
    }
  });

  it('maps an open commission job to a discovery intent', () => {
    expect(deriveBootIntent({ ...NONE, commissionJob: { id: 'job-4' } }, NOW, TTL)).toMatchObject({
      kind: 'discovery',
      plan_id: 'job-4',
    });
  });

  it('prefers the lifecycle job over the commission job and the rescue layer', () => {
    const input: BootIntentInput = {
      lifecycleJob: { id: 'job-3', jobType: JobType.Deprovision },
      commissionJob: { id: 'job-4' },
      rescue: { deploymentId: 'dep-1' },
    };
    expect(deriveBootIntent(input, NOW, TTL)).toMatchObject({ kind: 'deprovision', plan_id: 'job-3' });
  });

  it('maps a held rescue to a rescue intent that ends 24 hours after the publish', () => {
    expect(deriveBootIntent({ ...NONE, rescue: { deploymentId: 'dep-1' } }, NOW, TTL)).toEqual({
      kind: 'rescue',
      plan_id: 'dep-1',
      not_after: '2026-12-19T10:00:00.000Z',
    });
  });

  it('decides each job type', () => {
    expect(Object.keys(BOOT_INTENT_KIND_BY_JOB_TYPE).sort()).toEqual(Object.values(JobType).sort());
  });

  it('gives a kind to each job type of the boot trail', () => {
    for (const jobType of NETWORK_BOOT_JOB_TYPES) {
      expect(BOOT_INTENT_KIND_BY_JOB_TYPE[jobType], jobType).not.toBeNull();
    }
  });
});
