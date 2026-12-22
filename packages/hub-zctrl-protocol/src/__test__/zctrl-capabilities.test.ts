import { describe, expect, it } from 'vitest';

import {
  HUB_ZCTRL_PROTOCOL,
  intersectZctrlCapabilities,
  zctrlCapabilitiesSchema,
  type ZctrlCapabilities,
} from '../zctrl-capabilities.js';

const BASE: ZctrlCapabilities = {
  hub_zctrl_protocol: { min: 1, max: 1 },
  sagas: ['provision', 'deprovision', 'power_control'],
  plan_format: 1,
};

describe('zctrlCapabilitiesSchema', () => {
  it('parses the capabilities a zone controller advertises', () => {
    expect(zctrlCapabilitiesSchema.parse(BASE)).toEqual(BASE);
  });

  it('drops a field that a newer zone controller adds', () => {
    const newer = { ...BASE, firmware_formats: ['uefi'], hub_zctrl_protocol: { min: 1, max: 1, preferred: 1 } };
    expect(zctrlCapabilitiesSchema.parse(newer)).toEqual(BASE);
  });

  it.each([
    ['no protocol range', { sagas: [], plan_format: 1 }],
    ['no sagas', { hub_zctrl_protocol: { min: 1, max: 1 }, plan_format: 1 }],
    ['no plan format', { hub_zctrl_protocol: { min: 1, max: 1 }, sagas: [] }],
    ['a protocol version of zero', { ...BASE, hub_zctrl_protocol: { min: 0, max: 1 } }],
    ['a protocol range with min above max', { ...BASE, hub_zctrl_protocol: { min: 2, max: 1 } }],
    ['a fractional plan format', { ...BASE, plan_format: 1.5 }],
    ['a saga that is not a string', { ...BASE, sagas: [1] }],
    ['the retired wire field name', { hub_bridge_protocol: { min: 1, max: 1 }, sagas: [], plan_format: 1 }],
  ])('rejects %s', (_label, value) => {
    expect(zctrlCapabilitiesSchema.safeParse(value).success).toBe(false);
  });

  it('accepts a protocol range of one version', () => {
    const single = { ...BASE, hub_zctrl_protocol: { min: 2, max: 2 } };
    expect(zctrlCapabilitiesSchema.parse(single)).toEqual(single);
  });

  it('pins the protocol range of this build', () => {
    expect(HUB_ZCTRL_PROTOCOL).toEqual({ min: 1, max: 1 });
  });
});

describe('intersectZctrlCapabilities', () => {
  it('answers null for no zone controller', () => {
    expect(intersectZctrlCapabilities([])).toBeNull();
  });

  it('answers the capabilities of a single zone controller unchanged', () => {
    expect(intersectZctrlCapabilities([BASE])).toEqual(BASE);
  });

  it('takes the highest min and the lowest max of the protocol range', () => {
    const out = intersectZctrlCapabilities([
      { ...BASE, hub_zctrl_protocol: { min: 1, max: 3 } },
      { ...BASE, hub_zctrl_protocol: { min: 2, max: 5 } },
      { ...BASE, hub_zctrl_protocol: { min: 1, max: 4 } },
    ]);
    expect(out?.hub_zctrl_protocol).toEqual({ min: 2, max: 3 });
  });

  it('answers null when two zone controllers share no protocol version', () => {
    const out = intersectZctrlCapabilities([
      { ...BASE, hub_zctrl_protocol: { min: 1, max: 1 } },
      { ...BASE, hub_zctrl_protocol: { min: 2, max: 2 } },
    ]);
    expect(out).toBeNull();
  });

  it.each([
    ['first', [{ min: 4, max: 5 }, { min: 1, max: 2 }, { min: 2, max: 3 }]],
    ['second', [{ min: 1, max: 2 }, { min: 4, max: 5 }, { min: 2, max: 3 }]],
    ['third', [{ min: 1, max: 2 }, { min: 2, max: 3 }, { min: 4, max: 5 }]],
  ])('answers null when the %s of three zone controllers shares no version with the other two', (_label, ranges) => {
    const out = intersectZctrlCapabilities(ranges.map((range) => ({ ...BASE, hub_zctrl_protocol: range })));
    expect(out).toBeNull();
  });

  it('answers the one version that two touching protocol ranges share', () => {
    const out = intersectZctrlCapabilities([
      { ...BASE, hub_zctrl_protocol: { min: 1, max: 2 } },
      { ...BASE, hub_zctrl_protocol: { min: 2, max: 3 } },
    ]);
    expect(out?.hub_zctrl_protocol).toEqual({ min: 2, max: 2 });
  });

  it('keeps the sagas that every zone controller has, in the order of the first', () => {
    const out = intersectZctrlCapabilities([
      { ...BASE, sagas: ['provision', 'deprovision', 'power_control', 'collection'] },
      { ...BASE, sagas: ['collection', 'power_control', 'provision'] },
      { ...BASE, sagas: ['power_control', 'extra', 'provision', 'collection'] },
    ]);
    expect(out?.sagas).toEqual(['provision', 'power_control', 'collection']);
  });

  it('takes the lowest plan format', () => {
    const out = intersectZctrlCapabilities([
      { ...BASE, plan_format: 3 },
      { ...BASE, plan_format: 2 },
      { ...BASE, plan_format: 4 },
    ]);
    expect(out?.plan_format).toBe(2);
  });

  it('merges every field the schema declares', () => {
    const out = intersectZctrlCapabilities([BASE, BASE]);
    expect(Object.keys(out ?? {}).sort()).toEqual(Object.keys(zctrlCapabilitiesSchema.shape).sort());
  });

  it('does not change its inputs', () => {
    const first = structuredClone(BASE);
    const second = { ...structuredClone(BASE), sagas: ['provision'] };
    intersectZctrlCapabilities([first, second]);
    expect(first).toEqual(BASE);
    expect(second.sagas).toEqual(['provision']);
  });
});
