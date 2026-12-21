import { z } from 'zod';

export const BOOT_INTENT_KINDS = ['discovery', 'provision', 'deprovision', 'rescue'] as const;

export const BootIntentSchema = z.object({
  kind: z.enum(BOOT_INTENT_KINDS).describe('Why the hub expects this device to boot from the network.'),
  plan_id: z.string().min(1).describe('Plan id of the job that started the boot.'),
  not_after: z
    .string()
    .datetime({ offset: true })
    .describe('ISO 8601 time after which the zone controller no longer honors the intent.'),
});

export type BootIntent = z.infer<typeof BootIntentSchema>;
export type BootIntentKind = BootIntent['kind'];

export function isBootIntentLive(intent: BootIntent, nowMs: number): boolean {
  return Date.parse(intent.not_after) > nowMs;
}
