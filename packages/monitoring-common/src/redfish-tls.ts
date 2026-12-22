export { isTlsCertVerificationError } from '@repo/utils';

// one reading of REDFISH_TLS_VERIFY for the zone controller relay and telegraf-manager's direct bmc calls: on only for "true"
export function redfishTlsVerifyFrom(raw: string | undefined): boolean {
  return (raw ?? 'false').toLowerCase() === 'true';
}

export function redfishTlsVerificationFailureHint(host?: string): string {
  const target = host ? ` to BMC ${host}` : '';
  return (
    `Redfish TLS certificate verification failed${target}. ` +
    'Install a trusted CA on the BMC, or unset REDFISH_TLS_VERIFY to disable verification.'
  );
}
