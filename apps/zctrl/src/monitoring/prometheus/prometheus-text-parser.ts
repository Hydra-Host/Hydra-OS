import { RE2JS } from 're2js';

import { compileMetricFilter } from '../monitoring.schema.js';

export interface PrometheusParsedSeries {
  name: string;
  labels: Record<string, string>;
  value: number;
}

export interface PrometheusParseOptions {
  extraLabels?: Record<string, string>;
  metricInclude?: string[];
  metricExclude?: string[];
  filterMetric?: string;
  filterValue?: number | null;
  filterLabels?: string[];
  dropSeriesWhere?: ReadonlyArray<{ label: string; value: string }>;
  dropLabels?: readonly string[];
}

const METRIC_LINE_RE =
  /^(?<name>[a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(?<labels>[^}]*)\})?\s+(?<value>\S+)(?:\s+(?<timestamp>\d+))?$/;

const LABEL_RE = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g;

function parseFloatStrict(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'nan' || lower === '+nan' || lower === '-nan') return NaN;
  if (lower === 'inf' || lower === '+inf' || lower === 'infinity' || lower === '+infinity') return Infinity;
  if (lower === '-inf' || lower === '-infinity') return -Infinity;
  const n = Number(trimmed);
  if (Number.isNaN(n)) return null;
  return n;
}

function tryCompileRegex(pattern: string): RE2JS | null {
  return compileMetricFilter(pattern);
}

function fullMatch(re: RE2JS, value: string): boolean {
  return re.matcher(value).matches();
}

// both LABEL_RE groups are mandatory, so a match always captures them
function labelPair(match: RegExpExecArray): [string, string] {
  const [whole, labelName, labelValue] = match;
  if (labelName === undefined || labelValue === undefined) {
    throw new TypeError(`label pattern matched without a name and value: ${whole}`);
  }
  return [labelName, labelValue];
}

export function parsePrometheusText(text: string, options: PrometheusParseOptions = {}): PrometheusParsedSeries[] {
  const extraLabels = options.extraLabels ?? {};

  const includeRes: RE2JS[] = [];
  for (const p of options.metricInclude ?? []) {
    const re = tryCompileRegex(p);
    if (re) includeRes.push(re);
  }
  const excludeRes: RE2JS[] = [];
  for (const p of options.metricExclude ?? []) {
    const re = tryCompileRegex(p);
    if (re) excludeRes.push(re);
  }

  const filterMetric = options.filterMetric;
  const filterValue = options.filterValue;
  const filterLabels = options.filterLabels;
  const useFilter = Boolean(
    filterMetric && filterValue !== null && filterValue !== undefined && filterLabels && filterLabels.length > 0,
  );

  const allSeries: PrometheusParsedSeries[] = [];

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const groups = METRIC_LINE_RE.exec(line)?.groups;
    const name = groups?.name;
    const valueStr = groups?.value;
    if (name === undefined || valueStr === undefined) continue;

    if (includeRes.length > 0 && !includeRes.some((r) => fullMatch(r, name))) continue;
    if (excludeRes.length > 0 && excludeRes.some((r) => fullMatch(r, name))) continue;

    const value = parseFloatStrict(valueStr);
    if (value === null) continue;

    const labels: Record<string, string> = { __name__: name };
    const rawLabels = groups?.labels;
    if (rawLabels) {
      LABEL_RE.lastIndex = 0;
      let lm: RegExpExecArray | null;
      while ((lm = LABEL_RE.exec(rawLabels)) !== null) {
        const [labelName, labelValue] = labelPair(lm);
        labels[labelName] = labelValue.replace(/\\"/g, '"');
      }
    }

    for (const [k, v] of Object.entries(extraLabels)) {
      labels[k] = v;
    }

    allSeries.push({ name, labels, value });
  }

  let result = allSeries;
  if (useFilter && filterLabels && filterMetric !== undefined && filterValue !== null && filterValue !== undefined) {
    const activeKeys = new Set<string>();
    for (const s of allSeries) {
      if (s.name === filterMetric && s.value === filterValue) {
        activeKeys.add(JSON.stringify(filterLabels.map((gl) => (gl in s.labels ? s.labels[gl] : ''))));
      }
    }

    result = allSeries.filter((s) =>
      activeKeys.has(JSON.stringify(filterLabels.map((gl) => (gl in s.labels ? s.labels[gl] : '')))),
    );
  }

  const dropSeriesWhere = options.dropSeriesWhere ?? [];
  if (dropSeriesWhere.length > 0) {
    result = result.filter(
      (s) => !dropSeriesWhere.some((c) => Object.hasOwn(s.labels, c.label) && s.labels[c.label] === c.value),
    );
  }

  const dropLabels = (options.dropLabels ?? []).filter((l) => l !== '__name__');
  for (const s of result) {
    for (const l of dropLabels) {
      delete s.labels[l];
    }
  }

  return result;
}
