import { describe, expect, it } from 'vitest';
import { deploymentsRoutes } from '../contract/deployments';

describe('powerCycleDeployment contract', () => {
  it('describes the soft-first restart the reboot saga runs', () => {
    const { description } = deploymentsRoutes.powerCycleDeployment;
    expect(description).toContain('graceful ACPI shutdown');
    expect(description).toContain('after 90 seconds');
    expect(description).not.toContain('physically unplugging');
  });
});
