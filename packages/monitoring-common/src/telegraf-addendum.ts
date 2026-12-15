import { isIP } from 'node:net';

import { isRecord } from '@repo/utils';
import { parse, stringify } from 'smol-toml';

export const TELEGRAF_ADDENDUM_MAX_BYTES = 16_384;
export const TELEGRAF_ADDENDUM_MIN_INTERVAL_SECONDS = 10;
export const TELEGRAF_ADDENDUM_INPUTS: readonly string[] = ['snmp', 'http', 'prometheus', 'ping', 'net_response'];
// forced onto every addendum input so prototype series are easy to find and clean up
export const TELEGRAF_ADDENDUM_TAG = { key: 'origin', value: 'addendum' } as const;

// file-reading options and target discovery would let an addendum reach past the hosts it names
const FORBIDDEN_KEYS = new Set([
  'bearer_token',
  'tls_ca',
  'tls_cert',
  'tls_key',
  'tls_key_pwd',
  'kubeconfig',
  'monitor_kubernetes_pods',
  'kubernetes_services',
  'consul',
  // inputs.ping runs this binary with these arguments in exec mode, which would let an addendum run any command
  'binary',
  'arguments',
]);

const ADDRESS_FIELDS: Readonly<Record<string, string>> = {
  http: 'urls',
  prometheus: 'urls',
  ping: 'urls',
  snmp: 'agents',
  net_response: 'address',
};

const DURATION_RE = /^(\d+(\.\d+)?(ns|us|µs|ms|s|m|h))+$/;
const DURATION_PART_RE = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g;

/** Whether a string is a telegraf duration such as 30s or 1m30s. */
export function isTelegrafDuration(value: string): boolean {
  return DURATION_RE.test(value);
}

const UNIT_SECONDS: Readonly<Record<string, number>> = {
  ns: 1e-9,
  us: 1e-6,
  µs: 1e-6,
  ms: 1e-3,
  s: 1,
  m: 60,
  h: 3600,
};

export type TelegrafAddendumResult = { ok: true; toml: string } | { ok: false; errors: string[] };

export interface TelegrafAddendumOptions {
  // addresses of the host telegraf runs on; the manager passes its interfaces, the hub can't know them
  readonly localAddresses?: ReadonlySet<string>;
}

// the addendum is appended to the generated owned.conf, so it may only add allowlisted inputs; the
// re-serialised toml is what gets written, never the operator's raw text.
export function validateTelegrafAddendum(text: string, opts: TelegrafAddendumOptions = {}): TelegrafAddendumResult {
  if (Buffer.byteLength(text, 'utf8') > TELEGRAF_ADDENDUM_MAX_BYTES) {
    return { ok: false, errors: [`addendum exceeds ${TELEGRAF_ADDENDUM_MAX_BYTES} bytes`] };
  }
  // telegraf expands ${VAR} and @{store:secret} before parsing, which would leak the task's env and secrets
  if (text.includes('$') || text.includes('@{')) {
    return { ok: false, errors: ['environment variables ($) and secret references (@{) are not allowed'] };
  }

  let doc: Record<string, unknown>;
  try {
    doc = parse(text);
  } catch (error) {
    return { ok: false, errors: [`invalid TOML: ${error instanceof Error ? error.message : String(error)}`] };
  }

  const errors: string[] = [];
  for (const key of Object.keys(doc)) {
    if (key !== 'inputs') errors.push(`only [[inputs.*]] tables are allowed, found top-level "${key}"`);
  }
  const inputs = doc.inputs;
  if (!isRecord(inputs) || Object.keys(inputs).length === 0) {
    errors.push('addendum has no [[inputs.*]] tables');
    return { ok: false, errors };
  }

  for (const [plugin, tables] of Object.entries(inputs)) {
    if (!TELEGRAF_ADDENDUM_INPUTS.includes(plugin)) {
      errors.push(`inputs.${plugin} is not allowed (allowed: ${TELEGRAF_ADDENDUM_INPUTS.join(', ')})`);
      continue;
    }
    if (!Array.isArray(tables) || !tables.every(isRecord)) {
      errors.push(`inputs.${plugin} must be declared as [[inputs.${plugin}]] tables`);
      continue;
    }
    tables.forEach((table, index) => checkInput(plugin, `inputs.${plugin}[${index}]`, table, opts, errors));
  }
  if (errors.length > 0) return { ok: false, errors };

  return { ok: true, toml: stringify({ inputs }) };
}

function checkInput(
  plugin: string,
  path: string,
  table: Record<string, unknown>,
  opts: TelegrafAddendumOptions,
  errors: string[],
): void {
  walk(table, path, opts, errors);

  const addressField = ADDRESS_FIELDS[plugin];
  const addresses = addressField === undefined ? undefined : table[addressField];
  for (const address of typeof addresses === 'string' ? [addresses] : Array.isArray(addresses) ? addresses : []) {
    if (typeof address === 'string' && !address.includes('://'))
      checkHost(`${path}.${addressField}`, address, opts, errors);
  }

  const interval = table.interval;
  if (interval !== undefined) {
    const seconds = durationSeconds(interval);
    if (seconds === null) {
      errors.push(`${path}.interval must be a duration like "60s"`);
    } else if (seconds < TELEGRAF_ADDENDUM_MIN_INTERVAL_SECONDS) {
      errors.push(`${path}.interval must be at least ${TELEGRAF_ADDENDUM_MIN_INTERVAL_SECONDS}s`);
    }
  }

  const tags = table.tags;
  if (tags !== undefined && !isRecord(tags)) {
    errors.push(`${path}.tags must be a table`);
    return;
  }
  table.tags = { ...(isRecord(tags) ? tags : {}), [TELEGRAF_ADDENDUM_TAG.key]: TELEGRAF_ADDENDUM_TAG.value };
}

function walk(value: unknown, path: string, opts: TelegrafAddendumOptions, errors: string[]): void {
  if (typeof value === 'string') {
    // toml escapes (\u0024) decode to these after the raw-text check, and the re-serialised value is what telegraf reads
    if (value.includes('$') || value.includes('@{'))
      errors.push(`${path}: environment variables and secret references are not allowed`);
    if (value.includes('://')) checkHost(path, value, opts, errors);
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => walk(item, `${path}[${index}]`, opts, errors));
  } else if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (key.includes('$') || key.includes('@{'))
        errors.push(`${path}: keys may not hold environment or secret references`);
      if (FORBIDDEN_KEYS.has(key) || key.endsWith('_file')) {
        errors.push(`${path}.${key} is not allowed`);
        continue;
      }
      walk(child, `${path}.${key}`, opts, errors);
    }
  }
}

function checkHost(path: string, address: string, opts: TelegrafAddendumOptions, errors: string[]): void {
  const host = hostOf(address.trim());
  if (host === null || host.length === 0) {
    errors.push(`${path}: cannot read a host from "${address}"`);
    return;
  }
  const reason = blockedReason(host.toLowerCase(), opts.localAddresses);
  if (reason !== null) errors.push(`${path}: ${host} is ${reason}`);
}

function hostOf(address: string): string | null {
  if (address.includes('://')) {
    try {
      return new URL(address).hostname.replace(/^\[|\]$/g, '');
    } catch {
      return null;
    }
  }
  const bracketed = /^\[([^\]]+)\]/.exec(address);
  if (bracketed) return bracketed[1] ?? null;
  if (isIP(address) !== 0) return address;
  return address.split(':')[0] ?? null;
}

function blockedReason(host: string, localAddresses: ReadonlySet<string> | undefined): string | null {
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback';
  const version = isIP(host.split('%')[0] ?? '');
  // compare canonical forms, so an expanded or zone-qualified spelling of a blocked address is still caught
  const canonical = version === 6 ? ipv6Groups(host) : null;
  const key = canonical === null ? host : canonical.join(':');
  const locals = [...(localAddresses ?? [])].map((local) => ipv6Groups(local)?.join(':') ?? local);
  if (locals.includes(key)) return 'an address of this host';
  if (version === 4) return blockedV4(host);
  if (canonical !== null) {
    const [first = 0] = canonical;
    if (canonical.slice(0, 7).every((group) => group === 0) && (canonical[7] ?? 0) <= 1) return 'loopback';
    if ((first & 0xffc0) === 0xfe80) return 'link-local';
    if (canonical.slice(0, 5).every((group) => group === 0) && canonical[5] === 0xffff) {
      const [high = 0, low = 0] = canonical.slice(6);
      return blockedV4(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
    }
    return null;
  }
  // resolvers accept short and hex ipv4 forms (127.1, 0x7f000001) that isIP rejects
  if (/^[\d.]+$/.test(host) || /^0x[0-9a-f]/.test(host)) return 'a non-canonical numeric address';
  return null;
}

// the eight 16-bit groups of an ipv6 address, zone id dropped and a trailing dotted ipv4 folded in
function ipv6Groups(address: string): number[] | null {
  const bare = address.split('%')[0] ?? '';
  if (isIP(bare) !== 6) return null;
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(bare);
  let text = bare;
  if (dotted?.[1] !== undefined) {
    const [a = 0, b = 0, c = 0, d = 0] = dotted[1].split('.').map(Number);
    text = `${bare.slice(0, -dotted[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail] = text.split('::');
  const parse = (part: string) => (part === '' ? [] : part.split(':').map((group) => Number.parseInt(group, 16)));
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
}

function blockedV4(host: string): string | null {
  const [a, b] = host.split('.').map(Number);
  if (a === 127 || a === 0) return 'loopback';
  if (a === 169 && b === 254) return 'link-local';
  return null;
}

function durationSeconds(value: unknown): number | null {
  if (typeof value !== 'string' || !DURATION_RE.test(value)) return null;
  let total = 0;
  for (const [, amount, unit] of value.matchAll(DURATION_PART_RE)) {
    total += Number(amount) * (UNIT_SECONDS[unit ?? ''] ?? 0);
  }
  return total;
}
