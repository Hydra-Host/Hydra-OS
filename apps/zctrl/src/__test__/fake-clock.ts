export interface ClockTape {
  sleep(ms: number): void;
}

export const FAKE_CLOCK_EPOCH_MS = Date.UTC(2026, 0, 1);

export class FakeClock {
  tape: ClockTape | null = null;
  readonly sleeps: number[] = [];
  private current: number;

  constructor(startMs: number = FAKE_CLOCK_EPOCH_MS) {
    this.current = startMs;
  }

  readonly now = (): number => this.current;

  readonly sleep = (ms: number, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return Promise.reject(signal.reason);
    this.current += ms;
    this.sleeps.push(ms);
    this.tape?.sleep(ms);
    return Promise.resolve();
  };
}

let installed: FakeClock | null = null;

export function installFakeClock(clock: FakeClock): FakeClock {
  installed = clock;
  return clock;
}

export function uninstallFakeClock(): void {
  installed = null;
}

export function activeFakeClock(): FakeClock {
  if (installed === null) throw new Error('no FakeClock is installed; call installFakeClock first');
  return installed;
}

export function fakeClockSleep(ms: number): Promise<void> {
  return activeFakeClock().sleep(ms);
}
