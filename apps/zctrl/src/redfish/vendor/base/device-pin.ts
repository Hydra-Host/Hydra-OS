import type { BmcStackId } from '@repo/utils';

import type { BmcStackDefinition, BmcStackTable } from '../../stacks/bmc-stack-definition.types.js';
import type { RedfishDevice } from './base.js';

type StackPin = { readonly stack: BmcStackId; readonly definition: BmcStackDefinition };

// the profile and every other per-stack fact derive from the routing stack, so the stack is the only pin
const pins = new WeakMap<RedfishDevice, StackPin>();

export function pinRoutingStack(device: RedfishDevice, stacks: BmcStackTable, stack: BmcStackId): void {
  pins.set(device, { stack, definition: stacks[stack] });
}

export function pinnedRoutingStack(device: RedfishDevice): BmcStackId | null {
  return pins.get(device)?.stack ?? null;
}

export function pinnedStackDefinition(device: RedfishDevice): BmcStackDefinition | null {
  return pins.get(device)?.definition ?? null;
}
