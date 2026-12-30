import { z } from 'zod';

export const HelloResponseSchema = z.object({
  message: z.string().describe('Hello greeting message'),
});

export type HelloResponse = z.infer<typeof HelloResponseSchema>;

export const ErrorResponseSchema = z.object({
  statusCode: z.number().describe('HTTP status code of the error'),
  message: z.string().describe('Human-readable error message'),
  error: z.string().optional().describe('Error type or classification'),
});

export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;

export const RateLimitedResponseSchema = ErrorResponseSchema.extend({
  rateLimit: z
    .object({
      limit: z.number().describe('Number of requests the refusing budget allows per window'),
      timeWindow: z.string().describe('Length of the window, for example "3600 seconds"'),
      remainingTime: z.string().describe('Time until a request is accepted again, for example "1800 seconds"'),
      resetAt: z.string().datetime().describe('ISO 8601 time at which a request is accepted again'),
    })
    .optional()
    .describe('The budget that refused the request and when to retry'),
});

export type RateLimitedResponse = z.infer<typeof RateLimitedResponseSchema>;
