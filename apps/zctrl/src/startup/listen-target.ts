export { DEFAULT_HOST, DEFAULT_PORT, resolveListenHost, resolveListenPort } from '../core/listen-target';

// nginx terminates TLS on the same host, so only a loopback peer may speak for a client.
export const DEFAULT_TRUSTED_PROXIES: readonly string[] = ['127.0.0.1', '::1'];

// H17: Trust only the co-located proxy by default; trusting every peer lets direct callers forge req.ip and defeat client-IP binding.
// BRIDGE_TRUST_PROXY accepts IPs/CIDRs, 'false' disables trust, 'true' trusts all peers (safe only if just a proxy can reach the port).
export function resolveTrustProxy(env: NodeJS.ProcessEnv = process.env): boolean | string[] {
  const raw = env.BRIDGE_TRUST_PROXY?.trim();
  if (raw === undefined || raw.length === 0) return [...DEFAULT_TRUSTED_PROXIES];
  if (raw === 'false' || raw === '0') return false;
  if (raw === 'true' || raw === '1') return true;
  const entries = raw
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  return entries.length > 0 ? entries : [...DEFAULT_TRUSTED_PROXIES];
}
