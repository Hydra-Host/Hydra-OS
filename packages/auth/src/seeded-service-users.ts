export const OPERATOR_AUTOMATION_USER_EMAIL = 'operator-automation@internal.brokkr';
export const EGRESS_READER_USER_EMAIL = 'egress-reader@internal.brokkr';

// The hub seed restores each of these users' role on every start, so no API may change it.
export const SEEDED_SERVICE_USER_EMAILS: ReadonlySet<string> = new Set([
  OPERATOR_AUTOMATION_USER_EMAIL,
  EGRESS_READER_USER_EMAIL,
]);
