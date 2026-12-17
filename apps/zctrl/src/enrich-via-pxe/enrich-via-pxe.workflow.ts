import { RESOLVE_PXE_MACS_OPERATION } from '../boot-watch/steps/resolve-pxe-macs.step';
import { WAIT_FOR_DHCP_OFFER_OPERATION } from '../boot-watch/steps/wait-for-dhcp-offer.step';
import { WAIT_FOR_IPXE_CHAIN_OPERATION } from '../boot-watch/steps/wait-for-ipxe-chain.step';
import { WAIT_FOR_LIVE_CONTACT_OPERATION } from '../boot-watch/steps/wait-for-live-contact.step';
import { defineSaga } from '../saga-framework/define-saga';
import type { SagaContext, SagaDef, SagaStepExecutor } from '../saga-framework/saga.types';
import { inGroup } from '../saga-framework/step-groups';
import { enrichViaPxeSagaPayloadSchema } from './enrich-via-pxe.schema';

export interface EnrichViaPxeSagaStepServices {
  redfishCommand: SagaStepExecutor;
  resolvePxeMacs: SagaStepExecutor;
  ensureLanplusAccess: SagaStepExecutor;
  pcValidateIpmi: SagaStepExecutor;
  pcPowerOff: SagaStepExecutor;
  pcVerifyPowerOff: SagaStepExecutor;
  pcSetBootDevice: SagaStepExecutor;
  pcVerifyBootDevice: SagaStepExecutor;
  pcPowerOn: SagaStepExecutor;
  pcVerifyPowerOn: SagaStepExecutor;
  waitForDhcpOffer: SagaStepExecutor;
  waitForIpxeChain: SagaStepExecutor;
  waitForLiveContact: SagaStepExecutor;
}

export function buildEnrichViaPxeSaga(steps: EnrichViaPxeSagaStepServices): SagaDef {
  return defineSaga({
    name: 'enrich_via_pxe',
    payloadSchema: enrichViaPxeSagaPayloadSchema,
    steps: [
      ...inGroup('prepare', [
        {
          name: 'redfish_reliable_boot',
          operation: 'Prep system for reliable PXE boot via Redfish',
          execute: (ctx: SagaContext) => steps.redfishCommand.execute(ctx),
          maxAttempts: 2,
        },
        {
          name: 'resolve_pxe_macs',
          operation: RESOLVE_PXE_MACS_OPERATION,
          effect: 'read',
          execute: (ctx: SagaContext) => steps.resolvePxeMacs.execute(ctx),
        },
        {
          name: 'ensure_lanplus_access',
          operation: 'Ensure BMC accepts RMCP+ (lanplus)',
          execute: (ctx: SagaContext) => steps.ensureLanplusAccess.execute(ctx),
          maxAttempts: 2,
        },
        {
          name: 'validate_ipmi',
          operation: 'Validate IPMI credentials',
          execute: (ctx: SagaContext) => steps.pcValidateIpmi.execute(ctx),
        },
      ]),
      ...inGroup('power_cycle', [
        {
          name: 'power_off',
          operation: 'Power off server',
          execute: (ctx: SagaContext) => steps.pcPowerOff.execute(ctx),
          maxAttempts: 2,
          recovery: [{ rewindTo: 'validate_ipmi', description: 'Re-validate and retry power off' }],
        },
        {
          name: 'verify_power_off',
          operation: 'Verify server powered off',
          execute: (ctx: SagaContext) => steps.pcVerifyPowerOff.execute(ctx),
          maxAttempts: 2,
          recovery: [{ rewindTo: 'power_off', description: 'Retry power off' }],
        },
        {
          name: 'set_boot_device',
          operation: 'Set boot device to PXE',
          execute: (ctx: SagaContext) => steps.pcSetBootDevice.execute(ctx),
          maxAttempts: 2,
          recovery: [{ rewindTo: 'validate_ipmi', description: 'Re-validate and retry boot device' }],
        },
        {
          name: 'verify_boot_device',
          operation: 'Verify boot device set',
          execute: (ctx: SagaContext) => steps.pcVerifyBootDevice.execute(ctx),
          maxAttempts: 2,
          recovery: [{ rewindTo: 'set_boot_device', description: 'Retry set boot device' }],
        },
        {
          name: 'power_on',
          operation: 'Power on server',
          execute: (ctx: SagaContext) => steps.pcPowerOn.execute(ctx),
          maxAttempts: 2,
          recovery: [{ rewindTo: 'validate_ipmi', description: 'Re-validate and retry power on' }],
        },
        {
          name: 'verify_power_on',
          operation: 'Verify server powered on',
          execute: (ctx: SagaContext) => steps.pcVerifyPowerOn.execute(ctx),
          maxAttempts: 2,
          recovery: [{ rewindTo: 'power_on', description: 'Retry power on' }],
        },
      ]),
      ...inGroup('network_boot', [
        {
          name: 'wait_for_dhcp_offer',
          operation: WAIT_FOR_DHCP_OFFER_OPERATION,
          effect: 'read',
          execute: (ctx: SagaContext) => steps.waitForDhcpOffer.execute(ctx),
          maxAttempts: 1,
        },
        {
          name: 'wait_for_ipxe_chain',
          operation: WAIT_FOR_IPXE_CHAIN_OPERATION,
          effect: 'read',
          execute: (ctx: SagaContext) => steps.waitForIpxeChain.execute(ctx),
          maxAttempts: 1,
        },
        {
          name: 'wait_for_live_contact',
          operation: WAIT_FOR_LIVE_CONTACT_OPERATION,
          effect: 'read',
          execute: (ctx: SagaContext) => steps.waitForLiveContact.execute(ctx),
          maxAttempts: 1,
        },
      ]),
    ],
  });
}
