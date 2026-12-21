import { z } from 'zod';

// Failure detail for setup.* jobs: how much host text a failed job returns to the hub, the shape
// of that detail, and the scrubber both sides run on it. The level is chosen at collection time.

export const FAILURE_DETAIL_LEVELS = ['summary', 'stderr', 'journal'] as const;

export const FailureDetailLevel = z
  .enum(FAILURE_DETAIL_LEVELS)
  .describe(
    'summary = the error line plus the last stderr line; stderr = plus the bounded stderr tail of the ' +
      'failed command; journal = plus a scrubbed journal excerpt of the allowlisted unit tied to the failed step.',
  );
export type FailureDetailLevel = z.infer<typeof FailureDetailLevel>;

/** What an absent level means, on the wire and in storage. */
export const DEFAULT_FAILURE_DETAIL_LEVEL: FailureDetailLevel = 'stderr';

/** Upper bound of the one-line summary (the last non-empty stderr line). */
export const FAILURE_SUMMARY_MAX_CHARS = 300;

/** Upper bound of the journal excerpt one failed job returns. */
export const FAILURE_JOURNAL_MAX_BYTES = 8 * 1024;

const FAILURE_DETAIL_RANK: Record<FailureDetailLevel, number> = { summary: 0, stderr: 1, journal: 2 };

/** True when `level` collects at least as much as `floor`. */
export function failureDetailAtLeast(level: FailureDetailLevel, floor: FailureDetailLevel): boolean {
  return FAILURE_DETAIL_RANK[level] >= FAILURE_DETAIL_RANK[floor];
}

// Lenient on purpose: the hub reads details from agents of any version, so every key is optional
// and unknown keys pass through. Every string here has already been scrubbed by the agent.
export const SetupFailureDetails = z
  .object({
    level: FailureDetailLevel.optional().describe('The level the agent collected at.'),
    step: z.string().optional().describe('Failed step name, for multi-step jobs (e.g. "packages").'),
    summary: z.string().optional().describe('Last non-empty stderr line, single line, bounded.'),
    stderr: z.string().optional().describe('Bounded stderr tail of the failed command (stderr and journal levels).'),
    exit_code: z.number().int().optional().describe('Exit code of the failed command.'),
    journal_unit: z.string().optional().describe('Allowlisted systemd unit the journal excerpt was read from.'),
    journal: z.string().optional().describe('Scrubbed journal excerpt, oldest lines dropped first (journal level).'),
  })
  .passthrough();
export type SetupFailureDetails = z.infer<typeof SetupFailureDetails>;

/** Payload fields per setup operation that carry secret material (a dotted name reaches into an object field);
 * their values are redacted by exact match. */
export const SETUP_SECRET_INPUT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  'setup.bootstrapHost': ['elastic_agent.enrollment_token'],
  'setup.deliverStaticSecrets': ['user_password', 'ipmi_password', 'ssh_private_key'],
  'setup.deliverNetbirdSetupKey': ['setup_key'],
  'setup.deliverNomadCerts': ['private_key'],
  'setup.deliverZctrlTls': ['private_key'],
  'setup.rotateSecret': ['new_value'],
};

function valueAt(input: unknown, path: string): unknown {
  let current = input;
  for (const key of path.split('.')) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = Reflect.get(current, key);
  }
  return current;
}

/** The secret values a setup job received in its payload (empty for jobs that carry none). */
export function setupSecretValues(operation: string, input: unknown): string[] {
  const fields = SETUP_SECRET_INPUT_FIELDS[operation] ?? [];
  return fields.map((field) => valueAt(input, field)).filter((value): value is string => typeof value === 'string');
}

export const REDACTED = '[redacted]';
export const REDACTED_PEM = '[redacted PEM block]';

// Shorter values would turn exact-match redaction into noise; generated secrets are far longer.
// Exported so agent-side floors can be tied to this value at compile time (no silent drift).
export const MIN_EXACT_SECRET_CHARS = 4;
const MIN_SECRET_LINE_CHARS = 8;

// A PEM armor line is public text, shared by every key. As a search string it would split a different key's block.
const PEM_ARMOR_LINE = /^-----(?:BEGIN|END) /;

const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;
const AUTH_HEADER = /\b((?:proxy-)?authorization)(\s*[:=]\s*)(?:(?:bearer|basic|token|negotiate)\s+)?[^\s,;]+/gi;
const BEARER = /\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const TOKEN_HEADER = /\b(x-(?:vault|nomad|consul|api)-(?:token|key))(\s*:\s*)\S+/gi;
const SECRET_KEY = String.raw`[A-Za-z0-9_.-]*(?:token|passw(?:or)?d|pwd|secret|key|credential)[A-Za-z0-9_.-]*`;
const JSON_PAIR = new RegExp(String.raw`("${SECRET_KEY}"\s*:\s*)"(?:[^"\\]|\\.)*"`, 'gi');
const KV_PAIR = new RegExp(String.raw`\b(${SECRET_KEY})=("[^"]*"|'[^']*'|[^\s"',;&]+)`, 'gi');
const FLAG = /(--(?:setup-key|token|password|secret|api-key))(?:=|\s+)\S+/gi;
const VAULT_TOKEN = /\bhv[sbr]\.[A-Za-z0-9_-]{20,}/g;
const VAULT_LEGACY_TOKEN = /\b[sbr]\.[A-Za-z0-9]{24}\b/g;
const NETBIRD_PAT = /\bnbp_[A-Za-z0-9]{20,}/g;
const HEX_BLOB = /\b[0-9a-fA-F]{40,}\b/g;
const BASE64_CANDIDATE = /[A-Za-z0-9+/_-]{40,}={0,2}/g;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Credential-shaped = mixed case plus digits; long all-lowercase runs are paths and package names.
function looksLikeCredential(candidate: string): boolean {
  return /[a-z]/.test(candidate) && /[A-Z]/.test(candidate) && /[0-9]/.test(candidate);
}

function redactSecretValues(text: string, secrets: readonly string[]): string {
  const needles = new Set<string>();
  for (const secret of secrets) {
    if (secret.length >= MIN_EXACT_SECRET_CHARS) needles.add(secret);
    // A tail can start or stop mid-value: every long line of a multi-line secret is a needle too.
    for (const line of secret.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length >= MIN_SECRET_LINE_CHARS && !PEM_ARMOR_LINE.test(trimmed)) needles.add(trimmed);
    }
  }
  let out = text;
  for (const needle of [...needles].sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(escapeRegExp(needle), 'g'), REDACTED);
  }
  return out;
}

function scrubLine(line: string): string {
  return line
    .replace(JWT, REDACTED)
    .replace(AUTH_HEADER, `$1$2${REDACTED}`)
    .replace(BEARER, `$1 ${REDACTED}`)
    .replace(TOKEN_HEADER, `$1$2${REDACTED}`)
    .replace(JSON_PAIR, `$1"${REDACTED}"`)
    .replace(KV_PAIR, `$1=${REDACTED}`)
    .replace(FLAG, `$1 ${REDACTED}`)
    .replace(VAULT_TOKEN, REDACTED)
    .replace(VAULT_LEGACY_TOKEN, REDACTED)
    .replace(NETBIRD_PAT, REDACTED)
    .replace(HEX_BLOB, REDACTED)
    .replace(BASE64_CANDIDATE, (candidate) => (looksLikeCredential(candidate) ? REDACTED : candidate));
}

// Redacts the job's payload secrets (exact match), PEM blocks, JWTs, auth and token headers, secret-named
// pairs and flags, Vault/NetBird token shapes, and long hex or mixed-case base64 blobs.
export function scrubFailureText(text: string, secrets: readonly string[] = []): string {
  // PEM blocks first: a key's lines as exact-match needles must not break up a foreign key's block.
  const withoutSecrets = redactSecretValues(text.replace(PEM_BLOCK, REDACTED_PEM), secrets);
  return withoutSecrets.split('\n').map(scrubLine).join('\n');
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]+/g;

/** Collapses control characters and runs of whitespace so the text renders as one line. */
export function toSingleLine(text: string): string {
  return text.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
}

/** Cuts `text` to at most `maxChars`, ending in an ellipsis when it was cut. */
export function boundText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

/** The non-empty lines of `text`, each single-line; a bare CR (progress bars) also ends a line. */
export function failureLines(text: string): string[] {
  return text
    .split(/\r?\n|\r/)
    .map(toSingleLine)
    .filter((line) => line !== '');
}

/** The last non-empty line of `text`, single-line and bounded; undefined when there is none. */
export function lastNonEmptyLine(text: string, maxChars = FAILURE_SUMMARY_MAX_CHARS): string | undefined {
  const last = failureLines(text).at(-1);
  if (last === undefined) return undefined;
  return boundText(last, maxChars);
}
