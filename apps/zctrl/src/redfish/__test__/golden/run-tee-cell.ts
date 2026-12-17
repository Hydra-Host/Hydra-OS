import { vi } from 'vitest';

import { FakeClock, installFakeClock } from '../../../__test__/fake-clock.js';
import { GoldenTape, type GoldenTranscript } from '../../../__test__/golden-transcript.js';
import { RedfishDevice } from '../../vendor/base/base.js';
import { RedfishTeeHandler } from '../../vendor/base/tee.js';
import { settle } from '../corpus/corpus-probes.js';
import type { Transcript } from '../corpus/transcript.js';
import { type FakeEndpoints, type FakeKnobs, FakeRedfishBmc } from '../fake/fake-redfish-bmc.js';
import type { FakePersonality } from '../fake/personalities.js';
import { type BiosWrite, biosWrites, type TeeDirection } from './tee-matrix.js';

export interface GoldenBmc {
  readonly fake: FakeRedfishBmc;
  readonly tape: GoldenTape;
  readonly clock: FakeClock;
}

export function goldenBmc(
  transcript: Transcript,
  personality: FakePersonality,
  endpoints: FakeEndpoints,
  knobs: FakeKnobs = {},
): GoldenBmc {
  const clock = installFakeClock(new FakeClock());
  const tape = new GoldenTape();
  clock.tape = tape;
  vi.spyOn(Date, 'now').mockImplementation(() => clock.now());
  const fake = new FakeRedfishBmc(transcript, personality, endpoints, clock, knobs);
  fake.tape = tape;
  return { fake, tape, clock };
}

export function goldenDevice(): RedfishDevice {
  return new RedfishDevice('golden-job', 'golden-device', '198.18.0.10', 'golden', 'golden');
}

export interface TeeCell {
  readonly transcript: Transcript;
  readonly personality: FakePersonality;
  readonly endpoints: FakeEndpoints;
  readonly knobs: FakeKnobs;
  readonly direction: TeeDirection;
}

export interface TeeCellResult {
  readonly transcript: GoldenTranscript;
  readonly writes: readonly BiosWrite[];
}

export async function runTeeCell(cell: TeeCell): Promise<TeeCellResult> {
  const { fake, tape } = goldenBmc(cell.transcript, cell.personality, cell.endpoints, cell.knobs);
  const device = goldenDevice();
  const handler = new RedfishTeeHandler(device, 'golden-job', fake.requester);
  tape.phase('discover');
  const discovered = await settle(() => handler.discover());
  tape.phase('apply');
  const applied = discovered.ok ? await settle(() => handler.setTee(cell.direction === 'enable')) : discovered;
  tape.phase('verify');
  const verifier = new RedfishTeeHandler(goldenDevice(), 'golden-job', fake.requester);
  const verified = await settle(async () => {
    await verifier.discover();
    return verifier.verifyTee();
  });
  const transcript = tape.transcript(['apply'], {
    outcome: { applied, verified, rebootNeeded: device.rebootNeeded, resets: fake.resets },
    missed: fake.missed,
  });
  return { transcript, writes: biosWrites(transcript.entries, cell.endpoints.settings) };
}
