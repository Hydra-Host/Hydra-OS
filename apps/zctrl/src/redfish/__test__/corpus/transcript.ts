import fs from 'node:fs/promises';

import { isRecord } from '@repo/utils';
import { z } from 'zod';

import type { JsonRecord } from '../../vendor/base/base.js';

const transcriptSchema = z.record(z.string(), z.unknown());

export type TranscriptOutcome = 'exact' | 'downgraded' | 'missed';

export interface TranscriptHit {
  value: unknown;
  outcome: TranscriptOutcome;
}

export class Transcript {
  private constructor(
    private readonly base: Readonly<Record<string, unknown>>,
    private readonly overrides: ReadonlyMap<string, JsonRecord | undefined>,
  ) {}

  static parse(raw: unknown): Transcript {
    return new Transcript(transcriptSchema.parse(raw), new Map());
  }

  static async load(file: string): Promise<Transcript> {
    return Transcript.parse(JSON.parse(await fs.readFile(file, 'utf8')));
  }

  get endpointCount(): number {
    return Object.keys(this.base).length;
  }

  endpoints(): string[] {
    return Object.keys(this.base);
  }

  has(endpoint: string): boolean {
    if (this.overrides.has(endpoint)) return this.overrides.get(endpoint) !== undefined;
    return endpoint in this.base;
  }

  document(endpoint: string): JsonRecord | undefined {
    const hit = this.lookup(endpoint);
    return isRecord(hit) ? hit : undefined;
  }

  resolve(endpoint: string): TranscriptHit {
    const exact = this.lookup(endpoint);
    if (exact !== undefined) return { value: exact, outcome: 'exact' };

    const bare = endpoint.split('?')[0] ?? endpoint;
    if (bare !== endpoint) {
      const downgraded = this.lookup(bare);
      if (downgraded !== undefined) return { value: downgraded, outcome: 'downgraded' };
    }

    return { value: {}, outcome: 'missed' };
  }

  override(overrides: Readonly<Record<string, JsonRecord | undefined>>): Transcript {
    const merged = new Map(this.overrides);
    for (const key of Object.keys(overrides)) merged.set(key, overrides[key]);
    return new Transcript(this.base, merged);
  }

  private lookup(endpoint: string): unknown {
    if (this.overrides.has(endpoint)) return this.overrides.get(endpoint);
    return endpoint in this.base ? this.base[endpoint] : undefined;
  }
}

export interface TranscriptWrite {
  method: string;
  endpoint: string;
  payload: JsonRecord;
}

export class ReplaySession {
  readonly queried: string[] = [];
  readonly missed: string[] = [];
  readonly downgraded: string[] = [];
  readonly writes: TranscriptWrite[] = [];

  record(endpoint: string, outcome: TranscriptOutcome): void {
    this.queried.push(endpoint);
    if (outcome === 'missed') this.missed.push(endpoint);
    if (outcome === 'downgraded') this.downgraded.push(endpoint);
  }

  recordWrite(write: TranscriptWrite): void {
    this.writes.push(write);
  }
}
