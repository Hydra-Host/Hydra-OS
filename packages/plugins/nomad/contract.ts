import { API_PREFIX } from '@hydrahost/plugin-sdk';
import { initContract } from '@ts-rest/core';

import {
  NomadAllocsQuerySchema,
  NomadAllocsResultSchema,
  NomadDispatchRequestSchema,
  NomadDispatchResultSchema,
  NomadHealthResponseSchema,
  NomadJobQuerySchema,
  NomadJobReadResultSchema,
  NomadJobRequestSchema,
  NomadLogsQuerySchema,
  NomadLogsResultSchema,
  NomadNodesQuerySchema,
  NomadNodesResultSchema,
  NomadPlanResultSchema,
  NomadStartupStatusSchema,
  NomadStatusQuerySchema,
  NomadStartRequestSchema,
  NomadStartResultSchema,
  NomadStopRequestSchema,
  NomadStopResultSchema,
  NomadSubmitResultSchema,
  NomadValidateResultSchema,
  NomadVarCopyRequestSchema,
  NomadVarCopyResultSchema,
  NomadVarDeleteRequestSchema,
  NomadVarDeleteResultSchema,
  NomadVarExistsRequestSchema,
  NomadVarExistsResultSchema,
  NomadVarMergeRequestSchema,
  NomadVarMergeResultSchema,
  NomadVarUpsertRequestSchema,
  NomadVarUpsertResultSchema,
} from './schemas';

const c = initContract();

/** ts-rest fragment for plugin id `nomad` (keys uniquely prefixed). */
export const contractFragment = c.router(
  {
    nomadHealth: {
      method: 'GET',
      path: '/plugins/nomad/health',
      responses: { 200: NomadHealthResponseSchema },
      summary: 'Nomad plugin health stub',
      description: 'Liveness endpoint. Returns a static ok payload; does not contact Nomad.',
      metadata: { visibility: 'internal' as const },
    },
    nomadValidate: {
      method: 'POST',
      path: '/plugins/nomad/validate',
      body: NomadJobRequestSchema,
      responses: { 200: NomadValidateResultSchema },
      summary: 'Parse and validate a Nomad job',
      description:
        'Loads a shipped jobspec (or uses jobHCL/job), parses when needed, and calls Nomad validate. ' +
        'Failures are returned as status:error bodies when possible. Instance-operator only, and requires the nomad:inspect permission.',
      metadata: { visibility: 'internal' as const },
    },
    nomadPlan: {
      method: 'POST',
      path: '/plugins/nomad/plan',
      body: NomadJobRequestSchema,
      responses: { 200: NomadPlanResultSchema },
      summary: 'Dry-run plan a Nomad job',
      description:
        'Parses when needed, then plans against the Nomad scheduler. failedPlacements is informational. ' +
        'Instance-operator only, and requires the nomad:inspect permission.',
      metadata: { visibility: 'internal' as const },
    },
    nomadSubmit: {
      method: 'POST',
      path: '/plugins/nomad/submit',
      body: NomadJobRequestSchema,
      responses: { 200: NomadSubmitResultSchema },
      summary: 'Register or update a Nomad job',
      description:
        'Parses when needed, then POSTs to /v1/jobs (create-or-update by job ID from the Job JSON). ' +
        'Instance-operator only, and requires the nomad:manage permission.',
      metadata: { visibility: 'internal' as const },
    },
    nomadStatus: {
      method: 'GET',
      path: '/plugins/nomad/status',
      query: NomadStatusQuerySchema,
      responses: { 200: NomadStartupStatusSchema },
      summary: 'One-shot job startup status snapshot',
      description:
        'Reads allocations + job spec once and returns a startup verdict. Caller owns polling cadence. ' +
        'Instance-operator only, and requires the nomad:inspect permission.',
      metadata: { visibility: 'internal' as const },
    },
    nomadDispatch: {
      method: 'POST',
      path: '/plugins/nomad/dispatch',
      body: NomadDispatchRequestSchema,
      responses: { 200: NomadDispatchResultSchema },
      summary: 'Dispatch a parameterized Nomad job',
      description:
        'POST /v1/job/:jobId/dispatch with optional Meta and a base64-encoded Payload. Returns the ' +
        'dispatched child job ID and evaluation ID. Instance-operator only, and requires the nomad:run permission.',
      metadata: { visibility: 'internal' as const },
    },
    nomadLogs: {
      method: 'GET',
      path: '/plugins/nomad/logs',
      query: NomadLogsQuerySchema,
      responses: { 200: NomadLogsResultSchema },
      summary: 'Single-shot task log tail for an allocation',
      description:
        'GET /v1/client/fs/logs/:allocId with plain=true, follow=false — a bounded text read, not a ' +
        'stream. origin=start|end (default end) and offset bytes (default 16384). Instance-operator only, and requires the nomad:inspect permission.',
      metadata: { visibility: 'internal' as const },
    },
    nomadAllocs: {
      method: 'GET',
      path: '/plugins/nomad/allocs',
      query: NomadAllocsQuerySchema,
      responses: { 200: NomadAllocsResultSchema },
      summary: 'List allocations for a Nomad job',
      description:
        'GET /v1/job/:jobId/allocations with per-task state summaries. Supports dispatched child job ' +
        'IDs (path segments are URL-encoded). Instance-operator only, and requires the nomad:inspect permission.',
      metadata: { visibility: 'internal' as const },
    },
    nomadJob: {
      method: 'GET',
      path: '/plugins/nomad/job',
      query: NomadJobQuerySchema,
      responses: { 200: NomadJobReadResultSchema },
      summary: 'Read a registered Nomad job spec',
      description:
        'GET /v1/job/:jobId mapped to task-group task Config/Resources/Env for deploy prefill ' +
        '("read from server"). Path segments are URL-encoded. Instance-operator only, and requires the nomad:inspect permission.',
      metadata: { visibility: 'internal' as const },
    },
    nomadNodes: {
      method: 'GET',
      path: '/plugins/nomad/nodes',
      query: NomadNodesQuerySchema,
      responses: { 200: NomadNodesResultSchema },
      summary: 'List Nomad client nodes (or read one with meta)',
      description:
        'GET /v1/nodes list stubs (no meta). With nodeId, reads GET /v1/node/:id and returns a ' +
        'single-element list including node Meta. Instance-operator only, and requires the nomad:inspect permission.',
      metadata: { visibility: 'internal' as const },
    },
    nomadVarUpsert: {
      method: 'POST',
      path: '/plugins/nomad/var-upsert',
      body: NomadVarUpsertRequestSchema,
      responses: { 200: NomadVarUpsertResultSchema },
      summary: 'Idempotently replace one Nomad Variable',
      description:
        'Reads the variable, writes only when the stored Items differ, and verifies the write by ' +
        'read-back equality. The write replaces the stored Items wholesale and is not check-and-set, so ' +
        'it drops a key another writer added; use var-merge for a variable with more than one writer. ' +
        'The response reports status only — variable values never appear in it. ' +
        'Instance-operator only, and requires the nomad:manage permission.',
      metadata: { visibility: 'internal' as const },
    },
    nomadVarMerge: {
      method: 'POST',
      path: '/plugins/nomad/var-merge',
      body: NomadVarMergeRequestSchema,
      responses: { 200: NomadVarMergeResultSchema },
      summary: 'Merge keys into one Nomad Variable, keeping every other key',
      description:
        'Reads the variable and sets only the given keys, writing with check-and-set on the ModifyIndex ' +
        '(create-only when absent). A conflict re-reads and retries a bounded number of times, then reports ' +
        'an error. The 15 s deadline also aborts a read or a write still in flight. With keepExisting only absent keys are set, and a stored key whose value differs from the ' +
        'requested one is left as stored and named in driftedKeys. The stored Items are read inside the plugin ' +
        'and never returned: the response carries status and key names (changedKeys, driftedKeys) only. ' +
        'Instance-operator only, and requires the nomad:manage permission.',
      metadata: { visibility: 'internal' as const },
    },
    nomadVarCopy: {
      method: 'POST',
      path: '/plugins/nomad/var-copy',
      body: NomadVarCopyRequestSchema,
      responses: { 200: NomadVarCopyResultSchema },
      summary: 'Copy one Nomad Variable to another path without returning its values',
      description:
        'Reads the source Variable inside the plugin and merges its Items into the destination with ' +
        'check-and-set, keeping a key already stored there unless keepExisting is false. A missing source ' +
        'answers absent and writes nothing. The Items are never returned: the response carries status and ' +
        'key names only. Needs read on the source and write on the destination. ' +
        'Instance-operator only, and requires the nomad:manage permission.',
      metadata: { visibility: 'internal' as const },
    },
    nomadVarExists: {
      method: 'POST',
      path: '/plugins/nomad/var-exists',
      body: NomadVarExistsRequestSchema,
      responses: { 200: NomadVarExistsResultSchema },
      summary: 'Metadata-only existence check for a set of Nomad Variables',
      description:
        'Lists variable metadata under each requested path (GET /v1/vars?prefix=) and reports which paths ' +
        'exist exactly. Variable Items are never read, so the response can never carry values. ' +
        'Instance-operator only, and requires the nomad:inspect permission.',
      metadata: { visibility: 'internal' as const },
    },
    nomadVarDelete: {
      method: 'POST',
      path: '/plugins/nomad/var-delete',
      body: NomadVarDeleteRequestSchema,
      responses: { 200: NomadVarDeleteResultSchema },
      summary: 'Delete one Nomad Variable by its exact path',
      description:
        'DELETE /v1/var/{path} for one Variable. The path is exact: it never removes a prefix or a folder, and ' +
        'a path with a "." or ".." segment is refused. The response says deleted (it existed), absent (it did ' +
        'not) or error; the stored Items are read inside the plugin to tell the first two apart and never ' +
        'returned. Instance-operator only, and requires the nomad:manage permission.',
      metadata: { visibility: 'internal' as const },
    },
    nomadStart: {
      method: 'POST',
      path: '/plugins/nomad/start',
      body: NomadStartRequestSchema,
      responses: { 200: NomadStartResultSchema },
      summary: 'Register a stopped Nomad job again',
      description:
        'Reads the job Nomad still holds after a stop without purge and registers it again with Stop cleared. ' +
        'A job that is not stopped is left alone and answers wasStopped=false; a purged job answers notFound. ' +
        'Instance-operator only, and requires the nomad:manage permission.',
      metadata: { visibility: 'internal' as const },
    },
    nomadStop: {
      method: 'POST',
      path: '/plugins/nomad/stop',
      body: NomadStopRequestSchema,
      responses: { 200: NomadStopResultSchema },
      summary: 'Stop/deregister a Nomad job',
      description:
        'DELETE /v1/job/{jobId} on the customer Nomad cluster. purge=false stops and deregisters ' +
        '(same ID can be re-registered); purge=true also removes GC history. Instance-operator only, and requires the nomad:manage permission.',
      metadata: { visibility: 'internal' as const },
    },
  },
  { pathPrefix: API_PREFIX },
);

export {
  NOMAD_VAR_EXISTS_MAX_PATHS,
  NomadAllocsQuerySchema,
  NomadAllocsResultSchema,
  NomadAllocSummarySchema,
  NomadAllocTaskStateSchema,
  NomadDispatchRequestSchema,
  NomadDispatchResultSchema,
  NomadHealthResponseSchema,
  NomadJobQuerySchema,
  NomadJobReadResultSchema,
  NomadJobRequestSchema,
  NomadJobTaskGroupSchema,
  NomadJobTaskSchema,
  NomadLogsQuerySchema,
  NomadLogsResultSchema,
  NomadNodeSchema,
  NomadNodesQuerySchema,
  NomadNodesResultSchema,
  NomadPlanResultSchema,
  NomadStartupStatusSchema,
  NomadStatusQuerySchema,
  NomadStartRequestSchema,
  NomadStartResultSchema,
  NomadStopRequestSchema,
  NomadStopResultSchema,
  NomadSubmitResultSchema,
  NomadValidateResultSchema,
  NomadVarCopyRequestSchema,
  NomadVarCopyResultSchema,
  NomadVarDeleteRequestSchema,
  NomadVarDeleteResultSchema,
  NomadVarExistsRequestSchema,
  NomadVarExistsResultSchema,
  NomadVarMergeRequestSchema,
  NomadVarMergeResultSchema,
  NomadVarUpsertRequestSchema,
  NomadVarUpsertResultSchema,
  VAR_COPY_DEADLINE_MS,
  VAR_DELETE_DEADLINE_MS,
  VAR_MERGE_DEADLINE_MS,
} from './schemas';
