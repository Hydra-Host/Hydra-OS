import type { AdvisoryBootWait } from '../boot-watch/boot-wait';
import { WAIT_FOR_DHCP_OFFER_OPERATION } from '../boot-watch/steps/wait-for-dhcp-offer.step';
import { WAIT_FOR_IPXE_CHAIN_OPERATION } from '../boot-watch/steps/wait-for-ipxe-chain.step';
import { HYDRAOS_LIVE_WAIT_OPERATION, HYDRAOS_LIVE_WAIT_STEP } from '../collection/steps/wait-for-hydraos-live.step';
import { HYDRAOS_LIVE_CHECK_OPERATION, HYDRAOS_LIVE_CHECK_STEP } from '../hydraos-live/steps/hydraos-live-check.step';
import { defineSaga } from '../saga-framework/define-saga';
import type { ManifestSagaSteps } from '../saga-framework/saga-step-manifest.types';
import type { SagaContext, SagaDef, SagaStepExecutor } from '../saga-framework/saga.types';
import { commissionSagaPayloadSchema } from './commission.schema';

export interface CommissionSagaStepServices {
  validateIpmi: SagaStepExecutor;
  redfishStandardize: SagaStepExecutor;
  hydraOsLiveCheck: SagaStepExecutor;
  disableOsBoot: SagaStepExecutor;
  pcPowerOff: SagaStepExecutor;
  pcVerifyPowerOff: SagaStepExecutor;
  pcSetBootDevice: SagaStepExecutor;
  pcVerifyBootDevice: SagaStepExecutor;
  pcPowerOn: SagaStepExecutor;
  pcVerifyPowerOn: SagaStepExecutor;
  waitForDhcpOffer: AdvisoryBootWait;
  waitForIpxeChain: AdvisoryBootWait;
  waitForHydraOsLive: SagaStepExecutor;
  waitForAgentSession: SagaStepExecutor;
  wipeDisks: SagaStepExecutor;
  collectHardware: SagaStepExecutor;
  probeSerialPort: SagaStepExecutor;
}

export function buildCommissionSaga(steps: CommissionSagaStepServices): SagaDef {
  return defineSaga({
    name: 'commission',
    payloadSchema: commissionSagaPayloadSchema,
    steps: [
      {
        name: 'ipmi_validation',
        operation: 'Validate IPMI credentials',
        execute: (ctx: SagaContext) => steps.validateIpmi.execute(ctx),
      },
      {
        name: 'redfish_standardize',
        operation: 'Standardize BIOS via Redfish',
        execute: (ctx: SagaContext) => steps.redfishStandardize.execute(ctx),
      },
      {
        name: HYDRAOS_LIVE_CHECK_STEP,
        operation: HYDRAOS_LIVE_CHECK_OPERATION,
        execute: (ctx: SagaContext) => steps.hydraOsLiveCheck.execute(ctx),
      },
      {
        name: 'disable_os_boot',
        operation: 'Disable OS boot options',
        effect: 'mutating',
        execute: (ctx: SagaContext) => steps.disableOsBoot.execute(ctx),
      },
      {
        name: 'live_reboot_power_off',
        operation: 'Power off server',
        execute: (ctx: SagaContext) => steps.pcPowerOff.execute(ctx),
      },
      {
        name: 'live_reboot_verify_power_off',
        operation: 'Verify server powered off',
        execute: (ctx: SagaContext) => steps.pcVerifyPowerOff.execute(ctx),
      },
      {
        name: 'live_reboot_set_boot_device',
        operation: 'Set boot device',
        execute: (ctx: SagaContext) => steps.pcSetBootDevice.execute(ctx),
      },
      {
        name: 'live_reboot_verify_boot_device',
        operation: 'Verify boot device set',
        execute: (ctx: SagaContext) => steps.pcVerifyBootDevice.execute(ctx),
      },
      {
        name: 'live_reboot_power_on',
        operation: 'Power on server',
        execute: (ctx: SagaContext) => steps.pcPowerOn.execute(ctx),
      },
      {
        name: 'live_reboot_verify_power_on',
        operation: 'Verify server powered on',
        execute: (ctx: SagaContext) => steps.pcVerifyPowerOn.execute(ctx),
      },
      {
        name: 'wait_for_dhcp_offer',
        operation: WAIT_FOR_DHCP_OFFER_OPERATION,
        effect: 'read',
        execute: (ctx: SagaContext) => steps.waitForDhcpOffer.advise(ctx),
        maxAttempts: 1,
      },
      {
        name: 'wait_for_ipxe_chain',
        operation: WAIT_FOR_IPXE_CHAIN_OPERATION,
        effect: 'read',
        execute: (ctx: SagaContext) => steps.waitForIpxeChain.advise(ctx),
        maxAttempts: 1,
      },
      {
        name: HYDRAOS_LIVE_WAIT_STEP,
        operation: HYDRAOS_LIVE_WAIT_OPERATION,
        effect: 'read',
        execute: (ctx: SagaContext) => steps.waitForHydraOsLive.execute(ctx),
      },
      {
        name: 'wait_for_agent_session',
        operation: 'Wait for agent gRPC session',
        execute: (ctx: SagaContext) => steps.waitForAgentSession.execute(ctx),
      },
      {
        name: 'disk_wipe',
        operation: 'Wipe all disks',
        execute: (ctx: SagaContext) => steps.wipeDisks.execute(ctx),
        maxAttempts: 2,
        recovery: [{ rewindTo: 'live_reboot_power_off', description: 'Reboot and retry wipe' }],
      },
      {
        name: 'collect_hardware',
        operation: 'Collect hardware facts',
        execute: (ctx: SagaContext) => steps.collectHardware.execute(ctx),
      },
      // the probe step also sends discovery.complete, which is what hands the device to qualify
      {
        name: 'probe_serial_port',
        operation: 'Probe BMC serial console via SOL',
        execute: (ctx: SagaContext) => steps.probeSerialPort.execute(ctx),
      },
    ] satisfies ManifestSagaSteps<'commission'>,
  });
}
