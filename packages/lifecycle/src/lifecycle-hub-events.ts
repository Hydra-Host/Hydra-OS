// eventType values the hub stamps on LifecycleJobEvent rows itself; every other value came from a
// zone controller
export const PHONE_HOME_EVENT_TYPE = 'phone_home';
export const POWER_WATCHDOG_EVENT_TYPE = 'power_watchdog';
export const STUCK_SWEEP_EVENT_TYPE = 'stuck_sweep';
export const PLAN_CANCEL_EVENT_TYPE = 'plan_cancel';

// step labels for those same rows; a zone controller row carries the label the zone controller declared on its step
export const PHONE_HOME_OPERATION = 'Wait for phone home';
export const POWER_WATCHDOG_OPERATION = 'Power saga watchdog';
export const STUCK_SWEEP_OPERATION = 'Stuck job sweep';
export const PLAN_CANCEL_OPERATION = 'Plan cancelled';

export const HUB_STAMPED_EVENT_TYPES: ReadonlySet<string> = new Set([
  PHONE_HOME_EVENT_TYPE,
  POWER_WATCHDOG_EVENT_TYPE,
  STUCK_SWEEP_EVENT_TYPE,
  PLAN_CANCEL_EVENT_TYPE,
]);
