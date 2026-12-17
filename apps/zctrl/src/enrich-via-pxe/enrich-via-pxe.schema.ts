import { z } from 'zod';

import { bmcSecretDispatchFields } from '../common/bmc-secret.schema';

export const enrichViaPxeSagaPayloadSchema = z
  .object({
    ...bmcSecretDispatchFields,
    command: z.literal('reliable_boot'),
    boot_device: z.string().min(1),
    live_os: z.string().optional(),
  })
  .strict();
