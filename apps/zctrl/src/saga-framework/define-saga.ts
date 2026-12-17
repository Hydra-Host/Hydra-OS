import type { CoreSagaName } from '@repo/hub-zctrl-protocol';
import type { z, ZodTypeAny } from 'zod';

import type { SagaContext, SagaDef, SagaStepDef } from './saga.types';

export interface TypedSagaDef<S extends ZodTypeAny> {
  name: CoreSagaName;
  payloadSchema: S;
  steps: SagaStepDef<z.output<S>>[];
}

// each step parses the raw payload itself, because a non-generic SagaDef cannot carry z.output<S> to the runner
export function defineSaga<S extends ZodTypeAny>(def: TypedSagaDef<S>): SagaDef {
  return {
    name: def.name,
    payloadSchema: def.payloadSchema,
    steps: def.steps.map((step) => ({
      ...step,
      execute: async (ctx: SagaContext) => step.execute({ ...ctx, payload: def.payloadSchema.parse(ctx.payload) }),
    })),
  };
}
