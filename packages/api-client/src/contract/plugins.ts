import { initContract } from '@ts-rest/core';
import { z } from 'zod';
import { PluginContractBindingSchema, PluginSettingsDocumentSchema, PluginStatusSchema } from '../schemas/plugins';
import { ErrorResponseSchema } from '../schemas/responses';
import { type RouteMetadata } from './metadata';

const c = initContract();

export const pluginsRoutes = c.router({
  getEnabledPlugins: {
    method: 'GET',
    path: '/plugins/enabled',
    responses: {
      200: z.object({
        pluginIds: z.array(z.string()).describe('IDs of the plugins enabled on the server.'),
        frontendKinds: z
          .record(z.enum(['bundled']))
          .describe(
            'How the frontend loads each enabled plugin UI, keyed by plugin ID. "bundled" means the web build includes it. A plugin without a UI has no key.',
          ),
        plugins: z
          .array(
            z.object({
              id: z.string().describe('Plugin ID.'),
              version: z
                .string()
                .describe(
                  'Plugin version on the server. The frontend skips a bundled plugin UI whose version differs.',
                ),
              operatorOnly: z
                .boolean()
                .describe(
                  'Whether the plugin sets the deprecated operatorOnly flag. A plugin that limits its UI with an audience and not with this flag reports false.',
                ),
            }),
          )
          .optional()
          .describe(
            'Each enabled plugin that has a UI, with its version. A plugin without a UI is not listed. A server older than this field omits it.',
          ),
        bindings: z
          .array(
            PluginContractBindingSchema.pick({
              contract: true,
              key: true,
              provider: true,
              candidates: true,
              slots: true,
            }).extend({
              slots: PluginContractBindingSchema.shape.slots.describe(
                'Slots whose contributions from a candidate count only while that candidate holds the binding.',
              ),
            }),
          )
          .optional()
          .describe('Bindings of the contracts that group slots. Absent on a hub without contracts.'),
      }),
    },
    summary: 'List enabled plugin IDs',
    description:
      'Returns the IDs of plugins enabled on the server, how the frontend loads each plugin UI, the version of each plugin UI, and the bindings of the contracts that group slots. The frontend uses it as the single source of truth to mount only the matching plugin UIs.',
    metadata: { visibility: 'public' } satisfies RouteMetadata,
  },

  getPluginHostContext: {
    method: 'GET',
    path: '/plugins/host-context',
    responses: {
      200: z.object({
        isInstanceOperator: z.boolean().describe("Whether the caller's active organization is the instance operator."),
        isOperatorAudience: z
          .boolean()
          .optional()
          .describe('Whether the caller is the instance operator or staff. A server older than this field omits it.'),
        isStaff: z
          .boolean()
          .optional()
          .describe('Whether the staff policy says that the caller is staff. A server older than this field omits it.'),
        organizationId: z
          .string()
          .optional()
          .describe(
            'The organization that the hub acts as for the caller. On the staff hostname it is the staff organization for its members. A server older than this field omits it.',
          ),
      }),
      401: ErrorResponseSchema,
    },
    summary: 'Plugin host context for the current caller',
    description:
      'Per-caller context the frontend plugin host needs to decide which plugins to mount: a plugin with the operator audience mounts only when isOperatorAudience is true, and one with the staff audience only when isStaff is true. Authenticated.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },

  getPluginStatus: {
    method: 'GET',
    path: '/plugins/status',
    responses: {
      200: PluginStatusSchema,
      401: ErrorResponseSchema,
      403: ErrorResponseSchema,
    },
    summary: 'Plugin status for the instance operator and staff',
    description:
      'Returns the hub SDK version, the config layers in merge order and one row per discovered plugin package with why it is on or off and the source of each setting. It never returns a setting value. Only the instance operator and staff can read it.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },

  getPluginSettings: {
    method: 'GET',
    path: '/plugins/status/:pluginId/settings',
    pathParams: z.object({ pluginId: z.string().describe('Id of a discovered plugin.') }),
    responses: {
      200: PluginSettingsDocumentSchema,
      401: ErrorResponseSchema,
      403: ErrorResponseSchema,
      404: ErrorResponseSchema,
    },
    summary: 'Read-only settings of one plugin for the instance operator and staff',
    description:
      'Returns each top-level setting of the plugin with its source, and its effective value when the plugin does not mark it as secret. It never returns the value of a secret setting. Only the instance operator and staff can read it.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
});
