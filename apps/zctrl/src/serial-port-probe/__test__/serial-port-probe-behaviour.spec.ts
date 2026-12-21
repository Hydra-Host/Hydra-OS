// Pins SerialPortProbeService behaviour: timeout budgets, candidate filtering, probe records and call order.
// Dispatch, SOL, sleep, logger and token UUIDs are faked; time is driven by fake timers only.
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { OperationOutput } from '@repo/zctrl-agent-protocol';

import type { LogContext, LoggerLike } from '../../logger/logger.service';
import {
  activeCandidates,
  AGENT_COLLECT_TIMEOUT_S,
  AGENT_SETTLE_MS,
  emptyResult,
  OVERALL_GRACE_S,
  overallGuard,
  PER_PORT_WRITE_BUDGET_S,
  PROBE_SOL_WARMUP_S,
  SerialPortProbeError,
  SerialPortProbeService,
  SOL_GRACE_S,
  solProbeTimeout,
  WRITE_BASE_OVERHEAD_S,
  writeTimeout,
  type DispatchFn,
  type SerialPortProbeDeps,
  type SolProbeResult,
  type SolProbeServiceLike,
} from '../serial-port-probe.service';

let uuidCounter = 0;

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    randomUUID: () => {
      uuidCounter += 1;
      return `${uuidCounter.toString(16).padStart(8, '0')}-aaaa-4bbb-8ccc-dddddddddddd`;
    },
  };
});

type SolParams = Parameters<SolProbeServiceLike['probeForTokens']>[0];
type Collection = OperationOutput<'collection.serial_ports'>;
type DetectedPorts = Collection['serial_ports']['detected_ports'];

const T0 = '##BROKKR_PROBE_ttyS0_00000001aaaa##';
const T1 = '##BROKKR_PROBE_ttyS1_00000002aaaa##';
const ARGS = { deviceId: 'd1', bmcIp: '10.0.0.1', bmcUsername: 'u', bmcPassword: 'p' };
const CTX = { jobId: 'job-s' };
const COMPLETE_TTYS0_NONE = 'info:Serial port probe complete for d1: port=null confirmed=false candidates=["ttyS0"]';

interface Harness {
  events: () => string[];
  contexts: Array<LogContext | undefined>;
  dispatch: Mock<DispatchFn>;
  solCalls: SolParams[];
  service: SerialPortProbeService;
}

function ports(...names: string[]): DetectedPorts {
  const out: DetectedPorts = {};
  for (const name of names) out[name] = { hardware_line: 0, hardware_status: 'active', physically_accessible: true };
  return out;
}

function collection(
  detected: DetectedPorts,
  options: { solCapable?: boolean; solBaud?: number | null } = {},
): Collection {
  return {
    serial_ports: {
      hardware_platform: { manufacturer: null, model: null, architecture: null },
      detected_ports: detected,
      bmc_sol_hardware: {
        sol_capable: options.solCapable ?? true,
        hardware_baud_rate: options.solBaud === undefined ? 57600 : options.solBaud,
      },
    },
  };
}

function harness(options: {
  sol?: (params: SolParams) => Promise<SolProbeResult>;
  wireDispatch?: boolean;
  wireSol?: boolean;
  injectSleep?: boolean;
}): Harness {
  const contexts: Array<LogContext | undefined> = [];
  const solCalls: SolParams[] = [];
  const dispatch = vi.fn<DispatchFn>();
  const tick = vi.fn((_label: string): void => undefined);
  const record =
    (level: string) =>
    async (message: string, context?: LogContext): Promise<void> => {
      tick(`${level}:${message}`);
      contexts.push(context);
    };
  const logger: LoggerLike = {
    debug: record('debug'),
    info: record('info'),
    warning: record('warning'),
    error: record('error'),
  };
  const respond = options.sol ?? (async () => ({ matches: [], duration_seconds: 1.5, error: null }));
  const solService: SolProbeServiceLike = {
    probeForTokens: (params) => {
      tick('sol:probeForTokens');
      solCalls.push(params);
      return respond(params);
    },
  };
  const deps: SerialPortProbeDeps = { logger };
  if (options.wireDispatch !== false) deps.dispatchFn = dispatch;
  if (options.wireSol !== false) deps.solService = solService;
  if (options.injectSleep !== false) {
    deps.sleep = async (ms: number) => {
      tick(`sleep:${ms}`);
    };
  }
  const events = (): string[] => {
    const rows: Array<[number, string]> = [];
    tick.mock.calls.forEach(([label], i) => rows.push([tick.mock.invocationCallOrder[i] ?? 0, label]));
    dispatch.mock.calls.forEach((call, i) =>
      rows.push([dispatch.mock.invocationCallOrder[i] ?? 0, `dispatch:${call[1]}`]),
    );
    return rows.sort((a, b) => a[0] - b[0]).map(([, label]) => label);
  };
  return { events, contexts, dispatch, solCalls, service: new SerialPortProbeService('job-s', deps) };
}

beforeEach(() => {
  uuidCounter = 0;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('timeout budget', () => {
  it('keeps the budget constants', () => {
    expect([
      AGENT_COLLECT_TIMEOUT_S,
      PROBE_SOL_WARMUP_S,
      AGENT_SETTLE_MS,
      PER_PORT_WRITE_BUDGET_S,
      WRITE_BASE_OVERHEAD_S,
      SOL_GRACE_S,
      OVERALL_GRACE_S,
    ]).toStrictEqual([20, 2, 1500, 12, 6.5, 5, 10]);
  });

  it.each([
    [-3, 18.5, 25.5, 55.5],
    [0, 18.5, 25.5, 55.5],
    [1, 18.5, 25.5, 55.5],
    [2, 30.5, 37.5, 67.5],
    [3, 42.5, 49.5, 79.5],
    [8, 102.5, 109.5, 139.5],
  ])('for %i candidates gives write %f, sol %f, guard %f', (n, write, sol, guard) => {
    expect(writeTimeout(n)).toBe(write);
    expect(solProbeTimeout(writeTimeout(n))).toBe(sol);
    expect(overallGuard(solProbeTimeout(writeTimeout(n)))).toBe(guard);
  });
});

describe('result and candidate helpers', () => {
  it('builds the empty result', () => {
    expect(emptyResult('boom')).toStrictEqual({
      port: null,
      baud: null,
      source: 'none',
      confirmed: false,
      notes: [],
      candidates: [],
      error: 'boom',
    });
    expect(emptyResult('x', { candidates: ['ttyS0'] }).candidates).toStrictEqual(['ttyS0']);
    expect(emptyResult('x', { candidates: null }).candidates).toStrictEqual([]);
  });

  it('keeps active, accessible ports in insertion order', () => {
    expect(
      activeCandidates({
        ttyS3: { hardware_status: 'active' },
        ttyS0: { hardware_status: 'inactive' },
        ttyS1: { hardware_status: 'active', physically_accessible: false },
        ttyS2: { hardware_status: 'active', physically_accessible: true },
        ttyS4: null,
        ttyS5: ['active'],
        ttyS6: 'active',
        ttyS7: { hardware_status: 'unknown' },
        ttyS8: { hardware_status: 'active', physically_accessible: 0 },
      }),
    ).toStrictEqual(['ttyS3', 'ttyS2', 'ttyS8']);
  });

  it('names the probe error', () => {
    const error = new SerialPortProbeError('not wired');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('SerialPortProbeError');
    expect(error.message).toBe('not wired');
  });
});

describe('probe', () => {
  it('returns before opening sol when no candidate is active', async () => {
    const h = harness({});
    h.dispatch.mockResolvedValueOnce(collection({ ttyS0: { hardware_line: 0, hardware_status: 'inactive' } }));
    expect(await h.service.probe(ARGS)).toStrictEqual(emptyResult('no active serial ports detected on device'));
    expect(h.dispatch.mock.calls).toStrictEqual([
      ['d1', 'collection.serial_ports', {}, { jobId: 'job-s', timeoutS: 20 }],
    ]);
    expect(h.events()).toStrictEqual(['dispatch:collection.serial_ports']);
  });

  it('reports the earliest sol match with its dispatches, sol call and order', async () => {
    const h = harness({
      sol: async (params) => ({
        matches: [
          { token: params.tokens[0], at_seconds: 0.9 },
          { token: params.tokens[1], at_seconds: 0.4 },
          { token: 'x' },
        ],
        lines_seen: 3,
        duration_seconds: 1.5,
        error: null,
      }),
    });
    h.dispatch.mockResolvedValueOnce(collection(ports('ttyS0', 'ttyS1')));
    h.dispatch.mockResolvedValueOnce({ writes: [{ port: 'ttyS0', ok: true }], total_duration_ms: 5 });
    const result = await h.service.probe(ARGS);
    expect(result).toStrictEqual({
      port: 'ttyS1',
      baud: 57600,
      source: 'probed',
      confirmed: true,
      notes: [],
      candidates: ['ttyS0', 'ttyS1'],
      matched_at_seconds: 0.4,
      agent_writes: [{ port: 'ttyS0', ok: true }],
      probe_duration_seconds: 1.5,
    });
    expect(h.dispatch.mock.calls).toStrictEqual([
      ['d1', 'collection.serial_ports', {}, { jobId: 'job-s', timeoutS: 20 }],
      [
        'd1',
        'diagnostic.write_serial_tokens',
        {
          writes: [
            { port: 'ttyS0', token: T0, baud: 57600 },
            { port: 'ttyS1', token: T1, baud: 57600 },
          ],
          settle_ms: 1500,
        },
        { jobId: 'job-s', timeoutS: 30.5 },
      ],
    ]);
    expect(h.solCalls).toStrictEqual([
      {
        ipAddress: '10.0.0.1',
        username: 'u',
        password: 'p',
        tokens: [T0, T1],
        timeout: 37.5,
        port: 623,
        deviceId: 'd1',
        signal: expect.any(AbortSignal),
        onReady: expect.any(Function),
      },
    ]);
    expect(h.solCalls.map((c) => c.signal.aborted)).toStrictEqual([true]);
    expect(h.events()).toStrictEqual([
      'dispatch:collection.serial_ports',
      'sol:probeForTokens',
      'sleep:2000',
      'dispatch:diagnostic.write_serial_tokens',
      'info:Serial port probe complete for d1: port=ttyS1 confirmed=true candidates=["ttyS0","ttyS1"]',
    ]);
    expect(h.contexts).toStrictEqual([CTX]);
  });

  it('passes an explicit bmc port through, including zero', async () => {
    for (const bmcPort of [6230, 0]) {
      const h = harness({});
      h.dispatch.mockResolvedValueOnce(collection(ports('ttyS0')));
      h.dispatch.mockResolvedValueOnce({ writes: [], total_duration_ms: 1 });
      await h.service.probe({ ...ARGS, bmcPort });
      expect(h.solCalls.map((c) => c.port)).toStrictEqual([bmcPort]);
    }
  });

  it('writes at 115200 and reports no match when sol sees no token', async () => {
    const h = harness({});
    h.dispatch.mockResolvedValueOnce(collection(ports('ttyS0'), { solBaud: null }));
    h.dispatch.mockResolvedValueOnce({ writes: [], total_duration_ms: 1 });
    expect(await h.service.probe(ARGS)).toStrictEqual({
      port: null,
      baud: null,
      source: 'none',
      confirmed: false,
      notes: ['Probe did not identify a port'],
      candidates: ['ttyS0'],
      matched_at_seconds: null,
      agent_writes: [],
      probe_duration_seconds: 1.5,
      error: 'probe completed without matching any token',
    });
    expect(h.dispatch.mock.calls.map((c) => c[2])).toStrictEqual([
      {},
      { writes: [{ port: 'ttyS0', token: T0, baud: 115200 }], settle_ms: 1500 },
    ]);
    expect(h.events().at(-1)).toBe(COMPLETE_TTYS0_NONE);
  });

  it('keeps the match time of an unknown token without matching a port', async () => {
    const h = harness({ sol: async () => ({ matches: [{ token: '##stranger##', at_seconds: 0.2 }] }) });
    h.dispatch.mockResolvedValueOnce(collection(ports('ttyS0')));
    h.dispatch.mockResolvedValueOnce({ writes: [], total_duration_ms: 1 });
    const result = await h.service.probe(ARGS);
    expect(result.port).toBeNull();
    expect(result.matched_at_seconds).toBe(0.2);
    expect(result.probe_duration_seconds).toBeNull();
    expect(result.error).toBe('probe completed without matching any token');
  });

  it('warns on sol_capable false and still opens sol', async () => {
    const h = harness({});
    h.dispatch.mockResolvedValueOnce(collection(ports('ttyS0'), { solCapable: false }));
    h.dispatch.mockResolvedValueOnce({ writes: [], total_duration_ms: 1 });
    await h.service.probe(ARGS);
    expect(h.events()).toStrictEqual([
      'dispatch:collection.serial_ports',
      'warning:Agent reports sol_capable=false for device d1; proceeding (host KCS ≠ BMC LAN SOL)',
      'sol:probeForTokens',
      'sleep:2000',
      'dispatch:diagnostic.write_serial_tokens',
      COMPLETE_TTYS0_NONE,
    ]);
  });

  it('returns the collection failure without opening sol', async () => {
    const h = harness({});
    h.dispatch.mockRejectedValueOnce(new Error('agent down'));
    expect(await h.service.probe(ARGS)).toStrictEqual(emptyResult('agent collection.serial_ports failed: agent down'));
    const plain = harness({});
    plain.dispatch.mockRejectedValueOnce('plain');
    expect((await plain.service.probe(ARGS)).error).toBe('agent collection.serial_ports failed: plain');
    expect([...h.events(), ...plain.events()]).toStrictEqual([
      'dispatch:collection.serial_ports',
      'dispatch:collection.serial_ports',
    ]);
  });

  it('records a write failure and still consumes the sol result', async () => {
    const h = harness({});
    h.dispatch.mockResolvedValueOnce(collection(ports('ttyS0')));
    h.dispatch.mockRejectedValueOnce(new Error('agent timed out'));
    const writeError = 'agent diagnostic.write_serial_tokens failed: agent timed out';
    expect(await h.service.probe(ARGS)).toStrictEqual({
      port: null,
      baud: null,
      source: 'none',
      confirmed: false,
      notes: ['Probe did not identify a port'],
      candidates: ['ttyS0'],
      matched_at_seconds: null,
      agent_writes: null,
      probe_duration_seconds: 1.5,
      write_error: writeError,
      error: writeError,
    });
    expect(h.events()).toStrictEqual([
      'dispatch:collection.serial_ports',
      'sol:probeForTokens',
      'sleep:2000',
      'dispatch:diagnostic.write_serial_tokens',
      `warning:${writeError}`,
      `${COMPLETE_TTYS0_NONE} write_error=${writeError}`,
    ]);
  });

  it('records the sol error and prefers the write error as the summary', async () => {
    const solOnly = harness({
      sol: async () => ({ matches: [], duration_seconds: 0.7, error: 'sol session refused' }),
    });
    solOnly.dispatch.mockResolvedValueOnce(collection(ports('ttyS0')));
    solOnly.dispatch.mockResolvedValueOnce({ writes: [], total_duration_ms: 1 });
    const a = await solOnly.service.probe(ARGS);
    expect([a.probe_error, a.write_error, a.error]).toStrictEqual([
      'sol session refused',
      undefined,
      'sol session refused',
    ]);
    const both = harness({ sol: async () => ({ matches: [], error: 'sol session refused' }) });
    both.dispatch.mockResolvedValueOnce(collection(ports('ttyS0')));
    both.dispatch.mockRejectedValueOnce(new Error('agent timed out'));
    const b = await both.service.probe(ARGS);
    expect([b.probe_error, b.write_error, b.error]).toStrictEqual([
      'sol session refused',
      'agent diagnostic.write_serial_tokens failed: agent timed out',
      'agent diagnostic.write_serial_tokens failed: agent timed out',
    ]);
  });

  it('turns a sol rejection into a probe error and logs the reap', async () => {
    const h = harness({
      sol: async () => {
        throw new Error('ipmitool died');
      },
    });
    h.dispatch.mockResolvedValueOnce(collection(ports('ttyS0')));
    h.dispatch.mockResolvedValueOnce({ writes: [], total_duration_ms: 1 });
    const result = await h.service.probe(ARGS);
    expect([result.probe_error, result.probe_duration_seconds, result.error]).toStrictEqual([
      'probe task raised: ipmitool died',
      0,
      'probe task raised: ipmitool died',
    ]);
    expect(h.events().slice(-2)).toStrictEqual([COMPLETE_TTYS0_NONE, 'debug:SOL listener reap failed: ipmitool died']);
  });

  it('returns unexpected-error records when dispatch or sol is not wired', async () => {
    const noDispatch = harness({ wireDispatch: false });
    const dispatchMsg = 'gRPC dispatch not wired into SerialPortProbeService';
    expect(await noDispatch.service.probe(ARGS)).toStrictEqual(emptyResult(`unexpected error: ${dispatchMsg}`));
    expect(noDispatch.events()).toStrictEqual([
      `warning:Serial port probe failed unexpectedly for device d1: ${dispatchMsg}`,
      `debug:Serial port probe settle failed: ${dispatchMsg}`,
    ]);
    const noSol = harness({ wireSol: false });
    noSol.dispatch.mockResolvedValueOnce(collection(ports('ttyS0')));
    const solMsg = 'SOL service not wired into SerialPortProbeService';
    expect(await noSol.service.probe(ARGS)).toStrictEqual(emptyResult(`unexpected error: ${solMsg}`));
    expect(noSol.events()).toStrictEqual([
      'dispatch:collection.serial_ports',
      `warning:Serial port probe failed unexpectedly for device d1: ${solMsg}`,
      `debug:Serial port probe settle failed: ${solMsg}`,
    ]);
  });

  it('fires the overall guard during the write, aborts sol and reaps it', async () => {
    const h = harness({
      sol: (params) =>
        new Promise<SolProbeResult>((_, reject) => {
          params.onReady?.();
          params.signal.addEventListener('abort', () => reject(new Error('listener aborted')), { once: true });
        }),
    });
    h.dispatch.mockResolvedValueOnce(collection(ports('ttyS0')));
    h.dispatch.mockReturnValueOnce(new Promise<never>(() => undefined));
    let settled = false;
    const pending = h.service.probe(ARGS).then((result) => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(139_499);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect(await pending).toStrictEqual(emptyResult('overall probe exceeded 140s wall-clock guard'));
    expect(h.solCalls.map((c) => c.signal.aborted)).toStrictEqual([true]);
    expect(h.events()).toStrictEqual([
      'dispatch:collection.serial_ports',
      'sol:probeForTokens',
      'sleep:2000',
      'dispatch:diagnostic.write_serial_tokens',
      'warning:Serial port probe wall-clock timeout for device d1',
      'debug:SOL listener reap failed: listener aborted',
    ]);
  });

  it('fires the overall guard during collection without opening sol', async () => {
    const h = harness({});
    h.dispatch.mockReturnValueOnce(new Promise<never>(() => undefined));
    const pending = h.service.probe(ARGS);
    await vi.advanceTimersByTimeAsync(139_500);
    expect(await pending).toStrictEqual(emptyResult('overall probe exceeded 140s wall-clock guard'));
    expect(h.events()).toStrictEqual([
      'dispatch:collection.serial_ports',
      'warning:Serial port probe wall-clock timeout for device d1',
    ]);
  });

  it('holds the write for the real warm-up sleep when none is injected', async () => {
    const h = harness({ injectSleep: false });
    h.dispatch.mockResolvedValueOnce(collection(ports('ttyS0')));
    h.dispatch.mockResolvedValueOnce({ writes: [], total_duration_ms: 1 });
    const pending = h.service.probe(ARGS);
    await vi.advanceTimersByTimeAsync(1999);
    expect(h.events()).toStrictEqual(['dispatch:collection.serial_ports', 'sol:probeForTokens']);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(h.events()).toStrictEqual([
      'dispatch:collection.serial_ports',
      'sol:probeForTokens',
      'dispatch:diagnostic.write_serial_tokens',
      COMPLETE_TTYS0_NONE,
    ]);
  });
});
