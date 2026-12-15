// the per-step deadlines are the only authored numbers; every other bound derives from them so the
// client, the hub and the zone controller plan can never disagree about how long an enrich attempt may run
export const BOOT_STEP_BUDGET_MS = {
  wait_for_dhcp_offer: 300_000,
  wait_for_ipxe_chain: 240_000,
  wait_for_live_contact: 240_000,
} as const;
export type BootWaitStep = keyof typeof BOOT_STEP_BUDGET_MS;

// power-on, firmware post and the redfish boot-order call, before the first DHCP packet can arrive
export const ENRICH_PRE_BOOT_ALLOWANCE_MS = 120_000;

export const ENRICH_WALL_CLOCK_MS =
  Object.values(BOOT_STEP_BUDGET_MS).reduce((total, ms) => total + ms, 0) + ENRICH_PRE_BOOT_ALLOWANCE_MS;
export const ENRICH_PLAN_TTL_S = ENRICH_WALL_CLOCK_MS / 1000 + 60;
export const ENRICH_HUB_GRACE_MS = ENRICH_PLAN_TTL_S * 1000 + 60_000;
export const ENRICH_CLIENT_TIMEOUT_MS = ENRICH_HUB_GRACE_MS + 60_000;
