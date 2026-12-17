import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FakeClock } from '../../__test__/fake-clock';
import { GoldenBook, goldenDirectory, GoldenTape } from '../../__test__/golden-transcript';
import {
  type IpmiDeviceLike,
  type PowerManagementDeps,
  PowerManagementServiceFactory,
} from '../../oob/power/power-management.service';
import { PcBmcResetColdStep } from '../../oob/steps/pc-bmc-reset-cold.step';
import { PcValidateIpmiStep } from '../../oob/steps/pc-validate-ipmi.step';
import { PcVerifyBmcRecoveryStep } from '../../oob/steps/pc-verify-bmc-recovery.step';
import { clearZoneCrypto, installZoneCrypto, sealedCredPayload } from '../../oob/steps/__test__/sealed-bmc.testutil';
import {
  makeInMemoryPlanManager,
  makeNotificationRecorder,
  makePlan,
  makeStep,
} from '../../saga-framework/__test__/saga-harness';
import { SagaRunnerService } from '../../saga-framework/saga-runner.service';
import { buildBmcResetSaga } from '../bmc-reset.workflow';

const book = new GoldenBook(goldenDirectory('bmc-reset'));
const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const stepLogger = {
  info: () => Promise.resolve(),
  warning: () => Promise.resolve(),
  error: () => Promise.resolve(),
};

class ScriptedIpmiDevice implements IpmiDeviceLike {
  constructor(
    readonly ip: string,
    readonly username: string,
    readonly password: string,
    readonly cipher: string | null = null,
  ) {}

  withCipher(cipher: string | null): ScriptedIpmiDevice {
    return new ScriptedIpmiDevice(this.ip, this.username, this.password, cipher);
  }
}

interface IpmiScript {
  readonly mcReset: readonly boolean[];
  readonly ping: readonly boolean[];
}

async function runBmcResetSaga(name: string, script: IpmiScript): Promise<{ readonly sends: number; readonly status: unknown }> {
  const clock = new FakeClock();
  const tape = new GoldenTape();
  clock.tape = tape;
  tape.phase('saga');
  const mcResults = [...script.mcReset];
  const pings = [...script.ping];
  const pingWithRetry = (): Promise<boolean> => {
    tape.call('pingWithRetry', {}, true);
    return Promise.resolve(true);
  };
  const deps: PowerManagementDeps = {
    deviceFactory: { create: (args) => new ScriptedIpmiDevice(args.ip, args.username, args.password) },
    cipherResolver: {
      resolveCipher: () => {
        tape.call('resolveCipher', {}, '17');
        return Promise.resolve<[boolean, string | null]>([true, '17']);
      },
    },
    pinger: {
      ping: () => {
        const ok = pings.shift() ?? false;
        tape.call('ping', {}, ok);
        return Promise.resolve(ok);
      },
      pingWithRetry,
    },
    powerHandlers: {
      power: (_device, operation) => {
        tape.call('power', { operation }, true);
        return Promise.resolve({ ok: true, stdout: 'Chassis Power is on', stderr: '', error: '' });
      },
      powerStatus: () => Promise.resolve('on'),
      getBootParam: () => Promise.reject(new Error('getBootParam is outside the bmc_reset saga')),
    },
    retry: { performIpmiWithRetry: () => Promise.reject(new Error('performIpmiWithRetry is outside the bmc_reset saga')) },
    logger: stepLogger,
    sleeper: { sleep: (seconds) => clock.sleep(seconds * 1000) },
    clock: { monotonic: () => clock.now() / 1000, now: clock.now },
  };
  const factory = new PowerManagementServiceFactory(deps);
  const resetCold = new PcBmcResetColdStep(
    { create: (args) => ({ ...args, cipher: null }), withCipher: (device, cipher) => ({ ...device, cipher }) },
    { pingWithRetry },
    {
      getCipherForDevice: () => {
        tape.call('getCipherForDevice', {}, '17');
        return Promise.resolve('17');
      },
    },
    {
      mcReset: (_device, mode) => {
        const ok = mcResults.shift() ?? false;
        const error = ok ? '' : 'Unable to send RAW command';
        tape.call('mcReset', { mode }, ok);
        return Promise.resolve({ ok, stdout: '', stderr: error, error });
      },
    },
    stepLogger,
    { sleep: (seconds) => clock.sleep(seconds * 1000) },
  );
  const saga = buildBmcResetSaga({
    pcValidateIpmi: new PcValidateIpmiStep(factory),
    pcBmcResetCold: resetCold,
    pcVerifyBmcRecovery: new PcVerifyBmcRecoveryStep(factory),
  });
  const { manager } = makeInMemoryPlanManager(
    makePlan(
      saga.steps.map((step) => makeStep(step.name, { operation: step.operation ?? step.name })),
      { plan_id: 'bmc-reset-golden' },
    ),
    [],
  );
  const runner = new SagaRunnerService(manager, makeNotificationRecorder([]), silentLogger);
  const finalPlan = await runner.execute(saga, {
    planId: 'bmc-reset-golden',
    payload: { ...sealedCredPayload({ bmcIp: '198.18.0.10', user: 'golden', pass: 'golden' }), device_id: 'golden' },
  });
  const outcome = {
    status: finalPlan?.status ?? null,
    steps: (finalPlan?.steps ?? []).map((step) => ({
      name: step.step_name,
      status: step.status,
      attempt: step.attempt,
      result: step.result,
      error: step.error,
    })),
  };
  book.check(name, tape.transcript(['saga'], { outcome, missed: [] }));
  return {
    sends: tape.entries.filter((entry) => entry.kind === 'call' && entry.port === 'mcReset').length,
    status: outcome.status,
  };
}

beforeEach(() => {
  installZoneCrypto();
});

afterEach(() => {
  clearZoneCrypto();
});

afterAll(() => {
  book.finish();
});

describe('dormant bmc_reset saga goldens', () => {
  it('sends mc reset cold up to six times per job across the rewind and then fails', async () => {
    const result = await runBmcResetSaga('bmc-reset.six-sends-then-fail', { mcReset: [false, false, false, false, false, false], ping: [] });

    expect(result).toEqual({ sends: 6, status: 'failed' });
  });

  it('passes the verify on one unauthenticated ping after 30 s', async () => {
    const result = await runBmcResetSaga('bmc-reset.one-send-ping-only-verify', { mcReset: [true], ping: [true] });

    expect(result).toEqual({ sends: 1, status: 'complete' });
  });
});
