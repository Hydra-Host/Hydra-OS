import http from 'node:http';
import https from 'node:https';

import { extractNestedValue, isRecord } from '@repo/utils';
import { z } from 'zod';
import { envInt } from '../../../common/env-utils.js';
import { getLogger } from '../../../logger/logger.service.js';
import { type BmcCoordinates, bmcCoordinates } from '../../bmc-coordinates.js';
import { maskSecretValues, redactSensitive, sensitiveValues } from '../../redact.js';
import {
  isTlsCertVerificationError,
  redfishRejectUnauthorized,
  redfishTlsVerificationFailureHint,
  warnRedfishTlsVerificationDisabledOnce,
} from '../../redfish.config.js';
import { type BmcResponse, requestBmc } from '../../transport/bmc-response.js';
import { classifyRedfishError } from '../../transport/message-class.js';
import { redfishMessageSchema } from '../../transport/message.js';
import type { RedfishHttpResponse, RedfishRequester, RedfishRequestParams } from '../../transport/requester.js';
import type { TransportFailure, TransportFailureCause } from '../../transport/transport-error.js';

export { sleep } from '@repo/utils';

const APP_CLASS = 'adapters-redfish';
const MISSING: unique symbol = Symbol('missing');

let warnedTlsVerificationFailure = false;
function warnRedfishTlsVerificationFailureOnce(host: string): void {
  if (warnedTlsVerificationFailure) return;
  warnedTlsVerificationFailure = true;
  logger.warning(redfishTlsVerificationFailureHint(host), { appClassName: APP_CLASS });
}

export interface LogContext {
  jobId?: string;
  appClassName?: string;
}

export const logger = {
  debug(message: string, context: LogContext = {}): void {
    void getLogger().debug(message, context);
  },
  info(message: string, context: LogContext = {}): void {
    void getLogger().info(message, context);
  },
  warning(message: string, context: LogContext = {}): void {
    void getLogger().warning(message, context);
  },
  error(message: string, context: LogContext = {}): void {
    void getLogger().error(message, context);
  },
};

export type { RedfishHttpResponse, RedfishRequester, RedfishRequestParams };

class RedfishRequestTimeout extends Error {
  constructor(timeoutS: number) {
    super(`request timed out after ${timeoutS}s`);
    this.name = 'TimeoutError';
  }
}

export function defaultRedfishRequester(params: RedfishRequestParams): Promise<RedfishHttpResponse> {
  return new Promise<RedfishHttpResponse>((resolve, reject) => {
    const url = new URL(params.url);
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;
    const rejectUnauthorized = redfishRejectUnauthorized();
    if (isHttps && !rejectUnauthorized)
      warnRedfishTlsVerificationDisabledOnce((m) => logger.warning(m, { appClassName: APP_CLASS }), url.host);
    const auth = Buffer.from(`${params.username}:${params.password}`, 'utf8').toString('base64');
    const headers: Record<string, string> = { ...params.headers, Authorization: `Basic ${auth}` };
    if (params.body !== null && headers['Content-Length'] === undefined) {
      headers['Content-Length'] = String(Buffer.byteLength(params.body, 'utf8'));
    }
    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: params.method,
        headers,
        timeout: params.timeoutS * 1000,
        ...(isHttps ? { rejectUnauthorized } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const responseHeaders: Record<string, string> = {};
          for (const [name, value] of Object.entries(res.headers)) {
            if (typeof value === 'string') {
              responseHeaders[name] = value;
            } else if (Array.isArray(value)) {
              responseHeaders[name] = value.join(', ');
            }
          }
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
            headers: responseHeaders,
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new RedfishRequestTimeout(params.timeoutS));
    });
    req.on('error', (err) => {
      if (rejectUnauthorized && isTlsCertVerificationError(err)) warnRedfishTlsVerificationFailureOnce(url.host);
      reject(err);
    });
    if (params.body !== null) {
      req.write(params.body);
    }
    req.end();
  });
}

export type JsonRecord = Record<string, unknown>;

export interface CallStackEntry {
  method: string;
  endpoint: string;
  request: JsonRecord;
  response: JsonRecord | null;
  responseHeaders: Record<string, string>;
  status: number | null;
  transportFailure?: TransportFailureCause;
}

export function asRecord(value: unknown): JsonRecord {
  return isRecord(value) ? value : {};
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

export function asStringArray(value: unknown): string[] {
  return asArray(value).filter((item): item is string => typeof item === 'string');
}

// a settings resource omits read-only properties, AttributeRegistry among them (DSP0266), so pass the active one first
export function attributeRegistryName(...biosResources: JsonRecord[]): string | null {
  for (const resource of biosResources) {
    const name = resource['AttributeRegistry'];
    if (typeof name === 'string' && name !== '') return name;
  }
  return null;
}

export function isEmptyRecord(value: JsonRecord): boolean {
  return Object.keys(value).length === 0;
}

export class UninitializedVariableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UninitializedVariableError';
  }
}

export class RecordKeyError extends Error {
  constructor(key: string) {
    super(`RecordKeyError: ${JSON.stringify(key)}`);
    this.name = 'RecordKeyError';
  }
}

export class RecordIndexError extends Error {
  constructor(message = 'index out of range') {
    super(`RecordIndexError: ${message}`);
    this.name = 'RecordIndexError';
  }
}

export class RecordTypeError extends Error {
  constructor(message: string) {
    super(`RecordTypeError: ${message}`);
    this.name = 'RecordTypeError';
  }
}

export class PropertyAccessError extends Error {
  constructor(message: string) {
    super(`PropertyAccessError: ${message}`);
    this.name = 'PropertyAccessError';
  }
}

/** Redfish mixes boolean and integer encodings (0↔false, 1↔true), so a numeric `current` is tolerated. */
export function redfishBoolMatches(current: unknown, desired: boolean): boolean {
  return (
    current === desired ||
    (typeof desired === 'boolean' && typeof current === 'number' && (desired ? 1 : 0) === current)
  );
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    return aKeys.length === bKeys.length && aKeys.every((key) => key in b && deepEqual(a[key], b[key]));
  }
  return false;
}

/** Loose BIOS value equality: identical, boolean/number coerced (0 ↔ false, 1 ↔ true), or deep-equal. */
export function biosValuesEqual(a: unknown, b: unknown): boolean {
  return (
    a === b ||
    (typeof a === 'boolean' && typeof b === 'number' && (a ? 1 : 0) === b) ||
    (typeof b === 'boolean' && typeof a === 'number' && (b ? 1 : 0) === a) ||
    deepEqual(a, b)
  );
}

/** Returns the subset of `pending` entries whose value is not loosely equal to `current`. */
export function diffBiosPendingParams(pendingEntries: Iterable<[string, unknown]>, current: JsonRecord): JsonRecord {
  const pending: JsonRecord = {};
  for (const [key, value] of pendingEntries) {
    const currentValue = key in current ? current[key] : null;
    if (!biosValuesEqual(currentValue ?? null, value === undefined ? null : value)) {
      pending[key] = value;
    }
  }
  return pending;
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

const DEFAULT_REBOOT_WAITS = 15;
const DEFAULT_REBOOT_TIMEOUT_S = 45;

const rebootBudgetEnvSchema = z.object({
  REDFISH_REBOOT_WAITS: envInt(DEFAULT_REBOOT_WAITS),
  REDFISH_REBOOT_TIMEOUT_S: envInt(DEFAULT_REBOOT_TIMEOUT_S),
});

export interface RebootBudget {
  waits: number;
  timeoutS: number;
}

// POST with TME enabled retrains memory, so a large box can outlast the 15 × 45 s default
export function rebootBudget(env: NodeJS.ProcessEnv = process.env): RebootBudget {
  const { REDFISH_REBOOT_WAITS: waits, REDFISH_REBOOT_TIMEOUT_S: timeoutS } = rebootBudgetEnvSchema.parse(env);
  return { waits, timeoutS };
}

export class RedfishDevice {
  jobId: string;
  deviceId: string;
  bmcIp: string;
  username: string;
  password: string;

  protocol: BmcCoordinates['protocol'];
  port: number;
  rebootTimeout: number;
  rebootWaits: number;
  rebootNeeded = false;
  lastHostResetAt: number | null = null; // epoch seconds
  biosRetryAttempts = 15;

  callStack: CallStackEntry[] = [];

  vendor = '';
  controller = '';
  modelFull = '';
  model = '';
  bootState = '';
  bootOptions: string[] = [];

  accountserviceEndpoint = '';
  jobserviceEndpoint = '';
  chassisEndpoint = '';
  managerEndpoint = '';
  networkEndpoint = '';
  rebootEndpoint = '';
  redfishEndpoint = '';
  registriesEndpoint = '';
  securebootEndpoint = '';
  storageEndpoint = '';
  systemEndpoint = '';

  biosGetEndpoint = '';
  biosPatchEndpoint = '';
  biosParams: JsonRecord = {};
  biosPendingParams: JsonRecord = {};

  registry: Record<string, JsonRecord> = {};

  dellLcServiceEndpoint?: string;
  jobsByState?: Record<string, JsonRecord[]>;
  displayNameToAttr?: Record<string, string>;

  constructor(jobId: string, deviceId: string, bmcIp: string, username = '', password = '') {
    this.jobId = jobId;
    this.deviceId = deviceId;
    this.bmcIp = bmcIp;
    this.username = username;
    this.password = password;
    const coords = bmcCoordinates(bmcIp);
    this.protocol = coords.protocol;
    this.port = coords.port;
    const budget = rebootBudget();
    this.rebootTimeout = budget.timeoutS;
    this.rebootWaits = budget.waits;
  }

  tag(): string {
    return `${this.vendor}.${this.controller}.${this.model}`.toLowerCase();
  }
}

type UnreachableLogLine = (endpoint: string, bmc: string, timeoutS: number, failure: TransportFailure) => string;

const CONNECTION_ERROR_LINE: UnreachableLogLine = (endpoint, bmc, _timeoutS, failure) =>
  `Connection error to BMC at ${bmc} for ${endpoint}: ${failure.detail}`;
const UNHANDLED_ERROR_LINE: UnreachableLogLine = (endpoint, _bmc, _timeoutS, failure) =>
  `unhandled error for ${endpoint}: ${failure.errorName}: ${failure.detail}`;

const UNREACHABLE_LOG_LINES: Readonly<Record<TransportFailureCause, UnreachableLogLine>> = {
  refused: CONNECTION_ERROR_LINE,
  reset: CONNECTION_ERROR_LINE,
  hostUnreachable: CONNECTION_ERROR_LINE,
  dnsFailure: CONNECTION_ERROR_LINE,
  timeout: (endpoint, _bmc, timeoutS) => `request timeout for ${endpoint} (${timeoutS}s exceeded)`,
  tls: UNHANDLED_ERROR_LINE,
  unknown: UNHANDLED_ERROR_LINE,
};

function withLogFields(message: string, fields: Readonly<Record<string, unknown>>): string {
  return `${message} ${JSON.stringify(fields)}`;
}

function legacyTextRecord(text: string): JsonRecord {
  return text.startsWith('<?xml') ? { xml: text } : { unknown: text };
}

// a Redfish Message requires only MessageId, so a message without the field contributes nothing
function legacyMessageField(info: unknown, field: 'Message' | 'Resolution'): unknown[] {
  if (!isRecord(info)) throw new RecordKeyError(field);
  if (field in info) return [info[field]];
  if (redfishMessageSchema.safeParse(info).success) return [];
  throw new RecordKeyError(field);
}

function requireMessageText(value: unknown): string {
  if (typeof value !== 'string') throw new RecordTypeError(`expected string in array, got ${typeof value}`);
  return value;
}

type AnsweredBmcResponse = Exclude<BmcResponse, { readonly kind: 'unreachable' }>;

function leavesBmc(base: string, url: string): boolean {
  if (!URL.canParse(url) || !URL.canParse(base)) return true;
  return new URL(url).origin !== new URL(base).origin;
}

async function refuseOtherAddress(): Promise<never> {
  throw new Error('the endpoint does not stay on the address of the BMC');
}

interface RedfishExchange {
  readonly entry: CallStackEntry;
  readonly response: BmcResponse;
}

export class RedfishBaseHandler {
  device: RedfishDevice;
  jobId: string;
  /** @internal Public so vendor profiles can construct sibling handlers with the same injected requester. */
  readonly requester: RedfishRequester;

  constructor(device: RedfishDevice, jobId = '', requester: RedfishRequester = defaultRedfishRequester) {
    this.device = device;
    this.jobId = jobId;
    this.requester = requester;
  }

  async fetch(
    method: string,
    endpoint: string,
    payload: JsonRecord,
    headers?: Record<string, string>,
    timeout = 60,
  ): Promise<JsonRecord> {
    const { entry, response } = await this.exchange(method, endpoint, payload, headers, timeout);
    if (response.kind === 'unreachable') {
      this.logUnreachable(endpoint, timeout, response);
      return {};
    }
    if (response.body.kind === 'text') return entry.response ?? {};
    const record = entry.response;
    if (record === null) {
      const value = response.body.value;
      throw new PropertyAccessError(`cannot read property 'get' of ${Array.isArray(value) ? 'array' : typeof value}`);
    }
    this.logResponseMessages(endpoint, record, response, payload);
    return record;
  }

  /** @internal Public so the identity probe reads the transport's classification, not the legacy record. */
  async readResponse(endpoint: string, timeout = 60): Promise<BmcResponse> {
    const { response } = await this.exchange('GET', endpoint, {}, undefined, timeout);
    if (response.kind === 'unreachable') this.logUnreachable(endpoint, timeout, response);
    return response;
  }

  private async exchange(
    method: string,
    endpoint: string,
    payload: JsonRecord,
    headers: Record<string, string> | undefined,
    timeout: number,
  ): Promise<RedfishExchange> {
    const requestHeaders: Record<string, string> = {
      ...(headers ?? {}),
      Accept: 'application/json',
      'Accept-Encoding': 'identity',
      'Content-Type': 'application/json',
    };

    const base = `${this.device.protocol}://${this.device.bmcIp}:${this.device.port}`;
    const url = `${base}${endpoint}`;
    const hasBody = !isEmptyRecord(payload);

    const entry: CallStackEntry = {
      method,
      endpoint,
      request: payload,
      response: null,
      responseHeaders: {},
      status: null,
    };
    this.device.callStack.push(entry);

    logger.debug(
      `curl -X ${method} -H ` +
        Object.entries(requestHeaders)
          .map(([key, value]) => `'${key}: ${value}'`)
          .join(' -H ') +
        ` ${url}` +
        (hasBody ? ` -d '${JSON.stringify(redactSensitive(payload))}'` : ''),
      { jobId: this.device.jobId, appClassName: APP_CLASS },
    );

    const response = await requestBmc(leavesBmc(base, url) ? refuseOtherAddress : this.requester, {
      url,
      method,
      headers: requestHeaders,
      username: this.device.username,
      password: this.device.password,
      body: hasBody ? JSON.stringify(payload) : null,
      timeoutS: timeout,
    });
    if (response.kind === 'unreachable') {
      entry.transportFailure = response.cause;
      return { entry, response };
    }

    entry.status = response.status;
    if (response.body.kind === 'text') {
      entry.response = legacyTextRecord(response.body.text);
      return { entry, response };
    }
    entry.responseHeaders = { ...response.headers };
    if (isRecord(response.body.value)) entry.response = response.body.value;
    return { entry, response };
  }

  private logUnreachable(endpoint: string, timeout: number, failure: TransportFailure): void {
    const line = UNREACHABLE_LOG_LINES[failure.cause](
      endpoint,
      `${this.device.bmcIp}:${this.device.port}`,
      timeout,
      failure,
    );
    logger.error(withLogFields(line, { cause: failure.cause }), { jobId: this.jobId, appClassName: APP_CLASS });
  }

  private logResponseMessages(
    endpoint: string,
    record: JsonRecord,
    response: AnsweredBmcResponse,
    payload: JsonRecord,
  ): void {
    const context = { jobId: this.jobId, appClassName: APP_CLASS };
    // a BMC can echo what the request sent, and these lines reach the job log
    const secrets = [...sensitiveValues(payload), this.device.password];
    const line = (message: string, fields: Readonly<Record<string, unknown>>): string =>
      maskSecretValues(withLogFields(message, fields), secrets);
    const extendedInfoRaw = '@Message.ExtendedInfo' in record ? record['@Message.ExtendedInfo'] : [];
    if (Array.isArray(extendedInfoRaw) ? extendedInfoRaw.length > 0 : !!extendedInfoRaw) {
      if (!Array.isArray(extendedInfoRaw)) {
        throw new RecordTypeError(`'${extendedInfoRaw === null ? 'null' : typeof extendedInfoRaw}' is not iterable`);
      }
      const messages = extendedInfoRaw
        .flatMap((info) => legacyMessageField(info, 'Message'))
        .map(requireMessageText)
        .join(' ');
      const messageIds = response.messages.map((message) => message.MessageId);
      logger.info(line(`extended info: ${messages}`, { messageIds }), context);
      return;
    }
    if (!('error' in record)) return;
    const { messageIds, messageClass } = classifyRedfishError(record);
    const fields = { status: response.status, messageIds, messageClass };
    if (messageClass === 'licenseGated') {
      logger.info(line(`skipping license-gated ${endpoint} (BMC not licensed to read it)`, fields), context);
      return;
    }
    logger.error(line(`failed to fetch ${endpoint}: ${JSON.stringify(record['error'])}`, fields), context);
  }

  /** @internal Public so brand boot profiles (vendor/<brand>/) can extract BMC response paths. */
  extractNestedValue(
    obj: unknown,
    path: string,
    separator = '_',
    defaultValue: unknown = null,
    silent = true,
  ): unknown {
    if (obj == null || !path) return defaultValue;
    const result = extractNestedValue(obj, path, separator, MISSING);
    if (result === MISSING) {
      if (!silent) {
        logger.error(`failed to extract a value at path "${path}" from ${JSON.stringify(obj)}`, {
          jobId: this.jobId,
          appClassName: APP_CLASS,
        });
      }
      return defaultValue;
    }
    return result;
  }

  /** @internal Public so brand boot profiles (vendor/<brand>/) can extract BMC response paths. */
  extractString(obj: unknown, path: string, separator = '_'): string | null {
    const value = this.extractNestedValue(obj, path, separator);
    return typeof value === 'string' ? value : null;
  }

  /** @internal Public so brand discovery profiles (vendor/<brand>/) can read allowable-value arrays. */
  extractStringArray(obj: unknown, path: string): string[] {
    return asStringArray(this.extractNestedValue(obj, path, '_', []));
  }

  protected lastResponse(): JsonRecord | null {
    const last = this.device.callStack[this.device.callStack.length - 1];
    if (last === undefined) return null;
    return last.response;
  }

  protected lastResponseHeaders(): Record<string, string> {
    const last = this.device.callStack[this.device.callStack.length - 1];
    return last === undefined ? {} : last.responseHeaders;
  }

  protected lastResponseMessages(): unknown[] {
    return this.lastResponseExtendedInfo().flatMap((info) => legacyMessageField(info, 'Message'));
  }

  protected lastResponseResolutions(): unknown[] {
    return this.lastResponseExtendedInfo().flatMap((info) => legacyMessageField(info, 'Resolution'));
  }

  private lastResponseExtendedInfo(): unknown[] {
    const response = this.lastResponse();
    if (response === null) return [];
    const extendedInfoPath = 'error' in response ? 'error_@Message.ExtendedInfo' : '@Message.ExtendedInfo';
    const raw = this.extractNestedValue(response, extendedInfoPath, '_', []);
    if (!Array.isArray(raw)) {
      throw new RecordTypeError(`'${raw === null ? 'null' : typeof raw}' is not iterable`);
    }
    return raw;
  }
}
