// The hydra-connect plugin mirrors core's HydraOsEventMap and DeviceFacts; here both augment one interface, so tsc
// rejects any mirrored field that differs from core's (TS2717). Names are checked in the plugin.
import type { DeviceFacts, HydraOsEventMap } from '@hydrahost/plugin-sdk';
import type { LifecycleFailureReason } from '@repo/lifecycle';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import 'src/events/hydraos-events.types';
import type {} from 'src/plugin-host/host-plugin-device-facts';
import { expect, expectTypeOf, it } from 'vitest';
import type {} from '../../../../../packages/lifecycle/src/lifecycle-events';
import type {} from '../../../../../packages/plugins/hydra-connect/backend/device-facts.types';
import type {} from '../../../../../packages/plugins/hydra-connect/backend/hydraos-events.types';

const QUEUED_EVENT = 'deployment.interruption.queued';

function queuedPayloadFields(relativePath: string): string[] {
  const source = readFileSync(join(__dirname, '..', '..', '..', '..', '..', relativePath), 'utf8');
  const block = source.split(`'${QUEUED_EVENT}':`)[1]?.split('};')[0];
  if (!block) throw new Error(`missing ${QUEUED_EVENT} in ${relativePath}`);
  return [...block.matchAll(/^\s*(\w+)\??:/gm)].map((match) => match[1] ?? '').filter((name) => name.length > 0);
}

it('merges the plugin mirror into core events without a conflicting payload', () => {
  expectTypeOf<HydraOsEventMap['lifecycle.failed']['reason']>().toEqualTypeOf<LifecycleFailureReason>();
});

it('merges the plugin DeviceFacts into core DeviceFacts without a conflicting field', () => {
  expectTypeOf<DeviceFacts['hourlyPrice']>().toEqualTypeOf<number | null>();
});

it('accepts one deployment.interruption.queued payload in the lifecycle and plugin maps', () => {
  const lifecycleFields = queuedPayloadFields('packages/lifecycle/src/lifecycle-events.ts');
  const pluginFields = queuedPayloadFields('packages/plugins/hydra-connect/backend/hydraos-events.types.ts');
  expect(lifecycleFields).toEqual(pluginFields);

  const payload = {
    incomingOrgId: 'org-1',
    deviceId: 'device-1',
    deploymentName: 'box',
    delayMs: 1,
    incomingJobId: 'job-1',
  } satisfies HydraOsEventMap['deployment.interruption.queued'];
  expect(Object.keys(payload)).toEqual(lifecycleFields);
  expectTypeOf(payload).toMatchTypeOf<HydraOsEventMap['deployment.interruption.queued']>();
});
