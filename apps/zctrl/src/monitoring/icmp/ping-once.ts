import type { IcmpPingResult, IcmpServiceFactory } from './icmp.types';

interface SinglePingArgs {
  ip: string;
  count: number;
  timeout: number;
}

export interface SinglePingService {
  executePingTest(args: SinglePingArgs): Promise<{
    result?: 'success' | 'failure';
    metrics?: { icmpping?: number };
  }>;
}

// The one probe shape every reachability check sends: default packet size, one-second interval, no extended metrics.
export function singlePingAdapter(factory: IcmpServiceFactory): {
  create(jobId: string): { executePingTest(args: SinglePingArgs): Promise<IcmpPingResult> };
} {
  return {
    create: (jobId) => {
      const service = factory.create(jobId);
      return {
        executePingTest: ({ ip, count, timeout }) =>
          service.executePingTest({ ip, count, timeout, packetSize: 56, interval: 1, extendedMetrics: false }),
      };
    },
  };
}

// null: the probe could not run (no ping binary, spawn error); false: it ran and the packet was lost
export async function pingOnce(service: SinglePingService, ip: string): Promise<boolean | null> {
  const result = await service.executePingTest({ ip, count: 1, timeout: 3 });
  if (result.result === 'failure') return null;
  return (result.metrics?.icmpping ?? 0) === 1;
}
