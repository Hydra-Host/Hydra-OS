import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FakeClock, installFakeClock, uninstallFakeClock } from '../../../../__test__/fake-clock';
import { GoldenBook, goldenDirectory } from '../../../../__test__/golden-transcript';
import { settle } from '../../../../redfish/__test__/corpus/corpus-probes';
import { loadFixtureTranscript } from '../../../../redfish/__test__/corpus/corpus-tiers';
import { corpusStack } from '../../../../redfish/__test__/corpus/stacks';
import type { Transcript } from '../../../../redfish/__test__/corpus/transcript';
import { type FakeKnobs, FakeRedfishBmc } from '../../../../redfish/__test__/fake/fake-redfish-bmc';
import {
  fakeEndpointsFor,
  personalityFor,
  X14_ENDPOINTS,
  X14_PERSONALITY,
  x14Transcript,
} from '../../../../redfish/__test__/fake/personalities';
import { type GoldenBmc, goldenBmc, goldenDevice } from '../../../../redfish/__test__/golden/run-tee-cell';
import { RedfishTeeHandler } from '../../../../redfish/index.js';
import type { SagaContext } from '../../../../saga-framework/saga.types';
import { clearZoneCrypto, installZoneCrypto, sealedCredPayload } from '../../../steps/__test__/sealed-bmc.testutil';
import { TeeConfigStep } from '../tee-config.step';
import { recordingLogger, tapedRedfishOps, type TapedRedfishOps } from './fake-redfish-ops.testutil';

vi.mock(import('../../../../redfish/vendor/base/base.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  sleep: (await import('../../../../__test__/fake-clock.js')).fakeClockSleep,
}));

const book = new GoldenBook(goldenDirectory('tee-config'));
const CREDS = sealedCredPayload({ bmcIp: '198.18.0.10', user: 'golden', pass: 'golden' });
const STANDARD = { slug: 'ubuntu-24.04' };
const CUSTOM_TEE = { slug: 'ipxe-custom-tee', variant: 'tee' };
const X14_TDX = 'TrustDomainExtensions_TDX_';
const X14_SGX = 'SWGuardExtensions_SGX_';
const CISCO = 'cisco/cbmc/cai-845a-m8';
const ENABLE = { tee_requested: true, tee_enabled: false };
const SKIP_REQUESTED = { tee_requested: true, tee_enabled: true };

interface StepScenario {
  readonly id: string;
  readonly bmc: () => Promise<GoldenBmc>;
  readonly payload: Record<string, unknown>;
  readonly arm?: (bmc: GoldenBmc, ops: TapedRedfishOps) => TapedRedfishOps;
  readonly resolves: boolean;
}

function ctx(payload: Record<string, unknown>): SagaContext {
  return {
    planId: 'tee-config-golden',
    stepName: 'tee_config',
    deviceId: 'golden-device',
    payload: { ...CREDS, ...payload },
    jobId: 'golden-job',
    attempt: 0,
    metadata: {},
    stepResults: {},
  };
}

function x14(knobs: FakeKnobs = {}, transcript: Transcript = x14Transcript()): Promise<GoldenBmc> {
  return Promise.resolve(goldenBmc(transcript, X14_PERSONALITY, X14_ENDPOINTS, knobs));
}

async function teeOnX14Transcript(): Promise<Transcript> {
  const clock = installFakeClock(new FakeClock());
  try {
    const scratch = new FakeRedfishBmc(x14Transcript(), X14_PERSONALITY, X14_ENDPOINTS, clock);
    const handler = new RedfishTeeHandler(goldenDevice(), 'golden-job', scratch.requester);
    await handler.discover();
    await handler.setTee(true);
    const base = x14Transcript();
    const live = scratch.liveAttributes;
    return base.override({
      [X14_ENDPOINTS.bios]: { ...(base.document(X14_ENDPOINTS.bios) ?? {}), Attributes: live },
      [X14_ENDPOINTS.settings]: { ...(base.document(X14_ENDPOINTS.settings) ?? {}), Attributes: live },
    });
  } finally {
    uninstallFakeClock();
  }
}

const SCENARIOS: readonly StepScenario[] = [
  { id: 'enable-ok', bmc: () => x14(), payload: { platform: STANDARD, ...ENABLE }, resolves: true },
  { id: 'enable-fails-plain', bmc: () => x14({ failPatchKeys: [X14_TDX] }), payload: { platform: STANDARD, ...ENABLE }, resolves: false },
  {
    id: 'enable-fails-ipxe-custom-tee',
    bmc: () => x14({ failPatchKeys: [X14_TDX] }),
    payload: { platform: CUSTOM_TEE, ...ENABLE },
    resolves: false,
  },
  {
    id: 'verify-fails-then-passes',
    bmc: () => x14({ failPatchKeysOnce: [X14_TDX] }),
    payload: { platform: CUSTOM_TEE, ...ENABLE },
    resolves: true,
  },
  {
    id: 'unmodeled',
    bmc: () => Promise.resolve(goldenBmc(loadFixtureTranscript(corpusStack(CISCO)), personalityFor(CISCO), fakeEndpointsFor(CISCO))),
    payload: { platform: STANDARD, ...SKIP_REQUESTED },
    resolves: true,
  },
  {
    id: 'bmc-unreachable',
    bmc: () => x14(),
    payload: { platform: STANDARD, ...ENABLE },
    arm: (bmc, ops) => ({
      ...ops,
      verifyTee: (...args) => {
        bmc.fake.outage = 'refused';
        return ops.verifyTee(...args);
      },
    }),
    resolves: false,
  },
  {
    id: 'disable-fails',
    bmc: async () => x14({ failPatchKeys: [X14_SGX] }, await teeOnX14Transcript()),
    payload: { platform: STANDARD, tee_requested: false, tee_enabled: true },
    resolves: false,
  },
  { id: 'settle-timeout', bmc: () => x14({ applyOnReset: 'never' }), payload: { platform: STANDARD, ...ENABLE }, resolves: false },
  { id: 'skip-requested-verify-mismatch', bmc: () => x14(), payload: { platform: STANDARD, ...SKIP_REQUESTED }, resolves: true },
  {
    id: 'skip-requested-unreachable',
    bmc: async () => {
      const bmc = await x14();
      bmc.fake.outage = 'refused';
      return bmc;
    },
    payload: { platform: STANDARD, ...SKIP_REQUESTED },
    resolves: false,
  },
];

beforeEach(() => {
  installZoneCrypto();
});

afterEach(() => {
  clearZoneCrypto();
  vi.restoreAllMocks();
  uninstallFakeClock();
});

afterAll(() => {
  book.finish();
});

describe('tee_config step goldens', () => {
  for (const scenario of SCENARIOS) {
    it(scenario.id, async () => {
      const bmc = await scenario.bmc();
      const logger = recordingLogger();
      const taped = tapedRedfishOps(bmc.fake.requester, bmc.tape);
      const step = new TeeConfigStep(scenario.arm === undefined ? taped : scenario.arm(bmc, taped), logger);
      const settled = await settle(() => step.execute(ctx(scenario.payload)));
      book.check(
        `tee-config.${scenario.id}`,
        bmc.tape.transcript(['enable', 'disable'], {
          outcome: { settled, logs: logger.lines, resets: bmc.fake.resets },
          missed: bmc.fake.missed,
        }),
      );

      expect(settled.ok).toBe(scenario.resolves);
    }, 120_000);
  }
});
