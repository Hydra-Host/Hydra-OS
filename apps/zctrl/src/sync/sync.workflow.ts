import { defineSaga } from '../saga-framework/define-saga';
import type { SagaContext, SagaDef, SagaStepExecutor } from '../saga-framework/saga.types';
import { syncSagaPayloadSchema } from './sync.schema';

export interface SyncSagaStepServices {
  sync: SagaStepExecutor;
}

export function buildSyncSaga(steps: SyncSagaStepServices): SagaDef {
  return defineSaga({
    name: 'sync',
    payloadSchema: syncSagaPayloadSchema,
    steps: [
      {
        name: 'sync',
        operation: 'Sync assets',
        execute: (ctx: SagaContext) => steps.sync.execute(ctx),
      },
    ],
  });
}
