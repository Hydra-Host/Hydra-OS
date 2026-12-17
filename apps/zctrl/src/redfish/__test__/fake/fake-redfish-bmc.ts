import { isRecord } from '@repo/utils';

import type { FakeClock } from '../../../__test__/fake-clock.js';
import { type GoldenTape, sha256 } from '../../../__test__/golden-transcript.js';
import {
  headerValue,
  type JsonRecord,
  type RedfishHttpResponse,
  type RedfishRequester,
  type RedfishRequestParams,
} from '../../vendor/base/base.js';
import { endpointOf } from '../corpus/replay.js';
import { ReplaySession, type Transcript } from '../corpus/transcript.js';
import { statusForErrorBody } from './message-status.js';
import type { FakePersonality, PatchReply, SettingsSemantics } from './personalities.js';

export interface FakeEndpoints {
  readonly system: string;
  readonly bios: string;
  readonly settings: string;
  readonly resetTarget: string;
}

export type ApplyOnResetKnob = 'personality' | 'never' | { readonly fromReset: number };

export interface FakeKnobs {
  readonly patchReplies?: readonly PatchReply[];
  readonly patchReplyDefault?: PatchReply;
  readonly failPatchKeys?: readonly string[];
  readonly failPatchKeysOnce?: readonly string[];
  readonly applyOnReset?: ApplyOnResetKnob;
  readonly dellJobAccepts?: boolean;
}

export interface FakeRequest {
  readonly method: string;
  readonly path: string;
  readonly ifMatch: string | null;
  readonly contentType: string | null;
  readonly body: string | null;
}

export interface FakeResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
}

export type FakeOutage = 'none' | 'refused';

const JSON_HEADERS: Readonly<Record<string, string>> = { 'content-type': 'application/json' };

const SUCCESS_REPLY: JsonRecord = {
  '@Message.ExtendedInfo': [
    { MessageId: 'Base.1.8.Success', Message: 'Successfully Completed Request', Resolution: 'None', Severity: 'OK' },
  ],
};

const LC_READY: JsonRecord = { LCStatus: 'Ready', RTStatus: 'Ready', ServerStatus: 'OutOfPOST', Status: 'Ready' };

const READ_ONLY_DEPENDENT_MESSAGE =
  'Unable to modify the attribute because the attribute is read-only and depends on other attributes.';

const REMOVE_PROPERTY = 'Remove the property from the request body and resubmit the request.';

function errorBody(messageId: string, message: string, resolution: string): JsonRecord {
  return {
    error: {
      code: 'Base.1.8.GeneralError',
      message: 'A general error has occurred. See ExtendedInfo for more information.',
      '@Message.ExtendedInfo': [{ MessageId: messageId, Message: message, Resolution: resolution, Severity: 'Warning' }],
    },
  };
}

function reply(status: number, body: JsonRecord, headers: Readonly<Record<string, string>> = {}): FakeResponse {
  return { status, headers: { ...JSON_HEADERS, ...headers }, text: JSON.stringify(body) };
}

const METHOD_NOT_ALLOWED = (): FakeResponse =>
  reply(405, errorBody('Base.1.8.OperationNotAllowed', 'The operation is not allowed on this resource.', 'None.'));

interface ScriptedPatchReply {
  readonly applies: boolean;
  readonly response: () => FakeResponse;
}

const PATCH_REPLIES: Readonly<Record<PatchReply, ScriptedPatchReply>> = {
  extendedInfoSuccess: { applies: true, response: () => reply(200, SUCCESS_REPLY) },
  bare: { applies: true, response: () => reply(200, {}) },
  readOnlyDependent: {
    applies: false,
    response: () => reply(400, errorBody('Base.1.8.PropertyNotWritable', READ_ONLY_DEPENDENT_MESSAGE, REMOVE_PROPERTY)),
  },
  retryResolution: {
    applies: false,
    response: () =>
      reply(
        503,
        errorBody(
          'Base.1.8.ServiceTemporarilyUnavailable',
          'The service is temporarily unavailable.',
          'Wait for the indicated retry duration and retry the operation.',
        ),
      ),
  },
};

function clone<T>(value: T): T {
  return structuredClone(value);
}

function deepMerge(base: JsonRecord, patch: JsonRecord): JsonRecord {
  const merged: JsonRecord = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const current = merged[key];
    merged[key] = isRecord(current) && isRecord(value) ? deepMerge(current, value) : clone(value);
  }
  return merged;
}

function leafKeys(attributes: JsonRecord): string[] {
  return Object.entries(attributes).flatMap(([key, value]) => (isRecord(value) ? leafKeys(value) : [key]));
}

function differing(candidate: JsonRecord, live: JsonRecord): JsonRecord {
  const pending: JsonRecord = {};
  for (const [key, value] of Object.entries(candidate)) {
    if (JSON.stringify(value) !== JSON.stringify(live[key])) pending[key] = value;
  }
  return pending;
}

function parseBody(body: string | null): unknown {
  if (body === null) return null;
  try {
    return JSON.parse(body);
  } catch {
    return { nonJson: true, bytes: Buffer.byteLength(body, 'utf8'), sha256: sha256(body) };
  }
}

function storedPage(value: JsonRecord): { readonly contentType: string; readonly text: string } | null {
  const keys = Object.keys(value);
  const [key] = keys;
  if (keys.length !== 1 || (key !== 'unknown' && key !== 'xml')) return null;
  const text = value[key];
  return typeof text === 'string' ? { contentType: key === 'xml' ? 'application/xml' : 'text/html', text } : null;
}

const SETTINGS_VIEWS: Readonly<
  Record<SettingsSemantics, (base: JsonRecord, live: JsonRecord, pending: JsonRecord) => JsonRecord>
> = {
  fullEcho: (base, live, pending) => ('Attributes' in base ? { ...base, Attributes: deepMerge(live, pending) } : base),
  delta: (base, _live, pending) => ({ ...base, Attributes: clone(pending) }),
  emptyUntilWrite: (base, _live, pending) =>
    Object.keys(pending).length === 0 ? base : { ...base, Attributes: clone(pending) },
  noSettingsObject: (base) => base,
  settingsWithoutObject: (base) => base,
  licenseGated: (base) => base,
  biosAbsent: (base) => base,
};

export class FakeRedfishBmc {
  readonly session = new ReplaySession();
  outage: FakeOutage = 'none';
  tape: GoldenTape | null = null;
  resets = 0;
  private live: JsonRecord;
  private pending: JsonRecord;
  private readonly overlay = new Map<string, JsonRecord>();
  private readonly versions = new Map<string, number>();
  private readonly patchScript: PatchReply[];
  private readonly failedOnce = new Set<string>();
  private readonly jobs: JsonRecord[] = [];
  private readonly jobPolls = new Map<string, number>();
  private readonly methods: Readonly<Record<string, (request: FakeRequest) => FakeResponse>> = {
    GET: (request) => this.get(request.path),
    PATCH: (request) => this.patch(request),
    POST: (request) => this.post(request),
  };

  constructor(
    private readonly transcript: Transcript,
    readonly personality: FakePersonality,
    readonly endpoints: FakeEndpoints,
    private readonly clock: FakeClock,
    private readonly knobs: FakeKnobs = {},
  ) {
    const bios = transcript.document(endpoints.bios) ?? {};
    this.live = isRecord(bios['Attributes']) ? clone(bios['Attributes']) : {};
    const settings = endpoints.settings === '' ? undefined : transcript.document(endpoints.settings);
    const scheduled = settings !== undefined && isRecord(settings['Attributes']) ? clone(settings['Attributes']) : {};
    this.pending = personality.settingsSemantics.value === 'fullEcho' ? differing(scheduled, this.live) : scheduled;
    this.patchScript = [...(knobs.patchReplies ?? [])];
  }

  get liveAttributes(): JsonRecord {
    return clone(this.live);
  }

  get pendingAttributes(): JsonRecord {
    return clone(this.pending);
  }

  get missed(): string[] {
    return [...new Set(this.session.missed)].sort();
  }

  readonly requester: RedfishRequester = (params: RedfishRequestParams): Promise<RedfishHttpResponse> => {
    const request: FakeRequest = {
      method: params.method.toUpperCase(),
      path: endpointOf(params.url),
      ifMatch: headerValue(params.headers, 'If-Match') ?? null,
      contentType: headerValue(params.headers, 'Content-Type') ?? null,
      body: params.body,
    };
    const taped = {
      method: request.method,
      path: request.path,
      ifMatch: request.ifMatch,
      contentType: request.contentType,
      body: parseBody(request.body),
    };
    if (this.outage === 'refused') {
      this.tape?.request({ ...taped, status: null, error: 'ECONNREFUSED', response: null });
      return Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    }
    const response = this.handle(request);
    this.tape?.request({
      ...taped,
      status: response.status,
      error: null,
      response: request.method === 'GET' ? { sha256: sha256(response.text) } : parseBody(response.text),
    });
    return Promise.resolve({ status: response.status, text: response.text, headers: { ...response.headers } });
  };

  handle(request: FakeRequest): FakeResponse {
    const method = this.methods[request.method];
    return method === undefined ? METHOD_NOT_ALLOWED() : method(request);
  }

  private get(path: string): FakeResponse {
    const job = this.pollJob(path);
    if (job !== null) {
      this.session.record(path, 'exact');
      return reply(200, job, { ETag: this.etag(path, job) });
    }
    const hit = this.transcript.resolve(path);
    this.session.record(path, hit.outcome);
    if (hit.outcome === 'missed' || !isRecord(hit.value)) return reply(404, {});
    const page = storedPage(hit.value);
    if (page !== null) return { status: 500, headers: { 'content-type': page.contentType }, text: page.text };
    if ('error' in hit.value) return reply(statusForErrorBody(hit.value), hit.value);
    const document = this.view(path, hit.value);
    return reply(200, document, { ETag: this.etag(path, document) });
  }

  private view(path: string, stored: JsonRecord): JsonRecord {
    const bare = path.split('?')[0] ?? path;
    const base = this.overlay.get(bare) ?? stored;
    if (bare === this.endpoints.bios && isRecord(base['Attributes'])) return { ...base, Attributes: clone(this.live) };
    if (this.endpoints.settings !== '' && bare === this.endpoints.settings) {
      return SETTINGS_VIEWS[this.personality.settingsSemantics.value](base, this.live, this.pending);
    }
    const jobs = this.personality.jobModel.value;
    if (jobs.kind === 'dellLifecycle' && bare === jobs.jobsCollection.value) {
      const members = Array.isArray(base['Members']) ? base['Members'] : [];
      return { ...base, Members: [...members, ...this.jobs.map((member) => clone(member))] };
    }
    return base;
  }

  private etag(path: string, document: JsonRecord): string {
    const version = this.versions.get(path.split('?')[0] ?? path);
    const stored = document['@odata.etag'];
    if (version === undefined && typeof stored === 'string') return stored;
    return `W/"${version ?? 1}"`;
  }

  private bump(path: string): void {
    this.versions.set(path, (this.versions.get(path) ?? 1) + 1);
  }

  private currentBiosEtag(): string {
    const stored = this.transcript.document(this.endpoints.bios) ?? {};
    return this.etag(this.endpoints.bios, this.view(this.endpoints.bios, stored));
  }

  private patch(request: FakeRequest): FakeResponse {
    const parsed = parseBody(request.body);
    const body = isRecord(parsed) ? parsed : {};
    if (this.endpoints.settings !== '' && request.path === this.endpoints.settings) return this.patchSettings(request, body);
    const target = this.overlay.get(request.path) ?? this.transcript.document(request.path);
    if (target === undefined || 'error' in target) return METHOD_NOT_ALLOWED();
    this.overlay.set(request.path, deepMerge(target, body));
    this.bump(request.path);
    return reply(200, SUCCESS_REPLY);
  }

  private patchSettings(request: FakeRequest, body: JsonRecord): FakeResponse {
    if (request.ifMatch === null && this.personality.etagPolicy.value.requireIfMatch) {
      return reply(
        428,
        errorBody(
          'Base.1.8.PreconditionRequired',
          'A precondition header or annotation is required to change this resource.',
          'Add an If-Match header to the request and resubmit the request.',
        ),
      );
    }
    if (request.ifMatch !== null && request.ifMatch !== this.currentBiosEtag()) {
      return reply(
        412,
        errorBody(
          'Base.1.8.PreconditionFailed',
          'The ETag supplied did not match the ETag required to change this resource.',
          'Try the operation again using the appropriate ETag.',
        ),
      );
    }
    const attributes = isRecord(body['Attributes']) ? body['Attributes'] : {};
    const refused = leafKeys(attributes).find((key) => this.refuses(key));
    if (refused !== undefined) {
      return reply(
        400,
        errorBody(
          'Base.1.8.PropertyNotWritable',
          `The property ${refused} is a read only property and cannot be assigned a value.`,
          REMOVE_PROPERTY,
        ),
      );
    }
    const scripted =
      PATCH_REPLIES[this.patchScript.shift() ?? this.knobs.patchReplyDefault ?? this.personality.patchReply.value];
    if (scripted.applies) {
      this.pending = deepMerge(this.pending, attributes);
      this.bump(this.endpoints.settings);
    }
    return scripted.response();
  }

  private refuses(key: string): boolean {
    if (this.knobs.failPatchKeys?.includes(key) === true) return true;
    if (this.knobs.failPatchKeysOnce?.includes(key) !== true || this.failedOnce.has(key)) return false;
    this.failedOnce.add(key);
    return true;
  }

  private post(request: FakeRequest): FakeResponse {
    const parsed = parseBody(request.body);
    const body = isRecord(parsed) ? parsed : {};
    if (request.path === this.endpoints.resetTarget) return this.reset(body);
    const jobs = this.personality.jobModel.value;
    if (jobs.kind === 'dellLifecycle') {
      if (request.path === jobs.jobsCollection.value) return this.createJob(jobs.jobsCollection.value);
      if (request.path === jobs.lcStatusAction.value) return reply(200, LC_READY);
    }
    return METHOD_NOT_ALLOWED();
  }

  private reset(body: JsonRecord): FakeResponse {
    this.resets += 1;
    const resetType = typeof body['ResetType'] === 'string' ? body['ResetType'] : 'ForceRestart';
    this.powerCycle(resetType === 'ForceOff' || resetType === 'GracefulShutdown' ? 'Off' : 'On');
    if (this.appliesOnReset()) this.applyPending();
    return reply(200, SUCCESS_REPLY);
  }

  private appliesOnReset(): boolean {
    const knob = this.knobs.applyOnReset ?? 'personality';
    if (knob === 'never') return false;
    if (knob === 'personality') return this.personality.applyOnReset.value === 'immediate';
    return this.resets >= knob.fromReset;
  }

  private powerCycle(powerState: string): void {
    const system = this.overlay.get(this.endpoints.system) ?? this.transcript.document(this.endpoints.system) ?? {};
    const updated: JsonRecord = { ...system, PowerState: powerState };
    if (this.personality.resetModel.value.lastResetTime === 'advance') {
      updated['LastResetTime'] = new Date(this.clock.now()).toISOString();
    }
    this.overlay.set(this.endpoints.system, updated);
    this.bump(this.endpoints.system);
  }

  private applyPending(): void {
    this.live = deepMerge(this.live, this.pending);
    this.pending = {};
    this.bump(this.endpoints.bios);
    if (this.endpoints.settings !== '') this.bump(this.endpoints.settings);
  }

  private createJob(collection: string): FakeResponse {
    if (this.knobs.dellJobAccepts === false) {
      return reply(
        400,
        errorBody('Base.1.8.GeneralError', 'The BIOS configuration job was not created.', 'Retry the operation.'),
      );
    }
    const id = `JID_${String(this.jobs.length + 1).padStart(12, '0')}`;
    const uri = `${collection}/${id}`;
    this.jobs.push({
      '@odata.id': uri,
      Id: id,
      JobType: 'BIOSConfiguration',
      JobState: 'Scheduled',
      PercentComplete: 0,
      Message: 'Task successfully scheduled.',
      StartTime: new Date(this.clock.now()).toISOString(),
    });
    return { status: 202, headers: { ...JSON_HEADERS, Location: uri }, text: '{}' };
  }

  private pollJob(path: string): JsonRecord | null {
    const job = this.jobs.find((candidate) => candidate['@odata.id'] === path);
    if (job === undefined) return null;
    const model = this.personality.jobModel.value;
    const total = model.kind === 'dellLifecycle' ? model.pollsToComplete : 1;
    const polls = (this.jobPolls.get(path) ?? 0) + 1;
    this.jobPolls.set(path, polls);
    if (polls < total) {
      job['JobState'] = 'Running';
      job['PercentComplete'] = Math.floor((polls * 100) / total);
    } else if (job['JobState'] !== 'Completed') {
      job['JobState'] = 'Completed';
      job['PercentComplete'] = 100;
      job['Message'] = 'Job completed successfully.';
      this.resets += 1;
      this.powerCycle('On');
      this.applyPending();
    }
    return clone(job);
  }
}
