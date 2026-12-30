import { Injectable } from '@nestjs/common';
import type { CollectorHandler, DeviceMutation } from '../collector.types';
import { type BmcInput, bmcSchema } from './bmc.schema';

const IANA_VENDORS: Record<number, string> = {
  2: 'IBM',
  11: 'Hewlett-Packard',
  343: 'Intel',
  674: 'Dell Inc.',
  10876: 'Super Micro Computer Inc.',
  19046: 'Lenovo',
  47196: 'Hewlett Packard Enterprise',
};

// An id in the table always maps to one vendor string. Other ids keep ipmitool's printed name, which depends on a file of the discovery image, and fall back to `IANA <id>` when it reads `Unknown (0x..)`.
function resolveVendor(name: string | null | undefined, id: number | null | undefined): string | null {
  if (id !== null && id !== undefined && id in IANA_VENDORS) return IANA_VENDORS[id];
  const trimmed = name?.trim();
  if (trimmed && !/^unknown\b/i.test(trimmed)) return trimmed;
  if (id === null || id === undefined) return null;
  return `IANA ${id}`;
}

@Injectable()
export class BmcHandler implements CollectorHandler<BmcInput> {
  readonly name = 'bmc' as const;
  readonly schema = bmcSchema;

  async handle(input: BmcInput): Promise<DeviceMutation> {
    const version = input.firmwareRevision?.trim();
    if (!version) return {};
    return {
      upserts: {
        firmwares: [{ type: 'BMC', vendor: resolveVendor(input.manufacturerName, input.manufacturerId), version }],
      },
    };
  }
}
