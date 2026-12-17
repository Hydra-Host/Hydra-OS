import { CORE_SAGA_NAMES, isCoreSagaName } from '@repo/hub-zctrl-protocol';
import { describe, expect, it } from 'vitest';

import { BUILTIN_SAGAS, PROVISION_SAGA } from './builtin-sagas.fixture';
import { CORE_WIRE_SAMPLES } from './core-wire-samples.fixture';

describe('core saga agreement with the hub and zone controller protocol', () => {
  it('builds one saga def for every core saga name and no other', () => {
    expect(BUILTIN_SAGAS.map((saga) => saga.name).sort()).toEqual([...CORE_SAGA_NAMES].sort());
  });

  it.each(BUILTIN_SAGAS)('parses the hub-shaped $name payload to an identical value', (saga) => {
    expect(isCoreSagaName(saga.name)).toBe(true);
    if (!isCoreSagaName(saga.name)) return;
    const sample = CORE_WIRE_SAMPLES[saga.name];
    expect(saga.payloadSchema.parse(sample)).toEqual(sample);
  });

  it('defaults an absent tee_requested to false, so platform.variant alone no longer requests TEE', () => {
    expect(
      PROVISION_SAGA.payloadSchema.parse({ ...CORE_WIRE_SAMPLES.provision, tee_requested: undefined }),
    ).toMatchObject({ tee_requested: false, platform: { variant: 'tee' } });
  });
});
