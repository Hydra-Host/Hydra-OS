import { z } from 'zod';

export const ZctrlPresenceInterfaceSchema = z.object({
  iface: z.string(),
  mac: z.string(),
  subnet: z.string(),
  ip: z.string(),
  gateway: z.string().optional(),
  routed: z.boolean().optional(),
  wan_ip: z.string().ip({ version: 'v4' }).optional().catch(undefined),
});

export const ZctrlPresencePluginSchema = z.object({
  id: z.string(),
  version: z.string(),
});
