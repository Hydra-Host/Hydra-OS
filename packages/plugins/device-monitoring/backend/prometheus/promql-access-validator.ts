import type { SyntaxNode } from '@lezer/common' with { 'resolution-mode': 'import' };
import {
  EqlRegex,
  EqlSingle,
  LabelMatchers,
  LabelName,
  LineComment,
  MatchOp,
  MatrixSelector,
  Neq,
  NeqRegex,
  NumberDurationLiteralInDurationContext,
  OffsetExpr,
  StepInvariantExpr,
  StringLiteral,
  SubqueryExpr,
  UnquotedLabelMatcher,
  VectorSelector,
  parser,
} from '@prometheus-io/lezer-promql';

export interface PromqlAccessPolicy {
  allowedHostnames: ReadonlySet<string>;
  hostnameLabel?: string;
}

export type PromqlViolation =
  | { kind: 'missing_hostname'; selector: string }
  | { kind: 'unauthorized_hostname'; selector: string; hostname: string }
  | { kind: 'negative_matcher'; selector: string; operator: '!=' | '!~' }
  | { kind: 'open_regex'; selector: string; pattern: string }
  | { kind: 'at_modifier'; expression: string }
  | { kind: 'unsupported_duration'; duration: string }
  | { kind: 'invalid_character'; offset: number; codePoint: number }
  | { kind: 'syntax_error'; offset: number; message: string };

export class PromqlAccessError extends Error {
  constructor(
    message: string,
    public readonly violation: PromqlViolation,
  ) {
    super(message);
    this.name = 'PromqlAccessError';
  }
}

/** True when a `=~` alternative matches only itself: alphanumerics, hyphen, underscore; `.` fails open_regex. */
export function isPlainHostname(segment: string): boolean {
  return /^[a-zA-Z0-9_-]+$/.test(segment);
}

/** Grafana multi-value variables emit `id1|id2`, `(id1|id2)`, or `^(id1|id2)$`. */
export function normalizeHostnameRegexAlternatives(value: string): string[] {
  let normalized = value.trim();
  if (!normalized) return [];

  if (normalized.startsWith('^') && normalized.endsWith('$')) {
    normalized = normalized.slice(1, -1).trim();
  }

  if (isWrappedInOuterParens(normalized)) {
    normalized = normalized.slice(1, -1).trim();
  }

  // Keep empty alternatives ("id1|"): one matches series with an empty/missing hostname label, so
  // it must fail validation here instead of silently vanishing while the raw query still carries it.
  return normalized.split('|').map((alt) => alt.trim());
}

function isWrappedInOuterParens(s: string): boolean {
  if (s.length < 2 || s[0] !== '(' || s[s.length - 1] !== ')') return false;
  let depth = 0;
  for (let i = 0; i < s.length - 1; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') depth--;
    if (depth === 0) return false;
  }
  return true;
}

function unquoteStringLiteral(raw: string): string {
  if (raw.length < 2) return raw;
  const quote = raw[0];
  if (quote !== '"' && quote !== "'" && quote !== '`') return raw;
  const inner = raw.slice(1, -1);
  if (quote === '`') return inner;
  return inner
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\r/g, '\r')
    .replace(/\\\\/g, '\\')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'");
}

type MatcherKind = 'eq' | 'eqr' | 'neq' | 'neqr';

export interface ParsedMatcher {
  labelName: string;
  kind: MatcherKind;
  value: string;
  operatorFrom: number;
  valueTo: number;
}

function extractMatchers(input: string, labelMatchersNode: SyntaxNode): ParsedMatcher[] {
  const matchers: ParsedMatcher[] = [];
  let child = labelMatchersNode.firstChild;
  while (child) {
    if (child.type.id === UnquotedLabelMatcher) {
      const nameNode = child.getChild(LabelName);
      const valueNode = child.getChild(StringLiteral);

      if (!nameNode || !valueNode) {
        child = child.nextSibling;
        continue;
      }

      const labelName = input.slice(nameNode.from, nameNode.to);
      const rawValue = input.slice(valueNode.from, valueNode.to);
      const value = unquoteStringLiteral(rawValue);

      let kind: MatcherKind = 'eq';
      const matchOpNode = child.getChild(MatchOp);
      if (matchOpNode) {
        const opToken = matchOpNode.firstChild;
        if (opToken) {
          if (opToken.type.id === EqlSingle) kind = 'eq';
          else if (opToken.type.id === EqlRegex) kind = 'eqr';
          else if (opToken.type.id === Neq) kind = 'neq';
          else if (opToken.type.id === NeqRegex) kind = 'neqr';
        }
      }

      matchers.push({ labelName, kind, value, operatorFrom: nameNode.to, valueTo: valueNode.to });
    }
    child = child.nextSibling;
  }
  return matchers;
}

function validateVectorSelector(input: string, node: SyntaxNode, policy: PromqlAccessPolicy): void {
  const hostnameLabel = policy.hostnameLabel ?? 'hostname';
  const labelMatchersNode = node.getChild(LabelMatchers);
  const selectorText = input.slice(node.from, node.to);

  if (!labelMatchersNode) {
    throw new PromqlAccessError(
      `Query selector "${selectorText}" has no hostname filter. You must include hostname="<id>" or hostname=~"<id1>|<id2>".`,
      { kind: 'missing_hostname', selector: selectorText },
    );
  }

  const matchers = extractMatchers(input, labelMatchersNode);
  const hostnameMatchers = matchers.filter((m) => m.labelName === hostnameLabel);

  if (hostnameMatchers.length === 0) {
    throw new PromqlAccessError(
      `Query selector "${selectorText}" has no ${hostnameLabel} filter. You must include ${hostnameLabel}="<id>" or ${hostnameLabel}=~"<id1>|<id2>".`,
      { kind: 'missing_hostname', selector: selectorText },
    );
  }

  for (const matcher of hostnameMatchers) {
    switch (matcher.kind) {
      case 'neq':
        throw new PromqlAccessError(
          `Query selector "${selectorText}" uses a negative ${hostnameLabel} matcher (!=). Only = and =~ are permitted.`,
          { kind: 'negative_matcher', selector: selectorText, operator: '!=' },
        );
      case 'neqr':
        throw new PromqlAccessError(
          `Query selector "${selectorText}" uses a negative ${hostnameLabel} matcher (!~). Only = and =~ are permitted.`,
          { kind: 'negative_matcher', selector: selectorText, operator: '!~' },
        );
      case 'eq': {
        if (!policy.allowedHostnames.has(matcher.value)) {
          throw new PromqlAccessError(`You do not have access to device "${matcher.value}".`, {
            kind: 'unauthorized_hostname',
            selector: selectorText,
            hostname: matcher.value,
          });
        }
        break;
      }
      case 'eqr': {
        const alts = normalizeHostnameRegexAlternatives(matcher.value);
        if (alts.length === 0) {
          throw new PromqlAccessError(
            `Query selector "${selectorText}" uses an empty regex ${hostnameLabel} matcher "${matcher.value}". Use ${hostnameLabel}=~"<id1>|<id2>" with literal IDs only.`,
            { kind: 'open_regex', selector: selectorText, pattern: matcher.value },
          );
        }
        for (const alt of alts) {
          if (!isPlainHostname(alt)) {
            throw new PromqlAccessError(
              `Query selector "${selectorText}" uses a regex ${hostnameLabel} pattern "${matcher.value}" which is not a plain device-id list (allowed forms: "${hostnameLabel}=~\\"id1|id2\\"", "${hostnameLabel}=~\\"(id1|id2)\\"", "${hostnameLabel}=~\\"^(id1|id2)$\\"").`,
              { kind: 'open_regex', selector: selectorText, pattern: matcher.value },
            );
          }
        }
        for (const alt of alts) {
          if (!policy.allowedHostnames.has(alt)) {
            throw new PromqlAccessError(`You do not have access to device "${alt}".`, {
              kind: 'unauthorized_hostname',
              selector: selectorText,
              hostname: alt,
            });
          }
        }
        break;
      }
      default: {
        const _exhaustive: never = matcher.kind;
        throw new PromqlAccessError(`Query selector "${selectorText}" uses an unsupported ${hostnameLabel} matcher.`, {
          kind: 'syntax_error',
          offset: node.from,
          message: `Unsupported matcher kind: ${_exhaustive}`,
        });
      }
    }
  }
}

function firstSyntaxErrorOffset(tree: ReturnType<typeof parser.parse>): number | null {
  let offset: number | null = null;
  tree.iterate({
    enter(node) {
      if (node.type.isError && offset === null) {
        offset = node.from;
      }
    },
  });
  return offset;
}

export function findHostnameMatchers(query: string, hostnameLabel = 'hostname'): ParsedMatcher[] {
  const tree = parser.parse(query);
  if (firstSyntaxErrorOffset(tree) !== null) return [];

  const found: ParsedMatcher[] = [];
  tree.iterate({
    enter(node) {
      if (node.type.id !== VectorSelector) return;
      const labelMatchersNode = node.node.getChild(LabelMatchers);
      if (!labelMatchersNode) return;
      for (const matcher of extractMatchers(query, labelMatchersNode)) {
        if (matcher.labelName === hostnameLabel) found.push(matcher);
      }
    },
  });
  return found;
}

function isDisallowedCodePoint(code: number): boolean {
  return (
    (code <= 0x1f && code !== 0x09 && code !== 0x0a) ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function isTerminatedStringLiteral(literal: string): boolean {
  const quote = literal[0];
  if (literal.length < 2 || (quote !== '"' && quote !== "'" && quote !== '`')) return false;
  for (let i = 1; i < literal.length; i++) {
    if (literal[i] === '\\' && quote !== '`') {
      i++;
      continue;
    }
    if (literal[i] === quote) return i === literal.length - 1;
  }
  return false;
}

function rawOffsetMapper(rawQuery: string): (offset: number) => number {
  const crlfAt: number[] = [];
  for (let i = rawQuery.indexOf('\r\n'); i !== -1; i = rawQuery.indexOf('\r\n', i + 2)) crlfAt.push(i);
  return (offset) => {
    let shift = 0;
    while (shift < crlfAt.length && (crlfAt[shift] ?? 0) - shift < offset) shift++;
    return offset + shift;
  };
}

function syntaxError(offset: number): PromqlAccessError {
  return new PromqlAccessError(`PromQL syntax error at offset ${offset}.`, {
    kind: 'syntax_error',
    offset,
    message: `Syntax error at offset ${offset}`,
  });
}

function emptyQueryError(): PromqlAccessError {
  return new PromqlAccessError('Empty PromQL query.', {
    kind: 'syntax_error',
    offset: 0,
    message: 'Empty query string',
  });
}

/** The one text that is validated and forwarded: CRLF as LF, no other control characters or parse errors, comments replaced by a space. */
export function canonicalizePromql(rawQuery: string): string {
  const query = rawQuery.replaceAll('\r\n', '\n');
  const toRawOffset = rawOffsetMapper(rawQuery);
  for (let offset = 0; offset < query.length; offset++) {
    const codePoint = query.charCodeAt(offset);
    if (isDisallowedCodePoint(codePoint)) {
      const rawOffset = toRawOffset(offset);
      throw new PromqlAccessError(`Query contains a character that is not allowed at offset ${rawOffset}.`, {
        kind: 'invalid_character',
        offset: rawOffset,
        codePoint,
      });
    }
  }

  if (!query.trim()) {
    throw emptyQueryError();
  }

  const tree = parser.parse(query);
  const errorOffset = firstSyntaxErrorOffset(tree);
  if (errorOffset !== null) throw syntaxError(toRawOffset(errorOffset));

  const comments: Array<{ from: number; to: number }> = [];
  let unterminatedAt: number | null = null;
  tree.iterate({
    enter(node) {
      if (node.type.id === LineComment) {
        comments.push({ from: node.from, to: node.to });
      } else if (node.type.id === StringLiteral && unterminatedAt === null) {
        if (!isTerminatedStringLiteral(query.slice(node.from, node.to))) unterminatedAt = node.from;
      }
    },
  });
  if (unterminatedAt !== null) throw syntaxError(toRawOffset(unterminatedAt));

  let canonical = '';
  let cursor = 0;
  for (const { from, to } of comments) {
    canonical += `${query.slice(cursor, from)} `;
    cursor = to;
  }
  canonical = (canonical + query.slice(cursor)).trim();

  if (!canonical) {
    throw emptyQueryError();
  }
  return canonical;
}

export function assertPromqlQueryAllowed(query: string, policy: PromqlAccessPolicy): void {
  const canonical = canonicalizePromql(query);
  const tree = parser.parse(canonical);

  tree.iterate({
    enter(node) {
      if (node.type.id === VectorSelector) {
        validateVectorSelector(canonical, node.node, policy);
      }
    },
  });
}

export function extractHostnamesFromQuery(query: string, hostnameLabel = 'hostname'): string[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const tree = parser.parse(trimmed);
  const hostnames = new Set<string>();

  tree.iterate({
    enter(node) {
      if (node.type.id !== VectorSelector) return;
      const labelMatchersNode = node.node.getChild(LabelMatchers);
      if (!labelMatchersNode) return;
      for (const matcher of extractMatchers(trimmed, labelMatchersNode)) {
        if (matcher.labelName !== hostnameLabel) continue;
        if (matcher.kind !== 'eq' && matcher.kind !== 'eqr') continue;
        for (const alt of normalizeHostnameRegexAlternatives(matcher.value)) {
          hostnames.add(alt);
        }
      }
    },
  });

  return [...hostnames];
}

const DURATION_UNITS_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
  y: 31_536_000_000,
};
const DURATION_COMPONENT = /^(\d+)(ms|[smhdwy])/;

function parseDurationMs(text: string): number | null {
  let rest = text.trim();
  const negative = rest.startsWith('-');
  if (negative || rest.startsWith('+')) rest = rest.slice(1);
  if (!rest) return null;

  let total = 0;
  while (rest.length > 0) {
    const component = DURATION_COMPONENT.exec(rest);
    if (!component) return null;
    const [matched, amount, unit] = component;
    total += Number(amount) * (DURATION_UNITS_MS[unit ?? ''] ?? 0);
    rest = rest.slice(matched.length);
  }
  return negative ? -total : total;
}

function durationChildMs(input: string, node: SyntaxNode): number {
  const durationNode = node.getChild(NumberDurationLiteralInDurationContext);
  const text = durationNode ? input.slice(durationNode.from, durationNode.to) : '';
  const parsed = durationNode ? parseDurationMs(text) : null;
  if (parsed === null) {
    throw new PromqlAccessError(`Unsupported duration "${text}" in "${input.slice(node.from, node.to)}".`, {
      kind: 'unsupported_duration',
      duration: text,
    });
  }
  return parsed;
}

// Deepest read below the evaluation timestamp, in ms, excluding Prometheus' 5m lookback-delta (callers floor it).
// `@` is rejected: no evaluation-time clamp can bound an absolute timestamp.
export function maxQueryLookbackMs(query: string): number {
  const trimmed = canonicalizePromql(query);
  const tree = parser.parse(trimmed);
  const stack: number[] = [];
  let reach = 0;
  let deepest = 0;

  tree.iterate({
    enter(node) {
      if (node.type.id === StepInvariantExpr) {
        throw new PromqlAccessError(
          `Query "${trimmed.slice(node.from, node.to)}" uses the @ modifier, which is not permitted on a rented device.`,
          { kind: 'at_modifier', expression: trimmed.slice(node.from, node.to) },
        );
      }

      let contribution = 0;
      if (node.type.id === MatrixSelector || node.type.id === SubqueryExpr) {
        contribution = durationChildMs(trimmed, node.node);
      } else if (node.type.id === OffsetExpr) {
        contribution = Math.max(0, durationChildMs(trimmed, node.node));
      }

      stack.push(contribution);
      reach += contribution;
      if (reach > deepest) deepest = reach;
    },
    leave() {
      reach -= stack.pop() ?? 0;
    },
  });

  return deepest;
}
