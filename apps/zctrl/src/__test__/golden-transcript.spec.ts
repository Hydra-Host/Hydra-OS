import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { afterEach, describe, expect, it } from 'vitest';

import { activeFakeClock, FakeClock, fakeClockSleep, installFakeClock, uninstallFakeClock } from './fake-clock.js';
import { GoldenBook, goldenMode, goldenStringify, GoldenTape, splitWindow } from './golden-transcript.js';
import { gunzipText, gzipText, stableStringify } from './load-corpus.js';

const RECORD = { RECORD_GOLDENS: '1' };

function tapeOf(steps: readonly (readonly [string, string, string, string | null])[]): GoldenTape {
  const tape = new GoldenTape();
  for (const [phase, method, path, ifMatch] of steps) {
    tape.phase(phase);
    tape.request({ method, path, ifMatch, contentType: 'application/json', body: null, status: 200, error: null, response: null });
  }
  return tape;
}

function described(tape: GoldenTape, writePhases: readonly string[]): string[] {
  return splitWindow(tape.entries, writePhases).entries.map((entry) =>
    entry.kind === 'request' ? `${entry.method} ${entry.path}` : entry.kind,
  );
}

describe('goldenMode', () => {
  it('verifies by default', () => {
    expect(goldenMode({})).toBe('verify');
  });

  it('records when RECORD_GOLDENS is 1 outside CI', () => {
    expect(goldenMode(RECORD)).toBe('record');
  });

  it('ignores RECORD_GOLDENS values other than 1', () => {
    expect(goldenMode({ RECORD_GOLDENS: 'true' })).toBe('verify');
  });

  it('refuses to record under CI=true', () => {
    expect(() => goldenMode({ RECORD_GOLDENS: '1', CI: 'true' })).toThrow('RECORD_GOLDENS=1 is refused under CI=true');
  });
});

describe('splitWindow', () => {
  it('opens at the ETag pre-GET of the first If-Match write and closes at the last write-phase entry', () => {
    const tape = tapeOf([
      ['discover', 'GET', '/redfish/v1', null],
      ['apply', 'GET', '/Bios', null],
      ['apply', 'PATCH', '/Bios/Settings', 'W/"1"'],
      ['apply', 'POST', '/Reset', null],
      ['apply', 'GET', '/Bios', null],
      ['verify', 'GET', '/Bios', null],
    ]);

    expect(described(tape, ['apply'])).toEqual(['GET /Bios', 'PATCH /Bios/Settings', 'POST /Reset', 'GET /Bios']);
    expect(splitWindow(tape.entries, ['apply']).readBudget).toEqual({ 'discover /redfish/v1': 1, 'verify /Bios': 1 });
  });

  it('keeps a read before a write without If-Match outside the window', () => {
    const tape = tapeOf([
      ['apply', 'GET', '/Bios', null],
      ['apply', 'PATCH', '/Bios/Settings', null],
    ]);

    expect(described(tape, ['apply'])).toEqual(['PATCH /Bios/Settings']);
    expect(splitWindow(tape.entries, ['apply']).readBudget).toEqual({ 'apply /Bios': 1 });
  });

  it('leaves the window empty when no write happens', () => {
    const tape = tapeOf([
      ['apply', 'GET', '/Bios', null],
      ['apply', 'GET', '/Bios', null],
    ]);

    expect(described(tape, ['apply'])).toEqual([]);
    expect(splitWindow(tape.entries, ['apply']).readBudget).toEqual({ 'apply /Bios': 2 });
  });

  it('opens at the first port call and keeps sleeps in order', () => {
    const clock = new FakeClock(0);
    const tape = new GoldenTape();
    clock.tape = tape;
    tape.phase('saga');
    tape.call('pingWithRetry', {}, true);
    void clock.sleep(4_000);
    tape.call('mcReset', { mode: 'cold' }, false);

    expect(described(tape, ['saga'])).toEqual(['call', 'sleep', 'call']);
  });

  it('keeps a sleep outside the window apart from the read budget', () => {
    const tape = new GoldenTape();
    tape.phase('discover');
    tape.sleep(1_000);

    expect(splitWindow(tape.entries, ['apply']).outsideWindow).toEqual([{ kind: 'sleep', phase: 'discover', ms: 1_000 }]);
  });
});

describe('goldenStringify', () => {
  it('writes sorted keys one per line and one compact array element per line', () => {
    const text = goldenStringify({
      version: 'stack.model.enable.baseline',
      entries: [{ phase: 'apply', kind: 'sleep', ms: 5 }, [2, 1]],
      missed: [],
      outcome: { ok: true, detail: null },
    });

    expect(text).toBe(
      [
        '{',
        '  "entries": [',
        '    {"kind":"sleep","ms":5,"phase":"apply"},',
        '    [2,1]',
        '  ],',
        '  "missed": [',
        '  ],',
        '  "outcome": {"detail":null,"ok":true},',
        '  "version": "stack.model.enable.baseline"',
        '}',
        '',
      ].join('\n'),
    );
  });

  it('parses to exactly the value stableStringify encodes for nested values', () => {
    const document = {
      version: 'nested.values',
      entries: [
        { response: { b: [[1, [2, { z: 1, a: 2 }]], []], a: 'line one\nline "two"' }, kind: 'request' },
        [
          ['a', 'b'],
          ['c\\d', '"quoted"'],
        ],
      ],
      outcome: { nested: { deeper: { list: [{ y: 1, x: [null, true] }] } }, text: 'tab\tand\r\nnewline' },
      skipped: undefined,
      count: 3,
    };
    const text = goldenStringify(document);

    expect(JSON.stringify(JSON.parse(text))).toBe(JSON.stringify(JSON.parse(stableStringify(document))));
    expect(text.split('\n')).toHaveLength(10);
  });
});

describe('GoldenBook', () => {
  let directory = '';

  afterEach(() => {
    if (directory !== '') rmSync(directory, { recursive: true, force: true });
    directory = '';
  });

  it('records a golden and its pin, then verifies the same document', () => {
    directory = mkdtempSync(join(tmpdir(), 'golden-book-'));
    const recorder = new GoldenBook(directory, RECORD);
    recorder.check('stack.model.enable.baseline', { entries: [1, 2], outcome: true });
    recorder.finish();
    const verifier = new GoldenBook(directory, {});
    verifier.check('stack.model.enable.baseline', { entries: [1, 2], outcome: true });

    expect(() => verifier.finish()).not.toThrow();
    expect(JSON.parse(readFileSync(join(directory, 'index.json'), 'utf8'))).toEqual([
      { name: 'stack.model.enable.baseline', sha256: expect.stringMatching(/^[0-9a-f]{64}$/), minVectors: { entries: 2 } },
    ]);
  });

  it('records the gzipped goldenStringify text and pins the sha256 of the decoded text', () => {
    directory = mkdtempSync(join(tmpdir(), 'golden-book-'));
    const recorder = new GoldenBook(directory, RECORD);
    recorder.check('stack.model.enable.baseline', { entries: [{ b: 1, a: 2 }], outcome: true });
    recorder.finish();
    const bytes = readFileSync(join(directory, 'stack.model.enable.baseline.json.gz'));
    const text = gunzipText(bytes);

    expect(text).toBe(
      goldenStringify({ entries: [{ b: 1, a: 2 }], outcome: true, version: 'stack.model.enable.baseline' }),
    );
    expect(bytes.equals(gzipText(text))).toBe(true);
    expect(JSON.parse(readFileSync(join(directory, 'index.json'), 'utf8'))).toEqual([
      {
        name: 'stack.model.enable.baseline',
        sha256: createHash('sha256').update(text).digest('hex'),
        minVectors: { entries: 1 },
      },
    ]);
  });

  it('fails verification when the document changes', () => {
    directory = mkdtempSync(join(tmpdir(), 'golden-book-'));
    const recorder = new GoldenBook(directory, RECORD);
    recorder.check('stack.model.enable.baseline', { entries: [1, 2], outcome: true });
    recorder.finish();

    expect(() => new GoldenBook(directory, {}).check('stack.model.enable.baseline', { entries: [1, 3], outcome: true })).toThrow();
  });

  it('verifies the decoded text whatever the gzip encoding', () => {
    directory = mkdtempSync(join(tmpdir(), 'golden-book-'));
    const recorder = new GoldenBook(directory, RECORD);
    recorder.check('stack.model.enable.baseline', { entries: [1, 2], outcome: true });
    recorder.finish();
    const file = join(directory, 'stack.model.enable.baseline.json.gz');
    writeFileSync(file, gzipSync(gunzipText(readFileSync(file)), { level: 1 }));
    const verifier = new GoldenBook(directory, {});
    verifier.check('stack.model.enable.baseline', { entries: [1, 2], outcome: true });

    expect(() => verifier.finish()).not.toThrow();
  });

  it('fails when the committed golden text does not match its pin', () => {
    directory = mkdtempSync(join(tmpdir(), 'golden-book-'));
    const recorder = new GoldenBook(directory, RECORD);
    recorder.check('stack.model.enable.baseline', { entries: [1, 2], outcome: true });
    recorder.finish();
    writeFileSync(
      join(directory, 'stack.model.enable.baseline.json.gz'),
      gzipText(goldenStringify({ entries: [1, 3], outcome: true, version: 'stack.model.enable.baseline' })),
    );

    expect(() => new GoldenBook(directory, {}).check('stack.model.enable.baseline', { entries: [1, 3], outcome: true })).toThrow(
      /sha256 mismatch/,
    );
  });

  it('writes the index one pin per line with sorted keys', () => {
    directory = mkdtempSync(join(tmpdir(), 'golden-book-'));
    const recorder = new GoldenBook(directory, RECORD);
    recorder.check('b.golden', { entries: [1] });
    recorder.check('a.golden', { entries: [] });
    recorder.finish();
    const pinned = (name: string, entries: unknown[]): string =>
      createHash('sha256').update(goldenStringify({ entries, version: name })).digest('hex');

    expect(readFileSync(join(directory, 'index.json'), 'utf8')).toBe(
      [
        '[',
        `  {"minVectors":{"entries":0},"name":"a.golden","sha256":"${pinned('a.golden', [])}"},`,
        `  {"minVectors":{"entries":1},"name":"b.golden","sha256":"${pinned('b.golden', [1])}"}`,
        ']',
        '',
      ].join('\n'),
    );
  });

  it('fails when a pinned golden is not exercised', () => {
    directory = mkdtempSync(join(tmpdir(), 'golden-book-'));
    const recorder = new GoldenBook(directory, RECORD);
    recorder.check('stack.model.enable.baseline', { entries: [] });
    recorder.finish();

    expect(() => new GoldenBook(directory, {}).finish()).toThrow(
      'pinned goldens were not exercised: stack.model.enable.baseline',
    );
  });

  it('fails verification when the golden directory holds a file with no checked pin', () => {
    directory = mkdtempSync(join(tmpdir(), 'golden-book-'));
    const recorder = new GoldenBook(directory, RECORD);
    recorder.check('stack.model.enable.baseline', { entries: [] });
    recorder.finish();
    writeFileSync(join(directory, 'orphan.golden.json.gz'), gzipText('{}\n'));
    writeFileSync(join(directory, 'old.golden.json'), '{}\n');
    const verifier = new GoldenBook(directory, {});
    verifier.check('stack.model.enable.baseline', { entries: [] });

    expect(() => verifier.finish()).toThrow('golden files have no checked pin: old.golden.json, orphan.golden.json.gz');
  });

  it('fails when a golden has no pin', () => {
    directory = mkdtempSync(join(tmpdir(), 'golden-book-'));

    expect(() => new GoldenBook(directory, {}).check('missing.golden', { entries: [] })).toThrow(/has no pin/);
  });

  it('removes stale and plain json goldens while recording', () => {
    directory = mkdtempSync(join(tmpdir(), 'golden-book-'));
    writeFileSync(join(directory, 'old.golden.json'), '{}\n');
    writeFileSync(join(directory, 'old.golden.json.gz'), gzipText('{}\n'));
    writeFileSync(join(directory, 'new.golden.json'), '{}\n');
    writeFileSync(join(directory, 'notes.txt'), 'x\n');
    const recorder = new GoldenBook(directory, RECORD);
    recorder.check('new.golden', { entries: [] });
    recorder.finish();

    expect(readdirSync(directory).sort()).toEqual(['index.json', 'new.golden.json.gz']);
  });

  it('refuses a name that is not a dotted kebab slug', () => {
    directory = mkdtempSync(join(tmpdir(), 'golden-book-'));

    expect(() => new GoldenBook(directory, RECORD).check('Bad Name', { entries: [] })).toThrow(/dotted kebab slug/);
  });
});

describe('FakeClock', () => {
  afterEach(() => {
    uninstallFakeClock();
  });

  it('advances on every sleep and tapes it', async () => {
    const clock = new FakeClock(1_000);
    const tape = new GoldenTape();
    clock.tape = tape;
    tape.phase('apply');
    await clock.sleep(45_000);

    expect(clock.now()).toBe(46_000);
    expect(clock.sleeps).toEqual([45_000]);
    expect(tape.entries).toEqual([{ kind: 'sleep', phase: 'apply', ms: 45_000 }]);
  });

  it('rejects a sleep whose signal already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('stopped'));

    await expect(new FakeClock().sleep(1, controller.signal)).rejects.toThrow('stopped');
  });

  it('throws when no clock is installed', () => {
    expect(() => activeFakeClock()).toThrow('no FakeClock is installed');
  });

  it('serves the installed clock to the module-level sleep', async () => {
    const clock = installFakeClock(new FakeClock(0));
    await fakeClockSleep(10);

    expect(clock.now()).toBe(10);
  });
});
