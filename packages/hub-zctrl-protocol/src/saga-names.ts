export const CORE_SAGA_NAMES = [
  'agent_revoke',
  'bmc_reset',
  'commission',
  'deprovision',
  'device_health_check',
  'enrich_via_pxe',
  'gpu_validation',
  'inventory_collection',
  'network_scan',
  'power_off',
  'power_on',
  'power_status',
  'provision',
  'reboot',
  'redfish',
  'secret_reveal',
  'sol',
  'sync',
] as const;

export type CoreSagaName = (typeof CORE_SAGA_NAMES)[number];

const CORE_SAGA_NAME_SET: ReadonlySet<string> = new Set(CORE_SAGA_NAMES);

export function isCoreSagaName(value: string): value is CoreSagaName {
  return CORE_SAGA_NAME_SET.has(value);
}
