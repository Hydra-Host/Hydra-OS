// Rescue is settled-state only: mid-lifecycle it would clobber the transient brokkr-discovery boot override and derail the saga.
export const RESCUE_ELIGIBLE_STATUSES = ['provisioned', 'failed', 'offline'] as const;

export function isRescueEligibleStatus(status: string | null | undefined): boolean {
  return RESCUE_ELIGIBLE_STATUSES.some((eligible) => eligible === status);
}
