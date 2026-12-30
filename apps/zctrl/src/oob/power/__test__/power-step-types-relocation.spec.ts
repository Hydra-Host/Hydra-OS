// Pins the power step context and service types to one definition while oob/steps re-exports them from oob/power.
import { describe, expect, expectTypeOf, it } from 'vitest';

import type { SagaContext } from '../../../saga-framework/saga.types.js';
import * as stepsContext from '../../steps/power-control-context.js';
import type * as stepsTypes from '../../steps/power-management-service.types.js';
import * as powerContext from '../power-control-context.js';
import type * as powerTypes from '../power-management-service.types.js';

describe('power step types relocation', () => {
  it('exports the same runtime symbols from both paths', () => {
    expect(Object.keys(stepsContext).sort()).toEqual([
      'credsFromContext',
      'credsFromPayload',
      'requestedBootDevice',
      'skipIfHydraOsLiveReady',
    ]);
    expect(Object.keys(powerContext).sort()).toEqual(Object.keys(stepsContext).sort());
  });

  it('re-exports the identical runtime functions', () => {
    expect(stepsContext.credsFromContext).toBe(powerContext.credsFromContext);
    expect(stepsContext.credsFromPayload).toBe(powerContext.credsFromPayload);
    expect(stepsContext.requestedBootDevice).toBe(powerContext.requestedBootDevice);
    expect(stepsContext.skipIfHydraOsLiveReady).toBe(powerContext.skipIfHydraOsLiveReady);
  });

  it('re-exports the identical types', () => {
    expectTypeOf<stepsContext.PowerControlPayload>().toEqualTypeOf<powerContext.PowerControlPayload>();
    expectTypeOf<stepsContext.SkipResult>().toEqualTypeOf<powerContext.SkipResult>();
    expectTypeOf<stepsTypes.PowerManagementServiceLike>().toEqualTypeOf<powerTypes.PowerManagementServiceLike>();
    expectTypeOf<stepsTypes.PowerManagementServiceFactoryLike>().toEqualTypeOf<powerTypes.PowerManagementServiceFactoryLike>();
    expectTypeOf<stepsTypes.HydraOsLiveReadinessServiceLike>().toEqualTypeOf<powerTypes.HydraOsLiveReadinessServiceLike>();
    expectTypeOf<stepsTypes.HydraOsLiveReadinessServiceFactoryLike>().toEqualTypeOf<powerTypes.HydraOsLiveReadinessServiceFactoryLike>();
    expectTypeOf<stepsTypes.StepLoggerLike>().toEqualTypeOf<powerTypes.StepLoggerLike>();
  });

  it('keeps the requested boot device default and passthrough behind the old path', () => {
    const ctx = (payload: Record<string, unknown>): SagaContext => ({
      planId: 'plan-1',
      stepName: 'pc_set_boot_device',
      deviceId: 'device-1',
      payload,
      jobId: 'job-1',
      attempt: 1,
      metadata: {},
      stepResults: {},
    });
    expect(stepsContext.requestedBootDevice(ctx({}))).toBe('pxe');
    expect(stepsContext.requestedBootDevice(ctx({ boot_device: 'disk' }))).toBe('disk');
  });
});
