import { describe, expect, it } from 'vitest';

import {
  EXACT_ALLOWED_PATHS,
  extractPrometheusPath,
  isAllowedPrometheusPath,
  isMatchParamPath,
  isQueryParamPath,
  parsePrometheusTimestampSeconds,
  queryWindowMode,
} from '../device-monitoring.utils';

describe('extractPrometheusPath', () => {
  it('strips /api/v1 from Grafana datasource paths', () => {
    expect(extractPrometheusPath('/api/v1/device-monitoring/prometheus/api/v1/query?query=up')).toBe('/query');
    expect(extractPrometheusPath('/device-monitoring/prometheus/api/v1/query_range')).toBe('/query_range');
    expect(extractPrometheusPath('/device-monitoring/prometheus/api/v1/label/hostname/values')).toBe(
      '/label/hostname/values',
    );
  });

  it('returns null for the datasource root and unknown prefixes', () => {
    expect(extractPrometheusPath('/api/v1/device-monitoring/prometheus')).toBe(null);
    expect(extractPrometheusPath('/api/v1/other/prometheus/api/v1/query')).toBe(null);
  });
});

describe('allowed Prometheus paths', () => {
  it('allows Grafana query, series, labels, and buildinfo paths', () => {
    expect(isAllowedPrometheusPath('/query')).toBe(true);
    expect(isAllowedPrometheusPath('/query_range')).toBe(true);
    expect(isAllowedPrometheusPath('/series')).toBe(true);
    expect(isAllowedPrometheusPath('/labels')).toBe(true);
    expect(isAllowedPrometheusPath('/label/hostname/values')).toBe(true);
    expect(isAllowedPrometheusPath('/label/__name__/values')).toBe(true);
    expect(isAllowedPrometheusPath('/status/buildinfo')).toBe(true);
    expect(isAllowedPrometheusPath('/metadata')).toBe(true);
  });

  it('rejects unrecognized paths', () => {
    expect(isAllowedPrometheusPath('/admin/delete')).toBe(false);
    expect(isAllowedPrometheusPath('/query/../admin')).toBe(false);
    expect(isAllowedPrometheusPath('/label/hostname/values/extra')).toBe(false);
  });

  it('classifies match[] vs query paths', () => {
    expect(isMatchParamPath('/series')).toBe(true);
    expect(isMatchParamPath('/label/job/values')).toBe(true);
    expect(isQueryParamPath('/query')).toBe(true);
    expect(isQueryParamPath('/query_range')).toBe(true);
    expect(isMatchParamPath('/status/buildinfo')).toBe(false);
    expect(isQueryParamPath('/status/buildinfo')).toBe(false);
    expect(isMatchParamPath('/metadata')).toBe(false);
    expect(isQueryParamPath('/metadata')).toBe(false);
  });
});

describe('queryWindowMode', () => {
  it('classifies instant and range sample paths', () => {
    expect(queryWindowMode('/query')).toBe('instant');
    expect(queryWindowMode('/query_range')).toBe('range');
    expect(queryWindowMode('/query_exemplars')).toBe('range');
    expect(queryWindowMode('/series')).toBe('range');
    expect(queryWindowMode('/labels')).toBe('range');
    expect(queryWindowMode('/label/job/values')).toBe('range');
  });

  it('reports no window for paths that return no samples', () => {
    expect(queryWindowMode('/format_query')).toBe(null);
    expect(queryWindowMode('/metadata')).toBe(null);
    expect(queryWindowMode('/status/buildinfo')).toBe(null);
  });

  it('gives every proxied path either a window mode or a deliberate no-samples exemption', () => {
    const noSamplePaths = new Set(['/metadata', '/status/buildinfo', '/format_query']);
    for (const path of EXACT_ALLOWED_PATHS) {
      if (noSamplePaths.has(path)) {
        expect(queryWindowMode(path)).toBe(null);
      } else {
        expect(queryWindowMode(path)).not.toBe(null);
      }
    }
  });
});

describe('parsePrometheusTimestampSeconds', () => {
  it('reads unix timestamps, including fractional and scientific notation', () => {
    expect(parsePrometheusTimestampSeconds('1700000000')).toBe(1700000000);
    expect(parsePrometheusTimestampSeconds('1700000000.5')).toBe(1700000000.5);
    expect(parsePrometheusTimestampSeconds('1.7e9')).toBe(1700000000);
  });

  it('reads the RFC 3339 instants the device-metrics route documents', () => {
    expect(parsePrometheusTimestampSeconds('2026-11-07T18:53:00.000Z')).toBe(Date.parse('2026-11-07T18:53:00.000Z') / 1000);
  });

  it('reports null for absent, blank, repeated and unparsable values', () => {
    expect(parsePrometheusTimestampSeconds(undefined)).toBe(null);
    expect(parsePrometheusTimestampSeconds('  ')).toBe(null);
    expect(parsePrometheusTimestampSeconds(['1700000000', '1700000001'])).toBe(null);
    expect(parsePrometheusTimestampSeconds('yesterday')).toBe(null);
  });
});
