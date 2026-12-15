import type { IPMIResult } from '@repo/ipmi';

export function resultError(result: IPMIResult): string {
  if (result.stderr) return result.stderr;
  if (result.timedOut) return 'Command timed out';
  if (result.ok) return '';
  return `Command failed (rc=${result.returncode === null ? null : String(result.returncode)})`;
}

export function coerceIntStrict(value: string, original: string): number {
  const trimmed = value.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) {
    throw new Error(`invalid integer: '${original}'`);
  }
  return Number.parseInt(trimmed, 10);
}

export function splitOnFirstWhitespace(line: string, maxSplit: number): string[] {
  const parts: string[] = [];
  let rest = line;
  for (let i = 0; i < maxSplit; i += 1) {
    const match = /\s+/.exec(rest);
    if (match === null || match.index === undefined) {
      break;
    }
    parts.push(rest.slice(0, match.index));
    rest = rest.slice(match.index + match[0].length);
  }
  parts.push(rest);
  return parts;
}

// eslint-disable-next-line no-control-regex -- deliberate: splitting on Unicode line terminators including \x1c-\x1e
const LINE_TERM_RE = new RegExp('\\r\\n|[\\n\\r\\v\\f\\x1c\\x1d\\x1e\\x85\\u2028\\u2029]');
export function splitLines(value: string): string[] {
  if (value === '') return [];
  const parts = value.split(LINE_TERM_RE);
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts;
}
