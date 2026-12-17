import { defineSaga } from '../saga-framework/define-saga';
import type { SagaContext, SagaDef, SagaStepExecutor } from '../saga-framework/saga.types';
import { networkScanSagaPayloadSchema } from './network-scan.schema';

export interface NetworkScanSagaStepServices {
  networkScan: SagaStepExecutor;
}

export function buildNetworkScanSaga(steps: NetworkScanSagaStepServices): SagaDef {
  return defineSaga({
    name: 'network_scan',
    payloadSchema: networkScanSagaPayloadSchema,
    steps: [
      {
        name: 'network_scan',
        operation: 'Scan network subnets for device discovery',
        execute: (ctx: SagaContext) => steps.networkScan.execute(ctx),
      },
    ],
  });
}
