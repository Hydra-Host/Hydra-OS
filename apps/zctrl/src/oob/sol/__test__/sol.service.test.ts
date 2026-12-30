import { describe, expect, it, vi } from 'vitest';

import { IPMIValidationError } from '../../ipmi/validation.js';
import { SOLService, solLogKey, type SOLServiceDeps } from '../sol.service.js';
import type { IPMIDevice, IPMIResult, SolLogger, SolStream } from '../sol.types.js';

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

function noopLogger(): SolLogger {
  return {
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
}

async function* emptyStream(): SolStream {}

function makeDeps(overrides: Partial<SOLServiceDeps> = {}): SOLServiceDeps {
  return {
    cache: { rpush: vi.fn().mockResolvedValue(1), expire: vi.fn().mockResolvedValue(true) },
    getCipher: vi.fn().mockResolvedValue('3'),
    solDeactivateFn: vi.fn().mockResolvedValue(okResult()),
    pingFn: vi.fn().mockResolvedValue({ result: 'success', response: 'ok' }),
    streamFactory: vi.fn(() => emptyStream()),
    logger: noopLogger(),
    ...overrides,
  };
}

async function* streamOf(chunks: readonly string[]): SolStream {
  for (const chunk of chunks) {
    yield Buffer.from(chunk, 'utf8');
  }
}

function parseEntry(raw: string): { timestamp: string; message: string } {
  return JSON.parse(raw) as { timestamp: string; message: string };
}

describe('solLogKey', () => {
  it('builds the redis key', () => {
    expect(solLogKey('plan-9')).toBe('sol:logs:plan-9');
  });
});

describe('SOLService.scanStream', () => {
  it('matches the first token in stream order and stops', async () => {
    const service = new SOLService('job-1', makeDeps());
    const result = await service.scanStream({
      tokens: ['##TOK_A##', '##TOK_B##'],
      stream: streamOf(['noise\n', 'xx ##TOK_B## yy ##TOK_A## zz\n']),
      timeout: 5,
    });

    const matches = result['matches'] as { token: string }[];
    expect(matches.map((m) => m.token)).toEqual(['##TOK_B##', '##TOK_A##']);
    expect(result['lines_seen']).toBe(2);
    expect(result['error']).toBeNull();
  });

  it('matches tokens straddling chunk boundaries', async () => {
    const service = new SOLService('job-1', makeDeps());
    const result = await service.scanStream({
      tokens: ['##SPLIT_TOKEN##'],
      stream: streamOf(['prefix ##SPLIT_', 'TOKEN## suffix']),
      timeout: 5,
    });

    const matches = result['matches'] as { token: string }[];
    expect(matches).toHaveLength(1);
  });

  it('signals ready once when the sol session banner arrives across chunks', async () => {
    const service = new SOLService('job-1', makeDeps());
    const onReady = vi.fn();
    await service.scanStream({
      tokens: ['##NOPE##'],
      stream: streamOf(['Info: cipher suites\n[SOL Session ', 'operational.  Use ~? for help]\n', 'login: \n']),
      timeout: 5,
      onReady,
    });
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it('signals ready on the raw-mode error ipmitool prints when its stdin is a pipe', async () => {
    const service = new SOLService('job-1', makeDeps());
    const onReady = vi.fn();
    await service.scanStream({
      tokens: ['##NOPE##'],
      stream: streamOf(['tcgetattr: Inappropriate ioctl for device\n', 'tcgetattr: again\n']),
      timeout: 5,
      onReady,
    });
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it('never signals ready without the sol session banner', async () => {
    const service = new SOLService('job-1', makeDeps());
    const onReady = vi.fn();
    await service.scanStream({ tokens: ['##NOPE##'], stream: streamOf(['a\n', 'b\n']), timeout: 5, onReady });
    expect(onReady).not.toHaveBeenCalled();
  });

  it('returns no matches when the stream ends quietly', async () => {
    const service = new SOLService('job-1', makeDeps());
    const result = await service.scanStream({
      tokens: ['##NOPE##'],
      stream: streamOf(['a\n', 'b\n']),
      timeout: 5,
    });
    expect(result['matches']).toEqual([]);
    expect(result['lines_seen']).toBe(2);
  });

  it('captures stream exceptions in the error field', async () => {
    async function* exploding(): SolStream {
      yield Buffer.from('ok\n', 'utf8');
      throw new Error('stream died');
    }
    const service = new SOLService('job-1', makeDeps());
    const result = await service.scanStream({
      tokens: ['##X##'],
      stream: exploding(),
      timeout: 5,
    });
    expect(String(result['error'])).toContain('stream died');
  });

  it('stops scanning once the caller aborts so the sol session is released before its own timeout', async () => {
    const controller = new AbortController();
    const markers: string[] = [];
    let yielded = 0;
    let yieldedAfterAbort = 0;
    async function* idle(): SolStream {
      while (yielded < 50) {
        yielded += 1;
        if (controller.signal.aborted) yieldedAfterAbort += 1;
        yield Buffer.alloc(0);
        if (yielded === 2) controller.abort();
      }
      markers.push('ran-past-abort');
    }
    const service = new SOLService('job-1', makeDeps());

    const result = await service.scanStream({
      tokens: ['##TOK##'],
      stream: idle(),
      timeout: 600,
      signal: controller.signal,
    });

    expect(result['matches']).toEqual([]);
    expect(yieldedAfterAbort).toBeLessThanOrEqual(1);
    expect(markers).toEqual([]);
  });
});

describe('SOLService.probeForTokens', () => {
  it('deactivates before and after scanning', async () => {
    const order: string[] = [];
    const solDeactivateFn = vi.fn(async () => {
      order.push('deactivate');
      return okResult();
    });
    const streamFactory = vi.fn((_device: IPMIDevice): SolStream => {
      order.push('stream');
      return streamOf(['hello ##TOK## world\n']);
    });
    const service = new SOLService('job-1', makeDeps({ solDeactivateFn, streamFactory }));

    const result = await service.probeForTokens({
      ipAddress: '10.0.0.9',
      username: 'admin',
      password: 'secret',
      tokens: ['##TOK##'],
      timeout: 5,
    });

    expect(order).toEqual(['deactivate', 'stream', 'deactivate']);
    const matches = result['matches'] as { token: string }[];
    expect(matches.map((m) => m.token)).toEqual(['##TOK##']);
  });

  it('forwards onReady to the scan so the caller learns when the sol session opened', async () => {
    const streamFactory = vi.fn(
      (_device: IPMIDevice): SolStream => streamOf(['[SOL Session ', 'operational.  Use ~? for help]\n']),
    );
    const service = new SOLService('job-1', makeDeps({ streamFactory }));
    const onReady = vi.fn();

    await service.probeForTokens({
      ipAddress: '10.0.0.9',
      username: 'admin',
      password: 'secret',
      tokens: ['##TOK##'],
      timeout: 5,
      onReady,
    });

    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it('returns an error envelope carrying the underlying error message when the stream factory throws during setup', async () => {
    const getCipher = vi.fn().mockRejectedValue(new Error('cipher probe failed'));
    const service = new SOLService('job-1', makeDeps({ getCipher }));

    const result = await service.probeForTokens({
      ipAddress: '10.0.0.9',
      username: 'admin',
      password: 'secret',
      tokens: ['##TOK##'],
      timeout: 5,
    });

    expect(result['matches']).toEqual([]);
    expect(result['error']).toBe('cipher probe failed');
  });

  it('closes the stream and deactivates the sol session when the caller aborts mid-probe', async () => {
    const controller = new AbortController();
    const order: string[] = [];
    const solDeactivateFn = vi.fn(async () => {
      order.push('deactivate');
      return okResult();
    });
    async function* idle(): SolStream {
      try {
        for (let chunk = 1; chunk <= 50; chunk += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          yield Buffer.alloc(0);
          if (chunk === 2) controller.abort();
        }
        order.push('ran-past-abort');
      } finally {
        order.push('stream-closed');
      }
    }
    const streamFactory = vi.fn((_device: IPMIDevice): SolStream => idle());
    const service = new SOLService('job-1', makeDeps({ solDeactivateFn, streamFactory }));

    const result = await service.probeForTokens({
      ipAddress: '10.0.0.9',
      username: 'admin',
      password: 'secret',
      tokens: ['##TOK##'],
      timeout: 600,
      signal: controller.signal,
    });

    expect(result['matches']).toEqual([]);
    expect(order).not.toContain('ran-past-abort');
    expect(order.slice(-2)).toEqual(['stream-closed', 'deactivate']);
  });
});

describe('SOLService.deactivateSession', () => {
  it('reports success even when no session existed', async () => {
    const service = new SOLService('job-1', makeDeps());
    expect(await service.deactivateSession({ ipAddress: '10.0.0.9', username: 'a', password: 'b' })).toEqual({
      deactivated: true,
    });
  });

  it('reports failure on exception', async () => {
    const solDeactivateFn = vi.fn().mockRejectedValue(new Error('bmc gone'));
    const service = new SOLService('job-1', makeDeps({ solDeactivateFn }));
    const result = await service.deactivateSession({
      ipAddress: '10.0.0.9',
      username: 'a',
      password: 'b',
    });
    expect(result['deactivated']).toBe(false);
    expect(String(result['error'])).toContain('bmc gone');
  });
});

describe('SOLService.monitorSession', () => {
  const SESSION_ARGS = {
    planId: 'plan-1',
    ipAddress: '10.0.0.9',
    username: 'admin',
    password: 'secret',
  };

  it('skips the session when the BMC is unreachable', async () => {
    const pingFn = vi.fn().mockResolvedValue({ result: 'failure', response: 'no' });
    const streamFactory = vi.fn();
    const service = new SOLService('job-1', makeDeps({ pingFn, streamFactory }));

    const result = await service.monitorSession(SESSION_ARGS);

    expect(result).toEqual({
      detected: false,
      log_count: 0,
      skipped: true,
      reason: 'BMC unreachable',
    });
    expect(streamFactory).not.toHaveBeenCalled();
  });

  it('detects the pass condition and flushes logs', async () => {
    const rpush = vi.fn().mockResolvedValue(1);
    const expire = vi.fn().mockResolvedValue(true);
    const streamFactory = (): SolStream => streamOf(['boot line one\nboot line two\n', 'ubuntu login: ']);
    const service = new SOLService('job-1', makeDeps({ cache: { rpush, expire }, streamFactory }));

    const result = await service.monitorSession(SESSION_ARGS);

    expect(result['detected']).toBe(true);
    expect(result['log_count']).toBe(3);
    const allEntries = rpush.mock.calls.flatMap((call) => (call[1] as string[]).map((raw) => parseEntry(raw)));
    const messages = allEntries.map((e) => e.message);
    expect(messages[0]).toBe('BEGIN LOG COLLECTION');
    expect(messages).toContain('boot line one');
    expect(messages).toContain('boot line two');
    expect(messages[messages.length - 1]).toBe('END LOG COLLECTION');
    expect(rpush.mock.calls.every((call) => call[0] === 'sol:logs:plan-1')).toBe(true);
  });

  it('tags each console line with the sol-logs app class in the job log', async () => {
    const logger = noopLogger();
    const streamFactory = (): SolStream => streamOf(['boot line one\n', ' login: ']);
    const service = new SOLService('job-1', makeDeps({ streamFactory, logger }));

    await service.monitorSession(SESSION_ARGS);

    expect(logger.info).toHaveBeenCalledWith('boot line one', { jobId: 'job-1', appClassName: 'sol-logs' });
  });

  it('masks secret-shaped console text before it reaches the redis log, the job log and telemetry', async () => {
    const rpush = vi.fn().mockResolvedValue(1);
    const logger = noopLogger();
    const streamFactory = (): SolStream =>
      streamOf(['boot line one\nPW=hunter2-marker\n', 'rootpw --plaintext hunter2-marker']);
    const service = new SOLService(
      'job-1',
      makeDeps({ cache: { rpush, expire: vi.fn().mockResolvedValue(true) }, streamFactory, logger }),
    );

    await service.monitorSession({ ...SESSION_ARGS, timeout: 0 });

    const persisted = rpush.mock.calls.flatMap((call) => (call[1] as string[]).map((raw) => parseEntry(raw).message));
    const logged = vi.mocked(logger.info).mock.calls.map((call) => call[0]);
    expect(persisted).toEqual([
      'BEGIN LOG COLLECTION',
      'boot line one',
      'PW=***',
      'rootpw --plaintext ***',
      'END LOG COLLECTION',
    ]);
    expect(logged).toContain('PW=***');
    expect([...persisted, ...logged].some((message) => message.includes('hunter2-marker'))).toBe(false);
  });

  it('detects the fail condition', async () => {
    const streamFactory = (): SolStream => streamOf(['grub> ']);
    const service = new SOLService('job-1', makeDeps({ streamFactory }));

    const result = await service.monitorSession(SESSION_ARGS);

    expect(result['detected']).toBe(false);
  });

  it('filters the SOL banner line from logs', async () => {
    const rpush = vi.fn().mockResolvedValue(1);
    const streamFactory = (): SolStream =>
      streamOf(['[SOL Session operational.  Use ~? for help]\nreal line\n login: ']);
    const service = new SOLService(
      'job-1',
      makeDeps({ cache: { rpush, expire: vi.fn().mockResolvedValue(true) }, streamFactory }),
    );

    const result = await service.monitorSession(SESSION_ARGS);

    expect(result['log_count']).toBe(2);
    const allEntries = rpush.mock.calls.flatMap((call) => (call[1] as string[]).map((raw) => parseEntry(raw)));
    expect(allEntries.some((e) => e.message.includes('SOL Session operational'))).toBe(false);
  });

  it('times out when only idle chunks arrive', async () => {
    async function* idleStream(): SolStream {
      yield Buffer.from('partial', 'utf8');
      for (;;) {
        yield Buffer.alloc(0);
      }
    }
    const service = new SOLService('job-1', makeDeps({ streamFactory: () => idleStream() }));

    const result = await service.monitorSession({ ...SESSION_ARGS, timeout: 0 });

    expect(result['detected']).toBe(false);
    expect(result['log_count']).toBe(1);
  });

  describe('long console lines', () => {
    const LIMIT = 8192;

    async function runStream(chunks: readonly string[]): Promise<{
      persisted: string[];
      logged: string[];
      infos: string[];
      detected: unknown;
    }> {
      const rpush = vi.fn().mockResolvedValue(1);
      const logger = noopLogger();
      const service = new SOLService(
        'job-1',
        makeDeps({
          cache: { rpush, expire: vi.fn().mockResolvedValue(true) },
          streamFactory: () => streamOf(chunks),
          logger,
        }),
      );
      const result = await service.monitorSession({ ...SESSION_ARGS, timeout: 0 });
      const persisted = rpush.mock.calls.flatMap((call) => (call[1] as string[]).map((raw) => parseEntry(raw).message));
      const sol = vi.mocked(logger.info).mock.calls.filter((call) => call[1]?.appClassName === 'sol-logs');
      const infos = vi
        .mocked(logger.info)
        .mock.calls.filter((call) => call[1]?.appClassName !== 'sol-logs')
        .map((call) => call[0]);
      return { persisted, logged: sol.map((call) => call[0]), infos, detected: result['detected'] };
    }

    it('splits an unbroken line that ends with a newline into pieces within the limit', async () => {
      const { persisted, logged } = await runStream([`${'token'.repeat(52_000)}\n`, 'after\n']);

      const pieces = persisted.filter((m) => m !== 'BEGIN LOG COLLECTION' && m !== 'END LOG COLLECTION');
      expect(pieces.every((m) => m.length <= LIMIT)).toBe(true);
      expect(logged.every((m) => m.length <= LIMIT)).toBe(true);
      expect(pieces).toHaveLength(Math.ceil(260_000 / LIMIT) + 1);
      expect(pieces.slice(0, -1).join('')).toContain('tokentoken');
      expect(pieces[pieces.length - 1]).toBe('after');
    });

    it('splits a long line that arrives in chunks and never ends with a newline', async () => {
      const chunk = 'token'.repeat(8000);
      const { persisted, logged } = await runStream([chunk, chunk, chunk, chunk, chunk, chunk]);

      const pieces = persisted.filter((m) => m !== 'BEGIN LOG COLLECTION' && m !== 'END LOG COLLECTION');
      expect(pieces.length).toBeGreaterThan(1);
      expect(pieces.every((m) => m.length <= LIMIT)).toBe(true);
      expect(logged.every((m) => m.length <= LIMIT)).toBe(true);
      expect(pieces.join('')).toHaveLength(6 * chunk.length);
    });

    it('splits the remainder of a long line in the final flush', async () => {
      const { persisted } = await runStream([`${'x'.repeat(30_000)}`]);

      const pieces = persisted.filter((m) => m !== 'BEGIN LOG COLLECTION' && m !== 'END LOG COLLECTION');
      expect(pieces.map((m) => m.length)).toEqual([LIMIT, LIMIT, LIMIT, 30_000 - 3 * LIMIT]);
    });

    it('cuts at whitespace so a key and its value stay in one piece and the value is masked', async () => {
      const line = `${'a'.repeat(LIMIT - 12)} password=hunter2-marker ${'b'.repeat(100)}\n`;
      const { persisted, logged } = await runStream([line]);

      expect([...persisted, ...logged].some((m) => m.includes('hunter2-marker'))).toBe(false);
      expect(persisted.some((m) => m.startsWith('password=***'))).toBe(true);
    });

    const SPLIT_FORMS: readonly [string, string][] = [
      ['a colon-separated assignment', 'password: S3cr3tMarker1'],
      ['a bearer credential', 'Bearer S3cr3tMarker2abcdef'],
      ['a kickstart root password', 'rootpw --plaintext S3cr3tMarker3'],
      ['an assignment with an escape sequence before the value', 'password=\u001b[0m S3cr3tMarker6'],
      ['a label with a bold escape before the value', 'Password:\u001b[1m S3cr3tMarker7'],
      ['an assignment with backspaces before the value', 'password=X \b\bS3cr3tMarker8'],
      ['a quoted JSON value with interior spaces', '"password": "S3cr3tMarker10 horse S3cr3tMarker11 staple"'],
      ['a double-quoted assignment with interior spaces', 'password="S3cr3tMarker12 horse S3cr3tMarker13 staple"'],
      ['a single-quoted assignment with interior spaces', "pwd='S3cr3tMarker14 horse S3cr3tMarker15 staple'"],
      ['a one-line private key', `"-----BEGIN ${'PRIVATE'} KEY-----\\nS3cr3tMarker5\\n-----END PRIVATE KEY-----"`],
    ];

    it.each(SPLIT_FORMS)('keeps %s whole across the cut so its value is masked', async (_name, form) => {
      for (let lead = LIMIT - 60; lead < LIMIT; lead += 1) {
        const { persisted, logged } = await runStream([`${'a'.repeat(lead)} ${form} ${'b'.repeat(100)}\n`]);

        expect([...persisted, ...logged].some((m) => m.includes('S3cr3tMarker'))).toBe(false);
      }
    });

    it('keeps a short value in compact JSON with no whitespace whole across the cut', async () => {
      for (let lead = LIMIT - 60; lead < LIMIT + 10; lead += 1) {
        const line = `{"blob":"${'x'.repeat(lead - 9)}","password":"S3cr3tMarker9","z":"${'y'.repeat(300)}"}\n`;
        const { persisted, logged } = await runStream([line]);

        expect([...persisted, ...logged].some((m) => m.includes('S3cr3tMarker'))).toBe(false);
      }
    });

    it('detects a pass string inside a piece that is cut off a long line', async () => {
      const { infos, detected } = await runStream(['a'.repeat(8000), ` host login: ${'b'.repeat(300)}`]);

      expect(detected).toBe(true);
      expect(infos).toContain('Pass condition detected');
    });

    it('detects a fail string inside a piece that is cut off a long carriage-return run', async () => {
      const { infos, detected } = await runStream(['x\r'.repeat(4050), `dhcp timeout\r${'y\r'.repeat(200)}`]);

      expect(detected).toBe(false);
      expect(infos).toContain('Fail condition detected');
    });

    it('detects a pass string that straddles the cut between two pieces', async () => {
      const { infos, detected } = await runStream([`${'a'.repeat(LIMIT - 3)} login:${'b'.repeat(300)}`]);

      expect(detected).toBe(true);
      expect(infos).toContain('Pass condition detected');
    });

    it('does not cut between the two halves of a surrogate pair', async () => {
      const line = `${'a'.repeat(LIMIT - 1)}\u{1F600}${'b'.repeat(50)}\n`;
      const { persisted } = await runStream([line]);

      const pieces = persisted.filter((m) => m !== 'BEGIN LOG COLLECTION' && m !== 'END LOG COLLECTION');
      expect(pieces).toHaveLength(2);
      expect(pieces[0]).toBe('a'.repeat(LIMIT - 1));
      expect(pieces[1]).toBe(`\u{1F600}${'b'.repeat(50)}`);
    });

    const LONG_VALUE_FORMS: readonly [string, string][] = [
      ['an assignment', 'password='],
      ['a bearer credential', 'Authorization: Bearer '],
      ['a user data assignment', 'user_data='],
    ];

    it.each(LONG_VALUE_FORMS)(
      'masks the rest of the line when %s has a value longer than the cut window',
      async (_name, key) => {
        const line = `${'a'.repeat(LIMIT - 1000)} ${key}${'Q'.repeat(3000)}S3cr3tMarker tail\n`;
        const { persisted, logged } = await runStream([line, 'after\n']);

        const stored = [...persisted, ...logged];
        expect(stored.some((m) => m.includes('QQQQ') || m.includes('S3cr3tMarker'))).toBe(false);
        expect(persisted.some((m) => m.endsWith('***'))).toBe(true);
        expect(persisted).toContain('after');
      },
    );

    it.each([
      ['a double-quoted assignment', 'password="'],
      ['a quoted JSON value', '"password": "'],
      ['a single-quoted assignment', "pwd='"],
    ])('masks the rest of the line when %s with interior spaces is longer than the cut window', async (_name, key) => {
      const words = Array.from({ length: 150 }, (_, i) => `word${i}`).join(' ');
      const line = `${'a'.repeat(LIMIT - 1000)} ${key}${words} S3cr3tMarker" tail\n`;
      const { persisted, logged } = await runStream([line, 'after\n']);

      expect([...persisted, ...logged].some((m) => /word\d|S3cr3tMarker/.test(m))).toBe(false);
      expect(persisted).toContain('after');
    });

    it('masks a value of 20000 characters that arrives in chunks without a newline', async () => {
      const value = `${'Q'.repeat(19_990)}S3cr3tMarker`;
      const { persisted, logged } = await runStream(['password=', value.slice(0, 7000), value.slice(7000)]);

      expect([...persisted, ...logged].some((m) => m.includes('QQQQ') || m.includes('S3cr3tMarker'))).toBe(false);
    });

    it('masks the rest of the line when the last-resort cut lands inside a value', async () => {
      const line = `${'a'.repeat(LIMIT - 257)} password=${'Q'.repeat(1000)}S3cr3tMarker tail\n`;
      const { persisted, logged } = await runStream([line]);

      expect([...persisted, ...logged].some((m) => m.includes('QQQQ') || m.includes('S3cr3tMarker'))).toBe(false);
    });

    const LOOKAHEAD_FORMS: readonly [string, string][] = [
      ['a piped password', `echo root:${'q'.repeat(400)}S3cr3tMarker | chpasswd`],
      ['a quoted piped password', 'echo "root:S3cr3tMarker two words S3cr3tMarker" | chpasswd'],
      ['a tool flag far from its command', `mysql ${'--opt=1 '.repeat(24)}-p S3cr3tMarker`],
      ['a debconf answer', 'd-i passwd/root-password password S3cr3tMarker one S3cr3tMarker'],
      ['a signed token', `eyJ${'h'.repeat(33)}.eyJ${'p'.repeat(900)}S3cr3tMarker.${'s'.repeat(80)}`],
    ];

    it.each(LOOKAHEAD_FORMS)('masks %s wherever the cut falls, whole or in small chunks', async (_name, form) => {
      const step = Math.ceil(form.length / 25);
      for (let lead = LIMIT - form.length - 10; lead < LIMIT; lead += step) {
        const line = `${'a'.repeat(lead)} ${form} ${'b'.repeat(100)}\n`;
        const head = line.slice(0, LIMIT - 200);
        const chunks = line.slice(LIMIT - 200).match(/[\s\S]{1,16}/g) ?? [];
        const whole = await runStream([line]);
        const streamed = await runStream([head, ...chunks]);

        const stored = [...whole.persisted, ...whole.logged, ...streamed.persisted, ...streamed.logged];
        expect(stored.some((m) => /S3cr3tMarker|qqqq|pppp/.test(m))).toBe(false);
      }
    }, 30_000);

    it.each([
      ['a password prompt', 'Enter new password for root:', 'S3cr3tMarker'],
      ['a first-boot banner', "set the following 'root' passwords", 'root:S3cr3tMarker'],
    ])('masks the answer on the next line when the cut falls near %s', async (_name, prompt, answer) => {
      for (let lead = LIMIT - prompt.length - 2; lead < LIMIT + 2; lead += 1) {
        const { persisted, logged } = await runStream([`${'a'.repeat(lead)} ${prompt}\n`, `${answer}\n`]);

        expect([...persisted, ...logged].some((m) => m.includes('S3cr3tMarker'))).toBe(false);
      }
    });

    it.each([
      ['a prompt', 'Enter new password for root:', `${'q '.repeat(4200)}S3cr3tMarker`],
      ['a first-boot banner', "set the following 'root' passwords", `root:${'q'.repeat(8300)}S3cr3tMarker`],
    ])('masks every piece of a long answer line after %s', async (_name, prompt, answer) => {
      const { persisted, logged } = await runStream([`${prompt}\n`, `${answer}\n`, 'after\n']);

      expect([...persisted, ...logged].some((m) => /S3cr3tMarker|qqqq|q q/.test(m))).toBe(false);
      expect(persisted).toContain('after');
    });

    it('keeps a line of exactly the limit whole', async () => {
      const { persisted } = await runStream([`${'y'.repeat(LIMIT)}\n`]);

      expect(persisted).toContain('y'.repeat(LIMIT));
    });
  });
});

describe('SOLService input validation', () => {
  const SESSION_ARGS = {
    planId: 'plan-1',
    ipAddress: '10.0.0.9',
    username: 'admin',
    password: 'secret',
  };

  it('rejects a malicious bmc_ip before building the ipmitool argv in monitorSession', async () => {
    const streamFactory = vi.fn();
    const service = new SOLService('job-1', makeDeps({ streamFactory }));

    await expect(service.monitorSession({ ...SESSION_ARGS, ipAddress: '10.0.0.9; rm -rf /' })).rejects.toThrow(
      IPMIValidationError,
    );
    expect(streamFactory).not.toHaveBeenCalled();
  });

  it('rejects a bmc_ip carrying an ipmitool flag in monitorSession', async () => {
    const streamFactory = vi.fn();
    const service = new SOLService('job-1', makeDeps({ streamFactory }));

    await expect(service.monitorSession({ ...SESSION_ARGS, ipAddress: '-oProxyCommand=evil' })).rejects.toThrow(
      IPMIValidationError,
    );
    expect(streamFactory).not.toHaveBeenCalled();
  });

  it('rejects a username with shell metacharacters in monitorSession', async () => {
    const streamFactory = vi.fn();
    const service = new SOLService('job-1', makeDeps({ streamFactory }));

    await expect(service.monitorSession({ ...SESSION_ARGS, username: 'admin;reboot' })).rejects.toThrow(
      IPMIValidationError,
    );
    expect(streamFactory).not.toHaveBeenCalled();
  });

  it('rejects a malicious bmc_ip in deactivateSession without invoking ipmitool', async () => {
    const solDeactivateFn = vi.fn();
    const service = new SOLService('job-1', makeDeps({ solDeactivateFn }));

    const result = await service.deactivateSession({
      ipAddress: '10.0.0.9; rm -rf /',
      username: 'admin',
      password: 'b',
    });

    expect(result['deactivated']).toBe(false);
    expect(String(result['error'])).toContain('Invalid IP');
    expect(solDeactivateFn).not.toHaveBeenCalled();
  });
});
