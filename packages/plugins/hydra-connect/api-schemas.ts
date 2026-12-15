// Zod-only, no SDK or client imports: the frontend bundle reaches this file through contract.ts.
import { z } from 'zod';

export const UpdateNoticeSchema = z
  .object({
    version: z.string().describe('Hydra OS version Hydra Connect advertises as the latest.'),
    url: z.string().describe('Release notes or download URL for that version.'),
    at: z.coerce.date().describe('When Hydra Connect last sent the notice.'),
  })
  .describe('A newer Hydra OS release that Hydra Connect told this hub about.');

export const HydraConnectStatusSchema = z
  .object({
    enabled: z.boolean().describe('False when usage reporting is off: no registration, heartbeat or events.'),
    url: z.string().describe('Base URL of the Hydra Connect server this hub reports to.'),
    registered: z.boolean().describe('True once Hydra Connect has issued this hub an install id.'),
    instanceId: z.string().nullable().describe('Install id Hydra Connect issued; null before registration.'),
    registeredAt: z.coerce.date().nullable().describe('When this hub registered; null before registration.'),
    lastHeartbeatAt: z.coerce
      .date()
      .nullable()
      .describe('When Hydra Connect last accepted a heartbeat; null before the first one.'),
    lastEventSentAt: z.coerce
      .date()
      .nullable()
      .describe('When Hydra Connect last accepted a usage event from this hub; null before the first one.'),
    updateNotice: UpdateNoticeSchema.nullable().describe('Latest update notice, or null when none was sent.'),
    usageNoticeDismissedAt: z.coerce
      .date()
      .nullable()
      .describe('When an operator dismissed the usage-data notice for every operator; null while it still shows.'),
  })
  .describe('Usage-reporting state of this hub, as the plugin last recorded it.');
export type HydraConnectStatus = z.infer<typeof HydraConnectStatusSchema>;

export const HydraConnectErrorSchema = z
  .object({
    statusCode: z.number().describe('HTTP status code of the error.'),
    message: z.string().describe('Human-readable error message.'),
    error: z.string().optional().describe('Error type or classification.'),
  })
  .describe('Error body for a refused or failed request.');
