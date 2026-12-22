import { HUB_ZCTRL_PROTOCOL, zctrlCapabilitiesSchema } from '@repo/hub-zctrl-protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { PLAN_FORMAT } from '../../saga-framework/plan-format';
import { clearSagaRegistry, registerSagaDef } from '../../saga-framework/saga-registry';
import { buildZctrlCapabilities } from '../zctrl-capabilities';

function registerSaga(name: string): void {
  registerSagaDef({ name, steps: [], payloadSchema: z.object({}) });
}

beforeEach(() => {
  clearSagaRegistry();
});

afterEach(() => {
  clearSagaRegistry();
});

describe('buildZctrlCapabilities', () => {
  it('advertises the protocol range, the plan format and no saga when none is registered', () => {
    expect(buildZctrlCapabilities()).toEqual({
      hub_zctrl_protocol: HUB_ZCTRL_PROTOCOL,
      sagas: [],
      plan_format: PLAN_FORMAT,
    });
  });

  it('lists the registered sagas in registration order', () => {
    registerSaga('provision');
    registerSaga('agent_revoke');
    registerSaga('collection');

    expect(buildZctrlCapabilities().sagas).toEqual(['provision', 'agent_revoke', 'collection']);
  });

  it('advertises a saga that is registered after an earlier build', () => {
    registerSaga('provision');
    expect(buildZctrlCapabilities().sagas).toEqual(['provision']);

    registerSaga('plugin.custom_saga');

    expect(buildZctrlCapabilities().sagas).toEqual(['provision', 'plugin.custom_saga']);
  });

  it('answers a value that the shared schema accepts without a change', () => {
    registerSaga('provision');
    const capabilities = buildZctrlCapabilities();

    expect(zctrlCapabilitiesSchema.parse(capabilities)).toEqual(capabilities);
  });
});
