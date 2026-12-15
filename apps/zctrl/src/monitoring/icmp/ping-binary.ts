import { accessSync, constants } from 'node:fs';

const PING_BINARY_CANDIDATES = ['/usr/bin/ping', '/bin/ping', '/sbin/ping'];

export function resolvePingBinary(): string {
  for (const candidate of PING_BINARY_CANDIDATES) {
    try {
      accessSync(candidate, constants.F_OK | constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return 'ping';
}

let cachedPingBinary: string | null = null;

// mirrors ipmitoolBin(); the fallbacks differ (bare name vs PATH walk), so the two resolvers stay separate
export function pingBinary(): string {
  cachedPingBinary ??= resolvePingBinary();
  return cachedPingBinary;
}

export function resetPingBinary(): void {
  cachedPingBinary = null;
}

// bsd ping reads -W in milliseconds; iputils and busybox read seconds
export function pingWaitArg(timeoutSeconds: number): string {
  return String(process.platform === 'darwin' ? timeoutSeconds * 1000 : timeoutSeconds);
}
