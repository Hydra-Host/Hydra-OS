import { afterEach, describe, expect, it, vi } from 'vitest';

import type { OperationOutput } from '@repo/zctrl-agent-protocol';

import {
  overallGuard,
  PROBE_SOL_WARMUP_S,
  SerialPortProbeService,
  solProbeTimeout,
  writeTimeout,
  type DispatchFn,
  type SolProbeResult,
  type SolProbeServiceLike,
} from '../serial-port-probe.service.js';

type SolProbeParams = Parameters<SolProbeServiceLike['probeForTokens']>[0];

interface FakeSol extends SolProbeServiceLike {
  calls: SolProbeParams[];
}

const PROBE_ARGS = { deviceId: 'd1', bmcIp: '10.0.0.1', bmcUsername: 'u', bmcPassword: 'p' };

function makeCollection(options: {
  activePorts: string[];
  solCapable?: boolean;
  solBaud?: number | null;
}): OperationOutput<'collection.serial_ports'> {
  const detected: OperationOutput<'collection.serial_ports'>['serial_ports']['detected_ports'] = {};
  for (const name of options.activePorts) {
    detected[name] = {
      hardware_line: Number.parseInt(name.slice(-1), 10),
      hardware_status: 'active',
      physically_accessible: true,
    };
  }
  return {
    serial_ports: {
      hardware_platform: { manufacturer: 'TestCo', model: 'T100', architecture: 'x86_64' },
      detected_ports: detected,
      bmc_sol_hardware: {
        sol_capable: options.solCapable ?? true,
        sol_enabled: true,
        hardware_channel: 1,
        hardware_baud_rate: options.solBaud === undefined ? 115200 : options.solBaud,
      },
    },
  };
}

function makeDispatch(
  collection: OperationOutput<'collection.serial_ports'> | Error,
  write?: OperationOutput<'diagnostic.write_serial_tokens'> | Error,
) {
  const dispatch = vi.fn<DispatchFn>();
  if (collection instanceof Error) dispatch.mockRejectedValueOnce(collection);
  else dispatch.mockResolvedValueOnce(collection);
  if (write instanceof Error) dispatch.mockRejectedValueOnce(write);
  else dispatch.mockResolvedValueOnce(write ?? { writes: [], total_duration_ms: 5 });
  return dispatch;
}

function makeSol(respond: (params: SolProbeParams) => Promise<SolProbeResult>): FakeSol {
  const calls: SolProbeParams[] = [];
  return {
    calls,
    probeForTokens: (params) => {
      calls.push(params);
      return respond(params);
    },
  };
}

function matchingSol(index: number, atSeconds: number, durationSeconds: number): FakeSol {
  return makeSol(async (params) => ({
    matches: [{ token: params.tokens[index], at_seconds: atSeconds }],
    duration_seconds: durationSeconds,
    error: null,
  }));
}

function silentSol(): FakeSol {
  return makeSol(async () => ({ matches: [], lines_seen: 5, duration_seconds: 1.5, error: null }));
}

const noSleep = async (): Promise<void> => {};

describe('SerialPortProbeService.probe', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports the port whose token surfaced on sol as probed and confirmed at the bmc baud', async () => {
    const solService = matchingSol(1, 1.2, 1.5);
    const dispatchFn = makeDispatch(makeCollection({ activePorts: ['ttyS0', 'ttyS1'] }));
    const service = new SerialPortProbeService('t', { solService, dispatchFn, sleep: noSleep });

    const result = await service.probe(PROBE_ARGS);

    expect(result.port).toBe('ttyS1');
    expect(result.confirmed).toBe(true);
    expect(result.source).toBe('probed');
    expect(result.baud).toBe(115200);
    expect(new Set(result.candidates)).toStrictEqual(new Set(['ttyS0', 'ttyS1']));
    expect(dispatchFn.mock.calls.map((call) => call[1])).toStrictEqual([
      'collection.serial_ports',
      'diagnostic.write_serial_tokens',
    ]);
  });

  it('returns source none without throwing when sol sees no token', async () => {
    const solService = silentSol();
    const dispatchFn = makeDispatch(makeCollection({ activePorts: ['ttyS0'] }));
    const service = new SerialPortProbeService('t', { solService, dispatchFn, sleep: noSleep });

    const result = await service.probe(PROBE_ARGS);

    expect(result.port).toBeNull();
    expect(result.confirmed).toBe(false);
    expect(result.source).toBe('none');
  });

  it('returns before opening a sol session when the agent reports no active serial ports', async () => {
    const solService = silentSol();
    const dispatchFn = makeDispatch(makeCollection({ activePorts: [] }));
    const service = new SerialPortProbeService('t', { solService, dispatchFn, sleep: noSleep });

    const result = await service.probe(PROBE_ARGS);

    expect(result.port).toBeNull();
    expect(result.error).toContain('no active serial ports');
    expect(solService.calls).toHaveLength(0);
  });

  it('still probes over bmc lan sol when the agent reports sol_capable false because host kcs is a different channel', async () => {
    const solService = matchingSol(0, 0.5, 1.0);
    const dispatchFn = makeDispatch(makeCollection({ activePorts: ['ttyS0'], solCapable: false }));
    const service = new SerialPortProbeService('t', { solService, dispatchFn, sleep: noSleep });

    const result = await service.probe(PROBE_ARGS);

    expect(result.port).toBe('ttyS0');
    expect(result.confirmed).toBe(true);
    expect(solService.calls).toHaveLength(1);
  });

  it('returns an error envelope without opening a sol session when the collection dispatch fails', async () => {
    const solService = silentSol();
    const dispatchFn = makeDispatch(new Error('agent not connected'));
    const service = new SerialPortProbeService('t', { solService, dispatchFn, sleep: noSleep });

    const result = await service.probe(PROBE_ARGS);

    expect(result.port).toBeNull();
    expect(result.error).toContain('agent collection.serial_ports failed');
    expect(solService.calls).toHaveLength(0);
  });

  it('surfaces the write failure as the error when sol matched nothing and still consumes the listener result', async () => {
    const solService = silentSol();
    const dispatchFn = makeDispatch(makeCollection({ activePorts: ['ttyS0'] }), new Error('agent timed out'));
    const service = new SerialPortProbeService('t', { solService, dispatchFn, sleep: noSleep });

    const result = await service.probe(PROBE_ARGS);

    expect(result.port).toBeNull();
    expect(result.error).toContain('diagnostic.write_serial_tokens failed');
    expect(result.write_error).toBeDefined();
    expect(solService.calls).toHaveLength(1);
    expect(result.probe_duration_seconds).toBe(1.5);
  });

  it('reports the sol match and keeps write_error when the write dispatch fails after the bytes surfaced', async () => {
    const solService = matchingSol(1, 0.8, 1.2);
    const dispatchFn = makeDispatch(
      makeCollection({ activePorts: ['ttyS0', 'ttyS1'] }),
      new Error('agent gRPC timed out'),
    );
    const service = new SerialPortProbeService('t', { solService, dispatchFn, sleep: noSleep });

    const result = await service.probe(PROBE_ARGS);

    expect(result.port).toBe('ttyS1');
    expect(result.confirmed).toBe(true);
    expect(result.source).toBe('probed');
    expect(result.write_error).toContain('agent gRPC timed out');
    expect(result).not.toHaveProperty('error');
  });

  it('returns an error envelope instead of crashing the zone controller when the sol listener rejects', async () => {
    const solService = makeSol(async () => {
      throw new Error('ipmitool died');
    });
    const dispatchFn = makeDispatch(makeCollection({ activePorts: ['ttyS0'] }));
    const service = new SerialPortProbeService('t', {
      solService,
      dispatchFn,
      sleep: () => new Promise<void>((resolve) => setImmediate(resolve)),
    });

    const result = await service.probe(PROBE_ARGS);

    expect(result.port).toBeNull();
    expect(result.source).toBe('none');
    expect(result.error).toContain('ipmitool died');
  });

  it('defaults the baud to 115200 when the bmc reports no sol baud rate', async () => {
    const solService = matchingSol(0, 0.5, 1.0);
    const dispatchFn = makeDispatch(makeCollection({ activePorts: ['ttyS1'], solBaud: null }));
    const service = new SerialPortProbeService('t', { solService, dispatchFn, sleep: noSleep });

    const result = await service.probe(PROBE_ARGS);

    expect(result.port).toBe('ttyS1');
    expect(result.baud).toBe(115200);
  });

  it('holds the token writes for the sol warm-up when no sleep is injected', async () => {
    vi.useFakeTimers();
    const dispatchFn = makeDispatch(makeCollection({ activePorts: ['ttyS0'] }));
    const service = new SerialPortProbeService('t', { solService: silentSol(), dispatchFn });

    const pending = service.probe(PROBE_ARGS);
    await vi.advanceTimersByTimeAsync(PROBE_SOL_WARMUP_S * 1000 - 1);
    expect(dispatchFn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatchFn).toHaveBeenCalledTimes(2);

    const result = await pending;
    expect(result.source).toBe('none');
  });

  it('holds the token writes until the sol session is open', async () => {
    vi.useFakeTimers();
    const solService = makeSol(
      (params) =>
        new Promise<SolProbeResult>((resolve) => {
          setTimeout(() => params.onReady?.(), 10_000);
          setTimeout(() => resolve({ matches: [], duration_seconds: 20, error: null }), 20_000);
        }),
    );
    const dispatchFn = makeDispatch(makeCollection({ activePorts: ['ttyS0'] }));
    const service = new SerialPortProbeService('t', { solService, dispatchFn, sleep: noSleep });

    const pending = service.probe(PROBE_ARGS);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(dispatchFn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatchFn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    await pending;
  });

  it('aborts the sol listener and returns the wall-clock error once the outer guard fires', async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    let started = false;
    let cancelled = false;
    const solService = makeSol(
      (params) =>
        new Promise<SolProbeResult>((resolve, reject) => {
          started = true;
          params.onReady?.();
          const timer = setTimeout(() => {
            order.push('listener-settled');
            resolve({ matches: [], duration_seconds: 300.0, error: null });
          }, 300_000);
          params.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              cancelled = true;
              order.push('listener-settled');
              reject(new Error('listener aborted'));
            },
            { once: true },
          );
        }),
    );
    const dispatchFn = makeDispatch(makeCollection({ activePorts: ['ttyS0'] }));
    const service = new SerialPortProbeService('t', { solService, dispatchFn, sleep: noSleep });
    let settled = false;

    const pending = service.probe(PROBE_ARGS).then((result) => {
      settled = true;
      order.push('probe-settled');
      return result;
    });
    await vi.advanceTimersByTimeAsync(overallGuard(solProbeTimeout(writeTimeout(8))) * 1000);

    expect(started).toBe(true);
    expect(cancelled).toBe(true);
    expect(settled).toBe(true);
    const result = await pending;
    expect(result.port).toBeNull();
    expect(result.error).toContain('wall-clock guard');
    expect(order).toStrictEqual(['listener-settled', 'probe-settled']);
  });
});
