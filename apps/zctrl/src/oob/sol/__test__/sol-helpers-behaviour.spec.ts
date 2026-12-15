// Pins the SOL text, timestamp, log-key and coercion helpers, directly and through SOLService with fake deps.
import { describe, expect, it, vi } from 'vitest';

import {
  decodeUtf8Ignore,
  detectSolKeyword,
  localIsoTimestamp,
  processBackspaces,
  processControlChars,
  SOL_LOG_TTL,
  solLogKey,
  SOLService,
  type SOLServiceDeps,
} from '../sol.service.js';
import type { IPMIDevice, IPMIResult, SolStream } from '../sol.types.js';

const ESC = String.fromCharCode(0x1b);

function okResult(): IPMIResult {
  return {
    ok: true,
    stdout: '',
    stderr: '',
    returncode: 0,
    command: [],
    cipherUsed: null,
    durationMs: 1,
    timedOut: false,
  };
}

interface LogLines {
  info: string[];
  warning: string[];
  error: string[];
  debug: string[];
}

function recordingLogger(lines: LogLines): SOLServiceDeps['logger'] {
  return {
    info: (message: string) => {
      lines.info.push(message);
    },
    warning: (message: string) => {
      lines.warning.push(message);
    },
    error: (message: string) => {
      lines.error.push(message);
    },
    debug: (message: string) => {
      lines.debug.push(message);
    },
  };
}

function emptyLines(): LogLines {
  return { info: [], warning: [], error: [], debug: [] };
}

function sequenceClock(values: readonly number[]): () => number {
  let i = 0;
  return () => {
    const value = values[Math.min(i, values.length - 1)];
    i += 1;
    return value ?? 0;
  };
}

async function* emptyStream(): SolStream {}

async function* bufferStream(chunks: readonly Buffer[]): SolStream {
  for (const chunk of chunks) {
    yield chunk;
  }
}

function textStream(chunks: readonly string[]): SolStream {
  return bufferStream(chunks.map((c) => Buffer.from(c, 'utf8')));
}

async function* failingStream(): SolStream {
  yield Buffer.from('partial\n', 'utf8');
  throw new Error('stream broke');
}

interface Harness {
  deps: SOLServiceDeps;
  lines: LogLines;
  devices: IPMIDevice[];
  cipherDeviceIds: (string | null | undefined)[];
  pings: { ipAddress: string; port: number; jobId: string }[];
  rpush: { key: string; values: string[]; jobId: string | undefined }[];
  expire: { key: string; seconds: number; jobId: string | undefined }[];
}

function harness(overrides: Partial<SOLServiceDeps> = {}): Harness {
  const lines = emptyLines();
  const devices: IPMIDevice[] = [];
  const cipherDeviceIds: (string | null | undefined)[] = [];
  const pings: Harness['pings'] = [];
  const rpush: Harness['rpush'] = [];
  const expire: Harness['expire'] = [];
  const deps: SOLServiceDeps = {
    cache: {
      rpush: async (key, values, jobId) => {
        rpush.push({ key, values: [...values], jobId });
        return values.length;
      },
      expire: async (key, seconds, jobId) => {
        expire.push({ key, seconds, jobId });
        return true;
      },
    },
    getCipher: async (device, deviceId) => {
      devices.push(device);
      cipherDeviceIds.push(deviceId);
      return '3';
    },
    solDeactivateFn: async () => okResult(),
    pingFn: async (ipAddress, port, jobId) => {
      pings.push({ ipAddress, port, jobId });
      return { result: 'success' };
    },
    streamFactory: () => emptyStream(),
    logger: recordingLogger(lines),
    nowFn: () => 0,
    ...overrides,
  };
  return { deps, lines, devices, cipherDeviceIds, pings, rpush, expire };
}

function messagesOf(values: readonly string[]): unknown[] {
  return values.map((v): unknown => {
    const parsed: unknown = JSON.parse(v);
    return typeof parsed === 'object' && parsed !== null && 'message' in parsed ? parsed.message : parsed;
  });
}

function timestampsOf(values: readonly string[]): unknown[] {
  return values.map((v): unknown => {
    const parsed: unknown = JSON.parse(v);
    return typeof parsed === 'object' && parsed !== null && 'timestamp' in parsed ? parsed.timestamp : parsed;
  });
}

describe('solLogKey and SOL_LOG_TTL', () => {
  it('keys logs by plan id with a one-day TTL', () => {
    expect(solLogKey('plan-1')).toBe('sol:logs:plan-1');
    expect(solLogKey('')).toBe('sol:logs:');
    expect(SOL_LOG_TTL).toBe(86400);
  });
});

const decodeCases: [string, number[], string][] = [
  ['ascii', [0x68, 0x69], 'hi'],
  ['two-byte', [0xc3, 0xa9], '\u00e9'],
  ['three-byte', [0xe2, 0x82, 0xac], '\u20ac'],
  ['four-byte', [0xf0, 0x9f, 0x98, 0x80], '\u{1f600}'],
  ['BOM', [0xef, 0xbb, 0xbf, 0x41], '\ufeffA'],
  ['NUL', [0x41, 0x00, 0x42], 'A\0B'],
  ['lone continuation', [0x80, 0x41], 'A'],
  ['invalid lead 0xff', [0xff, 0x41, 0xfe], 'A'],
  ['truncated three-byte at end', [0x41, 0xe2, 0x82], 'A'],
  ['truncated four-byte at end', [0xf0, 0x9f, 0x98], ''],
  ['bad continuation keeps next ascii', [0xe2, 0x41, 0x42], 'AB'],
  ['overlong two-byte slash', [0xc0, 0xaf], ''],
  ['overlong three-byte', [0xe0, 0x80, 0xaf, 0x41], 'A'],
  ['overlong four-byte', [0xf0, 0x80, 0x80, 0xaf], ''],
  ['surrogate half', [0xed, 0xa0, 0x80, 0x41], 'A'],
  ['above U+10FFFF', [0xf4, 0x90, 0x80, 0x80], ''],
  ['max code point', [0xf4, 0x8f, 0xbf, 0xbf], '\u{10ffff}'],
  ['five-byte lead', [0xf8, 0x88, 0x80, 0x80, 0x80], ''],
  ['empty', [], ''],
];

describe('decodeUtf8Ignore', () => {
  it.each(decodeCases)('%s', (_name, bytes, expected) => {
    expect(decodeUtf8Ignore(Buffer.from(bytes))).toBe(expected);
  });
});

describe('processBackspaces', () => {
  it.each([
    ['abc', 'abc'],
    ['ab\bc', 'ac'],
    ['\b\bx', 'x'],
    ['abc\b\b\b\b', ''],
    ['a\u{1f600}\bb', 'ab'],
    ['', ''],
  ])('%j', (input, expected) => {
    expect(processBackspaces(input)).toBe(expected);
  });
});

describe('processControlChars', () => {
  it.each([
    ['plain', 'hello', 'hello'],
    ['colour codes', `${ESC}[31mred${ESC}[0m`, 'red'],
    ['cursor move', `a${ESC}[2;10Hb`, 'ab'],
    ['two-char escape', `a${ESC}Mb`, 'ab'],
    ['stray CSI at end', `login${ESC}[01;01`, 'login'],
    ['stray CSI before space eats a final byte', `x${ESC}[01;01 ok`, 'xk'],
    ['NUL', 'a\0b\0', 'ab'],
    ['backspace before ANSI', `ab\b${ESC}[1mc`, 'ac'],
    ['backspace removes the escape char', `${ESC}\b[31mx`, '[31mx'],
    ['empty', '', ''],
  ])('%s', (_name, input, expected) => {
    expect(processControlChars(input)).toBe(expected);
  });
});

describe('detectSolKeyword', () => {
  it.each([
    ['host login: ', 'pass'],
    ['error: timeout waiting', 'fail'],
    ['grub> ', 'fail'],
    ['login: grub>', 'pass'],
    ['host LOGIN:', null],
    ['TIMEOUT', null],
    ['host logi', null],
    ['', null],
  ])('%j', (buffer, expected) => {
    expect(detectSolKeyword(buffer, [' login:', 'login:'], ['timeout', 'grub>'])).toBe(expected);
  });

  it('returns null with no keywords and pass on an empty-string keyword', () => {
    expect(detectSolKeyword('anything', [], [])).toBeNull();
    expect(detectSolKeyword('anything', [''], ['any'])).toBe('pass');
    expect(detectSolKeyword('anything', [], [''])).toBe('fail');
  });
});

describe('localIsoTimestamp', () => {
  it('formats a fixed local date with microseconds', () => {
    expect(localIsoTimestamp(new Date(2024, 0, 2, 3, 4, 5, 6))).toBe('2024-01-02T03:04:05.006000');
    expect(localIsoTimestamp(new Date(2024, 11, 31, 23, 59, 59, 999))).toBe('2024-12-31T23:59:59.999000');
  });

  it('omits the fraction at a whole second', () => {
    expect(localIsoTimestamp(new Date(2024, 5, 7, 8, 9, 10, 0))).toBe('2024-06-07T08:09:10');
  });

  it('uses the current time when no date is given', () => {
    expect(localIsoTimestamp()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{6})?$/);
  });
});

describe('SOLService port coercion through deactivateSession', () => {
  it.each([
    ['missing', undefined, 623],
    ['number', 624, 624],
    ['float truncates', 7.9, 7],
    ['negative float truncates', -5.5, -5],
    ['negative', -5, -5],
    ['numeric string with spaces', '  42 ', 42],
    ['signed string', '+43', 43],
    ['true', true, 1],
    ['false', false, 0],
  ])('%s', async (_name, port, expected) => {
    const h = harness();
    const result = await new SOLService('job-1', h.deps).deactivateSession({
      ipAddress: '10.0.0.5',
      username: 'admin',
      password: 'pw',
      port,
    });
    expect(result).toEqual({ deactivated: true });
    expect(h.devices.map((d) => d.port)).toEqual([expected]);
    expect(h.devices[0]).toEqual({
      ip: '10.0.0.5',
      username: 'admin',
      password: 'pw',
      port: expected,
      cipher: null,
      jobId: 'job-1',
    });
  });

  it.each([
    ['letters', 'abc', "invalid literal for int() with base 10: 'abc'"],
    ['float string', '4.5', "invalid literal for int() with base 10: '4.5'"],
    ['empty string', '', "invalid literal for int() with base 10: ''"],
    ['NaN', Number.NaN, "int() argument must be a string, a bytes-like object or a real number, not 'number'"],
    [
      'Infinity',
      Number.POSITIVE_INFINITY,
      "int() argument must be a string, a bytes-like object or a real number, not 'number'",
    ],
    ['null', null, "int() argument must be a string, a bytes-like object or a real number, not 'NoneType'"],
    ['object', {}, "int() argument must be a string, a bytes-like object or a real number, not 'object'"],
  ])('%s is rejected without throwing', async (_name, port, message) => {
    const h = harness();
    const result = await new SOLService('job-1', h.deps).deactivateSession({
      ipAddress: '10.0.0.5',
      username: 'admin',
      password: 'pw',
      port,
    });
    expect(result).toEqual({ deactivated: false, error: message });
    expect(h.devices).toEqual([]);
    expect(h.lines.warning).toEqual([`SOL deactivation error (non-fatal): ${message}`]);
  });

  it('passes a string device id and drops any other type', async () => {
    const h = harness();
    const service = new SOLService('job-1', h.deps);
    await service.deactivateSession({ ipAddress: '10.0.0.5', username: 'admin', password: 'pw', deviceId: 'dev-1' });
    await service.deactivateSession({ ipAddress: '10.0.0.5', username: 'admin', password: 'pw', deviceId: 42 });
    await service.deactivateSession({ ipAddress: '10.0.0.5', username: 'admin', password: 'pw' });
    expect(h.cipherDeviceIds).toEqual(['dev-1', null, null]);
  });
});

describe('SOLService timeout and keyword coercion through monitorSession', () => {
  const base = { planId: 'plan-1', ipAddress: '10.0.0.5', username: 'admin', password: 'pw' };

  it.each([
    ['missing', undefined, '300'],
    ['null', null, 'None'],
    ['number', 12, '12'],
    ['negative', -5, '-5'],
    ['numeric string', ' 12.5 ', '12.5'],
    ['letters', 'abc', '300'],
    ['empty string', '', '300'],
    ['NaN', Number.NaN, '300'],
    ['Infinity', Number.POSITIVE_INFINITY, '300'],
    ['boolean', true, '300'],
  ])('timeout %s', async (_name, timeout, logged) => {
    const h = harness();
    const result = await new SOLService('job-1', h.deps).monitorSession({ ...base, timeout });
    expect(result).toEqual({ detected: false, log_count: 0 });
    expect(h.lines.info).toContain(`Starting SOL session for 10.0.0.5, timeout=${logged}s`);
  });

  it('pings with the coerced port, defaulting to 623', async () => {
    const h = harness();
    const service = new SOLService('job-1', h.deps);
    await service.monitorSession(base);
    await service.monitorSession({ ...base, port: ' 700 ' });
    expect(h.pings).toEqual([
      { ipAddress: '10.0.0.5', port: 623, jobId: 'job-1' },
      { ipAddress: '10.0.0.5', port: 700, jobId: 'job-1' },
    ]);
  });

  it('throws on a bad port before pinging', async () => {
    const h = harness();
    await expect(new SOLService('job-1', h.deps).monitorSession({ ...base, port: 'abc' })).rejects.toThrow(
      new TypeError("invalid literal for int() with base 10: 'abc'"),
    );
    expect(h.pings).toEqual([]);
  });

  it('throws on non-iterable keyword lists before pinging', async () => {
    const h = harness();
    const service = new SOLService('job-1', h.deps);
    await expect(service.monitorSession({ ...base, passStrings: 5 })).rejects.toThrow(
      new TypeError("'number' object is not iterable"),
    );
    await expect(service.monitorSession({ ...base, failStrings: {} })).rejects.toThrow(
      new TypeError("'object' object is not iterable"),
    );
    expect(h.pings).toEqual([]);
  });

  it.each([
    ['default pass', {}, 'host login:', true, 'Pass condition detected'],
    ['default fail timeout', {}, 'boot timeout', false, 'Fail condition detected'],
    ['default fail grub', {}, 'grub> ', false, 'Fail condition detected'],
    ['string pass list splits into characters', { passStrings: 'q' }, 'aqz', true, 'Pass condition detected'],
    ['null lists use defaults', { passStrings: null, failStrings: null }, 'x login:', true, 'Pass condition detected'],
    ['non-strings are dropped', { passStrings: [5, ' ok'], failStrings: [] }, 'is ok', true, 'Pass condition detected'],
    [
      'custom fail list replaces defaults',
      { failStrings: ['panic'] },
      'kernel panic',
      false,
      'Fail condition detected',
    ],
  ])('%s', async (_name, lists, text, detected, logLine) => {
    const h = harness({ streamFactory: () => textStream([text]) });
    const result = await new SOLService('job-1', h.deps).monitorSession({ ...base, ...lists });
    expect(result).toEqual({ detected, log_count: 1 });
    expect(h.lines.info).toContain(logLine);
  });

  it('times out on an empty chunk after the coerced timeout', async () => {
    const h = harness({ streamFactory: () => bufferStream([Buffer.alloc(0), Buffer.from('never', 'utf8')]) });
    const result = await new SOLService('job-1', h.deps).monitorSession({ ...base, timeout: -1 });
    expect(result).toEqual({ detected: false, log_count: 0 });
    expect(h.lines.warning).toEqual(['SOL session timed out']);
  });

  it('flushes to the plan log key with the TTL and cleans control characters', async () => {
    const h = harness({ streamFactory: () => textStream([`one\n${ESC}[1mtwo\b\bwo\0\n  \n`, 'tail']) });
    const result = await new SOLService('job-1', h.deps).monitorSession(base);
    expect(result).toEqual({ detected: false, log_count: 3 });
    expect(h.rpush.map((c) => c.key)).toEqual(['sol:logs:plan-1']);
    expect(h.rpush.map((c) => c.jobId)).toEqual(['job-1']);
    expect(messagesOf(h.rpush[0]?.values ?? [])).toEqual([
      'BEGIN LOG COLLECTION',
      'one',
      'two',
      'tail',
      'END LOG COLLECTION',
    ]);
    for (const ts of timestampsOf(h.rpush[0]?.values ?? [])) {
      expect(ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{6})?$/);
    }
    expect(h.expire).toEqual([{ key: 'sol:logs:plan-1', seconds: 86400, jobId: 'job-1' }]);
  });

  it('flushes once the batch reaches fifty entries', async () => {
    const lines49 = Array.from({ length: 49 }, (_, i) => `l${i}\n`).join('');
    const lines48 = Array.from({ length: 48 }, (_, i) => `l${i}\n`).join('');
    const h49 = harness({ streamFactory: () => textStream([lines49]) });
    await new SOLService('job-1', h49.deps).monitorSession(base);
    expect(h49.rpush.map((c) => c.values.length)).toEqual([50, 1]);
    const h48 = harness({ streamFactory: () => textStream([lines48]) });
    await new SOLService('job-1', h48.deps).monitorSession(base);
    expect(h48.rpush.map((c) => c.values.length)).toEqual([50]);
  });

  it('flushes once five seconds pass since the last flush', async () => {
    const at5 = harness({ streamFactory: () => textStream(['a\n']), nowFn: sequenceClock([0, 0, 0, 5]) });
    await new SOLService('job-1', at5.deps).monitorSession(base);
    expect(at5.rpush.map((c) => messagesOf(c.values))).toEqual([['BEGIN LOG COLLECTION', 'a'], ['END LOG COLLECTION']]);
    const before5 = harness({ streamFactory: () => textStream(['a\n']), nowFn: sequenceClock([0, 0, 0, 4.999]) });
    await new SOLService('job-1', before5.deps).monitorSession(base);
    expect(before5.rpush.map((c) => c.values.length)).toEqual([3]);
  });
});

describe('SOLService.scanStream results', () => {
  it('counts lines across chunks and rounds times to milliseconds', async () => {
    const h = harness({ nowFn: sequenceClock([0, 0.1, 0.1, 0.2, 1.23456, 2.0004]) });
    const result = await new SOLService('job-1', h.deps).scanStream({
      tokens: ['TOKEN'],
      stream: textStream(['a\nb\n', 'c\nTOKEN\n']),
      timeout: 5,
    });
    expect(result).toEqual({
      matches: [{ token: 'TOKEN', at_seconds: 1.235 }],
      lines_seen: 4,
      duration_seconds: 2,
      error: null,
    });
  });

  it('orders matches by position then token text', async () => {
    const h = harness();
    const result = await new SOLService('job-1', h.deps).scanStream({
      tokens: ['zz', 'abc', 'ab'],
      stream: textStream(['x zz abc\n']),
      timeout: 5,
    });
    expect(result).toEqual({
      matches: [
        { token: 'zz', at_seconds: 0 },
        { token: 'ab', at_seconds: 0 },
        { token: 'abc', at_seconds: 0 },
      ],
      lines_seen: 1,
      duration_seconds: 0,
      error: null,
    });
  });

  it('keeps a code-point tail long enough to match a token split after truncation', async () => {
    const h = harness();
    const result = await new SOLService('job-1', h.deps).scanStream({
      tokens: ['END!'],
      stream: textStream(['\u{1f600}'.repeat(20), 'x\u{1f600}EN', 'D!\n']),
      timeout: 5,
    });
    expect(result).toEqual({
      matches: [{ token: 'END!', at_seconds: 0 }],
      lines_seen: 1,
      duration_seconds: 0,
      error: null,
    });
  });

  it('matches a multi-code-point token split across chunks after truncation', async () => {
    const h = harness();
    const result = await new SOLService('job-1', h.deps).scanStream({
      tokens: ['\u{1f600}\u{1f601}'],
      stream: textStream(['y'.repeat(30), '\u{1f600}', '\u{1f601}']),
      timeout: 5,
    });
    expect(result).toEqual({
      matches: [{ token: '\u{1f600}\u{1f601}', at_seconds: 0 }],
      lines_seen: 0,
      duration_seconds: 0,
      error: null,
    });
  });

  it('stops before the first chunk once the timeout is exceeded', async () => {
    const h = harness({ nowFn: sequenceClock([0, 10, 10.00049]) });
    const result = await new SOLService('job-1', h.deps).scanStream({
      tokens: ['TOKEN'],
      stream: textStream(['TOKEN\n']),
      timeout: 5,
    });
    expect(result).toEqual({ matches: [], lines_seen: 0, duration_seconds: 10, error: null });
  });

  it('reports a stream error with the lines already counted', async () => {
    const h = harness();
    const result = await new SOLService('job-1', h.deps).scanStream({
      tokens: ['TOKEN'],
      stream: failingStream(),
      timeout: 5,
    });
    expect(result).toEqual({ matches: [], lines_seen: 1, duration_seconds: 0, error: 'stream broke' });
  });

  it('never matches with no tokens', async () => {
    const h = harness();
    const result = await new SOLService('job-1', h.deps).scanStream({
      tokens: [],
      stream: textStream(['a\n', 'b']),
      timeout: 5,
    });
    expect(result).toEqual({ matches: [], lines_seen: 1, duration_seconds: 0, error: null });
  });
});

describe('SOLService.probeForTokens coercion', () => {
  const base = { ipAddress: '10.0.0.5', username: 'admin', password: 'pw', tokens: ['TOKEN'] };

  it.each([
    ['letters', 'abc', 'string'],
    ['empty string', '', 'string'],
    ['NaN', Number.NaN, 'number'],
  ])('rejects a %s timeout as a probe error', async (_name, timeout, received) => {
    const h = harness({ streamFactory: () => textStream(['TOKEN']) });
    const result = await new SOLService('job-1', h.deps).probeForTokens({ ...base, timeout });
    const message = `probeForTokens: timeout must be a finite number or numeric string; received ${received}`;
    expect(result).toEqual({ matches: [], lines_seen: 0, duration_seconds: 0, error: message });
    expect(h.lines.warning).toEqual([`SOL token probe error: ${message}`]);
  });

  it('accepts a numeric string timeout', async () => {
    const h = harness({ streamFactory: () => textStream(['xx TOKEN\n']) });
    const result = await new SOLService('job-1', h.deps).probeForTokens({ ...base, timeout: ' 2.5 ' });
    expect(result).toEqual({
      matches: [{ token: 'TOKEN', at_seconds: 0 }],
      lines_seen: 1,
      duration_seconds: 0,
      error: null,
    });
    expect(h.lines.info).toEqual([
      'Starting SOL token probe for 10.0.0.5 (1 tokens, timeout= 2.5 s)',
      'Deactivating existing SOL session',
      'Deactivating existing SOL session',
      'SOL token probe complete for 10.0.0.5: 1 matches',
    ]);
  });

  it('surfaces a bad port through the scan result', async () => {
    const h = harness({ streamFactory: () => textStream(['TOKEN']) });
    const result = await new SOLService('job-1', h.deps).probeForTokens({ ...base, timeout: 5, port: 'abc' });
    const message = "invalid literal for int() with base 10: 'abc'";
    expect(result).toEqual({ matches: [], lines_seen: 0, duration_seconds: 0, error: message });
    expect(h.lines.warning).toEqual([
      `SOL deactivation error (non-fatal): ${message}`,
      `SOL deactivation error (non-fatal): ${message}`,
    ]);
  });

  it('uses the stream factory with the coerced port', async () => {
    const seen: IPMIDevice[] = [];
    const factory = vi.fn((device: IPMIDevice) => {
      seen.push(device);
      return textStream(['TOKEN']);
    });
    const h = harness({ streamFactory: factory });
    await new SOLService('job-1', h.deps).probeForTokens({ ...base, timeout: 5, port: '625', deviceId: 'dev-9' });
    expect(seen).toEqual([
      { ip: '10.0.0.5', username: 'admin', password: 'pw', port: 625, cipher: '3', jobId: 'job-1' },
    ]);
    expect(h.cipherDeviceIds).toEqual(['dev-9', 'dev-9', 'dev-9']);
  });
});

describe('decodeUtf8Ignore four-byte minimum code point', () => {
  it('drops overlong four-byte sequences below U+10000', () => {
    expect(decodeUtf8Ignore(Buffer.from([0xf0, 0x8f, 0xbf, 0xbf]))).toBe('');
    expect(decodeUtf8Ignore(Buffer.from([0xf0, 0x80, 0x80, 0x80]))).toBe('');
    expect(decodeUtf8Ignore(Buffer.from([0xf0, 0x8f, 0xbf, 0xbf, 0x41]))).toBe('A');
    expect(decodeUtf8Ignore(Buffer.from([0xf0, 0x80, 0xa0, 0x80, 0x42]))).toBe('B');
  });

  it('keeps the first four-byte code point U+10000', () => {
    expect(decodeUtf8Ignore(Buffer.from([0xf0, 0x90, 0x80, 0x80]))).toBe('\u{10000}');
  });

  it('keeps the three-byte boundary at U+0800 and drops the overlong U+07FF', () => {
    expect(decodeUtf8Ignore(Buffer.from([0xe0, 0xa0, 0x80]))).toBe('\u0800');
    expect(decodeUtf8Ignore(Buffer.from([0xe0, 0x9f, 0xbf]))).toBe('');
  });
});

describe('SOLService.probeForTokens keeps the buffer tail when trimming', () => {
  const base = { ipAddress: '10.0.0.5', username: 'admin', password: 'pw', timeout: 5 };

  it('detects a token split across the trim boundary after non-BMP text', async () => {
    const h = harness({ streamFactory: () => textStream(['\u{1f600}'.repeat(19) + 'E', 'ND!\n']) });
    const result = await new SOLService('job-1', h.deps).probeForTokens({ ...base, tokens: ['END!'] });
    expect(result).toEqual({
      matches: [{ token: 'END!', at_seconds: 0 }],
      lines_seen: 1,
      duration_seconds: 0,
      error: null,
    });
  });

  it('detects a token whose start arrives after a long prefix', async () => {
    const h = harness({ streamFactory: () => textStream(['y'.repeat(30) + 'EN', 'D!']) });
    const result = await new SOLService('job-1', h.deps).probeForTokens({ ...base, tokens: ['END!'] });
    expect(result).toEqual({
      matches: [{ token: 'END!', at_seconds: 0 }],
      lines_seen: 0,
      duration_seconds: 0,
      error: null,
    });
  });

  it('detects a non-BMP token whose first character sits at the trim boundary', async () => {
    const h = harness({ streamFactory: () => textStream(['z'.repeat(20) + '\u{1f600}', '\u{1f601}']) });
    const result = await new SOLService('job-1', h.deps).probeForTokens({ ...base, tokens: ['\u{1f600}\u{1f601}'] });
    expect(result).toEqual({
      matches: [{ token: '\u{1f600}\u{1f601}', at_seconds: 0 }],
      lines_seen: 0,
      duration_seconds: 0,
      error: null,
    });
  });

  it('does not match text that was trimmed away from the head', async () => {
    const h = harness({ streamFactory: () => textStream(['END' + 'w'.repeat(30), '!\n']) });
    const result = await new SOLService('job-1', h.deps).probeForTokens({ ...base, tokens: ['END!'] });
    expect(result).toEqual({ matches: [], lines_seen: 1, duration_seconds: 0, error: null });
  });
});

describe('SOLService.scanStream counts consecutive newlines', () => {
  it.each([
    ['newlines between text', ['a\n\n\nb'], 3],
    ['a chunk of only newlines', ['\n\n'], 2],
    ['text then a newline-only chunk', ['a\n\n\nb', '\n\n'], 5],
    ['leading and trailing newlines', ['\n\nx\n\n\n'], 5],
  ])('%s', async (_name, chunks, expected) => {
    const h = harness();
    const result = await new SOLService('job-1', h.deps).scanStream({
      tokens: ['NOPE'],
      stream: textStream(chunks),
      timeout: 5,
    });
    expect(result).toEqual({ matches: [], lines_seen: expected, duration_seconds: 0, error: null });
  });
});
