import { describe, expect, it } from 'vitest';
import { HostnameIndex, deviceLabelValues } from '../hostname-aliases';
import { canonicalizePromql } from '../promql-access-validator';

const UUID_A = '6f1c2a0e-1111-4a5b-9c0d-000000000001';
const UUID_B = '6f1c2a0e-2222-4a5b-9c0d-000000000002';
const UUID_C = '6f1c2a0e-3333-4a5b-9c0d-000000000003';
const A_VALUES = `${UUID_A}|123|GPU-0001-aaaaa`;
const B_VALUES = `${UUID_B}|456`;
const PROVIDER = 'netbox-identity-map';
const provided = (alias: string) => new Map([[alias, PROVIDER]]);

const index = new HostnameIndex([
  {
    deviceId: UUID_A,
    labelValues: deviceLabelValues(UUID_A, 'GPU-0001-aaaaa', ['123']),
    aliasSources: provided('123'),
  },
  { deviceId: UUID_B, labelValues: deviceLabelValues(UUID_B, null, ['456']), aliasSources: provided('456') },
  { deviceId: UUID_C, labelValues: deviceLabelValues(UUID_C) },
]);

describe('deviceLabelValues', () => {
  it('lists the uuid, provider aliases and internalName the device may be labelled with', () => {
    expect(deviceLabelValues(UUID_A, 'GPU-0001-aaaaa', ['123'])).toEqual([UUID_A, '123', 'GPU-0001-aaaaa']);
    expect(deviceLabelValues(UUID_A, null)).toEqual([UUID_A]);
  });

  it('drops values that cannot be matched as a plain label value', () => {
    expect(deviceLabelValues(UUID_A, 'gpu "one"', ['123'])).toEqual([UUID_A, '123']);
    expect(deviceLabelValues(UUID_A, 'rack.5', ['123', 'a.b'])).toEqual([UUID_A, '123']);
  });
});

describe('HostnameIndex.resolve', () => {
  it.each([
    ['{hostname="123"}', `{hostname=~"${A_VALUES}"}`],
    ["{hostname='123'}", `{hostname=~"${A_VALUES}"}`],
    [`{hostname="${UUID_A}"}`, `{hostname=~"${A_VALUES}"}`],
    ['{hostname="GPU-0001-aaaaa"}', `{hostname=~"${A_VALUES}"}`],
    ['{hostname=~"123|456"}', `{hostname=~"${A_VALUES}|${B_VALUES}"}`],
    ['{hostname=~"(123|456)"}', `{hostname=~"${A_VALUES}|${B_VALUES}"}`],
    ['{hostname=~"^(123|456)$"}', `{hostname=~"${A_VALUES}|${B_VALUES}"}`],
    [`{hostname=~"123|${UUID_A}"}`, `{hostname=~"${A_VALUES}"}`],
    [
      'sum by (hostname) (rate(a{hostname="123"}[5m])) / on(hostname) b{hostname = "456",job="x"}',
      `sum by (hostname) (rate(a{hostname=~"${A_VALUES}"}[5m])) / on(hostname) b{hostname=~"${B_VALUES}",job="x"}`,
    ],
  ])('rewrites %s', (input, expected) => {
    expect(index.resolve(input).selector).toBe(expected);
  });

  it('rewrites an alias in a canonical query that had comments', () => {
    const canonical = canonicalizePromql('# lead\nsum(up{hostname="123"}) # tail\n+ up{hostname="456"} # end');
    const { selector, deviceIds } = index.resolve(canonical);

    expect(selector).toBe(`sum(up{hostname=~"${A_VALUES}"})  \n+ up{hostname=~"${B_VALUES}"}`);
    expect(deviceIds).toEqual(new Set([UUID_A, UUID_B]));
  });

  it('reports the devices a selector names and the alias used for each', () => {
    const resolved = index.resolve(`a{hostname="123"} / b{hostname=~"${UUID_B}|456"}`);
    expect([...resolved.deviceIds].sort()).toEqual([UUID_A, UUID_B]);
    expect(resolved.providedAliases).toEqual(
      new Map([
        ['456', PROVIDER],
        ['123', PROVIDER],
      ]),
    );
    expect(resolved.aliasByDeviceId).toEqual(
      new Map([
        [UUID_B, '456'],
        [UUID_A, '123'],
      ]),
    );
  });

  it('expands a device named twice in one regex', () => {
    expect(index.resolve(`{hostname=~"${UUID_B}|${UUID_B}"}`).selector).toBe(`{hostname=~"${B_VALUES}"}`);
  });

  it('keeps unknown alternatives so the access check rejects them', () => {
    expect(index.resolve('{hostname=~"123|999"}').selector).toBe(`{hostname=~"${A_VALUES}|999"}`);
    expect(index.resolve('{hostname=~"123|.*"}').selector).toBe(`{hostname=~"${A_VALUES}|.*"}`);
    expect(index.resolve('{hostname="999"}').selector).toBe('{hostname="999"}');
  });

  it('leaves negative matchers and unparseable queries alone', () => {
    for (const query of ['{hostname!="123"}', '{hostname!~"123"}', 'up{hostname="123"']) {
      expect(index.resolve(query)).toEqual({
        selector: query,
        deviceIds: new Set(),
        aliasByDeviceId: new Map(),
        providedAliases: new Map(),
      });
    }
  });

  it('returns the original string for a device that only ever carried its uuid', () => {
    const query = `  {hostname="${UUID_C}"}  `;
    const resolved = index.resolve(query);
    expect(resolved.selector).toBe(query);
    expect(resolved.deviceIds).toEqual(new Set([UUID_C]));
  });

  it('resolves active deployment nicknames scoped to one device', () => {
    const MY_BOX = 'my-box';
    const withNickname = new HostnameIndex([
      { deviceId: UUID_A, labelValues: deviceLabelValues(UUID_A), nicknames: { exact: [MY_BOX], slugs: [] } },
    ]);
    expect(withNickname.resolve(`{hostname="${MY_BOX}"}`).selector).toBe(`{hostname=~"${UUID_A}"}`);
    expect(withNickname.resolve(`{hostname="${MY_BOX}"}`).deviceIds).toEqual(new Set([UUID_A]));
  });

  it('matches a nickname whatever its case, like the device-metrics lookup', () => {
    const withNickname = new HostnameIndex([
      { deviceId: UUID_A, labelValues: deviceLabelValues(UUID_A), nicknames: { exact: ['my-box'], slugs: [] } },
    ]);
    const resolved = withNickname.resolve('{hostname="MY-BOX"}');
    expect(resolved.selector).toBe(`{hostname=~"${UUID_A}"}`);
    expect(resolved.aliasByDeviceId).toEqual(new Map([[UUID_A, 'MY-BOX']]));
  });

  it('lets an exact nickname win over a slug derived from another device nickname', () => {
    const resolvedBy = new HostnameIndex([
      { deviceId: UUID_A, labelValues: deviceLabelValues(UUID_A), nicknames: { exact: [], slugs: ['my-box'] } },
      { deviceId: UUID_B, labelValues: deviceLabelValues(UUID_B), nicknames: { exact: ['my-box'], slugs: [] } },
    ]).resolve('{hostname="my-box"}');
    expect(resolvedBy.selector).toBe(`{hostname=~"${UUID_B}"}`);
    expect(resolvedBy.deviceIds).toEqual(new Set([UUID_B]));
  });

  it('treats a slug two devices derive as unresolvable', () => {
    const resolved = new HostnameIndex([
      { deviceId: UUID_A, labelValues: deviceLabelValues(UUID_A), nicknames: { exact: [], slugs: ['my-box'] } },
      { deviceId: UUID_B, labelValues: deviceLabelValues(UUID_B), nicknames: { exact: [], slugs: ['my-box'] } },
    ]).resolve('{hostname="my-box"}');
    expect(resolved.deviceIds.size).toBe(0);
  });

  it('treats a nickname shared by two devices as unresolvable', () => {
    const SHARED = 'shared-name';
    const ambiguous = new HostnameIndex([
      { deviceId: UUID_A, labelValues: deviceLabelValues(UUID_A), nicknames: { exact: [SHARED], slugs: [] } },
      { deviceId: UUID_B, labelValues: deviceLabelValues(UUID_B), nicknames: { exact: [SHARED], slugs: [] } },
    ]);
    const resolved = ambiguous.resolve(`{hostname="${SHARED}"}`);
    expect(resolved.selector).toBe(`{hostname="${SHARED}"}`);
    expect(resolved.deviceIds.size).toBe(0);
  });

  it('lets the last device win a colliding label value and only rewrites that device', () => {
    const UUID_D = '6f1c2a0e-4444-4a5b-9c0d-000000000004';
    const colliding = new HostnameIndex([
      {
        deviceId: UUID_A,
        labelValues: deviceLabelValues(UUID_A, 'GPU-0001-aaaaa', ['123']),
        aliasSources: provided('123'),
      },
      { deviceId: UUID_D, labelValues: deviceLabelValues(UUID_D, null, ['123']), aliasSources: provided('123') },
    ]);
    const resolved = colliding.resolve('{hostname="123"}');
    expect(resolved.selector).toBe(`{hostname=~"${UUID_D}|123"}`);
    expect(resolved.deviceIds).toEqual(new Set([UUID_D]));
  });
});

describe('HostnameIndex.relabel', () => {
  const aliases = new Map([[UUID_A, '123']]);

  it('relabels every label value of a device in matrix, vector and exemplar results', () => {
    const matrix = {
      status: 'success',
      data: {
        resultType: 'matrix',
        result: [
          { metric: { __name__: 'up', hostname: UUID_A }, values: [[1, '1']] },
          { metric: { __name__: 'up', hostname: '123' }, values: [[1, '1']] },
          { metric: { __name__: 'up', hostname: 'GPU-0001-aaaaa' }, values: [[1, '1']] },
          { metric: { __name__: 'up', hostname: UUID_B }, values: [[1, '1']] },
        ],
      },
    };
    index.relabel(matrix, aliases);
    expect(matrix.data.result.map((r) => r.metric.hostname)).toEqual(['123', '123', '123', UUID_B]);

    const exemplars = { status: 'success', data: [{ seriesLabels: { hostname: UUID_A }, exemplars: [] }] };
    index.relabel(exemplars, aliases);
    expect(exemplars.data[0]?.seriesLabels.hostname).toBe('123');
  });

  it('relabels series label sets and leaves label-value lists alone', () => {
    const series = { status: 'success', data: [{ __name__: 'up', hostname: 'GPU-0001-aaaaa' }] };
    index.relabel(series, aliases);
    expect(series.data[0]?.hostname).toBe('123');

    const values = { status: 'success', data: [UUID_A] };
    index.relabel(values, aliases);
    expect(values.data).toEqual([UUID_A]);
  });

  it('tolerates scalar results', () => {
    const scalar = { status: 'success', data: { resultType: 'scalar', result: [1, '2'] } };
    expect(() => index.relabel(scalar, aliases)).not.toThrow();
  });
});
