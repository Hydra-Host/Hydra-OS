// Pins IcmpService behaviour: target validation, ping argv, output parsing, failure records and batch ordering.
// Spawn, binary lookup and logging are faked; time is driven by fake timers only.
import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  IcmpService,
  computeExtendedRttStats,
  formatPingResponse,
  parsePingOutput,
  resetPingBinary,
  type PingMetrics,
} from '../icmp.service';

type Outcome =
  | { kind: 'exit'; stdout: string; code: number | null; signal: string | null }
  | { kind: 'spawn-error'; message: string }
  | { kind: 'hang' };

interface SpawnRecord {
  argv: string[];
  options: unknown;
  kills: string[];
}

type LogEntry = [string, string, unknown];

const spawned: SpawnRecord[] = [];
const outcomes = new Map<string, Outcome[]>();
const existingBinaries = new Set<string>();
const accessChecks: Array<[string, number | undefined]> = [];
const logs: LogEntry[] = [];

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();

  constructor(private readonly record: SpawnRecord) {
    super();
  }

  kill(signal: string): boolean {
    this.record.kills.push(signal);
    queueMicrotask(() => this.emit('close', null, signal));
    return true;
  }
}

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    accessSync: (path: string, mode?: number) => {
      accessChecks.push([path, mode]);
      if (!existingBinaries.has(path)) throw new Error(`ENOENT: ${path}`);
    },
  };
});

vi.mock('node:child_process', () => ({
  spawn: (cmd: string, args: readonly string[], options: unknown) => {
    const record: SpawnRecord = { argv: [cmd, ...args], options, kills: [] };
    spawned.push(record);
    const child = new FakeChild(record);
    const outcome: Outcome = outcomes.get(args.at(-1) ?? '')?.shift() ?? { kind: 'hang' };
    queueMicrotask(() => {
      if (outcome.kind === 'spawn-error') {
        child.emit('error', new Error(outcome.message));
      } else if (outcome.kind === 'exit') {
        if (outcome.stdout.length > 0) child.stdout.emit('data', Buffer.from(outcome.stdout));
        child.emit('close', outcome.code, outcome.signal);
      }
    });
    return child;
  },
}));

vi.mock('../../../core/logging/zctrl-logger', () => ({
  logDebug: async (message: string, context?: unknown) => {
    logs.push(['debug', message, context]);
  },
  logInfo: async (message: string, context?: unknown) => {
    logs.push(['info', message, context]);
  },
  logWarning: async (message: string, context?: unknown) => {
    logs.push(['warning', message, context]);
  },
  logError: async (message: string, context?: unknown) => {
    logs.push(['error', message, context]);
  },
}));

const CTX = { jobId: 'job-p' };
const STDIO = { stdio: ['ignore', 'pipe', 'ignore'] };

const IPUTILS_OK = `PING 10.0.0.1 (10.0.0.1) 64(92) bytes of data.

--- 10.0.0.1 ping statistics ---
4 packets transmitted, 4 received, 0% packet loss, time 3004ms
rtt min/avg/max/mdev = 0.101/0.2025/0.3/0.0712345678 ms
`;

const IPUTILS_ERRORS = `PING 10.0.0.1 (10.0.0.1) 56(84) bytes of data.

--- 10.0.0.1 ping statistics ---
5 packets transmitted, 0 received, +5 errors, 100% packet loss, time 4005ms
`;

const IPUTILS_PARTIAL_ERRORS = `--- 10.0.0.1 ping statistics ---
5 packets transmitted, 2 received, +3 errors, 60% packet loss, time 4005ms
rtt min/avg/max/mdev = 1.000/2.000/3.000/1.000 ms
`;

const IPUTILS_NO_RTT = `--- 10.0.0.1 ping statistics ---
3 packets transmitted, 3 received, 0% packet loss, time 2003ms
`;

const BUSYBOX_OK = `PING 10.0.0.1 (10.0.0.1): 56 data bytes

--- 10.0.0.1 ping statistics ---
3 packets transmitted, 3 packets received, 0% packet loss
round-trip min/avg/max = 0.051/0.067/0.093 ms
`;

const BUSYBOX_LOSS = `--- 10.0.0.1 ping statistics ---
3 packets transmitted, 0 packets received, 100% packet loss
`;

const BSD_PARTIAL = `--- 10.0.0.1 ping statistics ---
3 packets transmitted, 2 packets received, 33.3333333% packet loss
round-trip min/avg/max/stddev = 0.040/0.056/0.072/0.016 ms
`;

const BSD_LOSS = `--- 10.0.0.1 ping statistics ---
3 packets transmitted, 0 packets received, 100.0% packet loss
`;

const DANGEROUS = [';', '&', '|', '`', '$', '(', ')', '{', '}', '<', '>', '\n', '\r', '"', "'", '\\'];

function exit(stdout: string, code: number | null = 0, signal: string | null = null): Outcome {
  return { kind: 'exit', stdout, code, signal };
}

function queue(ip: string, ...list: Outcome[]): void {
  outcomes.set(ip, [...(outcomes.get(ip) ?? []), ...list]);
}

function reply(ms: string): string {
  return `64 bytes from 10.0.0.1: icmp_seq=1 ttl=64 time=${ms} ms\n`;
}

function metrics(overrides: Partial<PingMetrics>): PingMetrics {
  return {
    success: true,
    reachable: 0,
    packet_loss: 100,
    packets_sent: 0,
    packets_received: 0,
    rtt_min: null,
    rtt_avg: null,
    rtt_max: null,
    rtt_mdev: null,
    ...overrides,
  };
}

function failed(error: string): PingMetrics {
  return metrics({ success: false, error });
}

function errorOf(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

function expectPlainError(fn: () => unknown, message: string): void {
  const error = errorOf(fn);
  expect(error).toBeInstanceOf(Error);
  expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
  expect(error).toHaveProperty('message', message);
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

function argvOf(...ips: string[]): string[][] {
  return spawned.filter((r) => ips.includes(r.argv.at(-1) ?? '')).map((r) => r.argv);
}

function svc(): IcmpService {
  return new IcmpService('job-p');
}

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

function setPlatform(value: string): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

beforeEach(() => {
  vi.useFakeTimers();
  spawned.length = 0;
  outcomes.clear();
  existingBinaries.clear();
  existingBinaries.add('/usr/bin/ping');
  accessChecks.length = 0;
  logs.length = 0;
  resetPingBinary();
  setPlatform('linux');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
});

describe('validateIpAddress', () => {
  it('rejects an empty string', () => {
    expectPlainError(() => svc().validateIpAddress(''), 'IP address cannot be empty');
  });

  it('trims whitespace before checking characters', () => {
    expect(svc().validateIpAddress('  10.0.0.1\t')).toBe('10.0.0.1');
    expect(svc().validateIpAddress('10.0.0.1\n')).toBe('10.0.0.1');
    expect(svc().validateIpAddress(' \r\nhost.example.com ')).toBe('host.example.com');
  });

  it('rejects a whitespace-only string as a bad hostname', () => {
    expectPlainError(() => svc().validateIpAddress('   '), 'Invalid hostname format');
  });

  it.each(DANGEROUS)('rejects the dangerous character %j', (ch) => {
    expectPlainError(() => svc().validateIpAddress(`10.0.${ch}0.1`), 'IP address contains invalid characters');
    expectPlainError(() => svc().validateIpAddress(`host${ch}name`), 'IP address contains invalid characters');
  });

  it('checks dangerous characters before the hostname rules', () => {
    expectPlainError(() => svc().validateIpAddress(`-${'a'.repeat(300)};`), 'IP address contains invalid characters');
  });

  it('accepts IPv4 and IPv6 literals', () => {
    expect(svc().validateIpAddress('192.0.2.10')).toBe('192.0.2.10');
    expect(svc().validateIpAddress('2001:db8::1')).toBe('2001:db8::1');
    expect(svc().validateIpAddress('::ffff:10.0.0.1')).toBe('::ffff:10.0.0.1');
    expect(svc().validateIpAddress('::1')).toBe('::1');
  });

  it('falls back to the hostname rules when the literal is not an IP', () => {
    expect(svc().validateIpAddress('999.1.1.1')).toBe('999.1.1.1');
    expectPlainError(() => svc().validateIpAddress('2001:db8::zz'), 'Invalid hostname format');
  });

  it('accepts valid hostnames', () => {
    expect(svc().validateIpAddress('host-1.example.com')).toBe('host-1.example.com');
    expect(svc().validateIpAddress('a'.repeat(253))).toBe('a'.repeat(253));
    expect(svc().validateIpAddress('UPPER.example')).toBe('UPPER.example');
  });

  it('rejects invalid hostnames with the rule that fires first', () => {
    expectPlainError(() => svc().validateIpAddress('host_name'), 'Invalid hostname format');
    expectPlainError(() => svc().validateIpAddress('host name'), 'Invalid hostname format');
    expectPlainError(() => svc().validateIpAddress('hóst.example'), 'Invalid hostname format');
    expectPlainError(() => svc().validateIpAddress(`${'a'.repeat(254)}_`), 'Invalid hostname format');
    expectPlainError(() => svc().validateIpAddress('a'.repeat(254)), 'Hostname too long');
    expectPlainError(() => svc().validateIpAddress(`-${'a'.repeat(253)}`), 'Hostname too long');
    expectPlainError(() => svc().validateIpAddress('-host.example'), 'Hostname cannot start or end with hyphen');
    expectPlainError(() => svc().validateIpAddress('host.example-'), 'Hostname cannot start or end with hyphen');
    expectPlainError(() => svc().validateIpAddress('-host..example'), 'Hostname cannot start or end with hyphen');
    expectPlainError(() => svc().validateIpAddress('host..example'), 'Invalid hostname format');
  });
});

describe('validatePingParameters', () => {
  it('coerces numeric strings, booleans and fractional numbers', () => {
    expect(svc().validatePingParameters(' 7 ', '+2', true, 2.9)).toStrictEqual([7, 2, 1, 2]);
  });

  it('reports the first invalid value', () => {
    expectPlainError(() => svc().validatePingParameters(Infinity, 3, 56, 0), 'Invalid count value');
    expectPlainError(() => svc().validatePingParameters(5, null, 56, 0), 'Invalid timeout value');
    expectPlainError(() => svc().validatePingParameters(5, 3, '1e3', 0), 'Invalid packet size value');
    expectPlainError(() => svc().validatePingParameters(5, 3, 56, undefined), 'Invalid interval value');
    expectPlainError(
      () => svc().validatePingParameters(5, 3, 56, -1),
      'Interval must be between 0 and 10000 milliseconds',
    );
  });
});

describe('ping argv', () => {
  it('builds the quiet summary command with -W in seconds on linux', async () => {
    queue('10.0.0.1', exit(IPUTILS_OK));
    await svc().runPingCommandSecure('10.0.0.1', 4, 2, 64);
    expect(spawned).toStrictEqual([
      {
        argv: [
          'timeout',
          '--preserve-status',
          '9s',
          '/usr/bin/ping',
          '-c',
          '4',
          '-W',
          '2',
          '-s',
          '64',
          '-q',
          '10.0.0.1',
        ],
        options: STDIO,
        kills: [],
      },
    ]);
  });

  it('passes -W in milliseconds on darwin', async () => {
    setPlatform('darwin');
    queue('10.0.0.1', exit(IPUTILS_OK));
    await svc().runPingCommandSecure('10.0.0.1', 1, 3, 56);
    expect(argvOf('10.0.0.1')).toStrictEqual([
      ['timeout', '--preserve-status', '4s', '/usr/bin/ping', '-c', '1', '-W', '3000', '-s', '56', '-q', '10.0.0.1'],
    ]);
  });

  it('falls back to the bare binary name when no candidate exists', async () => {
    existingBinaries.clear();
    queue('10.0.0.1', exit(IPUTILS_OK));
    await svc().runPingCommandSecure('10.0.0.1', 1, 1, 0);
    expect(argvOf('10.0.0.1')).toStrictEqual([
      ['timeout', '--preserve-status', '2s', 'ping', '-c', '1', '-W', '1', '-s', '0', '-q', '10.0.0.1'],
    ]);
    expect(accessChecks).toStrictEqual([
      ['/usr/bin/ping', 1],
      ['/bin/ping', 1],
      ['/sbin/ping', 1],
    ]);
  });

  it('keeps the resolved binary until resetPingBinary clears the cache', async () => {
    existingBinaries.clear();
    existingBinaries.add('/sbin/ping');
    queue('10.0.0.1', exit(IPUTILS_OK), exit(IPUTILS_OK), exit(IPUTILS_OK));
    await svc().runPingCommandSecure('10.0.0.1', 1, 1, 56);
    existingBinaries.add('/usr/bin/ping');
    await svc().runExtendedPingSecure('10.0.0.1', 1, 1, 56, 0);
    resetPingBinary();
    await svc().runPingCommandSecure('10.0.0.1', 1, 1, 56);
    expect(spawned.map((r) => r.argv[3])).toStrictEqual(['/sbin/ping', '/sbin/ping', '/usr/bin/ping']);
    expect(accessChecks.map(([path]) => path)).toStrictEqual([
      '/usr/bin/ping',
      '/bin/ping',
      '/sbin/ping',
      '/usr/bin/ping',
    ]);
  });

  it('builds one non-quiet single-packet command per extended probe', async () => {
    queue('10.0.0.1', exit(reply('1.0')), exit(reply('2.0')), exit(reply('3.0')));
    await svc().runExtendedPingSecure('10.0.0.1', 3, 2, 32, 0);
    const one = ['timeout', '--preserve-status', '3s', '/usr/bin/ping', '-c', '1', '-W', '2', '-s', '32', '10.0.0.1'];
    expect(spawned).toStrictEqual([
      { argv: one, options: STDIO, kills: [] },
      { argv: one, options: STDIO, kills: [] },
      { argv: one, options: STDIO, kills: [] },
    ]);
  });

  it('passes the extended -W in milliseconds on darwin', async () => {
    setPlatform('darwin');
    queue('10.0.0.1', exit(reply('1.0')));
    await svc().runExtendedPingSecure('10.0.0.1', 1, 5, 56, 0);
    expect(argvOf('10.0.0.1')).toStrictEqual([
      ['timeout', '--preserve-status', '6s', '/usr/bin/ping', '-c', '1', '-W', '5000', '-s', '56', '10.0.0.1'],
    ]);
  });

  it('caps the extended probe at 20 packets', async () => {
    for (let i = 0; i < 25; i++) queue('10.0.0.1', exit(reply('1.0')));
    const m = await svc().runExtendedPingSecure('10.0.0.1', 25, 1, 56, 0);
    expect(spawned).toHaveLength(20);
    expect(m.packets_sent).toBe(20);
  });
});

describe('parsePingOutput', () => {
  it('parses an iputils summary and canonicalises the rtt values', () => {
    expect(parsePingOutput(IPUTILS_OK, 0)).toStrictEqual(
      metrics({
        reachable: 1,
        packet_loss: 0,
        packets_sent: 4,
        packets_received: 4,
        rtt_min: 0.101,
        rtt_avg: 0.2025,
        rtt_max: 0.3,
        rtt_mdev: 0.071235,
      }),
    );
  });

  it('parses an iputils total loss with +N errors', () => {
    expect(parsePingOutput(IPUTILS_ERRORS, 1)).toStrictEqual(metrics({ packets_sent: 5, packets_received: 0 }));
  });

  it('parses an iputils partial loss with +N errors', () => {
    expect(parsePingOutput(IPUTILS_PARTIAL_ERRORS, 1)).toStrictEqual(
      metrics({
        reachable: 1,
        packet_loss: 60,
        packets_sent: 5,
        packets_received: 2,
        rtt_min: 1,
        rtt_avg: 2,
        rtt_max: 3,
        rtt_mdev: 1,
      }),
    );
  });

  it('leaves the rtt fields null when the rtt line is missing', () => {
    expect(parsePingOutput(IPUTILS_NO_RTT, 0)).toStrictEqual(
      metrics({ reachable: 1, packet_loss: 0, packets_sent: 3, packets_received: 3 }),
    );
  });

  it('parses busybox counts but not its three-field rtt line', () => {
    expect(parsePingOutput(BUSYBOX_OK, 0)).toStrictEqual(
      metrics({ reachable: 1, packet_loss: 0, packets_sent: 3, packets_received: 3 }),
    );
    expect(parsePingOutput(BUSYBOX_LOSS, 1)).toStrictEqual(metrics({ packets_sent: 3, packets_received: 0 }));
  });

  it('parses bsd partial and total loss', () => {
    expect(parsePingOutput(BSD_PARTIAL, 2)).toStrictEqual(
      metrics({
        reachable: 1,
        packet_loss: 33.333333,
        packets_sent: 3,
        packets_received: 2,
        rtt_min: 0.04,
        rtt_avg: 0.056,
        rtt_max: 0.072,
        rtt_mdev: 0.016,
      }),
    );
    expect(parsePingOutput(BSD_LOSS, 2)).toStrictEqual(metrics({ packets_sent: 3, packets_received: 0 }));
  });

  it('keeps the defaults on unrecognised output', () => {
    expect(parsePingOutput('', 0)).toStrictEqual(metrics({}));
    expect(parsePingOutput('ping: unknown host', 2)).toStrictEqual(metrics({}));
  });

  it.each([-1, 3, 124, 127, 143])('marks return code %i as a failed command', (code) => {
    expect(parsePingOutput(IPUTILS_OK, code)).toStrictEqual(failed('Ping command failed'));
  });
});

describe('computeExtendedRttStats', () => {
  it('returns null stats for no samples', () => {
    expect(computeExtendedRttStats([])).toStrictEqual({
      rtt_min: null,
      rtt_avg: null,
      rtt_max: null,
      rtt_mdev: 0,
      jitter: null,
    });
  });

  it('returns zero mdev and null jitter for one sample', () => {
    expect(computeExtendedRttStats([0.1234567])).toStrictEqual({
      rtt_min: 0.123457,
      rtt_avg: 0.123457,
      rtt_max: 0.123457,
      rtt_mdev: 0,
      jitter: null,
    });
  });

  it('uses the sample stdev and the mean successive difference', () => {
    expect(computeExtendedRttStats([1.25, 4.5, 2])).toStrictEqual({
      rtt_min: 1.25,
      rtt_avg: 2.583333,
      rtt_max: 4.5,
      rtt_mdev: 1.701715,
      jitter: 2.875,
    });
  });
});

describe('formatPingResponse', () => {
  const ok = metrics({
    reachable: 1,
    packet_loss: 0,
    packets_sent: 4,
    packets_received: 4,
    rtt_min: 0.101,
    rtt_avg: 0.2025,
    rtt_max: 0.3,
    rtt_mdev: 0.071235,
    jitter: 0.5,
  });

  it('converts milliseconds to seconds on success', () => {
    expect(formatPingResponse(ok, '10.0.0.1')).toStrictEqual({
      result: 'success',
      target_ip: '10.0.0.1',
      metrics: {
        icmpping: 1,
        icmppingloss: 0,
        icmppingsec: 0.000203,
        'icmppingsec.min': 0.000101,
        'icmppingsec.max': 0.0003,
        'icmppingsec.avg': 0.000203,
        packets_sent: 4,
        packets_received: 4,
        rtt_mdev_ms: 0.071235,
      },
    });
  });

  it('adds jitter only when extended and present', () => {
    expect(formatPingResponse(ok, '10.0.0.1', true).metrics.jitter_ms).toBe(0.5);
    expect(formatPingResponse({ ...ok, jitter: null }, '10.0.0.1', true).metrics).not.toHaveProperty('jitter_ms');
    expect(formatPingResponse(metrics({}), '10.0.0.1', true).metrics).not.toHaveProperty('jitter_ms');
  });

  it('returns the failure envelope with the default error', () => {
    expect(formatPingResponse(metrics({ success: false }), '10.0.0.9')).toStrictEqual({
      result: 'failure',
      error: 'Ping failed',
      target_ip: '10.0.0.9',
      metrics: {
        icmpping: 0,
        icmppingloss: 100,
        icmppingsec: null,
        'icmppingsec.min': null,
        'icmppingsec.max': null,
        'icmppingsec.avg': null,
      },
    });
  });
});

describe('runPingCommandSecure failure records', () => {
  it('logs and returns parsed metrics on success', async () => {
    queue('10.0.0.1', exit(IPUTILS_OK));
    const m = await svc().runPingCommandSecure('10.0.0.1', 4, 2, 64);
    expect(m).toStrictEqual(parsePingOutput(IPUTILS_OK, 0));
    expect(logs).toStrictEqual([
      ['debug', 'Executing ping command for IP: 10.0.0.1 - count: 4, timeout: 2, packet_size: 64', CTX],
      ['debug', 'Running ping command for IP: 10.0.0.1', CTX],
      ['debug', 'Ping command completed with return code: 0, parsing output', CTX],
      ['debug', 'Ping metrics parsed: reachable=1, packet_loss=0%', CTX],
      ['debug', 'Ping completed for 10.0.0.1, reachable: 1', CTX],
    ]);
  });

  it('returns the internal-error record on a spawn error', async () => {
    queue('10.0.0.1', { kind: 'spawn-error', message: 'spawn ENOENT' });
    const m = await svc().runPingCommandSecure('10.0.0.1', 1, 1, 56);
    expect(m).toStrictEqual(failed('Internal error'));
    expect(logs.slice(2)).toStrictEqual([['error', 'Ping command failed for 10.0.0.1: spawn ENOENT', CTX]]);
  });

  it('returns the failed-command record on a non-zero exit outside 0-2', async () => {
    queue('10.0.0.1', exit('', 127));
    const m = await svc().runPingCommandSecure('10.0.0.1', 1, 1, 56);
    expect(m).toStrictEqual(failed('Ping command failed'));
    expect(logs.slice(2)).toStrictEqual([
      ['debug', 'Ping command completed with return code: 127, parsing output', CTX],
      ['debug', 'Ping metrics parsed: reachable=0, packet_loss=100%', CTX],
      ['debug', 'Ping completed for 10.0.0.1, reachable: 0', CTX],
    ]);
  });

  it('maps a signal exit to -1 and a bare close to 0', async () => {
    queue('10.0.0.1', exit(IPUTILS_OK, null, 'SIGTERM'), exit(IPUTILS_OK, null, null));
    expect(await svc().runPingCommandSecure('10.0.0.1', 1, 1, 56)).toStrictEqual(failed('Ping command failed'));
    expect(await svc().runPingCommandSecure('10.0.0.1', 1, 1, 56)).toStrictEqual(parsePingOutput(IPUTILS_OK, 0));
  });

  it('kills the process and returns the timeout record after the subprocess budget', async () => {
    let settled = false;
    const pending = svc()
      .runPingCommandSecure('10.0.0.1', 2, 3, 56)
      .then((m) => {
        settled = true;
        return m;
      });
    await vi.advanceTimersByTimeAsync(7999);
    expect(settled).toBe(false);
    expect(spawned.map((r) => r.kills)).toStrictEqual([[]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toStrictEqual(failed('Command timed out'));
    expect(spawned.map((r) => r.kills)).toStrictEqual([['SIGKILL']]);
    expect(logs.slice(2)).toStrictEqual([['error', 'Ping command timed out for 10.0.0.1', CTX]]);
  });

  it('parses only the first 10000 characters of output', async () => {
    queue('10.0.0.1', exit(`${'x'.repeat(10000)}\n${IPUTILS_OK}`), exit(`${'x'.repeat(9000)}\n${IPUTILS_OK}`));
    expect(await svc().runPingCommandSecure('10.0.0.1', 1, 1, 56)).toStrictEqual(metrics({}));
    expect(await svc().runPingCommandSecure('10.0.0.1', 1, 1, 56)).toStrictEqual(parsePingOutput(IPUTILS_OK, 0));
  });
});

describe('runExtendedPingSecure', () => {
  it('counts replies with exit 0 and an rtt within range', async () => {
    queue('10.0.0.1', exit(reply('1.0')), exit(reply('3.0')), exit(reply('2.0'), 1), exit(reply('10000.5')), exit(''));
    const m = await svc().runExtendedPingSecure('10.0.0.1', 5, 1, 56, 0);
    expect(m).toStrictEqual({
      success: true,
      reachable: 1,
      packet_loss: 60,
      packets_sent: 5,
      packets_received: 2,
      rtt_min: 1,
      rtt_avg: 2,
      rtt_max: 3,
      rtt_mdev: 1.414214,
      jitter: 2,
    });
  });

  it('leaves packet loss uncanonicalised', async () => {
    queue('10.0.0.1', exit(reply('1.0')), exit(reply('3.0')), exit('', 1));
    const m = await svc().runExtendedPingSecure('10.0.0.1', 3, 1, 56, 0);
    expect(m.packet_loss).toBe(33.33333333333333);
  });

  it('skips timed-out and failed packets without counting them as sent', async () => {
    queue('10.0.0.1', { kind: 'hang' }, { kind: 'spawn-error', message: 'spawn EACCES' }, exit(reply('4.0')));
    const pending = svc().runExtendedPingSecure('10.0.0.1', 3, 1, 56, 0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await pending).toStrictEqual({
      success: true,
      reachable: 1,
      packet_loss: 0,
      packets_sent: 1,
      packets_received: 1,
      rtt_min: 4,
      rtt_avg: 4,
      rtt_max: 4,
      rtt_mdev: 0,
      jitter: null,
    });
    expect(logs).toStrictEqual([
      ['warning', 'Individual ping 1 timed out', CTX],
      ['warning', 'Individual ping 2 failed: spawn EACCES', CTX],
    ]);
  });

  it('reports full loss when nothing was sent', async () => {
    queue('10.0.0.1', { kind: 'spawn-error', message: 'boom' });
    expect(await svc().runExtendedPingSecure('10.0.0.1', 1, 1, 56, 0)).toStrictEqual({
      success: true,
      reachable: 0,
      packet_loss: 100,
      packets_sent: 0,
      packets_received: 0,
      rtt_min: null,
      rtt_avg: null,
      rtt_max: null,
      rtt_mdev: 0,
      jitter: null,
    });
  });

  it('sleeps the interval between packets but not after the last one', async () => {
    queue('10.0.0.1', exit(reply('1.0')), exit(reply('1.0')), exit(reply('1.0')));
    let settled = false;
    const pending = svc()
      .runExtendedPingSecure('10.0.0.1', 3, 1, 56, 500)
      .then(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(499);
    expect(spawned).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(spawned).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(spawned).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    await pending;
  });

  it('caps the sleep at one second and skips it after a failed packet', async () => {
    queue('10.0.0.1', { kind: 'spawn-error', message: 'boom' }, exit(reply('1.0')), exit(reply('1.0')));
    const pending = svc().runExtendedPingSecure('10.0.0.1', 3, 1, 56, 5000);
    await vi.advanceTimersByTimeAsync(0);
    expect(spawned).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(spawned).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(spawned).toHaveLength(3);
    await pending;
  });
});

describe('executePingTest', () => {
  const base = { count: 4, timeout: 2, packetSize: 64, interval: 1000, extendedMetrics: false };

  it('validates and trims the target before spawning', async () => {
    queue('10.0.0.1', exit(IPUTILS_OK));
    const result = await svc().executePingTest({ ...base, ip: ' 10.0.0.1 ' });
    expect(result).toStrictEqual(formatPingResponse(parsePingOutput(IPUTILS_OK, 0), '10.0.0.1'));
    expect(argvOf('10.0.0.1')).toHaveLength(1);
    expect(logs.slice(0, 2)).toStrictEqual([
      ['debug', 'Starting ping test for IP:  10.0.0.1  with extended_metrics: false', CTX],
      ['debug', 'Parameters validated: ip=10.0.0.1, count=4, timeout=2, packet_size=64, interval=1000', CTX],
    ]);
  });

  it('runs the extended probe and adds jitter', async () => {
    queue('10.0.0.1', exit(reply('1.0')), exit(reply('3.0')));
    const pending = svc().executePingTest({ ...base, ip: '10.0.0.1', count: 2, interval: 0, extendedMetrics: true });
    const result = await pending;
    expect(result.metrics.jitter_ms).toBe(2);
    expect(spawned).toHaveLength(2);
  });

  it('throws validation errors unchanged and spawns nothing', async () => {
    const badIp = await rejectionOf(svc().executePingTest({ ...base, ip: '10.0.0.1;reboot' }));
    expect(badIp).toStrictEqual(new Error('IP address contains invalid characters'));
    const badCount = await rejectionOf(svc().executePingTest({ ...base, ip: '10.0.0.1', count: 0 }));
    expect(badCount).toStrictEqual(new Error('Count must be between 1 and 100'));
    expect(spawned).toHaveLength(0);
  });

  it('wraps a probe failure in the internal error', async () => {
    vi.spyOn(IcmpService.prototype, 'runPingCommandSecure').mockRejectedValueOnce(new Error('boom'));
    const error = await rejectionOf(svc().executePingTest({ ...base, ip: '10.0.0.1' }));
    expect(error).toStrictEqual(new Error('Internal error during ping test'));
    expect(logs.at(-1)).toStrictEqual(['error', 'Ping test failed: boom', CTX]);
  });
});

describe('executeBatchPingTest', () => {
  const defaults = { defaultCount: 3, defaultTimeout: 1, defaultPacketSize: 32 };

  it('keeps target order across successes, failures and skipped targets', async () => {
    queue('10.0.0.1', exit(IPUTILS_OK));
    queue('10.0.0.2', exit(IPUTILS_ERRORS, 1));
    queue('10.0.0.5', exit('', 127));
    queue('10.0.0.6', { kind: 'spawn-error', message: 'spawn ENOENT' });
    const result = await svc().executeBatchPingTest({
      ...defaults,
      targets: [
        { ip: '10.0.0.1' },
        { ip: '10.0.0.2', count: 2, timeout: 1, packet_size: 16 },
        { host: '10.0.0.9' },
        { ip: '10.0.0.3;reboot' },
        { ip: '10.0.0.4', count: 0 },
        { ip: '10.0.0.5' },
        { ip: '10.0.0.6' },
      ],
    });
    expect(spawned.map((r) => r.argv)).toStrictEqual([
      ['timeout', '--preserve-status', '4s', '/usr/bin/ping', '-c', '3', '-W', '1', '-s', '32', '-q', '10.0.0.1'],
      ['timeout', '--preserve-status', '3s', '/usr/bin/ping', '-c', '2', '-W', '1', '-s', '16', '-q', '10.0.0.2'],
      ['timeout', '--preserve-status', '4s', '/usr/bin/ping', '-c', '3', '-W', '1', '-s', '32', '-q', '10.0.0.5'],
      ['timeout', '--preserve-status', '4s', '/usr/bin/ping', '-c', '3', '-W', '1', '-s', '32', '-q', '10.0.0.6'],
    ]);
    expect(result).toStrictEqual({
      total_targets: 4,
      successful: 2,
      failed: 2,
      results: [
        {
          ip: '10.0.0.1',
          status: 'success',
          metrics: {
            icmpping: 1,
            icmppingloss: 0,
            icmppingsec: 0.000203,
            'icmppingsec.min': 0.000101,
            'icmppingsec.max': 0.0003,
            'icmppingsec.avg': 0.000203,
          },
        },
        {
          ip: '10.0.0.2',
          status: 'success',
          metrics: {
            icmpping: 0,
            icmppingloss: 100,
            icmppingsec: null,
            'icmppingsec.min': null,
            'icmppingsec.max': null,
            'icmppingsec.avg': null,
          },
        },
        { ip: '10.0.0.5', status: 'failure', error: 'Ping command failed' },
        { ip: '10.0.0.6', status: 'failure', error: 'Internal error' },
      ],
    });
    expect(logs.filter(([level]) => level !== 'debug')).toStrictEqual([
      ['warning', 'Skipping invalid target: {"host":"10.0.0.9"}', CTX],
      ['warning', 'Skipping target due to validation error: IP address contains invalid characters', CTX],
      ['warning', 'Skipping target due to validation error: Count must be between 1 and 100', CTX],
      ['error', 'Ping command failed for 10.0.0.6: spawn ENOENT', CTX],
    ]);
  });

  it('records a rejected probe as an execution error', async () => {
    queue('10.0.0.2', exit(IPUTILS_OK));
    vi.spyOn(IcmpService.prototype, 'runPingCommandSecure').mockRejectedValueOnce(new Error('boom'));
    const result = await svc().executeBatchPingTest({ ...defaults, targets: [{ ip: '10.0.0.1' }, { ip: '10.0.0.2' }] });
    expect(result.results).toStrictEqual([
      { ip: '10.0.0.1', status: 'error', error: 'Execution failed' },
      {
        ip: '10.0.0.2',
        status: 'success',
        metrics: {
          icmpping: 1,
          icmppingloss: 0,
          icmppingsec: 0.000203,
          'icmppingsec.min': 0.000101,
          'icmppingsec.max': 0.0003,
          'icmppingsec.avg': 0.000203,
        },
      },
    ]);
    expect(result.failed).toBe(1);
  });

  it('spawns every valid target before awaiting and keeps order across chunks', async () => {
    const ips = Array.from({ length: 12 }, (_, i) => `10.0.1.${i + 1}`);
    for (const ip of ips) queue(ip, exit(IPUTILS_OK));
    const pending = svc().executeBatchPingTest({ ...defaults, targets: ips.map((ip) => ({ ip })) });
    expect(spawned.map((r) => r.argv.at(-1))).toStrictEqual(ips);
    const result = await pending;
    expect(result.results.map((r) => r['ip'])).toStrictEqual(ips);
    expect(result.total_targets).toBe(12);
  });

  it('stringifies a non-string ip before validating it', async () => {
    queue('167772161', exit(IPUTILS_OK));
    const result = await svc().executeBatchPingTest({ ...defaults, targets: [{ ip: 167772161 }] });
    expect(result.results.map((r) => r['ip'])).toStrictEqual(['167772161']);
  });

  it('rejects oversized batches and invalid defaults before spawning', async () => {
    const many = Array.from({ length: 51 }, () => ({ ip: '10.0.0.1' }));
    expect(await rejectionOf(svc().executeBatchPingTest({ ...defaults, targets: many }))).toStrictEqual(
      new Error('Maximum 50 targets per batch'),
    );
    expect(
      await rejectionOf(svc().executeBatchPingTest({ ...defaults, defaultTimeout: 31, targets: [{ ip: '10.0.0.1' }] })),
    ).toStrictEqual(new Error('Timeout must be between 1 and 30 seconds'));
    expect(spawned).toHaveLength(0);
  });
});
