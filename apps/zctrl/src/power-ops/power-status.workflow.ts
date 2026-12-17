import { defineSaga } from '../saga-framework/define-saga';
import type { SagaContext, SagaDef, SagaStepExecutor } from '../saga-framework/saga.types';
import { powerStatusSagaPayloadSchema } from './power-status.schema';

export interface PowerStatusSagaStepServices {
  pcValidateIpmi: SagaStepExecutor;
}

export function buildPowerStatusSaga(steps: PowerStatusSagaStepServices): SagaDef {
  return defineSaga({
    name: 'power_status',
    payloadSchema: powerStatusSagaPayloadSchema,
    steps: [
      {
        name: 'validate_ipmi',
        operation: 'Check IPMI power status',
        execute: (ctx: SagaContext) => steps.pcValidateIpmi.execute(ctx),
      },
    ],
  });
}
