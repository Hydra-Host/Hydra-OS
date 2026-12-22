import { HUB_ZCTRL_PROTOCOL, zctrlCapabilitiesSchema, type ZctrlCapabilities } from '@repo/hub-zctrl-protocol';

import { PLAN_FORMAT } from '../saga-framework/plan-format';
import { listSagaDefs } from '../saga-framework/saga-registry';

// read at each call, so a saga that a plugin registers after boot is advertised on the next heartbeat
export function buildZctrlCapabilities(): ZctrlCapabilities {
  return zctrlCapabilitiesSchema.parse({
    hub_zctrl_protocol: HUB_ZCTRL_PROTOCOL,
    sagas: listSagaDefs().map((saga) => saga.name),
    plan_format: PLAN_FORMAT,
  });
}
