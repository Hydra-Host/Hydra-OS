import { initContract } from '@ts-rest/core';
import { z } from 'zod';
import {
  PluginCheckResultSchema,
  PluginLayerEditBatchRequestSchema,
  PluginLayerEditRequestSchema,
  PluginLayerVersionRequestSchema,
  PluginManagementStateSchema,
  PluginRevisionListSchema,
  PluginRevisionNumberParamsSchema,
} from '../schemas/plugin-management';
import { ErrorResponseSchema } from '../schemas/responses';
import { type RouteMetadata } from './metadata';

const c = initContract();

const readErrors = { 401: ErrorResponseSchema, 403: ErrorResponseSchema };
// 404 is the answer of a hub with plugin management off, and 409 of a write with a stale version
const writeErrors = { ...readErrors, 400: ErrorResponseSchema, 404: ErrorResponseSchema, 409: ErrorResponseSchema };
const internal = { visibility: 'internal' } satisfies RouteMetadata;

export const pluginManagementRoutes = c.router({
  getPluginManagement: {
    method: 'GET',
    path: '/plugins/management',
    responses: { 200: PluginManagementStateSchema, ...readErrors },
    summary: 'Plugin management state',
    description:
      'Returns the management switch, the applied and the booted revision, the pending change set with its diff, the applied layer document and the values that an environment variable locks. Only the instance operator and staff can read it.',
    metadata: internal,
  },

  addPluginLayerEdit: {
    method: 'POST',
    path: '/plugins/management/pending/edits',
    body: PluginLayerEditRequestSchema,
    responses: { 200: PluginManagementStateSchema, ...writeErrors },
    summary: 'Add an edit to the pending plugin config changes',
    description:
      'Adds one edit to the shared pending change set and returns the new state. A setting value that does not fit the config schema of its plugin is refused with 400. Nothing takes effect before an apply and a restart of the hub. Needs a signed-in session of the instance operator with the plugin config write permission, and also the grants permission for a grant edit, a replace edit or an edit of a setting of a plugin that has a secret setting.',
    metadata: internal,
  },

  addPluginLayerEdits: {
    method: 'POST',
    path: '/plugins/management/pending/edits/batch',
    body: PluginLayerEditBatchRequestSchema,
    responses: { 200: PluginManagementStateSchema, ...writeErrors },
    summary: 'Add several edits to the pending plugin config changes',
    description:
      'Adds the edits in order to the shared pending change set as one step of its version, and returns the new state. When the hub refuses one edit, it stores none and the 400 answer names the position of that edit. Needs the same session and permissions as one edit, and the grants permission when any edit is a grant edit, a replace edit or an edit of a setting of a plugin that has a secret setting.',
    metadata: internal,
  },

  discardPluginLayerPending: {
    method: 'POST',
    path: '/plugins/management/pending/discard',
    body: PluginLayerVersionRequestSchema,
    responses: { 200: PluginManagementStateSchema, ...writeErrors },
    summary: 'Discard the pending plugin config changes',
    description: 'Drops the pending change set and returns the new state. The applied revisions do not change.',
    metadata: internal,
  },

  checkPluginLayerPending: {
    method: 'POST',
    path: '/plugins/management/pending/check',
    body: z.object({}).optional(),
    responses: { 200: PluginCheckResultSchema, ...writeErrors },
    summary: 'Check the pending plugin config changes',
    description:
      'Runs the config checks on the applied layer plus the pending change set, and returns the errors, the warnings and the version of the change set that it checked. It does not prove that the hub boots, because plugin migrations and plugin startup run at the next start. It stores nothing.',
    metadata: internal,
  },

  applyPluginLayerPending: {
    method: 'POST',
    path: '/plugins/management/pending/apply',
    body: PluginLayerVersionRequestSchema,
    responses: { 200: PluginManagementStateSchema, ...writeErrors },
    summary: 'Apply the pending plugin config changes',
    description:
      'Stores the pending change set as a new numbered revision and returns the new state. A change set that fails the check is refused with 400. A hub that did not read the layer snapshot at start also refuses it with 400. The revision takes effect at the next start of the hub.',
    metadata: internal,
  },

  listPluginRevisions: {
    method: 'GET',
    path: '/plugins/management/revisions',
    responses: { 200: PluginRevisionListSchema, ...readErrors },
    summary: 'List the plugin config revisions',
    description:
      'Returns the newest applied revisions of the plugin config layer, newest first, each with its author, time and changes. Only the instance operator and staff can read it.',
    metadata: internal,
  },

  rollbackPluginRevision: {
    method: 'POST',
    path: '/plugins/management/revisions/:number/rollback',
    pathParams: PluginRevisionNumberParamsSchema,
    body: PluginLayerVersionRequestSchema,
    responses: { 200: PluginManagementStateSchema, ...writeErrors },
    summary: 'Prepare a rollback to a plugin config revision',
    description:
      'Creates a pending change set that makes the layer equal to the given revision, and returns the new state. When the applied layer already equals the revision, it removes the pending change set instead. A hub that did not read the layer snapshot at start refuses it with 400. It applies nothing and does not rewrite the revision history. Needs both the plugin config and the grants write permission.',
    metadata: internal,
  },
});
