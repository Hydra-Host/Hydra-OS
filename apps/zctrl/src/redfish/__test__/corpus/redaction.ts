import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { canonicalMac, intToIpv4, ipInCidr, ipv4ToInt, ipv6ToBigInt, isIpv4, isRecord } from '@repo/utils';

export interface FixtureDocument {
  readonly uri: string;
  readonly body: Record<string, unknown>;
}

type PatternClass = 'mac' | 'uuid' | 'ipv4' | 'ipv6' | 'email';

type KeyClass = 'serial' | 'host' | 'user';

const PATTERN_CLASSES: readonly PatternClass[] = ['mac', 'uuid', 'ipv4', 'ipv6', 'email'];

const PATTERNS: Readonly<Record<PatternClass, RegExp>> = {
  mac: /(?<![0-9A-Fa-f:-])[0-9A-Fa-f]{2}([:-])[0-9A-Fa-f]{2}(?:\1[0-9A-Fa-f]{2}){4}(?![0-9A-Fa-f:-])/g,
  uuid: /(?<![0-9A-Fa-f-])[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}(?![0-9A-Fa-f-])/g,
  ipv4: /(?<![\w.-])\d{1,3}(?:\.\d{1,3}){3}(?![\w-]|\.\d)/g,
  ipv6: /(?<![\w:.])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![\w:.])/g,
  email: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
};

const DEVICE_PATH_MAC = /MAC\(([0-9A-Fa-f]{12})(?=,)/g;

export const NEVER_ALLOWED: readonly RegExp[] = [
  /\/AccountService(\/|$)/i,
  /\/SessionService(\/|$)/i,
  /\/CertificateService(\/|$)/i,
  /\/LicenseService(\/|$)/i,
  /\/Licen[sc]e/i,
  /\/DellAttributes\/iDRAC\.Embedded\.1(\/|$)/,
  /\/DellAttributes\/LifecycleController\.Embedded\.1(\/|$)/,
  /\/Managers\/[^/]+\/NetworkProtocol(\/|$)/,
  /\/(SNMP|RADIUS|SMTP|LDAP)(\/|$)/i,
  /\/LogServices\/.*\/Entries(\/|\?|$)/,
  /\/EventService\/Subscriptions(\/|$)/,
  /\/LicenseManager(\/|$)/i,
  /\/DellLicens/i,
];

const CREDENTIAL_VALUE_KEYS: readonly RegExp[] = [
  /^Password$/i,
  /^Administrator_Password/,
  /^SHA256.*Password/,
  /ChapSecret$/,
  /^IPMIKey$/,
  /v3Key$/,
  /^SNMPv3(Auth|Priv)/,
  /^LicenseKey$/,
  /Communit(y|ies)/i,
  /^RadiusSecret$/,
  /^SmtpPassword$/,
  /^HTTPProxyPassword$/,
  /Password$/,
];

const CREDENTIAL_NAMED = /(Password|Passphrase|Secret|Salt|Key$|Communit)/;

const SECRET_SHAPED: readonly RegExp[] = [
  /^[0-9A-Fa-f]{16,}$/,
  /^[A-Za-z0-9+/]{20,}={0,2}$/,
  /^\$(1|2[aby]?|5|6|y)\$/,
  /^[A-Z0-9]{5}(-[A-Z0-9]{5}){3,}$/,
];

const ENUM_WORD = /^[A-Za-z]+$/;
const SERIAL_KEYS: ReadonlySet<string> = new Set([
  'SerialNumber',
  'SKU',
  'AssetTag',
  'ServiceTag',
  'ChassisServiceTag',
  'BoardSerialNumber',
  'SystemServiceTag',
  'ExpressServiceCode',
]);
const HOST_KEYS: ReadonlySet<string> = new Set(['HostName', 'Hostname', 'FQDN', 'DomainName']);
const USER_KEYS: ReadonlySet<string> = new Set(['UserName', 'Username', 'User', 'LoginName']);
const KEY_CLASSES: readonly (readonly [KeyClass, ReadonlySet<string>])[] = [
  ['serial', SERIAL_KEYS],
  ['host', HOST_KEYS],
  ['user', USER_KEYS],
];
const VERSION_KEY = /(Version|Firmware)$/;
const BLANKED_KEYS: ReadonlySet<string> = new Set(['PostalAddress', 'Placement']);
const CERTIFICATE_KEY = 'CertificateString';
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/;
const PLACEHOLDERS: readonly RegExp[] = [
  /^$/,
  /^(null|none|n\/a|na|unknown|not specified|not applicable|default string)$/i,
  /^to be filled/i,
  /^0+$/,
  /^0123456789/,
  /^system (serial number|manufacturer|product name|version|sku number)$/i,
];
const ANNOTATION_DOMAIN = /@(odata|Redfish|Message)\./i;
const MAC_SENTINELS: ReadonlySet<string> = new Set(['00:00:00:00:00:00', 'ff:ff:ff:ff:ff:ff']);
const UUID_SENTINEL = /^(0{8}-0{4}-0{4}-0{4}-0{12}|[fF]{8}-[fF]{4}-[fF]{4}-[fF]{4}-[fF]{12})$/;
const IPV6_SENTINELS: ReadonlySet<bigint> = new Set([0n, 1n]);
const PRIVATE_IPV4: readonly string[] = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10'];
const SENTINEL_IPV4: readonly string[] = ['0.0.0.0/32', '127.0.0.0/8', '169.254.0.0/16', '255.255.255.255/32'];
const RENDERED_IPV4: readonly string[] = ['198.18.0.0/15', '203.0.113.0/24'];
const RESPONSE_HEADER_ALLOWLIST: ReadonlySet<string> = new Set([
  'etag',
  'location',
  'taskmonitor',
  'content-type',
  'retry-after',
  'odata-version',
  'allow',
  'link',
]);
const FORBIDDEN_RESPONSE_HEADERS: ReadonlySet<string> = new Set(['set-cookie', 'www-authenticate']);
const KEY_FILE_TEXT = /^(?:[0-9a-f]{2}){32,}$/;

export const SYNTHETIC_CERTIFICATE = '-----BEGIN CERTIFICATE-----\nREDACTED\n-----END CERTIFICATE-----\n';
export const REDACTED_TIMESTAMP = '2000-01-01T00:00:00+00:00';

function lastSegment(key: string): string {
  return key.split('.').pop() ?? key;
}

function isCredentialValueKey(key: string): boolean {
  return CREDENTIAL_VALUE_KEYS.some((pattern) => pattern.test(key) || pattern.test(lastSegment(key)));
}

function isCredentialNamed(key: string): boolean {
  if (key.startsWith('#') || key.includes('@')) return false;
  return CREDENTIAL_NAMED.test(key) || CREDENTIAL_NAMED.test(lastSegment(key));
}

function keyClassOf(key: string | null): KeyClass | null {
  if (key === null) return null;
  return KEY_CLASSES.find(([, keys]) => keys.has(key))?.[0] ?? null;
}

function isPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  return PLACEHOLDERS.some((pattern) => pattern.test(trimmed));
}

function isNetmask(candidate: string): boolean {
  const value = ipv4ToInt(candidate);
  if (value === null || value === 0) return false;
  const inverted = ~value >>> 0;
  return (inverted & (inverted + 1)) === 0;
}

const LIVE: Readonly<Record<PatternClass, (candidate: string) => boolean>> = {
  mac: (candidate) => !MAC_SENTINELS.has(canonicalMac(candidate) ?? ''),
  uuid: (candidate) => !UUID_SENTINEL.test(candidate),
  ipv4: (candidate) =>
    isIpv4(candidate) && !isNetmask(candidate) && !SENTINEL_IPV4.some((cidr) => ipInCidr(candidate, cidr)),
  ipv6: (candidate) => {
    const value = ipv6ToBigInt(candidate);
    return value !== null && !IPV6_SENTINELS.has(value);
  },
  email: (candidate) => !ANNOTATION_DOMAIN.test(candidate),
};

const RENDERED: Readonly<Record<PatternClass, (candidate: string) => boolean>> = {
  mac: (candidate) => (canonicalMac(candidate) ?? '').startsWith('02:'),
  uuid: (candidate) => candidate.charAt(14) === '8' && /[89abAB]/.test(candidate.charAt(19)),
  ipv4: (candidate) => RENDERED_IPV4.some((cidr) => ipInCidr(candidate, cidr)),
  ipv6: (candidate) => {
    const value = ipv6ToBigInt(candidate);
    if (value === null) return false;
    return value >> 96n === 0x20010db8n || (value >> 118n === 0x3fan && ((value >> 48n) & 0xffffn) === 0x200n);
  },
  email: (candidate) => candidate.toLowerCase().endsWith('@example.test'),
};

// the patterns anchor on the end of the path, so a query or a fragment must not hide a resource from them
export function isNeverAllowed(uri: string): boolean {
  const path = uri.replace(/[?#].*$/s, '');
  return NEVER_ALLOWED.some((pattern) => pattern.test(path) || pattern.test(uri));
}

export function allowlistedResponseHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (RESPONSE_HEADER_ALLOWLIST.has(name.toLowerCase())) kept[name] = value;
  }
  return kept;
}

export function filterResponseHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const forbidden = Object.keys(headers).find((name) => FORBIDDEN_RESPONSE_HEADERS.has(name.toLowerCase()));
  if (forbidden !== undefined) throw new Error(`response header ${forbidden} must never be stored`);
  return allowlistedResponseHeaders(headers);
}

function unredactedClasses(value: string, key: string | null): string[] {
  if (key !== null && VERSION_KEY.test(key)) return [];
  const found: string[] = [];
  if (value.includes('-----BEGIN') && value !== SYNTHETIC_CERTIFICATE) found.push('certificate');
  for (const cls of PATTERN_CLASSES) {
    for (const match of value.matchAll(PATTERNS[cls])) {
      if (LIVE[cls](match[0]) && !RENDERED[cls](match[0])) found.push(cls);
    }
  }
  for (const [, mac] of value.matchAll(DEVICE_PATH_MAC)) {
    if (mac === undefined) throw new Error('DEVICE_PATH_MAC matched without its capture group');
    if (LIVE.mac(mac) && !RENDERED.mac(mac)) found.push('mac');
  }
  if (key !== null && HOST_KEYS.has(key) && !isPlaceholder(value) && !/^host-[0-9a-f]{8}(\.example\.test)?$/.test(value)) {
    found.push('host');
  }
  if (key !== null && USER_KEYS.has(key) && !isPlaceholder(value) && !/^user-[0-9a-f]{8}$/.test(value)) {
    found.push('user');
  }
  return found;
}

export function findUnredacted(value: unknown, path = '$', key: string | null = null): string[] {
  if (typeof value === 'string') return unredactedClasses(value, key).map((found) => `${path}: ${found}`);
  if (Array.isArray(value)) return value.flatMap((item, index) => findUnredacted(item, `${path}[${index}]`, key));
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([childKey, child]) => [
    ...unredactedClasses(childKey, null).map((found) => `${path}.<key>: ${found}`),
    ...(isCredentialValueKey(childKey) && typeof child === 'string' ? [`${path}.${childKey}: credential value`] : []),
    ...findUnredacted(child, `${path}.${childKey}`, childKey),
  ]);
}

function firstSecretShapedKey(value: unknown, key: string | null): string | null {
  if (typeof value === 'string') {
    const secret = key !== null && isCredentialNamed(key) && !ENUM_WORD.test(value);
    return secret && SECRET_SHAPED.some((pattern) => pattern.test(value)) ? key : null;
  }
  const children: [string | null, unknown][] = Array.isArray(value)
    ? value.map((item): [string | null, unknown] => [key, item])
    : isRecord(value)
      ? Object.entries(value)
      : [];
  for (const [childKey, child] of children) {
    const found = firstSecretShapedKey(child, childKey);
    if (found !== null) return found;
  }
  return null;
}

export function readRedactionKey(file: string): Buffer {
  const text = readFileSync(file, 'utf8').trim();
  if (!KEY_FILE_TEXT.test(text)) throw new Error(`${file} must hold a lowercase hex key of at least 32 bytes`);
  return Buffer.from(text, 'hex');
}

export class Redactor {
  private collected = false;
  private readonly substitutions = new Map<string, string>();
  private readonly wholeValues = new Map<string, string>();
  private readonly keyed = new Map<string, string>();
  private ordered: readonly (readonly [string, string])[] | null = null;
  private readonly renderers: Readonly<Record<PatternClass, (raw: string) => string>> = {
    mac: (raw) => this.renderMac(raw),
    uuid: (raw) => this.renderUuid(raw),
    ipv4: (raw) => this.renderIpv4(raw),
    ipv6: (raw) => this.renderIpv6(raw),
    email: (raw) => `user-${this.hex8('email', raw)}@example.test`,
  };
  private readonly keyRenderers: Readonly<Record<KeyClass, (raw: string) => string>> = {
    serial: (raw) => this.renderSerial(raw),
    host: (raw) => `host-${this.hex8('host', raw)}${raw.includes('.') ? '.example.test' : ''}`,
    user: (raw) => `user-${this.hex8('user', raw)}`,
  };

  constructor(private readonly key: Buffer) {
    if (key.length < 32) throw new Error('the redaction key needs at least 32 bytes');
  }

  get rawValues(): readonly string[] {
    return [...this.substitutions.keys()];
  }

  collect(documents: readonly FixtureDocument[]): void {
    for (const document of documents) {
      this.collectString(document.uri, null);
      this.collectValue(document.body, null);
    }
    this.collected = true;
  }

  rewriteDocuments(documents: readonly FixtureDocument[]): FixtureDocument[] {
    if (!this.collected) throw new Error('redaction guard: collect must run before rewriteDocuments');
    const rewritten = documents.map((document) => ({
      uri: this.rewriteString(document.uri, null),
      body: this.rewriteRecord(document.body),
    }));
    for (const document of rewritten) {
      const key = firstSecretShapedKey(document.body, null);
      if (key !== null) throw new Error(`redaction guard: a secret-shaped value remains under "${key}" in ${document.uri}`);
    }
    return rewritten;
  }

  redactDocuments(documents: readonly FixtureDocument[]): FixtureDocument[] {
    this.collect(documents);
    return this.rewriteDocuments(documents);
  }

  rewriteValue(value: unknown): unknown {
    if (typeof value === 'string') return this.rewriteString(value, null);
    if (Array.isArray(value)) return value.map((item) => this.rewriteValue(item));
    if (isRecord(value)) return this.rewriteRecord(value);
    return value;
  }

  private collectValue(value: unknown, key: string | null): void {
    if (typeof value === 'string') {
      this.collectString(value, key);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) this.collectValue(item, key);
      return;
    }
    if (!isRecord(value)) return;
    for (const [childKey, child] of Object.entries(value)) {
      this.collectString(childKey, null);
      this.collectValue(child, childKey);
    }
  }

  private collectString(value: string, key: string | null): void {
    if (key !== null && (isCredentialValueKey(key) || VERSION_KEY.test(key) || key === CERTIFICATE_KEY)) return;
    if (ISO_TIMESTAMP.test(value) || isPlaceholder(value)) return;
    const keyClass = keyClassOf(key);
    if (keyClass !== null) {
      const rendered = this.keyRenderers[keyClass](value);
      this.keyed.set(`${keyClass}\u0000${value}`, rendered);
      this.remember(value, rendered);
    }
    for (const cls of PATTERN_CLASSES) {
      for (const match of value.matchAll(PATTERNS[cls])) {
        if (LIVE[cls](match[0])) this.remember(match[0], this.renderers[cls](match[0]));
      }
    }
    for (const [, mac] of value.matchAll(DEVICE_PATH_MAC)) {
      if (mac === undefined) throw new Error('DEVICE_PATH_MAC matched without its capture group');
      if (LIVE.mac(mac)) this.remember(mac, this.renderMac(mac));
    }
  }

  private remember(raw: string, rendered: string): void {
    if (raw === rendered) return;
    if (raw.length >= 6) this.substitutions.set(raw, rendered);
    else this.wholeValues.set(raw, rendered);
    this.ordered = null;
  }

  private orderedSubstitutions(): readonly (readonly [string, string])[] {
    this.ordered ??= [...this.substitutions.entries()].sort((a, b) => b[0].length - a[0].length);
    return this.ordered;
  }

  private rewriteString(value: string, key: string | null): string {
    if (ISO_TIMESTAMP.test(value)) return REDACTED_TIMESTAMP;
    if (value.includes('-----BEGIN')) return SYNTHETIC_CERTIFICATE;
    if (key !== null && VERSION_KEY.test(key)) return value;
    const keyClass = keyClassOf(key);
    const keyed = keyClass === null ? undefined : this.keyed.get(`${keyClass}\u0000${value}`);
    if (keyed !== undefined) return keyed;
    const whole = this.wholeValues.get(value);
    if (whole !== undefined) return whole;
    let rewritten = value;
    for (const [raw, rendered] of this.orderedSubstitutions()) {
      if (rewritten.includes(raw)) rewritten = rewritten.split(raw).join(rendered);
    }
    return rewritten;
  }

  private rewriteRecord(record: Record<string, unknown>): Record<string, unknown> {
    const rewritten: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      const name = this.rewriteString(key, null);
      if (isCredentialValueKey(key) && (typeof value === 'string' || typeof value === 'number')) rewritten[name] = null;
      else if (BLANKED_KEYS.has(key) && isRecord(value)) rewritten[name] = {};
      else if (key === CERTIFICATE_KEY && typeof value === 'string') rewritten[name] = SYNTHETIC_CERTIFICATE;
      else if (typeof value === 'string') rewritten[name] = this.rewriteString(value, key);
      else rewritten[name] = this.rewriteValue(value);
    }
    return rewritten;
  }

  private digest(cls: string, raw: string): Buffer {
    return createHmac('sha256', this.key).update(`${cls}\u0000${raw.toLowerCase()}`).digest();
  }

  private hex8(cls: string, raw: string): string {
    return this.digest(cls, raw).toString('hex').slice(0, 8);
  }

  private renderMac(raw: string): string {
    const separator = raw.length === 12 ? '' : raw.charAt(2);
    const tail = [...this.digest('mac', canonicalMac(raw) ?? raw).subarray(0, 5)].map((byte) =>
      byte.toString(16).padStart(2, '0'),
    );
    const text = ['02', ...tail].join(separator);
    return /[A-F]/.test(raw) ? text.toUpperCase() : text;
  }

  private renderUuid(raw: string): string {
    const bytes = Buffer.from(this.digest('uuid', raw).subarray(0, 16));
    bytes[6] = (bytes.readUInt8(6) & 0x0f) | 0x80;
    bytes[8] = (bytes.readUInt8(8) & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    const text = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
    return /[A-F]/.test(raw) ? text.toUpperCase() : text;
  }

  private renderIpv4(raw: string): string {
    const value = ipv4ToInt(raw) ?? 0;
    if (PRIVATE_IPV4.some((cidr) => ipInCidr(raw, cidr))) {
      const network = intToIpv4((value & 0xffffff00) >>> 0);
      const index = this.digest('ipv4', network).readUInt16BE(0) % 512;
      return intToIpv4(((ipv4ToInt('198.18.0.0') ?? 0) + index * 256 + (value & 0xff)) >>> 0);
    }
    return `203.0.113.${(this.digest('ipv4', raw).readUInt8(0) % 254) + 1}`;
  }

  private renderIpv6(raw: string): string {
    const value = ipv6ToBigInt(raw) ?? 0n;
    const digest = this.digest('ipv6', raw);
    const group = (index: number): string => digest.readUInt16BE(index * 2).toString(16);
    if (value >> 118n === 0x3fan) return `fe80::200:${group(0)}:${group(1)}:${group(2)}`;
    return `2001:db8:${group(0)}:${group(1)}:${group(2)}:${group(3)}:${group(4)}:${group(5)}`;
  }

  private renderSerial(raw: string): string {
    const digest = this.digest('serial', raw);
    return [...raw]
      .map((character, index) => {
        const byte = digest.readUInt8(index % digest.length);
        if (/\d/.test(character)) return String(byte % 10);
        if (/[A-Z]/.test(character)) return String.fromCharCode(65 + (byte % 26));
        if (/[a-z]/.test(character)) return String.fromCharCode(97 + (byte % 26));
        return character;
      })
      .join('');
  }
}
