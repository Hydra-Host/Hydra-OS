import { JobType } from '@repo/database/enums';
import { describe, expect, it } from 'vitest';
import { deploymentProvisionFact, DeploymentSchema, INSTALL_JOB_TYPES, INSTALL_LABELS } from '../deployments';

const finishedAt = '2026-12-09T23:08:00.000Z';
const lastProvisionSchema = DeploymentSchema.shape.lastProvision;

describe('DeploymentSchema.lastProvision', () => {
  it('is a required field', () => {
    expect(lastProvisionSchema.isOptional()).toBe(false);
  });

  it.each([JobType.Provision, JobType.Reprovision])('parses a finished %s', (jobType) => {
    expect(lastProvisionSchema.safeParse({ jobType, finishedAt }).success).toBe(true);
  });

  it('parses null for a deployment with no completed install', () => {
    expect(lastProvisionSchema.safeParse(null).success).toBe(true);
  });

  it('rejects an install job without a finish time', () => {
    expect(lastProvisionSchema.safeParse({ jobType: 'Provision' }).success).toBe(false);
  });

  it('rejects a job type that is not an install', () => {
    expect(lastProvisionSchema.safeParse({ jobType: 'Reboot', finishedAt }).success).toBe(false);
    expect(lastProvisionSchema.safeParse({ jobType: JobType.Deprovision, finishedAt }).success).toBe(false);
  });
});

describe('INSTALL_JOB_TYPES', () => {
  it('is exactly the provision and reprovision job types', () => {
    expect([...INSTALL_JOB_TYPES]).toEqual([JobType.Provision, JobType.Reprovision]);
  });
});

describe('deploymentProvisionFact', () => {
  const customer = { provisionedDate: '2023-01-01T00:00:00.000Z' };

  it.each([
    { jobType: JobType.Reprovision, label: 'Reprovisioned' },
    { jobType: JobType.Provision, label: 'Provisioned' },
  ] as const)('names a finished $jobType and uses its finish time', ({ jobType, label }) => {
    expect(deploymentProvisionFact({ customer, lastProvision: { jobType, finishedAt } })).toEqual({
      label,
      at: finishedAt,
    });
  });

  it.each(INSTALL_JOB_TYPES)('has an install label for every install job type, including %s', (jobType) => {
    const fact = deploymentProvisionFact({ lastProvision: { jobType, finishedAt } });

    expect(fact.label).toBe(INSTALL_LABELS[jobType]);
    expect(fact.at).toBe(finishedAt);
  });

  it('falls back to the deployment creation time when no install has completed', () => {
    expect(deploymentProvisionFact({ customer, lastProvision: null })).toEqual({
      label: 'Created',
      at: customer.provisionedDate,
    });
  });

  it('has no time when nothing is recorded', () => {
    expect(deploymentProvisionFact({ lastProvision: null })).toEqual({ label: 'Created', at: null });
  });
});
