import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface ProtoField {
  readonly type: string;
  readonly name: string;
  readonly number: number;
  readonly repeated: boolean;
  /** Declared with proto3 `optional`: explicit presence, so an unset field decodes to undefined. */
  readonly optional: boolean;
}

// Walks up from cwd until the proto tree appears; the tests run from the package directory.
export function repoRoot(): string {
  let dir = process.cwd();
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, 'proto', 'brokkr', 'agent', 'v1', 'operations'))) {
      return dir;
    }
    const parent = resolve(dir, '..');
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`could not locate proto/ from ${process.cwd()}`);
}

// Body of "message X { ... }", brace-matched so message-literal text in a comment cannot win.
function messageBody(protoText: string, messageName: string): string {
  const open = new RegExp(`^message\\s+${messageName}\\s*\\{`, 'm').exec(protoText);
  if (!open) throw new Error(`proto message not found: ${messageName}`);
  let depth = 0;
  for (let i = open.index; i < protoText.length; i++) {
    const ch = protoText[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return protoText.slice(open.index + open[0].length, i);
    }
  }
  throw new Error(`unterminated proto message: ${messageName}`);
}

export function protoMessageFields(protoText: string, messageName: string): ProtoField[] {
  const fields: ProtoField[] = [];
  for (const line of messageBody(protoText, messageName).split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('//')) continue;
    const m = /^(optional\s+|repeated\s+)?([A-Za-z0-9_.<>, ]+?)\s+([a-z][a-z0-9_]*)\s*=\s*(\d+)\s*;/.exec(trimmed);
    if (!m) continue;
    fields.push({
      repeated: m[1]?.trim() === 'repeated',
      optional: m[1]?.trim() === 'optional',
      type: m[2]!,
      name: m[3]!,
      number: Number(m[4]),
    });
  }
  return fields;
}

export function protoFieldNames(protoText: string, messageName: string): string[] {
  return protoMessageFields(protoText, messageName).map((f) => f.name);
}
