import {
  pluginSagaName,
  type ZoneControllerPluginSagaContext,
  type ZoneControllerPluginSagaDef,
  type ZoneControllerPluginSagas,
} from '@hydrahost/plugin-sdk';
import type { ZodTypeAny } from 'zod';

import type { SagaContext, SagaDef } from '../saga-framework/saga.types.js';

export interface PluginSagaRegistrar {
  registerSagaDef(saga: SagaDef): void;
}

function toPluginContext(ctx: SagaContext): ZoneControllerPluginSagaContext {
  return {
    planId: ctx.planId,
    stepName: ctx.stepName,
    payload: ctx.payload,
    attempt: ctx.attempt,
    metadata: ctx.metadata,
    stepResults: ctx.stepResults,
    signal: ctx.signal,
  };
}

export class PrefixedZctrlPluginSagas implements ZoneControllerPluginSagas {
  constructor(
    private readonly registrar: PluginSagaRegistrar,
    private readonly pluginId: string,
  ) {}

  register(def: ZoneControllerPluginSagaDef, payloadSchema: ZodTypeAny): void {
    this.registrar.registerSagaDef({
      name: pluginSagaName(this.pluginId, def.name),
      payloadSchema,
      steps: def.steps.map((step) => ({
        name: step.name,
        operation: step.operation,
        execute: (ctx: SagaContext) => step.execute(toPluginContext(ctx)),
        maxAttempts: step.maxAttempts,
        recovery: step.recovery?.map((action) => ({ rewindTo: action.rewindTo, description: action.description })),
      })),
    });
  }
}
