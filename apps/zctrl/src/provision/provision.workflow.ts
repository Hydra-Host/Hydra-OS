import type { AdvisoryBootWait } from '../boot-watch/boot-wait';
import { WAIT_FOR_DHCP_OFFER_OPERATION } from '../boot-watch/steps/wait-for-dhcp-offer.step';
import { WAIT_FOR_IPXE_CHAIN_OPERATION } from '../boot-watch/steps/wait-for-ipxe-chain.step';
import { HYDRAOS_LIVE_WAIT_OPERATION, HYDRAOS_LIVE_WAIT_STEP } from '../collection/steps/wait-for-hydraos-live.step';
import { HYDRAOS_LIVE_CHECK_OPERATION, HYDRAOS_LIVE_CHECK_STEP } from '../hydraos-live/steps/hydraos-live-check.step';
import { defineSaga } from '../saga-framework/define-saga';
import type { ManifestSagaSteps } from '../saga-framework/saga-step-manifest.types';
import type { SagaContext, SagaDef, SagaStepExecutor } from '../saga-framework/saga.types';
import { inGroup } from '../saga-framework/step-groups';
import { provisionSagaPayloadSchema } from './provision.schema';

export interface ProvisionSagaStepServices {
  disarmCustomIpxeBoot: SagaStepExecutor;
  hydraOsLiveCheck: SagaStepExecutor;
  pcPowerOff: SagaStepExecutor;
  pcVerifyPowerOff: SagaStepExecutor;
  pcSetBootDevice: SagaStepExecutor;
  pcVerifyBootDevice: SagaStepExecutor;
  pcPowerOn: SagaStepExecutor;
  pcVerifyPowerOn: SagaStepExecutor;
  waitForDhcpOffer: AdvisoryBootWait;
  waitForIpxeChain: AdvisoryBootWait;
  waitForHydraOsLive: SagaStepExecutor;
  disableOsBoot: SagaStepExecutor;
  teeConfig: SagaStepExecutor;
  waitForAgentSession: SagaStepExecutor;
  resolveDeployTarget: SagaStepExecutor;
  wipeDisks: SagaStepExecutor;
  prepareStorage: SagaStepExecutor;
  deployOs: SagaStepExecutor;
  armCustomIpxeBoot: SagaStepExecutor;
  ensureSolEnabled: SagaStepExecutor;
  solActivation: SagaStepExecutor;
  provisionComplete: SagaStepExecutor;
}

export function buildProvisionSaga(steps: ProvisionSagaStepServices): SagaDef {
  return defineSaga({
    name: 'provision',
    payloadSchema: provisionSagaPayloadSchema,
    steps: [
      ...inGroup('prepare', [
        {
          name: 'disarm_custom_ipxe_boot',
          operation: 'Disarm custom iPXE boot',
          execute: (ctx: SagaContext) => steps.disarmCustomIpxeBoot.execute(ctx),
        },
        {
          name: HYDRAOS_LIVE_CHECK_STEP,
          operation: HYDRAOS_LIVE_CHECK_OPERATION,
          execute: (ctx: SagaContext) => steps.hydraOsLiveCheck.execute(ctx),
        },
      ]),
      ...inGroup('power_cycle', [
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
      ]),
      ...inGroup('network_boot', [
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
      ]),
      ...inGroup('live_setup', [
        // a Dell continuous PXE override commits an iDRAC BIOS job that rejects further BIOS writes until reboot
        {
          name: 'tee_config',
          operation: 'Configure TEE via Redfish',
          effect: 'mutating',
          execute: (ctx: SagaContext) => steps.teeConfig.execute(ctx),
        },
        {
          name: 'disable_os_boot',
          operation: 'Disable OS boot options',
          effect: 'mutating',
          execute: (ctx: SagaContext) => steps.disableOsBoot.execute(ctx),
        },
        {
          name: 'wait_for_agent_session',
          operation: 'Wait for agent gRPC session',
          execute: (ctx: SagaContext) => steps.waitForAgentSession.execute(ctx),
        },
        {
          name: 'resolve_deploy_target',
          operation: 'Resolve deploy target IP',
          execute: (ctx: SagaContext) => steps.resolveDeployTarget.execute(ctx),
          encryptResult: true,
        },
      ]),
      ...inGroup('wipe', [
        {
          name: 'wipe_disks',
          operation: 'Pre-deployment disk wipe (NIST SP 800-88r2)',
          execute: (ctx: SagaContext) => steps.wipeDisks.execute(ctx),
          maxAttempts: 2,
          recovery: [
            {
              rewindTo: HYDRAOS_LIVE_WAIT_STEP,
              description: 'Re-verify Hydra OS Live readiness, retry disk wipe',
            },
          ],
        },
      ]),
      ...inGroup('install', [
        {
          name: 'prepare_storage',
          operation: 'Partition and format disks',
          execute: (ctx: SagaContext) => steps.prepareStorage.execute(ctx),
          encryptResult: true,
          maxAttempts: 2,
          recovery: [
            {
              rewindTo: 'live_reboot_power_off',
              description: 'Reboot back into Hydra OS Live, re-wipe, retry storage prep',
            },
          ],
        },
        {
          name: 'deploy_os',
          operation: 'Deploy operating system',
          execute: (ctx: SagaContext) => steps.deployOs.execute(ctx),
          maxAttempts: 3,
          recovery: [
            { rewindTo: 'prepare_storage', description: 'Re-partition and retry' },
            { rewindTo: HYDRAOS_LIVE_CHECK_STEP, description: 'Reboot and full restart' },
          ],
        },
        {
          name: 'arm_custom_ipxe_boot',
          operation: 'Arm custom iPXE boot',
          execute: (ctx: SagaContext) => steps.armCustomIpxeBoot.execute(ctx),
          maxAttempts: 2,
          recovery: [{ rewindTo: 'arm_custom_ipxe_boot', description: 'Retry custom iPXE boot marker' }],
        },
      ]),
      ...inGroup('restart_os', [
        {
          name: 'power_off',
          operation: 'Power off server',
          execute: (ctx: SagaContext) => steps.pcPowerOff.execute(ctx),
        },
        {
          name: 'verify_power_off',
          operation: 'Verify server powered off',
          execute: (ctx: SagaContext) => steps.pcVerifyPowerOff.execute(ctx),
        },
        {
          name: 'set_boot_device',
          operation: 'Set boot device',
          execute: (ctx: SagaContext) => steps.pcSetBootDevice.execute(ctx),
        },
        {
          name: 'verify_boot_device',
          operation: 'Verify boot device set',
          execute: (ctx: SagaContext) => steps.pcVerifyBootDevice.execute(ctx),
        },
        {
          name: 'power_on',
          operation: 'Power on server',
          execute: (ctx: SagaContext) => steps.pcPowerOn.execute(ctx),
        },
        {
          name: 'verify_power_on',
          operation: 'Verify server powered on',
          execute: (ctx: SagaContext) => steps.pcVerifyPowerOn.execute(ctx),
        },
      ]),
      ...inGroup('finish', [
        {
          name: 'ensure_sol_enabled',
          operation: 'Ensure SOL is enabled on BMC',
          execute: (ctx: SagaContext) => steps.ensureSolEnabled.execute(ctx),
        },
        {
          name: 'sol_activation',
          operation: 'Activate SOL monitoring',
          execute: (ctx: SagaContext) => steps.solActivation.execute(ctx),
        },
        {
          name: 'provision_complete',
          operation: 'Signal provision complete',
          execute: (ctx: SagaContext) => steps.provisionComplete.execute(ctx),
        },
      ]),
    ] satisfies ManifestSagaSteps<'provision'>,
  });
}
