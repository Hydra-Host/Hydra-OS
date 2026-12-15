import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GPU_COLUMN_TYPES } from '../apply-mutations';

// Prisma 7's prisma-client generator no longer exports Prisma.dmmf, and its runtime model drops @db native types,
// so the Gpu field types come from the schema source itself.
const modelsDir = resolve(__dirname, '../../../../../..', 'packages/database/prisma/models');
const schemaSources = readdirSync(modelsDir)
  .filter((file) => file.endsWith('.prisma'))
  .map((file) => readFileSync(resolve(modelsDir, file), 'utf8'));

const enumNames = new Set(
  schemaSources.flatMap((source) => [...source.matchAll(/^enum\s+(\w+)\s*\{/gm)].map((m) => m[1])),
);

/** Postgres type Prisma creates for each scalar when the field has no @db attribute. */
const SCALAR_CASTS: Record<string, string> = {
  Int: 'integer',
  BigInt: 'bigint',
  String: 'text',
  Boolean: 'boolean',
  Decimal: 'numeric',
  Float: 'double precision',
  DateTime: 'timestamp(3)',
  Json: 'jsonb',
};

/** Postgres type for each @db native type a cast could need; an unlisted one fails the test until it is mapped. */
const NATIVE_CASTS: Record<string, string> = {
  Text: 'text',
  VarChar: 'varchar',
  Char: 'char',
  Uuid: 'uuid',
  Integer: 'integer',
  SmallInt: 'smallint',
  BigInt: 'bigint',
  Decimal: 'numeric',
  Real: 'real',
  DoublePrecision: 'double precision',
  Boolean: 'boolean',
  Timestamp: 'timestamp',
  Timestamptz: 'timestamptz',
  Date: 'date',
  Inet: 'inet',
  JsonB: 'jsonb',
};

function gpuColumnCasts(): Record<string, string | undefined> {
  const body = schemaSources.map((source) => /^model\s+Gpu\s*\{([\s\S]*?)^\}/m.exec(source)?.[1]).find(Boolean);
  if (!body) throw new Error('model Gpu not found in packages/database/prisma/models');
  const casts: Record<string, string | undefined> = {};
  for (const raw of body.split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    const field = /^(\w+)\s+(\w+)(\[\])?\??(.*)$/.exec(line);
    if (!field || line.startsWith('@@')) continue;
    const [, name, type, list, attributes] = field;
    if (list) continue;
    const native = /@db\.(\w+)/.exec(attributes)?.[1];
    if (native) casts[name] = NATIVE_CASTS[native];
    else if (enumNames.has(type)) casts[name] = `"${type}"`;
    else if (type in SCALAR_CASTS) casts[name] = SCALAR_CASTS[type];
  }
  return casts;
}

describe('GPU_COLUMN_TYPES', () => {
  it('casts every batched-upsert field to the Postgres type of its Gpu column', () => {
    const schemaCasts = gpuColumnCasts();
    const expected = Object.fromEntries(Object.keys(GPU_COLUMN_TYPES).map((key) => [key, schemaCasts[key]]));

    expect(GPU_COLUMN_TYPES).toEqual(expected);
  });
});
