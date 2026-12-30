import { z } from 'zod';

import { TRANSPORT_FAILURE_CAUSES } from '../../transport/transport-error.js';

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

const capturedPartSchema = z
  .object({ name: z.string(), bytes: z.number().int().nonnegative(), sha256: sha256Hex })
  .strict();

export const capturedRequestBodySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }).strict(),
  z.object({ kind: z.literal('json'), value: z.unknown() }).strict(),
  z
    .object({
      kind: z.literal('digest'),
      contentType: z.string(),
      bytes: z.number().int().nonnegative(),
      sha256: sha256Hex,
      parts: z.array(capturedPartSchema),
    })
    .strict(),
]);

const capturedResponseSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('answered'),
    status: z.number().int(),
    headers: z.record(z.string(), z.string()),
    body: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('json'), value: z.unknown() }),
      z.object({ kind: z.literal('text'), text: z.string() }),
    ]),
  }),
  z.object({ kind: z.literal('unreachable'), cause: z.enum(TRANSPORT_FAILURE_CAUSES) }),
]);

export const committedExchangeSchema = z.object({
  method: z.string(),
  path: z.string().startsWith('/'),
  request: capturedRequestBodySchema,
  response: capturedResponseSchema,
});
