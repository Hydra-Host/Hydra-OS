import type { CollectorContext, DeviceMutation } from '../collectors/collector.types';

export interface Composer {
  name: string;
  /** Rewrites interfaces or addresses a VPC zone seeds, so the orchestrator skips it there. */
  vpcSkip?: boolean;
  compose(ctx: CollectorContext, buffered: DeviceMutation): Promise<DeviceMutation>;
}
