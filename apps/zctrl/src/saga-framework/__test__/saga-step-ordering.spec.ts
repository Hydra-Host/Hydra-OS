import { describe, expect, it } from 'vitest';

import { BootWaitFailed, type AdvisoryBootWait } from '../../boot-watch/boot-wait';
import { buildCommissionSaga } from '../../commission/commission.workflow';
import { buildEnrichViaPxeSaga } from '../../enrich-via-pxe/enrich-via-pxe.workflow';
import { buildProvisionSaga } from '../../provision/provision.workflow';
import type { SagaContext } from '../saga.types';

import {
  BUILTIN_SAGAS,
  COMMISSION_SAGA,
  DEPROVISION_SAGA,
  ENRICH_VIA_PXE_SAGA,
  PROVISION_SAGA,
} from './builtin-sagas.fixture';
import { CORE_WIRE_SAMPLES } from './core-wire-samples.fixture';
import { stubSagaStep } from './stub-saga-steps';

const stepNames = (saga: { steps: ReadonlyArray<{ name: string }> }): string[] => saga.steps.map((step) => step.name);

const ADVISED_DHCP = { advised: 'wait_for_dhcp_offer' };
const ADVISED_IPXE = { advised: 'wait_for_ipxe_chain' };
const dhcpWait: AdvisoryBootWait = { advise: async () => ADVISED_DHCP };
const ipxeWait: AdvisoryBootWait = { advise: async () => ADVISED_IPXE };

const ADVISED_COMMISSION_SAGA = buildCommissionSaga({
  validateIpmi: stubSagaStep,
  redfishStandardize: stubSagaStep,
  hydraOsLiveCheck: stubSagaStep,
  disableOsBoot: stubSagaStep,
  pcPowerOff: stubSagaStep,
  pcVerifyPowerOff: stubSagaStep,
  pcSetBootDevice: stubSagaStep,
  pcVerifyBootDevice: stubSagaStep,
  pcPowerOn: stubSagaStep,
  pcVerifyPowerOn: stubSagaStep,
  waitForDhcpOffer: dhcpWait,
  waitForIpxeChain: ipxeWait,
  waitForHydraOsLive: stubSagaStep,
  waitForAgentSession: stubSagaStep,
  wipeDisks: stubSagaStep,
  collectHardware: stubSagaStep,
  probeSerialPort: stubSagaStep,
});

const ADVISED_PROVISION_SAGA = buildProvisionSaga({
  disarmCustomIpxeBoot: stubSagaStep,
  hydraOsLiveCheck: stubSagaStep,
  pcPowerOff: stubSagaStep,
  pcVerifyPowerOff: stubSagaStep,
  pcSetBootDevice: stubSagaStep,
  pcVerifyBootDevice: stubSagaStep,
  pcPowerOn: stubSagaStep,
  pcVerifyPowerOn: stubSagaStep,
  waitForDhcpOffer: dhcpWait,
  waitForIpxeChain: ipxeWait,
  waitForHydraOsLive: stubSagaStep,
  disableOsBoot: stubSagaStep,
  teeConfig: stubSagaStep,
  waitForAgentSession: stubSagaStep,
  resolveDeployTarget: stubSagaStep,
  wipeDisks: stubSagaStep,
  prepareStorage: stubSagaStep,
  deployOs: stubSagaStep,
  armCustomIpxeBoot: stubSagaStep,
  ensureSolEnabled: stubSagaStep,
  solActivation: stubSagaStep,
  provisionComplete: stubSagaStep,
});

const fatalBootWait = {
  execute: async () => {
    throw new BootWaitFailed('pxe_silent', {
      code: 'PXE-111',
      stage: 'chain',
      detail: 'no PXE request reached the zone controller',
    });
  },
  advise: async () => ADVISED_DHCP,
};

const FATAL_ENRICH_SAGA = buildEnrichViaPxeSaga({
  redfishCommand: stubSagaStep,
  resolvePxeMacs: stubSagaStep,
  ensureLanplusAccess: stubSagaStep,
  pcValidateIpmi: stubSagaStep,
  pcPowerOff: stubSagaStep,
  pcVerifyPowerOff: stubSagaStep,
  pcSetBootDevice: stubSagaStep,
  pcVerifyBootDevice: stubSagaStep,
  pcPowerOn: stubSagaStep,
  pcVerifyPowerOn: stubSagaStep,
  waitForDhcpOffer: fatalBootWait,
  waitForIpxeChain: fatalBootWait,
  waitForLiveContact: stubSagaStep,
});

const stepCtx = (stepName: string, payload: Record<string, unknown>): SagaContext => ({
  planId: 'plan-1',
  stepName,
  deviceId: 'device-1',
  payload,
  jobId: 'job-1',
  attempt: 0,
  metadata: {},
  stepResults: {},
});

describe('destructive saga step-name sequences', () => {
  it('provision saga has the expected ordered step sequence', () => {
    expect(stepNames(PROVISION_SAGA)).toEqual([
      'disarm_custom_ipxe_boot',
      'brokkr_live_check',
      'live_reboot_power_off',
      'live_reboot_verify_power_off',
      'live_reboot_set_boot_device',
      'live_reboot_verify_boot_device',
      'live_reboot_power_on',
      'live_reboot_verify_power_on',
      'wait_for_dhcp_offer',
      'wait_for_ipxe_chain',
      'wait_for_brokkr_live',
      'tee_config',
      'disable_os_boot',
      'wait_for_agent_session',
      'resolve_deploy_target',
      'wipe_disks',
      'prepare_storage',
      'deploy_os',
      'arm_custom_ipxe_boot',
      'power_off',
      'verify_power_off',
      'set_boot_device',
      'verify_boot_device',
      'power_on',
      'verify_power_on',
      'ensure_sol_enabled',
      'sol_activation',
      'provision_complete',
    ]);
  });

  it('provision applies TEE BIOS changes before adjusting boot options so the boot override cannot block them', () => {
    const names = stepNames(PROVISION_SAGA);

    expect(names.indexOf('tee_config')).toBeLessThan(names.indexOf('disable_os_boot'));
  });

  it('retries the custom iPXE boot marker at the same step', () => {
    const step = PROVISION_SAGA.steps.find((candidate) => candidate.name === 'arm_custom_ipxe_boot');

    expect(step?.maxAttempts).toBe(2);
    expect(step?.recovery).toEqual([
      { rewindTo: 'arm_custom_ipxe_boot', description: 'Retry custom iPXE boot marker' },
    ]);
  });

  it('commission saga has the expected ordered step sequence', () => {
    expect(stepNames(COMMISSION_SAGA)).toEqual([
      'ipmi_validation',
      'redfish_standardize',
      'brokkr_live_check',
      'disable_os_boot',
      'live_reboot_power_off',
      'live_reboot_verify_power_off',
      'live_reboot_set_boot_device',
      'live_reboot_verify_boot_device',
      'live_reboot_power_on',
      'live_reboot_verify_power_on',
      'wait_for_dhcp_offer',
      'wait_for_ipxe_chain',
      'wait_for_brokkr_live',
      'wait_for_agent_session',
      'disk_wipe',
      'collect_hardware',
      'probe_serial_port',
    ]);
  });

  it.each([
    ['commission', COMMISSION_SAGA],
    ['provision', PROVISION_SAGA],
  ])('%s runs the two boot waits once with no recovery before the live wait', (_name, saga) => {
    const waits = saga.steps.filter(
      (step) => step.name === 'wait_for_dhcp_offer' || step.name === 'wait_for_ipxe_chain',
    );

    expect(waits.map((step) => [step.name, step.operation, step.maxAttempts, step.recovery])).toEqual([
      ['wait_for_dhcp_offer', 'Wait for a DHCP request', 1, undefined],
      ['wait_for_ipxe_chain', 'Wait for the boot script fetch', 1, undefined],
    ]);
    expect(saga.steps.some((step) => step.name === 'wait_for_live_contact')).toBe(false);
  });

  it.each([
    ['commission', ADVISED_COMMISSION_SAGA, CORE_WIRE_SAMPLES.commission],
    ['provision', ADVISED_PROVISION_SAGA, CORE_WIRE_SAMPLES.provision],
  ])('%s runs both boot waits through their advisory wrapper', async (_name, saga, payload) => {
    const dhcp = saga.steps.find((step) => step.name === 'wait_for_dhcp_offer');
    const ipxe = saga.steps.find((step) => step.name === 'wait_for_ipxe_chain');

    expect(await dhcp?.execute(stepCtx('wait_for_dhcp_offer', payload))).toBe(ADVISED_DHCP);
    expect(await ipxe?.execute(stepCtx('wait_for_ipxe_chain', payload))).toBe(ADVISED_IPXE);
  });

  it('commission retries the disk wipe once via a reboot cycle rewind', () => {
    const step = COMMISSION_SAGA.steps.find((candidate) => candidate.name === 'disk_wipe');

    expect(step?.maxAttempts).toBe(2);
    expect(step?.recovery).toEqual([{ rewindTo: 'live_reboot_power_off', description: 'Reboot and retry wipe' }]);
  });

  it('deprovision saga has the expected ordered step sequence', () => {
    expect(stepNames(DEPROVISION_SAGA)).toEqual([
      'brokkr_live_check',
      'disable_os_boot',
      'ensure_sol_enabled',
      'sol_activation',
      'power_off',
      'verify_power_off',
      'set_boot_device',
      'verify_boot_device',
      'power_on',
      'verify_power_on',
      'wait_for_brokkr_live',
      'disk_wipe',
      'efi_cleanup',
      'collect_hardware',
    ]);
  });

  it('deprovision retries the disk wipe in place then falls back to a full reboot cycle', () => {
    const step = DEPROVISION_SAGA.steps.find((candidate) => candidate.name === 'disk_wipe');

    expect(step?.maxAttempts).toBe(3);
    expect(step?.recovery).toEqual([
      { rewindTo: 'disk_wipe', description: 'Retry disk wipe' },
      { rewindTo: 'power_off', description: 'Reboot and retry disk wipe' },
    ]);
  });
});

describe('enrich saga boot watch', () => {
  it('resolves the macs after the redfish prep and watches the three boot stages after power-on', () => {
    expect(stepNames(ENRICH_VIA_PXE_SAGA)).toEqual([
      'redfish_reliable_boot',
      'resolve_pxe_macs',
      'ensure_lanplus_access',
      'validate_ipmi',
      'power_off',
      'verify_power_off',
      'set_boot_device',
      'verify_boot_device',
      'power_on',
      'verify_power_on',
      'wait_for_dhcp_offer',
      'wait_for_ipxe_chain',
      'wait_for_live_contact',
    ]);
  });

  it('runs each boot wait once with no recovery under its operation label', () => {
    const waits = ENRICH_VIA_PXE_SAGA.steps.filter((step) => step.name.startsWith('wait_for_'));

    expect(waits.map((step) => [step.name, step.operation, step.maxAttempts, step.recovery])).toEqual([
      ['wait_for_dhcp_offer', 'Wait for a DHCP request', 1, undefined],
      ['wait_for_ipxe_chain', 'Wait for the boot script fetch', 1, undefined],
      ['wait_for_live_contact', 'Wait for the live OS to reach the zone controller', 1, undefined],
    ]);
  });

  it('keeps both boot waits fatal by running execute rather than the advisory wrapper', async () => {
    const dhcp = FATAL_ENRICH_SAGA.steps.find((step) => step.name === 'wait_for_dhcp_offer');
    const ipxe = FATAL_ENRICH_SAGA.steps.find((step) => step.name === 'wait_for_ipxe_chain');
    const payload = CORE_WIRE_SAMPLES.enrich_via_pxe;

    await expect(dhcp?.execute(stepCtx('wait_for_dhcp_offer', payload))).rejects.toBeInstanceOf(BootWaitFailed);
    await expect(ipxe?.execute(stepCtx('wait_for_ipxe_chain', payload))).rejects.toBeInstanceOf(BootWaitFailed);
  });
});

describe('saga recovery rewindTo targets the same or an earlier step', () => {
  it.each(BUILTIN_SAGAS.map((saga) => [saga.name, saga] as const))(
    '%s: no recovery.rewindTo is a forward reference',
    (_name, saga) => {
      saga.steps.forEach((step, index) => {
        for (const recovery of step.recovery ?? []) {
          const targetIndex = saga.steps.findIndex((s) => s.name === recovery.rewindTo);
          expect(
            targetIndex,
            `${saga.name}.${step.name} rewindTo '${recovery.rewindTo}' must name a declared step`,
          ).toBeGreaterThanOrEqual(0);
          expect(
            targetIndex,
            `${saga.name}.${step.name} rewindTo '${recovery.rewindTo}' must be this step or an earlier one`,
          ).toBeLessThanOrEqual(index);
        }
      });
    },
  );
});
