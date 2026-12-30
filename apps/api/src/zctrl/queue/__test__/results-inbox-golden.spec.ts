// Decodes the zone controller's golden results:inbox plaintext (results-inbox-payloads-v1) with the exported schemas
// ZctrlResultsConsumer dispatches through; secret.revealed goes through the consumer in results-inbox-secret-revealed-golden.spec.ts.
import { agentSessionResultSchema, jobResultEnvelopeSchema } from '@repo/hub-zctrl-protocol';
import { loadZctrlWireVectors } from 'src/common/redis/__test__/zctrl-wire-vectors';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { discoveryCompleteDataSchema } from '../../discovery/discovery.types';
import {
  deviceHealthDataSchema,
  jobCompletedDataSchema,
  phoneHomeDataSchema,
  RESULT_JOB_NAME,
} from '../../types/queue.types';
import { renderRequestSchema } from '../../types/render-request.types';

const corpus = loadZctrlWireVectors(
  'results-inbox-payloads-v1',
  '0471d48fb93ff1d8ac807a4d96cc70b4561845b9c70272b6ce5cc35e5b4eaf8f',
  z.object({
    zone_id: z.string(),
    vectors: z.array(z.object({ name: z.string(), job_name: z.string(), bytes: z.string() })),
  }),
);

const HUB_SCHEMAS: Readonly<Record<string, z.ZodType<unknown>>> = {
  [RESULT_JOB_NAME.JOB_RESULT]: jobResultEnvelopeSchema,
  [RESULT_JOB_NAME.JOB_COMPLETED]: jobCompletedDataSchema,
  [RESULT_JOB_NAME.DISCOVERY_COMPLETE]: discoveryCompleteDataSchema,
  [RESULT_JOB_NAME.DEVICE_HEALTH]: deviceHealthDataSchema,
  [RESULT_JOB_NAME.DEVICE_PHONE_HOME]: phoneHomeDataSchema,
  [RESULT_JOB_NAME.RENDER_REQUEST]: renderRequestSchema,
  [RESULT_JOB_NAME.AGENT_SESSION]: agentSessionResultSchema,
};

const schemaVectors = corpus.vectors.filter((v) => v.job_name !== RESULT_JOB_NAME.SECRET_REVEALED);

describe('results-inbox-payloads-v1 golden corpus (hub consumer)', () => {
  it('covers every result job name the hub consumes', () => {
    expect(new Set(corpus.vectors.map((v) => v.job_name))).toEqual(new Set(Object.values(RESULT_JOB_NAME)));
  });

  it.each(schemaVectors.map((v) => [v.name, v] as const))('%s parses without losing a field', (_l, v) => {
    const raw: unknown = JSON.parse(v.bytes);
    const schema = HUB_SCHEMAS[v.job_name];

    expect(schema, v.job_name).toBeDefined();
    expect(schema?.parse(raw)).toEqual(raw);
  });

  it('rejects a discovery.complete whose job_id is null, which the zone controller never puts on the wire', () => {
    const vector = corpus.vectors.find((v) => v.name === 'discovery_complete_job_id_null');
    const raw: unknown = JSON.parse(vector?.bytes ?? '');
    const withNull = { ...z.record(z.unknown()).parse(raw), job_id: null };

    expect(discoveryCompleteDataSchema.safeParse(raw).success).toBe(true);
    expect(discoveryCompleteDataSchema.safeParse(withNull).success).toBe(false);
  });
});
