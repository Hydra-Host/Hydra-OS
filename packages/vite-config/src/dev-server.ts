import type { ClientRequest, IncomingMessage } from 'node:http';
import type { Plugin, ProxyOptions } from 'vite';

// Vite passes bare IPs through its host check, so only names need listing; `true` disables the check outright.
export function devAllowedHosts(): string[] {
  // The leading dot admits every *.localhost subdomain.
  const hosts = new Set(['localhost', '.localhost', '127.0.0.1', '::1']);
  const bind = process.env.HOST?.trim();
  if (bind && bind !== '0.0.0.0' && bind !== '::') hosts.add(bind);
  for (const name of (process.env.ALLOWED_HOSTS ?? '').split(',')) {
    const trimmed = name.trim();
    if (trimmed) hosts.add(trimmed);
  }
  return [...hosts];
}

// The fallback is the bind when HOST is unset: undefined lets vite pick, a literal pins loopback.
export function devBindHost(fallback?: string): string | undefined {
  return process.env.HOST || fallback;
}

// Strict unless the caller named a port, so a chosen port never silently becomes a different one.
export function devStrictPort(): boolean {
  return process.env.VITE_STRICT_PORT === 'true' || !process.env.PORT;
}

// The proxied api resolves the caller from the forwarded headers, so a dev proxy must rewrite Host and append X-Forwarded-*.
export const DEV_PROXY_FORWARDING = { changeOrigin: true, xfwd: true } as const;

// the proxy rewrites Host to the target, and the hub knows its staff hostname by the Host header
export function keepStaffHost(
  staffHost: string,
): (proxyReq: Pick<ClientRequest, 'setHeader'>, req: Pick<IncomingMessage, 'headers'>) => void {
  return (proxyReq, req) => {
    const host = req.headers.host;
    if (host !== undefined && host.toLowerCase() === staffHost) proxyReq.setHeader('host', host);
  };
}

export function devStaffHostForwarding(
  staffBaseUrl: string | undefined = process.env.STAFF_BASE_URL,
): Pick<ProxyOptions, 'configure'> {
  const value = staffBaseUrl?.trim();
  if (!value || !URL.canParse(value)) return {};
  const staffHost = new URL(value).host;
  return {
    configure: (proxy) => {
      proxy.on('proxyReq', keepStaffHost(staffHost));
    },
  };
}

// Production serves the env-config.js the container entrypoint writes; the dev server has none, so answer an empty env.
export function devEnvConfigStub(): Plugin {
  return {
    name: 'dev-env-config-stub',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.split('?')[0] !== '/env-config.js') return next();
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/javascript');
        res.end('window.__ENV__ = {};');
      });
    },
  };
}
