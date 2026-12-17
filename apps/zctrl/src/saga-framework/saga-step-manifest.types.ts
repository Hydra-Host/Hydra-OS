import type { StepManifestSagaName, ZctrlSagaStepName } from '@repo/utils';

import type { SagaStepDef } from './saga.types';

export type ManifestSagaSteps<S extends StepManifestSagaName> = readonly (SagaStepDef & {
  readonly name: ZctrlSagaStepName<S>;
})[];
