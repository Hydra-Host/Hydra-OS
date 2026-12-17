import { defineSaga } from '../saga-framework/define-saga';
import type { SagaContext, SagaDef, SagaStepExecutor } from '../saga-framework/saga.types';
import { deviceHealthCheckSagaPayloadSchema } from './device-health-check.schema';

export interface DeviceHealthCheckSagaStepServices {
  checkDevice: SagaStepExecutor;
}

export function buildDeviceHealthCheckSaga(steps: DeviceHealthCheckSagaStepServices): SagaDef {
  return defineSaga({
    name: 'device_health_check',
    payloadSchema: deviceHealthCheckSagaPayloadSchema,
    steps: [
      {
        name: 'check_device',
        operation: 'Run health checks for a single device',
        execute: (ctx: SagaContext) => steps.checkDevice.execute(ctx),
      },
    ],
  });
}
