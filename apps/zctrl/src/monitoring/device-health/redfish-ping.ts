import http from 'node:http';
import https from 'node:https';
import { logWarning } from '../../logger/logger.service';
import { bmcCoordinates } from '../../redfish/bmc-coordinates.js';
import {
  isTlsCertVerificationError,
  redfishRejectUnauthorized,
  redfishTlsVerificationFailureHint,
  warnRedfishTlsVerificationDisabledOnce,
} from '../../redfish/redfish.config.js';

let warnedTlsVerificationFailure = false;
function warnRedfishTlsVerificationFailureOnce(host: string): void {
  if (warnedTlsVerificationFailure) return;
  warnedTlsVerificationFailure = true;
  void logWarning(redfishTlsVerificationFailureHint(host));
}

let warnedRedirectOffOrigin = false;
function warnRedfishRedirectOffOriginOnce(bmcIp: string, asked: string, target: string): void {
  if (warnedRedirectOffOrigin) return;
  warnedRedirectOffOrigin = true;
  void logWarning(
    `Redfish probe of BMC ${bmcIp} stopped at a redirect from ${asked} to ${target}; the BMC is reported unreachable`,
  );
}

export async function probeRedfishServiceRoot(bmcIp: string): Promise<boolean> {
  const MAX_REDIRECTS = 10;
  const TOTAL_TIMEOUT_MS = 3000;
  const deadline = Date.now() + TOTAL_TIMEOUT_MS;
  const coords = bmcCoordinates(bmcIp);
  const rejectUnauthorized = redfishRejectUnauthorized();
  if (coords.protocol === 'https' && !rejectUnauthorized)
    warnRedfishTlsVerificationDisabledOnce((m) => void logWarning(m), bmcIp);

  const requestOnce = (url: URL, remainingMs: number): Promise<{ status: number; location: string | null }> =>
    new Promise((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };
      try {
        const isHttps = url.protocol === 'https:';
        const transport = isHttps ? https : http;
        const req = transport.request(
          {
            host: url.hostname,
            port: url.port ? Number(url.port) : undefined,
            path: `${url.pathname}${url.search}`,
            method: 'GET',
            timeout: remainingMs,
            ...(isHttps ? { rejectUnauthorized } : {}),
          },
          (res) => {
            const status = res.statusCode ?? 0;
            const location = res.headers.location ?? null;
            res.resume();
            settle(() => resolve({ status, location }));
          },
        );
        req.on('timeout', () => {
          req.destroy();
          settle(() => reject(new Error('timeout')));
        });
        req.on('error', (err) => {
          if (rejectUnauthorized && isTlsCertVerificationError(err)) warnRedfishTlsVerificationFailureOnce(url.host);
          settle(() => reject(err));
        });
        req.end();
      } catch (err) {
        settle(() => reject(err instanceof Error ? err : new Error(String(err))));
      }
    });

  try {
    let url = new URL(`${coords.protocol}://${bmcIp}:${coords.port}/redfish/v1/`);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      const { status, location } = await requestOnce(url, remaining);
      if (
        (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) &&
        location !== null &&
        hop < MAX_REDIRECTS
      ) {
        const next = new URL(location, url);
        if (next.origin !== url.origin) {
          warnRedfishRedirectOffOriginOnce(bmcIp, url.origin, next.origin);
          return false;
        }
        url = next;
        continue;
      }
      return status === 200 || status === 401;
    }
    return false;
  } catch {
    return false;
  }
}
