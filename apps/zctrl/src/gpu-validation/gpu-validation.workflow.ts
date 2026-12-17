import { defineSaga } from '../saga-framework/define-saga';
import type { SagaContext, SagaDef, SagaStepExecutor } from '../saga-framework/saga.types';
import { gpuValidationSagaPayloadSchema } from './gpu-validation.schema';

export interface GpuValidationSagaStepServices {
  checkGpus: SagaStepExecutor;
  checkCcMode: SagaStepExecutor;
  prepareScratch: SagaStepExecutor;
  runGpuval: SagaStepExecutor;
  reportGpuval: SagaStepExecutor;
}

export function buildGpuValidationSaga(steps: GpuValidationSagaStepServices): SagaDef {
  return defineSaga({
    name: 'gpu_validation',
    payloadSchema: gpuValidationSagaPayloadSchema,
    steps: [
      {
        name: 'check_gpus',
        operation: 'Check the device has NVIDIA GPUs',
        execute: (ctx: SagaContext) => steps.checkGpus.execute(ctx),
      },
      {
        name: 'check_cc_mode',
        operation: 'Check Confidential Compute mode',
        execute: (ctx: SagaContext) => steps.checkCcMode.execute(ctx),
      },
      {
        name: 'prepare_scratch',
        operation: 'Prepare the scratch disk for Docker and models',
        execute: (ctx: SagaContext) => steps.prepareScratch.execute(ctx),
      },
      {
        name: 'run_gpuval',
        operation: 'Run the gpuval GPU validation suite',
        execute: (ctx: SagaContext) => steps.runGpuval.execute(ctx),
      },
      {
        name: 'report_gpuval',
        operation: 'Report the gpuval report to hub',
        execute: (ctx: SagaContext) => steps.reportGpuval.execute(ctx),
      },
    ],
  });
}
