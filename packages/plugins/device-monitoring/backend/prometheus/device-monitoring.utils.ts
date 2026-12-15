const PROMETHEUS_PREFIX = '/device-monitoring/prometheus';
const ALT_PREFIX = '/api/device-monitoring/prometheus';

export const EXACT_ALLOWED_PATHS: ReadonlySet<string> = new Set([
  '/query',
  '/query_range',
  '/query_exemplars',
  '/series',
  '/labels',
  '/metadata',
  '/status/buildinfo',
  '/format_query',
]);

const LABEL_VALUES_PATH = /^\/label\/[A-Za-z_][A-Za-z0-9_]*\/values$/;

export function extractPrometheusPath(url: string): string | null {
  let prefixIndex = url.indexOf(PROMETHEUS_PREFIX);
  let prefixLength = PROMETHEUS_PREFIX.length;

  if (prefixIndex === -1) {
    prefixIndex = url.indexOf(ALT_PREFIX);
    prefixLength = ALT_PREFIX.length;
  }

  if (prefixIndex === -1) {
    return null;
  }

  let pathAfterPrefix = url.substring(prefixIndex + prefixLength).split('?')[0] ?? '';
  if (pathAfterPrefix.startsWith('/api/v1')) {
    pathAfterPrefix = pathAfterPrefix.substring('/api/v1'.length);
  }

  if (!pathAfterPrefix || pathAfterPrefix === '/') {
    return null;
  }

  return pathAfterPrefix;
}

export function isAllowedPrometheusPath(path: string): boolean {
  return EXACT_ALLOWED_PATHS.has(path) || LABEL_VALUES_PATH.test(path);
}

export function isMatchParamPath(path: string): boolean {
  return path === '/series' || path === '/labels' || LABEL_VALUES_PATH.test(path);
}

export function isQueryParamPath(path: string): boolean {
  return path === '/query' || path === '/query_range' || path === '/query_exemplars' || path === '/format_query';
}

/**
 * How a path's time parameters bound the samples it returns, or null when it returns none.
 * Derived from the param classes rather than enumerated, so a path added to either of them
 * defaults to the fail-safe 'range' instead of silently escaping the rental clamp.
 */
export function queryWindowMode(path: string): 'instant' | 'range' | null {
  if (path === '/query') return 'instant';
  if (path === '/format_query') return null;
  if (isQueryParamPath(path) || isMatchParamPath(path)) return 'range';
  return null;
}

/** Prometheus reads a time parameter as either a (possibly fractional) unix timestamp or an RFC 3339 instant. */
export function parsePrometheusTimestampSeconds(value: string | string[] | undefined): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const unixSeconds = Number(value);
  if (Number.isFinite(unixSeconds)) return unixSeconds;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed / 1000;
}
