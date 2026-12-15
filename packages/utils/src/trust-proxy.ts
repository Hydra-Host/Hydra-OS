// TRUST_PROXY must only be set behind an edge proxy with the real hop count — trusting forwarded IP headers on an exposed deployment lets clients spoof per-IP rate limits.
import proxyaddr from 'proxy-addr';
import { getErrorMessage } from './error';

export type TrustProxyEnv = Readonly<Record<string, string | undefined>>;

export interface TrustProxyConfig {
  setting: boolean | number | string;
}

export class InvalidTrustProxyError extends Error {
  constructor(raw: string, cause?: unknown) {
    super(
      `Invalid TRUST_PROXY value ${JSON.stringify(raw)}: expected "true"/"false", a non-negative ` +
        `integer hop count, or a comma-separated list of IP/CIDR addresses or presets ` +
        `(loopback, linklocal, uniquelocal).${cause === undefined ? '' : ` ${getErrorMessage(cause)}`}`,
      { cause },
    );
    this.name = 'InvalidTrustProxyError';
  }
}

const HOP_COUNT = /^\d+$/;
const PRIVATE_PRESETS = ['linklocal', 'uniquelocal'];
const PRESETS = new Set(['loopback', ...PRIVATE_PRESETS]);
const IPV4_DOTTED = /^\d{1,3}(\.\d{1,3}){3}(\/(\d{1,2}|\d{1,3}(\.\d{1,3}){3}))?$/;

// proxy-addr also accepts inet_aton forms such as '0x2', so restrict entries to unambiguous syntax.
function isAddressEntry(entry: string): boolean {
  return PRESETS.has(entry) || IPV4_DOTTED.test(entry) || entry.includes(':');
}

function isDisabled(raw: string | undefined): boolean {
  return !raw || raw === 'false' || (HOP_COUNT.test(raw) && Number(raw) === 0);
}

// Express treats boolean `true` as "trust every hop" (client-forgeable req.ip), so only the literal
// 'true' maps to it. A numeric string is always a hop count: '1' is one trusted hop, never `true`.
export function resolveTrustProxyConfig(env: TrustProxyEnv): TrustProxyConfig {
  const raw = env.TRUST_PROXY?.trim();
  if (isDisabled(raw)) return { setting: false };
  const value = raw as string;
  if (value === 'true') return { setting: true };
  if (HOP_COUNT.test(value)) {
    const hops = Number(value);
    if (!Number.isSafeInteger(hops)) throw new InvalidTrustProxyError(value);
    return { setting: hops };
  }
  const entries = value.split(',').map((v) => v.trim());
  if (!entries.every(isAddressEntry)) throw new InvalidTrustProxyError(value);
  try {
    proxyaddr.compile(entries);
  } catch (cause) {
    throw new InvalidTrustProxyError(value, cause);
  }
  return { setting: value };
}

export function trustProxyBootWarning(env: TrustProxyEnv): string | null {
  if (env.NODE_ENV !== 'production') return null;
  const raw = env.TRUST_PROXY?.trim();
  if (isDisabled(raw)) {
    return (
      'TRUST_PROXY is unset in production: req.ip falls back to the proxy peer address, so per-IP auth ' +
      'rate limits collapse into one shared bucket behind the edge proxy. ' +
      'Set TRUST_PROXY to the exact trusted-proxy hop count — see apps/api/README.md.'
    );
  }
  if (raw === 'true') {
    return (
      "TRUST_PROXY is 'true' in production: Express then trusts the left-most X-Forwarded-For entry " +
      'from any client, so req.ip is client-forgeable and per-IP auth rate limits can be evaded. ' +
      'Set TRUST_PROXY to the exact trusted-proxy hop count instead — see apps/api/README.md.'
    );
  }
  return null;
}

export interface ThrottleClientRequest {
  ip?: string;
  socket?: { remoteAddress?: string };
  headers: Readonly<Record<string, string | string[] | undefined>>;
}

type TrustFn = (addr: string, i: number) => boolean;

const throttleTrustCache = new Map<string, TrustFn | null>();

// Past hop 0 the private presets are dropped, so an X-Forwarded-For entry is trusted only as loopback or an explicitly listed IP/CIDR; a caller behind a trusted proxy can't pick its own key.
function throttleTrustFor(env: TrustProxyEnv): TrustFn | null {
  const raw = env.TRUST_PROXY ?? '';
  const cached = throttleTrustCache.get(raw);
  if (cached !== undefined) return cached;
  const { setting } = resolveTrustProxyConfig(env);
  let trust: TrustFn | null = null;
  if (typeof setting === 'string') {
    const entries = setting.split(',').map((v) => v.trim());
    const hop0 = proxyaddr.compile(entries);
    const forwarders = proxyaddr.compile(entries.filter((e) => !PRIVATE_PRESETS.includes(e)));
    trust = (addr, i) => (i === 0 ? hop0(addr, i) : forwarders(addr, i));
  }
  throttleTrustCache.set(raw, trust);
  return trust;
}

/** Client IP for per-IP throttle keys; unlike `req.ip`, a private forwarder past hop 0 is not trusted. */
export function throttleClientIp(request: ThrottleClientRequest, env: TrustProxyEnv): string | undefined {
  const trust = throttleTrustFor(env);
  if (trust === null) return request.ip;
  if (!request.socket) return undefined;
  return proxyaddr(request, trust);
}
