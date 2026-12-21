export const ADMIN_TEST_PROJECT_NAME = 'Brokkr Admin Test';

// Keyed on Deployment.customerId, never the project's org: a customer can name its own project
// 'Brokkr Admin Test'. An empty admin org id marks nothing.
export function isBrokkrAdminTestRental(
  deployment: { customerId: string | null; projectName: string | null | undefined },
  adminOrganizationId: string | null | undefined,
): boolean {
  const adminOrgId = adminOrganizationId ?? '';
  return (
    adminOrgId !== '' && deployment.customerId === adminOrgId && deployment.projectName === ADMIN_TEST_PROJECT_NAME
  );
}
