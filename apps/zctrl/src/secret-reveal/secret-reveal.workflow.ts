import { defineSaga } from '../saga-framework/define-saga';
import type { SagaContext, SagaDef } from '../saga-framework/saga.types';
import { secretRevealSagaPayloadSchema, type SecretRevealSagaPayload } from './secret-reveal.schema';

export interface SecretRevealStepLike {
  execute(ctx: SagaContext<SecretRevealSagaPayload>): Promise<unknown>;
}

export function buildSecretRevealSaga(step: SecretRevealStepLike): SagaDef {
  return defineSaga({
    name: 'secret_reveal',
    payloadSchema: secretRevealSagaPayloadSchema,
    steps: [
      {
        name: 'reveal_secret',
        operation: 'Open the zone-sealed device secret and return it to the hub',
        execute: (ctx) => step.execute(ctx),
      },
    ],
  });
}
