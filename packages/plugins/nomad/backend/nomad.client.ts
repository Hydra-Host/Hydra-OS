import { Inject, Injectable, Logger } from '@nestjs/common';
import { Agent, fetch as undiciFetch } from 'undici';
import { z } from 'zod';

import { type NomadConfig, NomadIdSchema } from '../schemas';
import { NOMAD_CONFIG_TOKEN } from './config.token';
import { isNomadNotFound, NomadHttpError, NomadInvalidIdError } from './nomad.errors';
import {
  type DeleteVariableParams,
  type DeregisterJobParams,
  type DispatchJobParams,
  type GetAllocLogsParams,
  type GetEvaluationParams,
  type GetJobAllocationsParams,
  type GetJobParams,
  type GetNodeParams,
  type GetVariableParams,
  type ListVariablesParams,
  NomadDeregisterJobResponseSchema,
  NomadDispatchJobResponseSchema,
  NomadEvaluationStatusSchema,
  NomadJobAllocationsResponseSchema,
  NomadJobDetailSchema,
  NomadJobSummarySchema,
  NomadNodeDetailSchema,
  NomadNodesResponseSchema,
  NomadParsedJobSchema,
  NomadPlanJobResponseSchema,
  NomadSubmitJobResponseSchema,
  NomadValidateJobResponseSchema,
  type NomadVariable,
  NomadVariableListResponseSchema,
  type NomadVariableMetadata,
  NomadVariableSchema,
  type ParseJobParams,
  type PlanJobParams,
  type PutVariableCasParams,
  type PutVariableCasResult,
  type PutVariableParams,
  type SubmitParsedJobParams,
  type ValidateJobParams,
} from './types/nomad-api';

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

/** Fits both the global and the undici RequestInit, so doFetch forwards it whole to either. */
interface NomadFetchInit {
  method: HttpMethod;
  headers: Record<string, string>;
  body: string | undefined;
  redirect: 'manual';
  signal: AbortSignal;
}

/** Per-call options for a client request. */
export interface NomadRequestOptions {
  /** Aborts the request when it fires, on top of the configured per-request timeout. */
  signal?: AbortSignal;
}

/** Default log tail size in bytes for single-shot alloc log reads. */
export const DEFAULT_LOG_OFFSET_BYTES = 16_384;

/** Variable paths contain meaningful slashes; encode each segment, keep the separators. */
function encodeVariablePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

/** Encodes an ID as one path segment; "." and ".." pass encodeURIComponent unchanged, so they are refused first. */
function idSegment(id: string): string {
  const parsed = NomadIdSchema.safeParse(id);
  if (!parsed.success) {
    throw new NomadInvalidIdError(`Nomad ID is not valid: ${parsed.error.issues[0]?.message ?? 'invalid value'}`);
  }
  return encodeURIComponent(parsed.data);
}

/** Config-driven Nomad HTTP client (no Vault/Prisma). */
@Injectable()
export class NomadClient {
  private readonly logger = new Logger(NomadClient.name);
  private readonly dispatcher: Agent | undefined;

  constructor(@Inject(NOMAD_CONFIG_TOKEN) private readonly config: NomadConfig) {
    this.dispatcher = config.tlsSkipVerify ? new Agent({ connect: { rejectUnauthorized: false } }) : undefined;
    if (config.tlsSkipVerify) {
      this.logger.warn(
        'NOMAD_SKIP_VERIFY is enabled — TLS certificate verification is disabled and the Nomad ACL token is exposed to any on-path attacker. Do not use outside a lab.',
      );
    }
  }

  /** Default Nomad namespace from plugin config (request overrides still win at the call site). */
  get defaultNamespace(): string {
    return this.config.namespace;
  }

  async parseJob({ jobHCL, namespace = this.config.namespace, canonicalize = true, variables = '' }: ParseJobParams) {
    return this.request({
      method: 'POST',
      path: `/v1/jobs/parse?namespace=${encodeURIComponent(namespace)}`,
      body: {
        JobHCL: jobHCL,
        Canonicalize: canonicalize,
        Variables: variables,
      },
      schema: NomadParsedJobSchema,
    });
  }

  async validateJob({ job, namespace = this.config.namespace }: ValidateJobParams) {
    return this.request({
      method: 'POST',
      path: `/v1/validate/job?namespace=${encodeURIComponent(namespace)}`,
      body: { Job: job },
      schema: NomadValidateJobResponseSchema,
    });
  }

  async planJob({ jobId, job, namespace = this.config.namespace, diff = true }: PlanJobParams) {
    return this.request({
      method: 'POST',
      path: `/v1/job/${idSegment(jobId)}/plan?namespace=${encodeURIComponent(namespace)}`,
      body: { Job: job, Diff: diff },
      schema: NomadPlanJobResponseSchema,
    });
  }

  /** Submission (Nomad >= 1.6) stores the HCL source + variables so the UI Job Spec tab renders them. */
  async submitParsedJob({ job, namespace = this.config.namespace, source, variables }: SubmitParsedJobParams) {
    return this.request({
      method: 'POST',
      path: `/v1/jobs?namespace=${encodeURIComponent(namespace)}`,
      body: {
        Job: job,
        ...(source
          ? { Submission: { Source: source, Format: 'hcl2', ...(variables ? { Variables: variables } : {}) } }
          : {}),
      },
      schema: NomadSubmitJobResponseSchema,
    });
  }

  async getEvaluation({ evalId, namespace = this.config.namespace }: GetEvaluationParams) {
    return this.request({
      method: 'GET',
      path: `/v1/evaluation/${idSegment(evalId)}?namespace=${encodeURIComponent(namespace)}`,
      schema: NomadEvaluationStatusSchema,
    });
  }

  async getJobAllocations({ jobId, namespace = this.config.namespace }: GetJobAllocationsParams) {
    return this.request({
      method: 'GET',
      path: `/v1/job/${idSegment(jobId)}/allocations?namespace=${encodeURIComponent(namespace)}`,
      schema: NomadJobAllocationsResponseSchema,
    });
  }

  async getJob({ jobId, namespace = this.config.namespace }: GetJobParams) {
    return this.request({
      method: 'GET',
      path: `/v1/job/${idSegment(jobId)}?namespace=${encodeURIComponent(namespace)}`,
      schema: NomadJobSummarySchema,
    });
  }

  /** Full job read (task Config/Resources/Env) for deploy prefill; getJob stays a status summary. */
  async readJob({ jobId, namespace = this.config.namespace }: GetJobParams) {
    return this.request({
      method: 'GET',
      path: `/v1/job/${idSegment(jobId)}?namespace=${encodeURIComponent(namespace)}`,
      schema: NomadJobDetailSchema,
    });
  }

  /** Stop/deregister a job. purge=true removes it from GC history. */
  async deregisterJob({ jobId, namespace = this.config.namespace, purge = false }: DeregisterJobParams) {
    const params = new URLSearchParams({
      namespace,
      purge: purge ? 'true' : 'false',
    });
    return this.request({
      method: 'DELETE',
      path: `/v1/job/${idSegment(jobId)}?${params.toString()}`,
      schema: NomadDeregisterJobResponseSchema,
    });
  }

  /** Dispatch a parameterized job; payload is base64-encoded for Nomad's Payload field. */
  async dispatchJob({ jobId, meta, payload, namespace = this.config.namespace }: DispatchJobParams) {
    return this.request({
      method: 'POST',
      path: `/v1/job/${idSegment(jobId)}/dispatch?namespace=${encodeURIComponent(namespace)}`,
      body: {
        Meta: meta ?? {},
        Payload: payload === undefined ? undefined : Buffer.from(payload, 'utf8').toString('base64'),
      },
      schema: NomadDispatchJobResponseSchema,
    });
  }

  /** Node APIs are cluster-level (not namespaced), so no namespace query param. */
  async listNodes() {
    return this.request({
      method: 'GET',
      path: '/v1/nodes',
      schema: NomadNodesResponseSchema,
    });
  }

  async getNode({ nodeId }: GetNodeParams) {
    return this.request({
      method: 'GET',
      path: `/v1/node/${idSegment(nodeId)}`,
      schema: NomadNodeDetailSchema,
    });
  }

  /** Read one Nomad Variable; returns null when it does not exist (404). Items are sensitive. */
  async getVariable(
    { path, namespace = this.config.namespace }: GetVariableParams,
    options: NomadRequestOptions = {},
  ): Promise<NomadVariable | null> {
    try {
      return await this.request({
        method: 'GET',
        path: `/v1/var/${encodeVariablePath(path)}?namespace=${encodeURIComponent(namespace)}`,
        schema: NomadVariableSchema,
        signal: options.signal,
      });
    } catch (error) {
      if (isNomadNotFound(error)) return null;
      throw error;
    }
  }

  /** List Variable metadata under a path prefix (GET /v1/vars). Items never leave Nomad on this call. */
  async listVariables({
    prefix,
    namespace = this.config.namespace,
  }: ListVariablesParams): Promise<NomadVariableMetadata[]> {
    const params = new URLSearchParams({ prefix, namespace });
    const stubs = await this.request({
      method: 'GET',
      path: `/v1/vars?${params.toString()}`,
      schema: NomadVariableListResponseSchema,
    });
    return stubs ?? [];
  }

  /** Create-or-replace one Nomad Variable's Items, unconditionally: it drops any key not in `items`. */
  async putVariable({ path, items, namespace = this.config.namespace }: PutVariableParams): Promise<NomadVariable> {
    return this.request({
      method: 'PUT',
      path: `/v1/var/${encodeVariablePath(path)}?namespace=${encodeURIComponent(namespace)}`,
      body: { Items: items },
      schema: NomadVariableSchema,
    });
  }

  /** Delete one Nomad Variable by its exact path. Returns false when it did not exist (404). */
  async deleteVariable(
    { path, namespace = this.config.namespace }: DeleteVariableParams,
    options: NomadRequestOptions = {},
  ): Promise<boolean> {
    try {
      await this.fetchText({
        method: 'DELETE',
        path: `/v1/var/${encodeVariablePath(path)}?namespace=${encodeURIComponent(namespace)}`,
        signal: options.signal,
      });
      return true;
    } catch (error) {
      if (isNomadNotFound(error)) return false;
      throw error;
    }
  }

  /** Check-and-set write: applies only while the stored ModifyIndex equals `cas` (0 = must not exist). */
  async putVariableCas(
    { path, items, cas, namespace = this.config.namespace }: PutVariableCasParams,
    options: NomadRequestOptions = {},
  ): Promise<PutVariableCasResult> {
    try {
      const variable = await this.request({
        method: 'PUT',
        path: `/v1/var/${encodeVariablePath(path)}?namespace=${encodeURIComponent(namespace)}&cas=${cas}`,
        body: { Items: items },
        schema: NomadVariableSchema,
        signal: options.signal,
      });
      return { status: 'written', modifyIndex: variable.ModifyIndex };
    } catch (error) {
      // The 409 body is the stored variable, Items included; drop the error so no value outlives this call.
      if (error instanceof NomadHttpError && error.status === 409) return { status: 'conflict' };
      throw error;
    }
  }

  /** Bounded single-shot log read (plain=true, follow=false) — returns raw text, never a stream. */
  async getAllocLogs({
    allocId,
    task,
    type,
    origin = 'end',
    offset = DEFAULT_LOG_OFFSET_BYTES,
    namespace = this.config.namespace,
  }: GetAllocLogsParams): Promise<string> {
    const params = new URLSearchParams({
      namespace,
      task,
      type,
      origin,
      offset: String(offset),
      plain: 'true',
      follow: 'false',
    });
    return this.fetchText({
      method: 'GET',
      path: `/v1/client/fs/logs/${idSegment(allocId)}?${params.toString()}`,
    });
  }

  private async request<TSchema extends z.ZodTypeAny>(args: {
    method: HttpMethod;
    path: string;
    body?: unknown;
    schema: TSchema;
    signal?: AbortSignal;
  }): Promise<z.infer<TSchema>> {
    const text = await this.fetchText(args);
    let parsedBody: unknown = null;
    if (text.length > 0) {
      try {
        parsedBody = JSON.parse(text) as unknown;
      } catch {
        parsedBody = text;
      }
    }
    return args.schema.parse(parsedBody);
  }

  /** Shared fetch + error mapping; returns the raw response body (JSON left unparsed). */
  private async fetchText(args: {
    method: HttpMethod;
    path: string;
    body?: unknown;
    signal?: AbortSignal;
  }): Promise<string> {
    const url = `${this.config.address.replace(/\/$/, '')}${args.path}`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Nomad-Token': this.config.token,
    };
    if (this.config.region) {
      headers['X-Nomad-Region'] = this.config.region;
    }

    let response: Response;
    try {
      response = await this.doFetch(url, {
        method: args.method,
        headers,
        body: args.body === undefined ? undefined : JSON.stringify(args.body),
        redirect: 'manual',
        // The caller's signal (a deadline for the whole operation) can only shorten the per-request timeout.
        signal: args.signal
          ? AbortSignal.any([AbortSignal.timeout(this.config.timeoutMs), args.signal])
          : AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch (err) {
      if (err instanceof NomadHttpError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new NomadHttpError({
        method: args.method,
        path: args.path,
        status: 0,
        body: message,
        message: `Nomad ${args.method} ${args.path} network error: ${message}`,
      });
    }

    // A redirect is never followed: the token and the body go to the configured address only.
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new NomadHttpError({
        method: args.method,
        path: args.path,
        status: response.status,
        body: null,
        message: `Nomad ${args.method} ${args.path} failed: HTTP ${response.status} redirect, which is not followed`,
      });
    }

    const text = await response.text();
    if (!response.ok) {
      let parsedBody: unknown = text.length > 0 ? text : null;
      if (text.length > 0) {
        try {
          parsedBody = JSON.parse(text) as unknown;
        } catch {
          parsedBody = text;
        }
      }
      throw new NomadHttpError({
        method: args.method,
        path: args.path,
        status: response.status,
        body: parsedBody,
      });
    }

    return text;
  }

  /** Global fetch unless tlsSkipVerify needs an undici Agent. */
  private async doFetch(url: string, init: NomadFetchInit): Promise<Response> {
    if (this.dispatcher) {
      return undiciFetch(url, { ...init, dispatcher: this.dispatcher }) as unknown as Response;
    }
    return fetch(url, init);
  }
}
