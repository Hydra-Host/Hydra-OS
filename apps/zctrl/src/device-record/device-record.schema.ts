import { BootIntentSchema } from '@repo/hub-zctrl-protocol';
import { isSerialBaudRate, isSerialPortName } from '@repo/utils';
import { z } from 'zod';

export const deviceRecordSchema = z.object({
  id: z.string(),
  is_placeholder: z.boolean().default(false),
  status: z.string().nullish(),
  role: z.string().nullish(),
  installed_os: z.string().nullish(),
  rescue_os: z.string().nullish(),
  live_os: z.string().nullish(),
  live_os_source: z.string().nullish(),
  platform_tags: z.array(z.string()).default([]),
  device_type: z.string().nullish(),
  live_kernel_params: z.array(z.string()).default([]),
  netplan: z.string().nullish(),
  serial_port_recommended: z
    .string()
    .nullish()
    .transform((value): string | null => (isSerialPortName(value) ? value : null)),
  serial_baud_recommended: z
    .number()
    .int()
    .nullish()
    .transform((value): number | null => (isSerialBaudRate(value) ? value : null)),
  purge_ttys: z.boolean().default(false),
  location_network_type: z.string().nullish(),
  is_vpc: z.boolean().default(false),
  last_job_id: z.string().nullish(),
  buildarch: z.string().nullish(),
  bootIntent: BootIntentSchema.nullable().optional().catch(null),
});

export type DeviceRecord = z.infer<typeof deviceRecordSchema>;

export function isPlaceholder(record: DeviceRecord): boolean {
  return record.is_placeholder;
}
