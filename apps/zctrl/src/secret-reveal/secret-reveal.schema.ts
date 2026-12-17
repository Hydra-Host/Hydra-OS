import { z } from 'zod';

import { forwardedSecretSchema } from '../zone-crypto/device-secret-open';

export const secretRevealSagaPayloadSchema = z
  .object({
    request_id: z.string(),
    device_id: z.string(),
    secret: forwardedSecretSchema,
  })
  .strict();

export type SecretRevealSagaPayload = z.infer<typeof secretRevealSagaPayloadSchema>;
