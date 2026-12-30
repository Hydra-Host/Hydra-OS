import type { ZodTypeAny } from 'zod';
import { SagaPayloadInvalid } from './bullmq.types';

export function validateSagaPayload(sagaName: string, payload: unknown, schema: ZodTypeAny): unknown {
  const result = schema.safeParse(payload);
  if (!result.success) {
    throw new SagaPayloadInvalid(sagaName, result.error.message);
  }
  return result.data;
}
