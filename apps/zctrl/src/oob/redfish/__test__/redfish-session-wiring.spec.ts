import type { FactoryProvider } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isRecord } from '@repo/utils';

import { enableTee, redfishStandardize, verifyTee } from '../../redfish-operations.js';
import { ContextLogger } from '../../../logger/logger.service';
import { transcriptRequester } from '../../../redfish/__test__/corpus/replay.js';
import { Transcript } from '../../../redfish/__test__/corpus/transcript.js';
import { FRU_BLANK_TREE } from '../../../redfish/__test__/session/fru-blank-tree.testutil.js';
import { FakeSupermicroBmc } from '../../../redfish/__test__/supermicro-tee.testutil.js';
import { BMC_STACKS, RedfishDevice, RedfishSessionFactory } from '../../../redfish/index.js';
import type { SagaContext, SagaStepExecutor } from '../../../saga-framework/saga.types';
import { OobModule } from '../../oob.module';
import { createRedfishService } from '../../redfish.service';
import { clearZoneCrypto, installZoneCrypto, sealedBmcPayload } from '../../steps/__test__/sealed-bmc.testutil';
import { RedfishCommandStep } from '../../steps/redfish-command.step';
import { IdentityWarningLedger } from '../identity-warning-ledger';
import {
  BMC_STACKS_TOKEN,
  createRedfishSessionFactory,
  REDFISH_SESSION_PROVIDERS,
  sessionRedfishOperations,
  sessionRedfishServiceOptions,
} from '../redfish-session.providers';
import { DisableOsBootStep } from '../steps/disable-os-boot.step';
import { RedfishStandardizeStep } from '../steps/redfish-standardize.step';
import { TeeConfigStep } from '../steps/tee-config.step';

const SYSTEM_PATH = '/redfish/v1/Systems/1';

const TDX_ENABLED = { MemoryEncryption_TME_: 'Enabled', TrustDomainExtensions_TDX_: 'Enabled' };

const PXE_OVERRIDE = {
  BootSourceOverrideTarget: 'Pxe',
  BootSourceOverrideEnabled: 'Continuous',
  BootSourceOverrideMode: 'UEFI',
};

function systemReads(bmc: FakeSupermicroBmc) {
  return bmc.requests.filter((request) => request.method === 'GET' && request.path === SYSTEM_PATH);
}

function fruBlankReplay() {
  const system = { ...FRU_BLANK_TREE[SYSTEM_PATH], Manufacturer: 'NONE' };
  return transcriptRequester(Transcript.parse(FRU_BLANK_TREE).override({ [SYSTEM_PATH]: system }));
}

function deviceUnderTest(): RedfishDevice {
  return new RedfishDevice('job-1', 'device-1', '127.0.0.1', 'u', 'p');
}

function context(): SagaContext {
  return {
    planId: 'plan-1',
    stepName: 'redfish_standardize',
    deviceId: 'device-1',
    payload: sealedBmcPayload(),
    jobId: 'job-1',
    attempt: 0,
    metadata: {},
    stepResults: {},
  };
}

const STACK_DIVERGENCE_WARNING = {
  code: 'stackDivergence',
  message: 'redfish stack divergence: resolved aivres-openbmc, routed ami-megarac, tag ami.openbmc.intel',
};

const SILENT_LOGGER = {
  info: async () => undefined,
  warning: async () => undefined,
  error: async () => undefined,
};

const LEDGER_STEPS = [
  { stepName: 'disable_os_boot', token: DisableOsBootStep, payload: {} },
  { stepName: 'redfish_standardize', token: RedfishStandardizeStep, payload: {} },
  { stepName: 'tee_config', token: TeeConfigStep, payload: { tee_requested: true, tee_enabled: true } },
  { stepName: 'redfish_command', token: RedfishCommandStep, payload: { command: 'bios_attributes' } },
];

function isFactoryProvider(value: unknown): value is FactoryProvider {
  return isRecord(value) && 'provide' in value && typeof value.useFactory === 'function';
}

async function oobModuleStep(
  token: new (...args: never[]) => SagaStepExecutor,
  dependencies: ReadonlyMap<unknown, unknown>,
): Promise<SagaStepExecutor> {
  const providers: unknown = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, OobModule);
  const provider: unknown = Array.isArray(providers)
    ? providers.find((entry) => isFactoryProvider(entry) && entry.provide === token)
    : undefined;
  if (!isFactoryProvider(provider)) throw new Error(`OobModule has no factory provider for ${token.name}`);
  const args = (provider.inject ?? []).map((dependency) => {
    if (!dependencies.has(dependency)) throw new Error(`no stub for an injected dependency of ${token.name}`);
    return dependencies.get(dependency);
  });
  const step: unknown = await provider.useFactory(...args);
  if (!(step instanceof token)) throw new Error(`the OobModule provider for ${token.name} built another type`);
  return step;
}

beforeEach(() => installZoneCrypto());
afterEach(() => clearZoneCrypto());

describe('redfish session wiring', () => {
  it('registers BMC_STACKS, the warning ledger and the session factory providers', () => {
    expect(REDFISH_SESSION_PROVIDERS).toContainEqual({ provide: BMC_STACKS_TOKEN, useValue: BMC_STACKS });
    expect(REDFISH_SESSION_PROVIDERS).toContain(IdentityWarningLedger);
    expect(REDFISH_SESSION_PROVIDERS).toHaveLength(3);
  });

  it('attaches the divergence to the redfish_standardize step and keeps its result', async () => {
    const { requester, session: replay } = fruBlankReplay();
    const ledger = new IdentityWarningLedger();
    const sessions = createRedfishSessionFactory(BMC_STACKS, ledger, requester);
    const ops = sessionRedfishOperations(sessions);
    const step = new RedfishStandardizeStep(
      {
        redfishStandardize: (deviceId, bmcIp, username, password, jobId) =>
          redfishStandardize(deviceId, bmcIp, username, password, jobId, ops),
      },
      ledger,
    );
    const attach = vi.fn();

    const result = await step.execute({ ...context(), attachWarning: attach });

    expect(result).toEqual({ bios_params: { AMITSESetup: 'Enabled', IntelSetup: 'Enabled' } });
    expect(attach.mock.calls).toEqual([[STACK_DIVERGENCE_WARNING]]);
    expect(replay.queried.filter((endpoint) => endpoint === '/redfish/v1/Systems/1/Bios')).toHaveLength(1);
    expect(replay.writes).toEqual([]);
  });

  it('classifies System.Manufacturer with the device-record placeholder rule', async () => {
    const { requester } = fruBlankReplay();
    const sessions = createRedfishSessionFactory(BMC_STACKS, new IdentityWarningLedger(), requester);
    const device = deviceUnderTest();

    const routed = await sessions.open(device, 'job-1').load();

    expect(routed.raw.systemManufacturer).toBe('NONE');
    expect(routed.make).toBeNull();
  });

  it('opens one session per device for verifyTee', async () => {
    const { requester, session: replay } = fruBlankReplay();
    const sessions = createRedfishSessionFactory(BMC_STACKS, new IdentityWarningLedger(), requester);

    const result = await verifyTee('device-1', '127.0.0.1', 'u', 'p', 'job-1', sessionRedfishOperations(sessions));

    expect(result).toEqual({ ok: true, checked: false, missing: [], reason: 'unmodeled' });
    expect(replay.queried.filter((endpoint) => endpoint === '/redfish/v1/Managers/1')).toHaveLength(1);
  });

  it('enables TEE for enableTee on the one session that it loads', async () => {
    const bmc = new FakeSupermicroBmc();
    const sessions = createRedfishSessionFactory(BMC_STACKS, new IdentityWarningLedger(), bmc.requester);

    const result = await enableTee('device-1', '127.0.0.1', 'u', 'p', 'job-1', sessionRedfishOperations(sessions));

    expect(result.success).toBe(true);
    expect(bmc.live).toMatchObject(TDX_ENABLED);
    expect(systemReads(bmc)).toHaveLength(1);
  });

  it('enables TEE for the set_tee command on the one session that it loads', async () => {
    const bmc = new FakeSupermicroBmc();
    const sessions = createRedfishSessionFactory(BMC_STACKS, new IdentityWarningLedger(), bmc.requester);
    const service = createRedfishService('job-1', sessionRedfishServiceOptions(sessions));

    const result = await service.execute('set_tee', deviceUnderTest(), { new_setting: true });

    expect(result).toEqual({ success: true });
    expect(bmc.live).toMatchObject(TDX_ENABLED);
    expect(systemReads(bmc)).toHaveLength(1);
  });

  it('sets the PXE boot override for the reliable_boot command on the one session that it loads', async () => {
    const bmc = new FakeSupermicroBmc();
    const sessions = createRedfishSessionFactory(BMC_STACKS, new IdentityWarningLedger(), bmc.requester);
    const service = createRedfishService('job-1', sessionRedfishServiceOptions(sessions));

    await service.execute('reliable_boot', deviceUnderTest());

    expect(bmc.requests.filter((request) => request.method !== 'GET')).toEqual([
      { method: 'PATCH', path: SYSTEM_PATH, body: { Boot: PXE_OVERRIDE } },
    ]);
    expect(systemReads(bmc)).toHaveLength(1);
  });

  it('backs the redfish_command handler factories with sessions', async () => {
    const { requester } = fruBlankReplay();
    const sessions = createRedfishSessionFactory(BMC_STACKS, new IdentityWarningLedger(), requester);
    const service = createRedfishService('job-1', sessionRedfishServiceOptions(sessions));
    const device = deviceUnderTest();

    const result = await service.execute('bios_attributes', device, { payload: {} });

    expect(result).toEqual({ bios_attributes: { AMITSESetup: 'Enabled', IntelSetup: 'Enabled' } });
    expect((await sessions.open(device, 'job-1').load()).routingStack).toBe('ami-megarac');
  });

  it.each(LEDGER_STEPS)(
    'attaches the ledger divergence to $stepName when OobModule builds the step',
    async ({ stepName, token, payload }) => {
      const ledger = new IdentityWarningLedger();
      const sessions = createRedfishSessionFactory(BMC_STACKS, ledger, fruBlankReplay().requester);
      const step = await oobModuleStep(
        token,
        new Map<unknown, unknown>([
          [RedfishSessionFactory, sessions],
          [IdentityWarningLedger, ledger],
          [ContextLogger, SILENT_LOGGER],
        ]),
      );
      const attach = vi.fn();

      await step.execute({
        ...context(),
        stepName,
        payload: { ...sealedBmcPayload(), ...payload },
        attachWarning: attach,
      });

      expect(attach.mock.calls).toEqual([[STACK_DIVERGENCE_WARNING]]);
    },
  );
});
