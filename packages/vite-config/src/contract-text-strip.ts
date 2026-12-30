import { isRecord } from '@repo/utils/type-guards';
import MagicString from 'magic-string';
import type { Plugin } from 'vite';

const PROSE_KEYS = new Set(['summary', 'description', 'metadata']);
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const DEPENDENCY_FILE = /[\\/]node_modules[\\/]/;

interface Span {
  start: number;
  end: number;
}

function isSpan(value: unknown): value is Span {
  return isRecord(value) && typeof value.start === 'number' && typeof value.end === 'number';
}

function propertyKey(property: unknown): string | undefined {
  if (!isRecord(property) || property.type !== 'Property' || property.computed === true) return undefined;
  const { key } = property;
  if (!isRecord(key)) return undefined;
  if (key.type === 'Identifier' && typeof key.name === 'string') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return undefined;
}

// a route object has a path and its responses; a wrapper that spreads a route and rewrites its path has no
// responses but still carries the summary and metadata. A plugin manifest route has a path and a description only.
function isRouteLiteral(properties: readonly unknown[]): boolean {
  const keys = new Set(properties.map(propertyKey));
  return keys.has('path') && (keys.has('responses') || (keys.has('summary') && keys.has('metadata')));
}

function spanOf(node: unknown): Span | undefined {
  return isSpan(node) ? node : undefined;
}

function removeProse(properties: readonly unknown[], remove: (start: number, end: number) => void): Set<unknown> {
  const dropped = new Set<unknown>();
  properties.forEach((property) => {
    const key = propertyKey(property);
    if (key !== undefined && PROSE_KEYS.has(key)) dropped.add(property);
  });
  if (dropped.size === 0) return dropped;

  const lastKept = properties.reduce<number>((last, property, index) => (dropped.has(property) ? last : index), -1);
  // a dropped run at the end takes the comma that follows the last kept property with it.
  const trailing = properties.slice(lastKept + 1);
  const keptSpan = spanOf(properties[lastKept]);
  const lastSpan = spanOf(properties[properties.length - 1]);
  if (trailing.length > 0 && keptSpan !== undefined && lastSpan !== undefined) remove(keptSpan.end, lastSpan.end);

  properties.slice(0, lastKept + 1).forEach((property, index) => {
    if (!dropped.has(property)) return;
    const own = spanOf(property);
    const next = spanOf(properties[index + 1]);
    if (own !== undefined && next !== undefined) remove(own.start, next.start);
  });
  return dropped;
}

function collect(node: unknown, remove: (start: number, end: number) => void): void {
  if (Array.isArray(node)) {
    node.forEach((child) => collect(child, remove));
    return;
  }
  if (!isRecord(node)) return;
  const skipped =
    node.type === 'ObjectExpression' && Array.isArray(node.properties) && isRouteLiteral(node.properties)
      ? removeProse(node.properties, remove)
      : new Set<unknown>();
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      value.filter((child) => !skipped.has(child)).forEach((child) => collect(child, remove));
    } else if (isRecord(value)) {
      collect(value, remove);
    }
  }
}

export interface StrippedModule {
  code: string;
  map: ReturnType<MagicString['generateMap']>;
}

// null when the module has no route object to edit.
export function stripContractText(code: string, id: string, parse: (code: string) => unknown): StrippedModule | null {
  const file = id.replace(/\?.*$/, '');
  if (!SOURCE_FILE.test(file) || DEPENDENCY_FILE.test(file)) return null;
  if (!code.includes('path') || !(code.includes('responses') || code.includes('metadata'))) return null;
  if (!code.includes('summary') && !code.includes('description') && !code.includes('metadata')) return null;

  const edits = new MagicString(code);
  let changed = false;
  collect(parse(code), (start, end) => {
    edits.remove(start, end);
    changed = true;
  });
  if (!changed) return null;
  return { code: edits.toString(), map: edits.generateMap({ hires: 'boundary', source: id }) };
}

// no browser code reads route summary, description or metadata. Dependencies (@ts-rest/core) are skipped, so set
// metadata on each route, never as a router option. Build only.
export function contractTextStrip(): Plugin {
  return {
    name: 'contract-text-strip',
    apply: 'build',
    transform: {
      handler(code, id) {
        return stripContractText(code, id, (source) => this.parse(source));
      },
    },
  };
}
