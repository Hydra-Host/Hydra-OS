import { envDefault, operatorOrgIdDefault, secretSetting } from '@hydrahost/plugin-sdk';
import { z } from 'zod';

export const REDISCLOUD_MODES = ['plan', 'apply'] as const;

export const RedisCloudModeSchema = z
  .enum(REDISCLOUD_MODES)
  .describe('Whether the plugin writes to RedisCloud: plan computes every write and sends none, apply sends them.');

export type RedisCloudMode = z.infer<typeof RedisCloudModeSchema>;

export const RedisCloudZoneAclConfigSchema = z
  .object({
    apiKey: secretSetting(z.string())
      .min(1)
      .default(envDefault('REDISCLOUD_API_KEY'))
      .describe('RedisCloud account API key used to authenticate management calls.'),
    apiSecret: secretSetting(z.string())
      .min(1)
      .default(envDefault('REDISCLOUD_API_SECRET'))
      .describe('RedisCloud account secret key paired with the API key.'),
    apiBaseUrl: z
      .string()
      .url()
      .refine((value) => value.startsWith('https://'), 'apiBaseUrl must use https')
      .default(envDefault('REDISCLOUD_API_BASE_URL', 'https://api.redislabs.com/v1'))
      .describe('Base URL of the RedisCloud REST management API.'),
    subscriptionName: z
      .string()
      .min(1)
      .default(envDefault('REDISCLOUD_SUBSCRIPTION_NAME'))
      .describe('Name of the target RedisCloud subscription under which the ACL user is created.'),
    databaseName: z
      .string()
      .min(1)
      .default(envDefault('REDISCLOUD_DATABASE_NAME'))
      .describe('Name of the target RedisCloud database the ACL rule is scoped to.'),
    kek: secretSetting(z.string())
      .regex(/^[0-9a-fA-F]{64}$/, 'KEK must be 64 hex characters (32 bytes)')
      .default(envDefault('REDISCLOUD_ZONE_ACL_KEK'))
      .describe(
        'Hex-encoded 32-byte key-encryption key used to wrap the spoke password and per-zone encryption key at rest.',
      ),
    mode: z
      .string()
      .default(envDefault('REDISCLOUD_MODE', 'apply'))
      .pipe(RedisCloudModeSchema)
      .describe(
        'plan or apply. In plan the cron, the reconcile routes and the zone events compute every write and send none to RedisCloud, the ledger or the zone secrets. Run plan while another hub holds the same RedisCloud key.',
      ),
    adminOrganizationId: z
      .string()
      .default(operatorOrgIdDefault())
      .describe(
        'Organization UUID allowed to call every zone-ACL route besides the instance operator, except the credential reveal (HYDRAOS_OPERATOR_ORG_ID), the organization whose API key the managed hub reconciles and provisions with, where no organization is an instance operator. Empty string disables the org-id grant, leaving only the instance-operator designation.',
      ),
  })
  .describe('RedisCloud zone-ACL plugin settings.');

export type RedisCloudZoneAclConfig = z.infer<typeof RedisCloudZoneAclConfigSchema>;

export const ZoneAclDriftKindSchema = z
  .enum(['active_without_user', 'user_without_ledger', 'torn_down_with_user', 'rule_outdated'])
  .describe(
    'active_without_user: the ledger holds the zone as active but RedisCloud has no user for it. user_without_ledger: RedisCloud has a user for the zone and the ledger has no row. torn_down_with_user: the ledger holds the zone as torn down but RedisCloud still has its user. rule_outdated: the RedisCloud ACL rule of a zone this pass handles does not hold the tokens the zone rule has today; an apply pass rewrites it.',
  );

export type ZoneAclDriftKind = z.infer<typeof ZoneAclDriftKindSchema>;

export const ReconcileResultSchema = z
  .object({
    createdZoneIds: z
      .array(z.string())
      .describe('Zone IDs for which an ACL user, role, and rule were provisioned during this pass.'),
    adoptedZoneIds: z
      .array(z.string())
      .describe(
        'Zone IDs whose pre-existing RedisCloud ACL user, role, and rule were recorded in the ledger without rotating their credentials.',
      ),
    deactivatedZoneIds: z
      .array(z.string())
      .describe('Zone IDs whose ACL artifacts were torn down during this pass because the zone is no longer active.'),
    ruleUpdatedZoneIds: z
      .array(z.string())
      .default([])
      .describe(
        'Zone IDs whose outdated RedisCloud ACL rule was rewritten to the current zone rule during this pass; a zone whose later provisioning step failed is still listed.',
      ),
    mode: RedisCloudModeSchema.default('apply').describe(
      'The mode the pass ran in. In plan mode it sent no write to RedisCloud, the ledger or the zone secrets, and the zone ID lists name the writes it would have made.',
    ),
    errors: z
      .array(
        z.object({
          zoneId: z.string().describe('Zone ID the failure applies to.'),
          message: z.string().describe('Error message describing why the zone failed to reconcile.'),
        }),
      )
      .describe('Per-zone failures encountered during the pass, keyed by zone ID with the error message.'),
    drift: z
      .array(
        z.object({
          zoneId: z.string().describe('Zone ID the difference applies to.'),
          kind: ZoneAclDriftKindSchema.describe('How the ledger and RedisCloud disagree about this zone.'),
        }),
      )
      .default([])
      .describe(
        'Differences between the ledger and the RedisCloud ACL users, and outdated ACL rules, found at the start of the pass; empty when both sides agree or RedisCloud could not be listed. A rule the pass rewrote is still listed, and ruleUpdatedZoneIds names it.',
      ),
  })
  .describe('Outcome of a RedisCloud reconcile pass.');

export type ReconcileResult = z.infer<typeof ReconcileResultSchema>;

export const RunTriggerSchema = z
  .enum(['manual', 'scheduled'])
  .describe('What started the run: an operator from the console, or the nightly cron.');

export type RunTrigger = z.infer<typeof RunTriggerSchema>;

export const RunPhaseSchema = z
  .enum(['provision', 'teardown', 'secret'])
  .describe(
    'Pass the run is in: provisioning or adopting zones, writing newly-provisioned zones’ RedisCloud credential as a zone secret (manual runs only — see startedBy), or tearing down deleted zones.',
  );

export type RunPhase = z.infer<typeof RunPhaseSchema>;

export const RunSchema = z
  .object({
    trigger: RunTriggerSchema,
    zoneId: z.string().nullable().describe('Zone the run is limited to, or null for a run over every zone.'),
    startedAt: z.string().describe('ISO timestamp the run started.'),
    startedBy: z.string().nullable().describe('Email of the operator who started the run; null for the nightly cron.'),
    phase: RunPhaseSchema,
    done: z.number().int().describe('Zones finished in the current phase.'),
    total: z.number().int().describe('Zones the current phase will process.'),
  })
  .describe('A reconcile run in progress.');

export type Run = z.infer<typeof RunSchema>;

export const LastRunSchema = z
  .object({
    trigger: RunTriggerSchema,
    zoneId: z.string().nullable().describe('Zone the run was limited to, or null for a run over every zone.'),
    startedAt: z.string().describe('ISO timestamp the run started.'),
    finishedAt: z.string().describe('ISO timestamp the run finished.'),
    startedBy: z.string().nullable().describe('Email of the operator who started the run; null for the nightly cron.'),
    failure: z
      .string()
      .nullable()
      .describe('Why the run stopped before finishing, or null when it completed; per-zone failures are in result.'),
    result: ReconcileResultSchema,
  })
  .describe('The most recent finished reconcile run.');

export type LastRun = z.infer<typeof LastRunSchema>;

export const StatusSchema = z
  .object({
    configured: z.boolean().describe('Whether the RedisCloud zone-ACL subsystem has its API keys and KEK configured.'),
    subscriptionName: z.string().nullable().describe('RedisCloud subscription the ACLs target, when configured.'),
    databaseName: z.string().nullable().describe('RedisCloud database the ACL roles bind to, when configured.'),
    databaseStatus: z
      .string()
      .nullable()
      .describe(
        'Current RedisCloud database status, e.g. active or active-change-pending; ACL changes wait for active.',
      ),
    databaseStatusError: z
      .string()
      .nullable()
      .describe('Why the database status could not be read, or null when it was read.'),
    running: RunSchema.nullable().describe('The run in progress, or null when none is running.'),
    cancelRequestedBy: z
      .string()
      .nullable()
      .describe('Who asked the run in progress to stop, or null when no cancellation is pending.'),
    lastRun: LastRunSchema.nullable().describe('The most recent finished run, or null if none is recorded.'),
  })
  .describe('State of the RedisCloud zone-ACL subsystem.');

export type Status = z.infer<typeof StatusSchema>;

export const RunStartedSchema = z
  .object({
    run: RunSchema,
  })
  .describe('A reconcile run that was started in the background.');

export type RunStarted = z.infer<typeof RunStartedSchema>;

export const ZoneAclLedgerStateSchema = z
  .enum(['pending', 'active', 'torn_down', 'failed'])
  .describe(
    'Lifecycle state of a zone ACL ledger row: pending holds a credential whose RedisCloud user is not confirmed yet, active is provisioned or adopted, torn_down is deleted, failed is a teardown that did not finish and is retried by the next run.',
  );

export type ZoneAclLedgerState = z.infer<typeof ZoneAclLedgerStateSchema>;

export const ZoneRowSchema = z
  .object({
    zoneId: z.string().describe('Zone UUID.'),
    zoneName: z.string().describe('Zone name.'),
    uuidSuffix: z
      .string()
      .nullable()
      .describe(
        'Last five hex characters of the zone id, shown as a short badge; ACL user, role and rule names use the full zone id.',
      ),
    deviceCount: z.number().int().describe('Devices assigned to the zone, including zone controllers.'),
    ledgerState: ZoneAclLedgerStateSchema.nullable().describe(
      'Ledger state of the zone ACL, or null when the zone has never been provisioned.',
    ),
    hasCredential: z
      .boolean()
      .describe('Whether the ledger holds the wrapped password and encryption key; adopted zones have none.'),
    userId: z.string().nullable().describe('RedisCloud ACL user id.'),
    roleId: z.string().nullable().describe('RedisCloud ACL role id.'),
    ruleId: z.string().nullable().describe('RedisCloud ACL rule id.'),
    ledgerUpdatedAt: z.string().nullable().describe('ISO timestamp the ledger row last changed.'),
    lastError: z.string().nullable().describe('Error the last run recorded for this zone, if any.'),
  })
  .describe('A live zone with its RedisCloud ACL ledger state.');

export type ZoneRow = z.infer<typeof ZoneRowSchema>;

export const ZoneListSchema = z
  .object({
    zones: z.array(ZoneRowSchema).describe('Every live zone, ordered by name.'),
  })
  .describe('RedisCloud ACL state of every live zone.');

export type ZoneList = z.infer<typeof ZoneListSchema>;

export const MessageSchema = z
  .object({
    message: z.string().describe('Human-readable explanation of the response.'),
  })
  .describe('A bare message response.');

export type Message = z.infer<typeof MessageSchema>;

export const ZoneAclCredentialSchema = z
  .object({
    zoneId: z.string().describe('Zone UUID the credential belongs to.'),
    userName: z.string().describe('RedisCloud ACL user name the spoke authenticates as.'),
    password: z
      .string()
      .describe('Plaintext ACL password the spoke uses to authenticate; unwrapped from the ledger on read.'),
    encryptionKey: z
      .string()
      .describe(
        'Base64-encoded 32-byte per-zone at-rest encryption key the spoke loads as BRIDGE_AT_REST_KEY; unwrapped from the ledger on read.',
      ),
  })
  .describe('An active spoke ACL credential, surfaced to an instance operator for delivery to the zone.');

export type ZoneAclCredential = z.infer<typeof ZoneAclCredentialSchema>;
