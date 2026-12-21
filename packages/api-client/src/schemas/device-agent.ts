import { z } from 'zod';

export const RevokeAgentTokenResponseSchema = z.object({
  planId: z
    .string()
    .uuid()
    .describe('Plan ID of the agent_revoke saga that the hub enqueued. The job log of this plan shows the result'),
});
export type RevokeAgentTokenResponse = z.infer<typeof RevokeAgentTokenResponseSchema>;
