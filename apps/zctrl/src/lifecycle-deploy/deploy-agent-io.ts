import { z } from 'zod';

import { NonRetryableSagaError } from '../saga-framework/saga-runner.service.js';

export const resolvedDiskLayoutSchema = z.object({
  mountpoint: z.string(),
  size_bytes: z.number().int(),
  disks: z.array(z.string()).default([]),
});

const KERNEL_TO_CURTIN_ARCH: Readonly<Record<string, string>> = {
  x86_64: 'amd64',
  aarch64: 'arm64',
};

export function toCurtinArch(kernelArch: unknown): string {
  if (typeof kernelArch === 'string' && Object.hasOwn(KERNEL_TO_CURTIN_ARCH, kernelArch)) {
    return KERNEL_TO_CURTIN_ARCH[kernelArch] as string;
  }
  throw new NonRetryableSagaError(`unsupported architecture from agent: ${JSON.stringify(kernelArch)}`);
}

export function diskLayoutsForAgent(diskLayouts: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const normalized: Record<string, unknown>[] = [];
  for (const g of diskLayouts) {
    const entry: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(g)) {
      if (k !== 'format') entry[k] = v;
    }
    if ('format' in g) {
      entry['fs_type'] = g['format'];
    }
    if (!('wipe' in entry)) {
      entry['wipe'] = true;
    }
    normalized.push(entry);
  }
  return normalized;
}
