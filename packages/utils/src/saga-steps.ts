import {
  HYDRAOS_LIVE_CHECK_OPERATION,
  HYDRAOS_LIVE_CHECK_STEP,
  HYDRAOS_LIVE_WAIT_OPERATION,
  HYDRAOS_LIVE_WAIT_STEP,
  type SagaOrigin,
} from './saga-runs';

export interface SagaStepManifestEntry {
  readonly name: string;
  readonly operation: string;
  readonly origin: SagaOrigin;
}

// zone controller rows follow each saga definition's order and labels, and hub rows are the qualify steps the hub appends
export const SAGA_STEP_MANIFEST = {
  commission: [
    { name: 'ipmi_validation', operation: 'Validate IPMI credentials', origin: 'bridge' },
    { name: 'redfish_standardize', operation: 'Standardize BIOS via Redfish', origin: 'bridge' },
    { name: HYDRAOS_LIVE_CHECK_STEP, operation: HYDRAOS_LIVE_CHECK_OPERATION, origin: 'bridge' },
    { name: 'disable_os_boot', operation: 'Disable OS boot options', origin: 'bridge' },
    { name: 'live_reboot_power_off', operation: 'Power off server', origin: 'bridge' },
    { name: 'live_reboot_verify_power_off', operation: 'Verify server powered off', origin: 'bridge' },
    { name: 'live_reboot_set_boot_device', operation: 'Set boot device', origin: 'bridge' },
    { name: 'live_reboot_verify_boot_device', operation: 'Verify boot device set', origin: 'bridge' },
    { name: 'live_reboot_power_on', operation: 'Power on server', origin: 'bridge' },
    { name: 'live_reboot_verify_power_on', operation: 'Verify server powered on', origin: 'bridge' },
    { name: 'wait_for_dhcp_offer', operation: 'Wait for a DHCP request', origin: 'bridge' },
    { name: 'wait_for_ipxe_chain', operation: 'Wait for the boot script fetch', origin: 'bridge' },
    { name: HYDRAOS_LIVE_WAIT_STEP, operation: HYDRAOS_LIVE_WAIT_OPERATION, origin: 'bridge' },
    { name: 'wait_for_agent_session', operation: 'Wait for agent gRPC session', origin: 'bridge' },
    { name: 'disk_wipe', operation: 'Wipe all disks', origin: 'bridge' },
    { name: 'collect_hardware', operation: 'Collect hardware facts', origin: 'bridge' },
    { name: 'probe_serial_port', operation: 'Probe BMC serial console via SOL', origin: 'bridge' },
  ],
  provision: [
    { name: 'disarm_custom_ipxe_boot', operation: 'Disarm custom iPXE boot', origin: 'bridge' },
    { name: HYDRAOS_LIVE_CHECK_STEP, operation: HYDRAOS_LIVE_CHECK_OPERATION, origin: 'bridge' },
    { name: 'live_reboot_power_off', operation: 'Power off server', origin: 'bridge' },
    { name: 'live_reboot_verify_power_off', operation: 'Verify server powered off', origin: 'bridge' },
    { name: 'live_reboot_set_boot_device', operation: 'Set boot device', origin: 'bridge' },
    { name: 'live_reboot_verify_boot_device', operation: 'Verify boot device set', origin: 'bridge' },
    { name: 'live_reboot_power_on', operation: 'Power on server', origin: 'bridge' },
    { name: 'live_reboot_verify_power_on', operation: 'Verify server powered on', origin: 'bridge' },
    { name: 'wait_for_dhcp_offer', operation: 'Wait for a DHCP request', origin: 'bridge' },
    { name: 'wait_for_ipxe_chain', operation: 'Wait for the boot script fetch', origin: 'bridge' },
    { name: HYDRAOS_LIVE_WAIT_STEP, operation: HYDRAOS_LIVE_WAIT_OPERATION, origin: 'bridge' },
    { name: 'tee_config', operation: 'Configure TEE via Redfish', origin: 'bridge' },
    { name: 'disable_os_boot', operation: 'Disable OS boot options', origin: 'bridge' },
    { name: 'wait_for_agent_session', operation: 'Wait for agent gRPC session', origin: 'bridge' },
    { name: 'resolve_deploy_target', operation: 'Resolve deploy target IP', origin: 'bridge' },
    { name: 'wipe_disks', operation: 'Pre-deployment disk wipe (NIST SP 800-88r2)', origin: 'bridge' },
    { name: 'prepare_storage', operation: 'Partition and format disks', origin: 'bridge' },
    { name: 'deploy_os', operation: 'Deploy operating system', origin: 'bridge' },
    { name: 'arm_custom_ipxe_boot', operation: 'Arm custom iPXE boot', origin: 'bridge' },
    { name: 'power_off', operation: 'Power off server', origin: 'bridge' },
    { name: 'verify_power_off', operation: 'Verify server powered off', origin: 'bridge' },
    { name: 'set_boot_device', operation: 'Set boot device', origin: 'bridge' },
    { name: 'verify_boot_device', operation: 'Verify boot device set', origin: 'bridge' },
    { name: 'power_on', operation: 'Power on server', origin: 'bridge' },
    { name: 'verify_power_on', operation: 'Verify server powered on', origin: 'bridge' },
    { name: 'ensure_sol_enabled', operation: 'Ensure SOL is enabled on BMC', origin: 'bridge' },
    { name: 'sol_activation', operation: 'Activate SOL monitoring', origin: 'bridge' },
    { name: 'provision_complete', operation: 'Signal provision complete', origin: 'bridge' },
    { name: 'phone_home', operation: 'Wait for phone home', origin: 'hub' },
  ],
  deprovision: [
    { name: HYDRAOS_LIVE_CHECK_STEP, operation: HYDRAOS_LIVE_CHECK_OPERATION, origin: 'bridge' },
    { name: 'disable_os_boot', operation: 'Disable OS boot options', origin: 'bridge' },
    { name: 'ensure_sol_enabled', operation: 'Ensure SOL is enabled on BMC', origin: 'bridge' },
    { name: 'sol_activation', operation: 'Activate SOL monitoring', origin: 'bridge' },
    { name: 'power_off', operation: 'Power off server', origin: 'bridge' },
    { name: 'verify_power_off', operation: 'Verify server powered off', origin: 'bridge' },
    { name: 'set_boot_device', operation: 'Set boot device', origin: 'bridge' },
    { name: 'verify_boot_device', operation: 'Verify boot device set', origin: 'bridge' },
    { name: 'power_on', operation: 'Power on server', origin: 'bridge' },
    { name: 'verify_power_on', operation: 'Verify server powered on', origin: 'bridge' },
    { name: HYDRAOS_LIVE_WAIT_STEP, operation: HYDRAOS_LIVE_WAIT_OPERATION, origin: 'bridge' },
    { name: 'disk_wipe', operation: 'Wipe all disks (NIST 800)', origin: 'bridge' },
    { name: 'efi_cleanup', operation: 'Remove EFI boot entries', origin: 'bridge' },
    { name: 'collect_hardware', operation: 'Collect hardware facts', origin: 'bridge' },
    { name: 'device_promotion', operation: 'Promote to marketplace', origin: 'hub' },
  ],
} as const satisfies Record<string, readonly SagaStepManifestEntry[]>;

export type StepManifestSagaName = keyof typeof SAGA_STEP_MANIFEST;

export type ZctrlSagaStepName<S extends StepManifestSagaName> = Extract<
  (typeof SAGA_STEP_MANIFEST)[S][number],
  { readonly origin: 'bridge' }
>['name'];

export const STEP_MANIFEST_SAGA_NAMES = [
  'commission',
  'provision',
  'deprovision',
] as const satisfies readonly StepManifestSagaName[];

export interface SagaStepCatalogEntry {
  readonly name: string;
  readonly operation: string;
  readonly phase: StepManifestSagaName;
}

export const SAGA_STEP_CATALOG: readonly SagaStepCatalogEntry[] = STEP_MANIFEST_SAGA_NAMES.flatMap((phase) => {
  const entries: readonly SagaStepManifestEntry[] = SAGA_STEP_MANIFEST[phase];
  return entries.map(({ name, operation }) => ({ name, operation, phase }));
});
