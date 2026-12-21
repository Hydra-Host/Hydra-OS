import type { ZodTypeAny } from 'zod';

import { agentRevokePayloadSchema } from './agent-revoke.js';
import type { CoreSagaName } from './saga-names.js';

export const ZCTRL_OWNED = 'bridgeOwned';

/** @deprecated Use `ZCTRL_OWNED`. The value stays `'bridgeOwned'`: it is a wire token. */
export const BRIDGE_OWNED = ZCTRL_OWNED;

export type CoreSagaPayloadSchema = ZodTypeAny | typeof ZCTRL_OWNED;

export type CoreSagaPayloadSchemas = Readonly<Partial<Record<string, CoreSagaPayloadSchema>>>;

// 'bridgeOwned': the schema still lives beside the zone controller saga, so the hub enqueues the payload unparsed
export const CORE_SAGA_PAYLOAD_SCHEMAS = {
  agent_revoke: agentRevokePayloadSchema,
  bmc_reset: ZCTRL_OWNED,
  commission: ZCTRL_OWNED,
  deprovision: ZCTRL_OWNED,
  device_health_check: ZCTRL_OWNED,
  enrich_via_pxe: ZCTRL_OWNED,
  gpu_validation: ZCTRL_OWNED,
  inventory_collection: ZCTRL_OWNED,
  network_scan: ZCTRL_OWNED,
  power_off: ZCTRL_OWNED,
  power_on: ZCTRL_OWNED,
  power_status: ZCTRL_OWNED,
  provision: ZCTRL_OWNED,
  reboot: ZCTRL_OWNED,
  redfish: ZCTRL_OWNED,
  secret_reveal: ZCTRL_OWNED,
  sol: ZCTRL_OWNED,
  sync: ZCTRL_OWNED,
} as const satisfies Record<CoreSagaName, CoreSagaPayloadSchema>;

export class CoreSagaPayloadRefused extends Error {
  constructor(
    readonly sagaName: string,
    detail: string,
  ) {
    super(`Refused to enqueue saga '${sagaName}': ${detail}`);
    this.name = 'CoreSagaPayloadRefused';
  }
}

export function validateCoreSagaPayload(
  sagaName: string,
  payload: unknown,
  schemas: CoreSagaPayloadSchemas = CORE_SAGA_PAYLOAD_SCHEMAS,
): void {
  const schema = Object.hasOwn(schemas, sagaName) ? schemas[sagaName] : undefined;
  if (schema === undefined || schema === ZCTRL_OWNED) return;
  const result = schema.safeParse(payload);
  if (!result.success) throw new CoreSagaPayloadRefused(sagaName, result.error.message);
}
