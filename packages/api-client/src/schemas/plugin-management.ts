import { z } from 'zod';

import { PluginStatusSchema } from './plugins';

export const PluginManagementValueSchema = PluginStatusSchema.shape.management
  .unwrap()
  .describe('Whether the hub accepts plugin config edits: off, config (config edits) or full (config and packages).');

// the hub declares this document in @hydrahost/plugins-config, which this package cannot import. The
// hub parses each document with that schema too, and it also checks the form of each id.
export const PluginLayerDocumentSchema = z
  .object({
    plugins: z
      .array(
        z
          .object({
            package: z.string().describe('Package name of the plugin.'),
            enabled: z
              .boolean()
              .optional()
              .describe('The enable state that the layer sets. Absent when the layer sets none.'),
            settings: z.record(z.unknown()).describe('The top-level setting keys that the layer sets.'),
          })
          .strict(),
      )
      .describe('One entry per plugin package that the layer configures.'),
    bind: z
      .record(z.union([z.string(), z.record(z.string())]))
      .describe('Per contract id: the plugin id that provides it, or one plugin id per key of a one-per-key contract.'),
    prefer: z.record(z.array(z.string())).describe('Per contract id: plugin ids in order of preference.'),
    grants: z.record(z.array(z.string())).describe('Per plugin id: grant items in the form <kind>:<value>.'),
  })
  .strict();

const versionField = z
  .number()
  .int()
  .min(0)
  .describe(
    'Version that the caller read: the version of the pending change set, or pendingVersion of the state when none is pending. 0 only when the hub has never stored a change set.',
  );

export const PluginLayerEditSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('enabled').describe('Sets or removes the enable state of one plugin.'),
    package: z.string().describe('Package name of the plugin.'),
    value: z.boolean().nullable().describe('The new enable state. Null removes the value from the database layer.'),
  }),
  z.object({
    kind: z.literal('setting').describe('Sets or removes one top-level setting key of one plugin.'),
    package: z.string().describe('Package name of the plugin.'),
    key: z.string().describe('Top-level setting key.'),
    value: z.unknown().describe('The new value of the key.'),
    remove: z.boolean().optional().describe('True removes the key from the database layer.'),
  }),
  z.object({
    kind: z.literal('bind').describe('Sets or removes the provider of one contract.'),
    contract: z.string().describe('Contract id.'),
    key: z.string().optional().describe('Key of a one-per-key contract.'),
    plugin: z
      .string()
      .nullable()
      .describe('Plugin id that provides the contract. Null removes the binding from the database layer.'),
  }),
  z.object({
    kind: z.literal('prefer').describe('Sets or removes the preference list of one contract.'),
    contract: z.string().describe('Contract id.'),
    plugins: z
      .array(z.string())
      .nullable()
      .describe('Plugin ids in order of preference. Null removes the list from the database layer.'),
  }),
  z.object({
    kind: z.literal('grant').describe('Adds or removes one grant item of one plugin.'),
    pluginId: z.string().describe('Plugin id.'),
    item: z.string().describe('Grant item in the form <kind>:<value>.'),
    granted: z.boolean().describe('True adds the item to the database layer, and false removes it from that layer.'),
  }),
  z.object({
    kind: z.literal('replace').describe('Replaces the whole database layer. A rollback creates it.'),
    document: PluginLayerDocumentSchema.describe('The layer document that replaces the database layer.'),
  }),
]);

export const PluginLayerChangeAreaSchema = z
  .enum(['package', 'enabled', 'setting', 'bind', 'prefer', 'grant'])
  .describe(
    'The part of the layer that a change or a lock is about. A package change is an entry that the layer adds or removes with no enabled value and no setting of its own.',
  );

export const PluginLayerChangeSchema = z.object({
  area: PluginLayerChangeAreaSchema,
  subject: z.string().describe('Package name, contract id or plugin id that the change is about.'),
  key: z.string().optional().describe('Top-level setting key, key of a one-per-key contract, or grant item.'),
  before: z.unknown().optional().describe('The value before the change. Absent when the layer held none.'),
  after: z.unknown().optional().describe('The value after the change. Absent when the layer holds none.'),
});

export const PluginLayerLockSchema = z.object({
  area: PluginLayerChangeAreaSchema,
  subject: z.string().describe('Package name, contract id or plugin id of the locked value.'),
  key: z.string().optional().describe('Top-level setting key of the locked value.'),
  source: z.string().describe('Name of the environment variable that sets the value. Never a value.'),
});

export const PluginLayerPendingSchema = z.object({
  version: z.number().int().describe('Version of the pending change set. Each write sends the version that it read.'),
  baseRevision: z
    .number()
    .int()
    .nullable()
    .describe('The applied revision when the last edit was stored. Null when no revision existed.'),
  edits: z.array(PluginLayerEditSchema).describe('The stored edits, oldest first.'),
  changes: z.array(PluginLayerChangeSchema).describe('The changes that the edits make to the applied layer document.'),
  authors: z.array(z.string()).describe('Email of each user who stored an edit.'),
});

export const PluginBootProcessSchema = z.object({
  hostname: z.string().describe('Hostname of the hub process.'),
  revision: z
    .number()
    .int()
    .nullable()
    .describe('The revision that the process booted with. Null when it booted without the database layer.'),
  lastSeenAt: z.string().describe('ISO 8601 time of the last refresh of the boot record.'),
});

export const PluginManagementStateSchema = z.object({
  management: PluginManagementValueSchema,
  appliedRevision: z
    .number()
    .int()
    .nullable()
    .describe('Number of the newest applied revision. Null when none exists.'),
  bootedRevision: z
    .number()
    .int()
    .nullable()
    .describe('The revision that this hub process booted with. Null when it booted without the database layer.'),
  recovery: z
    .union([z.literal('off'), z.number().int()])
    .nullable()
    .describe(
      'The recovery switch of this hub process: off (booted without the database layer), a pinned revision number, or null when the switch is not set.',
    ),
  snapshotStepSeen: z
    .boolean()
    .describe(
      'Whether this hub read the layer snapshot or its marker at start, which proves that the step that writes it ran. True also while the recovery switch is off. Apply and rollback need it.',
    ),
  restartRequired: z
    .boolean()
    .describe('Whether this hub process or any live hub process runs a revision other than the applied revision.'),
  pending: PluginLayerPendingSchema.nullable().describe('The pending change set. Null when none exists.'),
  pendingVersion: z
    .number()
    .int()
    .min(0)
    .describe(
      'Version that the next write sends: the version of the pending change set, or of the cleared one after an apply or a discard. 0 when the hub has never stored a change set.',
    ),
  layer: PluginLayerDocumentSchema.describe('The layer document of the newest applied revision.'),
  locks: z
    .array(PluginLayerLockSchema)
    .describe('Values that an environment variable sets. An edit of one is refused.'),
  processes: z.array(PluginBootProcessSchema).describe('The hub processes that refreshed their boot record lately.'),
  canWriteConfig: z.boolean().describe('Whether the caller can edit, check, apply and discard plugin config.'),
  canWriteGrants: z.boolean().describe('Whether the caller can also edit grants.'),
});

export const PluginCheckResultSchema = z.object({
  ok: z
    .boolean()
    .describe(
      'Whether the config, the applied layer plus the pending change set, passes the config checks. It does not prove that the hub boots: plugin migrations and plugin startup run at the next start.',
    ),
  errors: z.array(z.string()).describe('The config checks that the config fails. Empty when ok is true.'),
  warnings: z.array(z.string()).describe('The warnings that the config checks report.'),
  version: z
    .number()
    .int()
    .min(0)
    .describe(
      'Version of the pending change set that the check ran on. A caller compares it with the version that it shows.',
    ),
});

export const PluginRevisionSchema = z.object({
  number: z.number().int().describe('Revision number. Revisions count up from 1.'),
  authorEmail: z.string().nullable().describe('Email of the user who applied the revision. Null when unknown.'),
  appliedAt: z.string().describe('ISO 8601 time of the apply.'),
  changes: z.array(PluginLayerChangeSchema).describe('The changes from the previous revision to this one.'),
});

export const PluginRevisionListSchema = z.object({
  revisions: z.array(PluginRevisionSchema).describe('The newest revisions, newest first.'),
});

export const PluginLayerEditRequestSchema = z.object({
  edit: PluginLayerEditSchema.describe('The edit to add to the pending change set.'),
  version: versionField,
});

export const PLUGIN_LAYER_EDIT_BATCH_MAX = 50;

export const PluginLayerEditBatchRequestSchema = z.object({
  edits: z
    .array(PluginLayerEditSchema)
    .min(1)
    .max(PLUGIN_LAYER_EDIT_BATCH_MAX)
    .describe('The edits to add to the pending change set, in the order to apply them. All are stored, or none.'),
  version: versionField,
});

export const PluginLayerVersionRequestSchema = z.object({ version: versionField });

export const PluginRevisionNumberParamsSchema = z.object({
  number: z.coerce.number().int().positive().describe('Revision number.'),
});

export type PluginManagementValue = z.infer<typeof PluginManagementValueSchema>;
export type PluginLayerDocument = z.infer<typeof PluginLayerDocumentSchema>;
export type PluginLayerEdit = z.infer<typeof PluginLayerEditSchema>;
export type PluginLayerChange = z.infer<typeof PluginLayerChangeSchema>;
export type PluginLayerLock = z.infer<typeof PluginLayerLockSchema>;
export type PluginLayerPending = z.infer<typeof PluginLayerPendingSchema>;
export type PluginBootProcess = z.infer<typeof PluginBootProcessSchema>;
export type PluginManagementState = z.infer<typeof PluginManagementStateSchema>;
export type PluginCheckResult = z.infer<typeof PluginCheckResultSchema>;
export type PluginRevision = z.infer<typeof PluginRevisionSchema>;
