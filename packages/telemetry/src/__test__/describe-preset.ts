import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { REDACTED_QUERY_PARAMS } from '../redacting-span-exporter';
import type { TelemetryPreset } from '../sdk';
import { drivePreset, type EmittedMetric, type EmittedSpan } from './drive-preset';

const HTTP_SCOPE = '@opentelemetry/instrumentation-http';
const UNDICI_SCOPE = '@opentelemetry/instrumentation-undici';
const SERVER = 2;
const CLIENT = 3;
const UNIT_SUFFIX: Record<string, string> = { s: '_seconds', By: '_bytes' };
const DASHBOARD_DIR = join(__dirname, '../../dashboards');

interface Panel {
  title?: string;
  panels?: Panel[];
  targets?: { expr?: string }[];
  fieldConfig?: { defaults?: { unit?: string } };
}

function prometheusSeries(metric: EmittedMetric): string[] {
  const base = `${metric.name.replaceAll('.', '_')}${UNIT_SUFFIX[metric.unit] ?? ''}`;
  if (metric.type === 'histogram') return [`${base}_bucket`, `${base}_count`, `${base}_sum`];
  return [metric.monotonic ? `${base}_total` : base];
}

function flattenPanels(panels: Panel[]): Panel[] {
  return panels.flatMap((panel) => [panel, ...flattenPanels(panel.panels ?? [])]);
}

function dashboardPanels(): Panel[] {
  return readdirSync(DASHBOARD_DIR)
    .filter((file) => file.endsWith('.json'))
    .flatMap((file) => {
      const dashboard: { panels: Panel[] } = JSON.parse(readFileSync(join(DASHBOARD_DIR, file), 'utf8'));
      return flattenPanels(dashboard.panels);
    });
}

function libraryQueries() {
  return dashboardPanels().flatMap((panel) =>
    (panel.targets ?? []).flatMap(({ expr = '' }) =>
      [...expr.matchAll(/\b((?:http|v8js|nodejs)_[a-z0-9_]+)\{([^}]*)\}/g)].map(([, series = '', selector = '']) => ({
        series,
        labels: [
          ...[...selector.matchAll(/(\w+)\s*[=!]/g)].map(([, label = '']) => label),
          ...[...expr.matchAll(/\bby \(([^)]*)\)/g)].flatMap(([, list = '']) => list.split(',').map((l) => l.trim())),
        ].filter((label) => label !== 'job' && label !== 'le'),
        quantile: expr.startsWith('histogram_quantile'),
        unit: panel.fieldConfig?.defaults?.unit,
      })),
    ),
  );
}

export function describePreset(preset: TelemetryPreset): void {
  describe(`${preset} preset against an OTLP sink`, () => {
    let spans: EmittedSpan[];
    let metrics: EmittedMetric[];

    beforeAll(async () => {
      const params = REDACTED_QUERY_PARAMS.map((name) => `${name}=secret-${name}`);
      ({ spans, metrics } = await drivePreset(preset, `/callback?page=2&${params.join('&')}`));
    });

    it.each([
      { side: 'server', scope: HTTP_SCOPE, kind: SERVER, attribute: 'url.query', count: 2 },
      { side: 'http client', scope: HTTP_SCOPE, kind: CLIENT, attribute: 'url.full', count: 1 },
      { side: 'fetch', scope: UNDICI_SCOPE, kind: CLIENT, attribute: 'url.full', count: 1 },
      { side: 'fetch', scope: UNDICI_SCOPE, kind: CLIENT, attribute: 'url.query', count: 1 },
    ])(
      'redacts the secret values in $attribute of the $side span and keeps the others',
      ({ scope, kind, attribute, count }) => {
        const values = spans
          .filter((span) => span.scope === scope && span.kind === kind)
          .flatMap((span) => span.attributes[attribute] ?? [])
          .filter((value) => value.includes('page='));
        expect(values).toHaveLength(count);
        for (const value of values) {
          const query = new URLSearchParams(value.replace(/^.*\?/, ''));
          expect(query.get('page')).toBe('2');
          for (const name of REDACTED_QUERY_PARAMS) expect(query.get(name)).toBe('REDACTED');
        }
      },
    );

    it('leaves no secret value in any span', () => {
      expect(JSON.stringify(spans)).not.toContain('secret-');
    });

    it('emits every HTTP, V8 and Node series that the dashboards query, with the labels they use', () => {
      const labelsBySeries = new Map(
        metrics.flatMap((metric) =>
          prometheusSeries(metric).map((series) => [series, metric.labels.map((label) => label.replaceAll('.', '_'))]),
        ),
      );
      const queries = libraryQueries();
      expect(queries.map(({ series }) => series)).toContain('http_server_request_duration_seconds_bucket');
      for (const { series, labels } of queries) {
        expect([...labelsBySeries.keys()]).toContain(series);
        for (const label of labels) expect(labelsBySeries.get(series)).toContain(label);
      }
    });

    it('shows the quantiles of a seconds histogram in seconds', () => {
      const quantiles = libraryQueries().filter(({ quantile }) => quantile);
      expect(quantiles).not.toHaveLength(0);
      for (const { series, unit } of quantiles) {
        expect(series).toMatch(/_seconds_bucket$/);
        expect(unit).toBe('s');
      }
    });
  });
}
