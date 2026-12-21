import { BlockList, isIP, isIPv4 } from 'node:net';
import { splitEnvList } from 'src/common/env-list';

/** Why a request was refused. Logged on the hub only: the caller gets one generic answer for each of them. */
export type EgressBlockReason =
  | 'invalid-url'
  | 'scheme'
  | 'credentials-in-url'
  | 'ip-literal'
  | 'hostname'
  | 'port'
  | 'dns'
  | 'address'
  | 'redirect'
  | 'connect-timeout'
  | 'timeout'
  | 'too-large'
  | 'content-type'
  | 'content-encoding'
  | 'aborted'
  | 'transport';

export interface EgressPolicy {
  /** The dev and CI bypass. It skips the URL and address rules and the certificate check, never the limits. */
  allowAll: boolean;
  /** Plain http. Off in production: only the dev and CI bypass turns it on. */
  allowHttp: boolean;
  /** Origins that the operator named. They skip the URL and address rules, never the certificate check or the limits. */
  trustedOrigins: ReadonlySet<string>;
  allowedPorts: ReadonlySet<number>;
  isDeniedAddress(address: string): boolean;
}

export type EgressUrlCheck = { url: URL; exempt: boolean } | { reason: EgressBlockReason; detail: string };

const DEFAULT_ALLOWED_PORTS = [443];

// RFC 6890 special-purpose space, plus multicast and class E. 100.64.0.0/10 also holds the mesh addresses.
const DENIED_IPV4_SUBNETS: readonly [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

// Ranges inside 2000::/3 that are not global unicast, or that carry an IPv4 address (6to4, Teredo).
const DENIED_IPV6_SUBNETS: readonly [string, number][] = [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
];

const GLOBAL_UNICAST_IPV6: [string, number] = ['2000::', 3];
const IPV4_MAPPED_IPV6: [string, number] = ['::ffff:0:0', 96];

function parseCidr(entry: string): {
  address: string;
  prefix: number;
  family: 'ipv4' | 'ipv6';
} {
  const [address = '', prefixText, ...rest] = entry.split('/');
  const version = isIP(address);
  if (version === 0 || rest.length > 0) throw new Error(`EGRESS_DENY_CIDRS holds an invalid entry: ${entry}`);
  const bits = version === 4 ? 32 : 128;
  const prefix = prefixText === undefined ? bits : Number(prefixText);
  if (!/^\d+$/.test(prefixText ?? String(bits)) || prefix > bits) {
    throw new Error(`EGRESS_DENY_CIDRS holds an invalid entry: ${entry}`);
  }
  return { address, prefix, family: version === 4 ? 'ipv4' : 'ipv6' };
}

const ipv4Mapped = new BlockList();
ipv4Mapped.addSubnet(...IPV4_MAPPED_IPV6, 'ipv6');

/** The IPv4 address that an IPv4-mapped IPv6 address carries, in either spelling. */
function mappedIPv4(address: string): string | null {
  if (!ipv4Mapped.check(address, 'ipv6')) return null;
  const tail = address.slice(address.lastIndexOf(':') + 1);
  if (isIPv4(tail)) return tail;
  const groups = address.split(':').slice(-2);
  const [high, low] = groups.map((group) => parseInt(group, 16));
  if (high === undefined || low === undefined || Number.isNaN(high) || Number.isNaN(low)) return null;
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

/** True for each address that is not a public unicast address, and for each address in `extraCidrs`. */
export function createEgressAddressFilter(extraCidrs: readonly string[] = []): (address: string) => boolean {
  const denied = new BlockList();
  for (const [network, prefix] of DENIED_IPV4_SUBNETS) denied.addSubnet(network, prefix, 'ipv4');
  for (const [network, prefix] of DENIED_IPV6_SUBNETS) denied.addSubnet(network, prefix, 'ipv6');
  for (const entry of extraCidrs) {
    const { address, prefix, family } = parseCidr(entry);
    denied.addSubnet(address, prefix, family);
  }
  const globalUnicast = new BlockList();
  globalUnicast.addSubnet(...GLOBAL_UNICAST_IPV6, 'ipv6');

  const isDeniedIPv4 = (address: string): boolean => denied.check(address, 'ipv4');

  return (address) => {
    const version = isIP(address);
    if (version === 4) return isDeniedIPv4(address);
    if (version !== 6) return true;
    const embedded = mappedIPv4(address);
    if (embedded !== null) return isDeniedIPv4(embedded);
    return !globalUnicast.check(address, 'ipv6') || denied.check(address, 'ipv6');
  };
}

function parsePorts(raw: string | undefined, variable: string): number[] {
  const entries = splitEnvList(raw);
  if (entries.length === 0) return DEFAULT_ALLOWED_PORTS;
  return entries.map((entry) => {
    const port = Number(entry);
    if (!/^\d+$/.test(entry) || port < 1 || port > 65535) {
      throw new Error(`${variable} holds an invalid port: ${entry}`);
    }
    return port;
  });
}

/** The ranges of `EGRESS_DENY_CIDRS`: public ranges that the operator closes to each guarded request, its own infrastructure first. */
export function egressDenyCidrs(env: NodeJS.ProcessEnv): string[] {
  return splitEnvList(env.EGRESS_DENY_CIDRS);
}

/** A production hub with no deny list still reaches the public addresses of its own operator: the text of the start warning, or null. */
export function egressDenyListWarning(env: NodeJS.ProcessEnv): string | null {
  if (env.NODE_ENV !== 'production' || egressDenyCidrs(env).length > 0) return null;
  return 'EGRESS_DENY_CIDRS is empty: an SSO issuer or a webhook endpoint can name a public address of your own infrastructure. Set it to your public ranges.';
}

export function resolveEgressPolicy(
  env: NodeJS.ProcessEnv,
  options: {
    trustedOrigins: readonly string[];
    allowAll: boolean;
    /** The name of the variable that lists the allowed ports. Unset or empty means 443 only. */
    allowedPortsVariable: string;
  },
): EgressPolicy {
  return {
    allowAll: options.allowAll,
    allowHttp: options.allowAll,
    trustedOrigins: new Set(options.trustedOrigins),
    allowedPorts: new Set(parsePorts(env[options.allowedPortsVariable], options.allowedPortsVariable)),
    isDeniedAddress: createEgressAddressFilter(egressDenyCidrs(env)),
  };
}

/** The host as the connection takes it: an IPv6 literal with no brackets. A trailing dot stays, since it is part of the name that TLS and the Host header carry. */
export function connectHostname(url: URL): string {
  return url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
}

function bareHostname(url: URL): string {
  const host = connectHostname(url);
  return host.endsWith('.') ? host.slice(0, -1) : host;
}

/** The rules that need no network: scheme, credentials, IP literal, port. The URL parser has already turned decimal, hex and octal IPv4 spellings into dotted form. */
export function checkEgressUrl(policy: EgressPolicy, raw: string | URL): EgressUrlCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { reason: 'invalid-url', detail: 'the URL does not parse' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { reason: 'scheme', detail: `scheme ${url.protocol}` };
  }
  if (url.username !== '' || url.password !== '') {
    return {
      reason: 'credentials-in-url',
      detail: 'the URL carries credentials',
    };
  }
  if (policy.allowAll || policy.trustedOrigins.has(url.origin)) return { url, exempt: true };

  if (url.protocol === 'http:' && !policy.allowHttp) return { reason: 'scheme', detail: 'scheme http:' };
  const host = bareHostname(url);
  if (isIP(host) !== 0) return { reason: 'ip-literal', detail: 'the host is an IP address' };
  if (!host.includes('.')) return { reason: 'hostname', detail: 'the host has a single label' };
  const defaultPort = url.protocol === 'https:' ? 443 : 80;
  const port = url.port === '' ? defaultPort : Number(url.port);
  if (!policy.allowedPorts.has(port)) return { reason: 'port', detail: `port ${port}` };
  return { url, exempt: false };
}

/** Scheme, host and port only: a URL that a caller chose can hold credentials, a path or a query. */
export function redactEgressUrl(raw: string | URL): string {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}`;
  } catch {
    return '(unparseable URL)';
  }
}
