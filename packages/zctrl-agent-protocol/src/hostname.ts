// The bare form zctrlHostname mints; the agent host-prep gate accepts only this.
export const ZCTRL_HOSTNAME_PATTERN = /^bridge-[a-f0-9]{5}-[a-f0-9]{5}$/;

// Last 5 hex chars of a UUID, lowercased — the convention shared by mint and parse.
export const uuidSuffix = (id: string): string => id.slice(-5).toLowerCase();

// Zone and device UUID suffixes, lowercased so the name is machine-valid whatever the id's casing.
export function zctrlHostname(zoneId: string, deviceId: string): string {
  return `bridge-${uuidSuffix(zoneId)}-${uuidSuffix(deviceId)}`;
}

// Common name of a Vault-issued Nomad client certificate: the same zone and device suffixes as the hostname, under the
// zctrl- prefix the dedicated PKI role allows. The certificate carries no host name SAN.
export function zctrlNomadCertCommonName(zoneId: string, deviceId: string): string {
  return `zctrl-${uuidSuffix(zoneId)}-${uuidSuffix(deviceId)}`;
}

// A reported hostname may carry the environment domain after the bare name.
const REPORTED_HOSTNAME = /^bridge-([0-9a-f]{5})-([0-9a-f]{5})(?:\.[^.\s]+)*$/i;

export interface ParsedZctrlHostname {
  zoneSuffix: string;
  deviceSuffix: string;
}

// Inverse of zctrlHostname; case-insensitive, any domain suffix, null for any other form.
export function parseZctrlHostname(hostname: string): ParsedZctrlHostname | null {
  const [, zoneSuffix, deviceSuffix] = REPORTED_HOSTNAME.exec(hostname) ?? [];
  return zoneSuffix && deviceSuffix
    ? { zoneSuffix: zoneSuffix.toLowerCase(), deviceSuffix: deviceSuffix.toLowerCase() }
    : null;
}
