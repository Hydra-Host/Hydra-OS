// Proves the admin test rental is keyed on the deployment's customer and the project name, never the project's org.
import { describe, expect, it } from 'vitest';

import { isBrokkrAdminTestRental } from '../admin-test-rental';

const ADMIN = 'org-admin';

describe('isBrokkrAdminTestRental', () => {
  it('holds for the staff org renting through the admin test project', () => {
    expect(isBrokkrAdminTestRental({ customerId: ADMIN, projectName: 'Brokkr Admin Test' }, ADMIN)).toBe(true);
  });

  it('does not hold when a customer names its own project like the admin one', () => {
    expect(isBrokkrAdminTestRental({ customerId: 'org-customer', projectName: 'Brokkr Admin Test' }, ADMIN)).toBe(false);
  });

  it('does not hold for another project of the staff org', () => {
    expect(isBrokkrAdminTestRental({ customerId: ADMIN, projectName: 'Other' }, ADMIN)).toBe(false);
    expect(isBrokkrAdminTestRental({ customerId: ADMIN, projectName: undefined }, ADMIN)).toBe(false);
  });

  it('never holds without a staff org', () => {
    expect(isBrokkrAdminTestRental({ customerId: '', projectName: 'Brokkr Admin Test' }, '')).toBe(false);
    expect(isBrokkrAdminTestRental({ customerId: '', projectName: 'Brokkr Admin Test' }, null)).toBe(false);
    expect(isBrokkrAdminTestRental({ customerId: '', projectName: 'Brokkr Admin Test' }, undefined)).toBe(false);
  });
});
