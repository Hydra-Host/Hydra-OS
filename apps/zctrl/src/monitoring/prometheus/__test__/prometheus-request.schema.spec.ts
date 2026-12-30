import { describe, expect, it } from 'vitest';

import { prometheusMetricsRequestSchema } from '../../monitoring.schema';

const BASE = { target_ip: '10.0.0.1' };

function issueMessages(input: Record<string, unknown>): string[] {
  const result = prometheusMetricsRequestSchema.safeParse({ ...BASE, ...input });
  if (result.success) return [];
  return result.error.issues.map((i) => i.message);
}

function labelNames(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `label_${i}`);
}

function conditions(count: number): Array<{ label: string; value: string }> {
  return Array.from({ length: count }, (_, i) => ({ label: `label_${i}`, value: 'x' }));
}

describe('prometheusMetricsRequestSchema drop filters', () => {
  it('accepts null and absent drop params', () => {
    const absent = prometheusMetricsRequestSchema.parse(BASE);
    expect(absent.drop_labels).toBeUndefined();
    expect(absent.drop_series_where).toBeUndefined();
    const nulled = prometheusMetricsRequestSchema.parse({ ...BASE, drop_labels: null, drop_series_where: null });
    expect(nulled.drop_labels).toBeNull();
    expect(nulled.drop_series_where).toBeNull();
  });

  it('accepts 20 drop_labels and rejects 21 with the Python message', () => {
    expect(prometheusMetricsRequestSchema.safeParse({ ...BASE, drop_labels: labelNames(20) }).success).toBe(true);
    expect(issueMessages({ drop_labels: labelNames(21) })).toEqual(['drop_labels supports at most 20 entries']);
  });

  it('rejects dropping __name__ because every series needs its metric name', () => {
    expect(issueMessages({ drop_labels: ['hostname', '__name__'] })).toEqual(['__name__ cannot be dropped']);
  });

  it('rejects an invalid label name in drop_labels', () => {
    expect(issueMessages({ drop_labels: ['ok_label', '9bad-label'] })).toEqual(["Invalid label name '9bad-label'"]);
  });

  it('rejects a label name with a trailing newline that Python re.match would let through', () => {
    expect(issueMessages({ drop_labels: ['hostname\n'] })).toEqual(["Invalid label name 'hostname\n'"]);
  });

  it('accepts 20 drop_series_where entries and rejects 21', () => {
    expect(prometheusMetricsRequestSchema.safeParse({ ...BASE, drop_series_where: conditions(20) }).success).toBe(true);
    expect(issueMessages({ drop_series_where: conditions(21) })).toEqual([
      'drop_series_where supports at most 20 entries',
    ]);
  });

  it('rejects a drop_series_where entry with a missing or extra key', () => {
    const message = "drop_series_where entries must have exactly 'label' and 'value' keys";
    expect(issueMessages({ drop_series_where: [{ label: 'node_guid' }] })).toEqual([message]);
    expect(issueMessages({ drop_series_where: [{ label: 'node_guid', value: '0x0', extra: 'y' }] })).toEqual([message]);
  });

  it('rejects a drop_series_where entry whose label is not a valid label name', () => {
    expect(issueMessages({ drop_series_where: [{ label: 'node-guid', value: '0x0' }] })).toEqual([
      "Invalid label name 'node-guid'",
    ]);
  });

  it('accepts a 200-char drop value and rejects 201', () => {
    expect(
      prometheusMetricsRequestSchema.safeParse({
        ...BASE,
        drop_series_where: [{ label: 'node_guid', value: 'a'.repeat(200) }],
      }).success,
    ).toBe(true);
    expect(issueMessages({ drop_series_where: [{ label: 'node_guid', value: 'a'.repeat(201) }] })).toEqual([
      'drop_series_where value too long (max 200 chars)',
    ]);
  });

  it('rejects a non-string drop_series_where value', () => {
    expect(
      prometheusMetricsRequestSchema.safeParse({ ...BASE, drop_series_where: [{ label: 'node_guid', value: 0 }] })
        .success,
    ).toBe(false);
  });
});

describe('prometheusMetricsRequestSchema target_ip', () => {
  it.each([
    '127.0.0.1',
    '127.255.255.254',
    '0.0.0.0',
    '0.1.2.3',
    '169.254.169.254',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    '012.0.0.1',
    '127.000.000.001',
    '10.0.0.01',
    '10.0.0.256',
    'localhost',
  ])('refuses %s', (target_ip) => {
    expect(prometheusMetricsRequestSchema.safeParse({ target_ip }).success).toBe(false);
  });

  it.each(['10.0.0.1', '172.16.32.10', '192.168.1.100', '100.64.0.1', '8.8.8.8'])('accepts %s', (target_ip) => {
    expect(prometheusMetricsRequestSchema.safeParse({ target_ip }).success).toBe(true);
  });

  it('answers a special address with the unicast message', () => {
    expect(issueMessages({ target_ip: '127.0.0.1' })).toEqual(['target_ip must be a unicast device address']);
  });
});
