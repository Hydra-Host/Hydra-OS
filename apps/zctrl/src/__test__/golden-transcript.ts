import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { isRecord } from '@repo/utils';
import { expect } from 'vitest';
import { z } from 'zod';

import type { ClockTape } from './fake-clock.js';
import { type CorpusPin, gunzipText, gzipText, parseCorpus, stableStringify } from './load-corpus.js';

export const GOLDEN_NAME = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

const GOLDEN_INDEX = 'index.json';
const GOLDEN_SUFFIX = '.json.gz';
const MUTATING_METHODS: ReadonlySet<string> = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

export type GoldenRequestEntry = {
  readonly kind: 'request';
  readonly phase: string;
  readonly method: string;
  readonly path: string;
  readonly ifMatch: string | null;
  readonly contentType: string | null;
  readonly body: unknown;
  readonly status: number | null;
  readonly error: string | null;
  readonly response: unknown;
};

export type GoldenSleepEntry = { readonly kind: 'sleep'; readonly phase: string; readonly ms: number };

export type GoldenCallEntry = {
  readonly kind: 'call';
  readonly phase: string;
  readonly port: string;
  readonly args: unknown;
  readonly result: unknown;
};

export type GoldenEntry = GoldenRequestEntry | GoldenSleepEntry | GoldenCallEntry;

export type GoldenTranscript = {
  readonly entries: readonly GoldenEntry[];
  readonly readBudget: Readonly<Record<string, number>>;
  readonly outsideWindow: readonly GoldenEntry[];
  readonly missed: readonly string[];
  readonly outcome: unknown;
};

export type GoldenBody = { readonly entries: readonly unknown[]; readonly [field: string]: unknown };

function opensWindow(entry: GoldenEntry): boolean {
  return entry.kind === 'call' || (entry.kind === 'request' && MUTATING_METHODS.has(entry.method));
}

export function splitWindow(
  entries: readonly GoldenEntry[],
  writePhases: readonly string[],
): Pick<GoldenTranscript, 'entries' | 'readBudget' | 'outsideWindow'> {
  const inWritePhase = (entry: GoldenEntry): boolean => writePhases.includes(entry.phase);
  let start = entries.findIndex((entry) => inWritePhase(entry) && opensWindow(entry));
  let end = -1;
  entries.forEach((entry, index) => {
    if (inWritePhase(entry)) end = index;
  });
  if (start > 0) {
    const opener = entries[start];
    const previous = entries[start - 1];
    const etagPreRead =
      opener.kind === 'request' &&
      opener.ifMatch !== null &&
      previous.kind === 'request' &&
      previous.method === 'GET' &&
      inWritePhase(previous);
    if (etagPreRead) start -= 1;
  }
  const readBudget: Record<string, number> = {};
  const outsideWindow: GoldenEntry[] = [];
  entries.forEach((entry, index) => {
    if (start !== -1 && index >= start && index <= end) return;
    if (entry.kind === 'request' && entry.method === 'GET') {
      const key = `${entry.phase} ${entry.path}`;
      readBudget[key] = (readBudget[key] ?? 0) + 1;
      return;
    }
    outsideWindow.push(entry);
  });
  return { entries: start === -1 ? [] : entries.slice(start, end + 1), readBudget, outsideWindow };
}

export class GoldenTape implements ClockTape {
  private current = 'setup';
  private readonly recorded: GoldenEntry[] = [];

  get entries(): readonly GoldenEntry[] {
    return this.recorded;
  }

  phase(name: string): void {
    this.current = name;
  }

  sleep(ms: number): void {
    this.recorded.push({ kind: 'sleep', phase: this.current, ms });
  }

  request(entry: Omit<GoldenRequestEntry, 'kind' | 'phase'>): void {
    this.recorded.push({ kind: 'request', phase: this.current, ...entry });
  }

  call(port: string, args: unknown, result: unknown): void {
    this.recorded.push({ kind: 'call', phase: this.current, port, args, result });
  }

  transcript(writePhases: readonly string[], facts: { readonly outcome: unknown; readonly missed: readonly string[] }): GoldenTranscript {
    return { ...splitWindow(this.recorded, writePhases), missed: [...facts.missed], outcome: facts.outcome };
  }
}

const goldenEnvSchema = z.object({ RECORD_GOLDENS: z.string().optional(), CI: z.string().optional() });

export type GoldenMode = 'record' | 'verify';

export function goldenMode(env: NodeJS.ProcessEnv = process.env): GoldenMode {
  const { RECORD_GOLDENS, CI } = goldenEnvSchema.parse(env);
  if (RECORD_GOLDENS !== '1') return 'verify';
  if (CI === 'true') {
    throw new Error('RECORD_GOLDENS=1 is refused under CI=true: goldens are recorded locally and change only in a reviewed commit');
  }
  return 'record';
}

const goldenIndexSchema = z.array(
  z
    .object({
      name: z.string().regex(GOLDEN_NAME),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      minVectors: z.object({ entries: z.number().int().nonnegative() }).strict(),
    })
    .strict(),
);

type GoldenDocument = { readonly version: string; readonly entries: readonly unknown[] };

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function compactArray(elements: readonly unknown[], indent: string): string {
  return `[${elements.map((element) => `\n${indent}  ${JSON.stringify(element)}`).join(',')}\n${indent}]`;
}

export function goldenStringify(document: Readonly<Record<string, unknown>>): string {
  const canonical: unknown = JSON.parse(stableStringify(document));
  if (!isRecord(canonical)) throw new Error('a golden document must encode as a JSON object');
  const fields = Object.entries(canonical).map(([key, value]) => {
    const encoded = Array.isArray(value) ? compactArray(value, '  ') : JSON.stringify(value);
    return `\n  ${JSON.stringify(key)}: ${encoded}`;
  });
  return `{${fields.join(',')}\n}\n`;
}

function indexStringify(pins: readonly CorpusPin[]): string {
  const rows = pins.map((pin): unknown => JSON.parse(stableStringify(pin)));
  return `${compactArray(rows, '')}\n`;
}

// test-corpus/ is absent from the public mirror; vitest.config.ts drops the golden tests there
export function goldenDirectory(book: string): string {
  return resolve(__dirname, '..', '..', 'test-corpus', 'goldens', book);
}

export class GoldenBook {
  private readonly mode: GoldenMode;
  private readonly recorded: CorpusPin[] = [];
  private readonly checked = new Set<string>();
  private pins: readonly CorpusPin[] | null = null;

  constructor(
    private readonly directory: string,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    this.mode = goldenMode(env);
  }

  check(name: string, body: GoldenBody): void {
    if (!GOLDEN_NAME.test(name)) throw new Error(`golden name ${JSON.stringify(name)} is not a dotted kebab slug`);
    if (this.checked.has(name)) throw new Error(`golden ${name} is checked twice`);
    this.checked.add(name);
    const text = goldenStringify({ ...body, version: name });
    if (this.mode === 'record') {
      mkdirSync(this.directory, { recursive: true });
      writeFileSync(resolve(this.directory, `${name}${GOLDEN_SUFFIX}`), gzipText(text));
      this.recorded.push({ name, sha256: sha256(text), minVectors: { entries: body.entries.length } });
      return;
    }
    const pin = this.loadPins().find((candidate) => candidate.name === name);
    if (pin === undefined) {
      throw new Error(`golden ${name} has no pin in ${resolve(this.directory, GOLDEN_INDEX)}; record it with RECORD_GOLDENS=1 and review the diff`);
    }
    const committed = parseCorpus<GoldenDocument>(
      Buffer.from(gunzipText(readFileSync(resolve(this.directory, `${name}${GOLDEN_SUFFIX}`)))),
      pin,
      GOLDEN_NAME,
    );
    expect(JSON.parse(text)).toEqual(committed);
  }

  finish(): void {
    if (this.mode === 'record') {
      mkdirSync(this.directory, { recursive: true });
      const kept = this.keptFiles();
      for (const file of readdirSync(this.directory)) {
        if (!kept.has(file)) rmSync(resolve(this.directory, file), { recursive: true, force: true });
      }
      const pins = [...this.recorded].sort((a, b) => (a.name < b.name ? -1 : 1));
      writeFileSync(resolve(this.directory, GOLDEN_INDEX), indexStringify(pins));
      return;
    }
    const unexercised = this.loadPins()
      .map((pin) => pin.name)
      .filter((name) => !this.checked.has(name));
    if (unexercised.length > 0) throw new Error(`pinned goldens were not exercised: ${unexercised.join(', ')}`);
    const kept = this.keptFiles();
    const orphans = existsSync(this.directory) ? readdirSync(this.directory).filter((file) => !kept.has(file)).sort() : [];
    if (orphans.length > 0) {
      throw new Error(`golden files have no checked pin: ${orphans.join(', ')}; record with RECORD_GOLDENS=1 and review the diff`);
    }
  }

  private keptFiles(): ReadonlySet<string> {
    return new Set([GOLDEN_INDEX, ...[...this.checked].map((name) => `${name}${GOLDEN_SUFFIX}`)]);
  }

  private loadPins(): readonly CorpusPin[] {
    if (this.pins === null) {
      const file = resolve(this.directory, GOLDEN_INDEX);
      const rows = existsSync(file) ? goldenIndexSchema.parse(JSON.parse(readFileSync(file, 'utf8'))) : [];
      this.pins = rows.map((row) => ({ name: row.name, sha256: row.sha256, minVectors: { entries: row.minVectors.entries } }));
    }
    return this.pins;
  }
}
