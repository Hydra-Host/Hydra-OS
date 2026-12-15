import { describe, expect, it } from 'vitest';
import { ZoneTelemetrySettingsSchema } from '../index';

describe('ZoneTelemetrySettingsSchema addendum', () => {
  it('leaves the size bound to the hub, whose byte count is the only one that matches the reported limit', () => {
    const settings = ZoneTelemetrySettingsSchema.partial().parse({ addendum: '#'.repeat(20_000) });

    expect(settings.addendum).toHaveLength(20_000);
  });
});

describe('ZoneTelemetrySettingsSchema request compatibility', () => {
  it('accepts a body from a client that predates the zctrl and process knobs, saving them as defaults', () => {
    const settings = ZoneTelemetrySettingsSchema.parse({
      icmpIntervalSeconds: 30,
      chassisStatusIntervalSeconds: null,
      sensorsIntervalSeconds: null,
      healthIntervalSeconds: null,
      inventoryIntervalSeconds: null,
      pduSnmpIntervalSeconds: null,
      cduIntervalSeconds: null,
      scrapeTimeoutSeconds: null,
      snmpTimeoutSeconds: null,
      pingCount: null,
      addendum: null,
    });

    expect(settings).toMatchObject({ icmpIntervalSeconds: 30, stateTtlSeconds: null, probeTimeoutSeconds: null });
    expect(Object.keys(settings)).toHaveLength(Object.keys(ZoneTelemetrySettingsSchema.shape).length);
  });
});

describe('ZoneTelemetrySettingsSchema agent and output settings', () => {
  const settings = ZoneTelemetrySettingsSchema.partial();

  it('defaults each one to null when a client does not send it', () => {
    const body = Object.fromEntries(
      Object.entries(ZoneTelemetrySettingsSchema.shape).flatMap(([key, field]) =>
        field.isOptional() ? [] : [[key, null]],
      ),
    );
    expect(ZoneTelemetrySettingsSchema.parse(body)).toMatchObject({
      agentIntervalSeconds: null,
      flushIntervalSeconds: null,
      metricBatchSize: null,
      metricBufferLimit: null,
      remoteWrite: null,
      ext: null,
    });
  });

  it.each([
    ['agentIntervalSeconds', 0],
    ['agentIntervalSeconds', 3601],
    ['flushIntervalSeconds', 0],
    ['flushIntervalSeconds', 3601],
    ['metricBatchSize', 100_001],
    ['metricBufferLimit', 99],
    ['metricBufferLimit', 10_000_001],
    ['remoteWrite', 'kafka'],
  ])('refuses %s = %s', (field, value) => {
    expect(settings.safeParse({ [field]: value }).success).toBe(false);
  });

  it.each([
    ['agentIntervalSeconds', 1],
    ['agentIntervalSeconds', 3600],
    ['flushIntervalSeconds', 1],
    ['flushIntervalSeconds', 3600],
    ['metricBatchSize', 1],
    ['metricBatchSize', 100_000],
    ['metricBufferLimit', 100],
    ['metricBufferLimit', 10_000_000],
  ])('accepts %s = %s', (field, value) => {
    expect(settings.parse({ [field]: value })).toMatchObject({ [field]: value });
  });

  it('accepts an ext key of 64 characters', () => {
    expect(settings.parse({ ext: { ['a'.repeat(64)]: 1 } }).ext).toEqual({ ['a'.repeat(64)]: 1 });
  });

  it('accepts snake_case ext keys with string, number and boolean values', () => {
    expect(settings.parse({ ext: { flush_jitter: '5s', debug: true, metric_x: 2 } }).ext).toEqual({
      flush_jitter: '5s',
      debug: true,
      metric_x: 2,
    });
  });

  it.each([
    ['a key that is not snake_case', { 'Flush-Jitter': '5s' }],
    ['a nested value', { debug: { on: true } }],
    ['a string value over 256 characters', { flush_jitter: 'x'.repeat(257) }],
    ['a key over 64 characters', { ['a'.repeat(65)]: 1 }],
    ['more than 32 entries', Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`key_${i}`, i]))],
  ])('refuses an ext with %s', (_case, ext) => {
    expect(settings.safeParse({ ext }).success).toBe(false);
  });
});
