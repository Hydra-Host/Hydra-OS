import { defineSaga } from '../saga-framework/define-saga';
import type { SagaContext, SagaDef, SagaStepExecutor } from '../saga-framework/saga.types';
import { inventoryCollectionSagaPayloadSchema } from './collection.schema';
import { HYDRAOS_LIVE_WAIT_OPERATION, HYDRAOS_LIVE_WAIT_STEP } from './steps/wait-for-hydraos-live.step';

export interface CollectionSagaStepServices {
  waitForHydraOsLive: SagaStepExecutor;
  collectHardware: SagaStepExecutor;
  probeSerialPort: SagaStepExecutor;
}

export function buildInventoryCollectionSaga(steps: CollectionSagaStepServices): SagaDef {
  return defineSaga({
    name: 'inventory_collection',
    payloadSchema: inventoryCollectionSagaPayloadSchema,
    steps: [
      {
        name: HYDRAOS_LIVE_WAIT_STEP,
        operation: HYDRAOS_LIVE_WAIT_OPERATION,
        effect: 'read',
        execute: (ctx: SagaContext) => steps.waitForHydraOsLive.execute(ctx),
      },
      {
        name: 'collect_hardware',
        operation: 'Collect hardware facts',
        execute: (ctx: SagaContext) => steps.collectHardware.execute(ctx),
      },
      {
        name: 'probe_serial_port',
        operation: 'Probe BMC serial console via SOL',
        execute: (ctx: SagaContext) => steps.probeSerialPort.execute(ctx),
      },
    ],
  });
}
