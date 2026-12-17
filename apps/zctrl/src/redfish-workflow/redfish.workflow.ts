import { defineSaga } from '../saga-framework/define-saga';
import type { SagaContext, SagaDef, SagaStepExecutor } from '../saga-framework/saga.types';
import { redfishSagaPayloadSchema } from './redfish.schema';

export interface RedfishSagaStepServices {
  redfishCommand: SagaStepExecutor;
}

export function buildRedfishSaga(steps: RedfishSagaStepServices): SagaDef {
  return defineSaga({
    name: 'redfish',
    payloadSchema: redfishSagaPayloadSchema,
    steps: [
      {
        name: 'redfish_command',
        operation: 'Execute Redfish command',
        execute: (ctx: SagaContext) => steps.redfishCommand.execute(ctx),
      },
    ],
  });
}
