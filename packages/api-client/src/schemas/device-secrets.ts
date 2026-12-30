import {
  DeviceSecretActorType,
  DeviceSecretAuditEventType,
  DeviceSecretKind,
  DeviceSecretPurpose,
  ZoneSecretPurpose,
} from '@repo/database/enums';
import { hasTelegrafSecretReference, TELEGRAF_SECRET_REFERENCE_MESSAGE } from '@repo/utils';
import { z } from 'zod';
import { INT4_MAX } from './common';
import { PaginationQuerySchema, createPaginatedResponseSchema } from './pagination';
import { zodEnumFromPrisma } from './prisma-enum';
import type { ZoneTelemetryDeviceRole } from './zone-telemetry-settings';

export const DeviceSecretPurposeSchema = zodEnumFromPrisma(DeviceSecretPurpose).describe(
  'What the secret authenticates to (scales: SWITCH, PDU…).',
);

// The purposes the zone controller consumes as atoms and the hub's own operator routes accept.
export const PersistedDeviceSecretPurposeSchema = z
  .enum([DeviceSecretPurpose.BMC, DeviceSecretPurpose.CONSOLE, DeviceSecretPurpose.SNMP])
  .describe('Operator-managed secret purpose stored as versioned device secrets.');
export type PersistedDeviceSecretPurpose = z.infer<typeof PersistedDeviceSecretPurposeSchema>;

// Every purpose a DeviceSecret row may hold; BROKKR_LIVE / DEPLOYMENT_OS are only ever sealed ephemerally into token atoms.
export const StoredDeviceSecretPurposeSchema = z
  .enum([
    DeviceSecretPurpose.BMC,
    DeviceSecretPurpose.CONSOLE,
    DeviceSecretPurpose.BMC_DEFAULT,
    DeviceSecretPurpose.BMC_FACTORY,
    DeviceSecretPurpose.MGMT_ADMIN,
    DeviceSecretPurpose.MGMT_DEFAULT,
    DeviceSecretPurpose.SNMP,
    DeviceSecretPurpose.BIOS,
  ])
  .describe('The account the secret authenticates as; one current version per (device, purpose).');
export type StoredDeviceSecretPurpose = z.infer<typeof StoredDeviceSecretPurposeSchema>;

export const ZoneSecretPurposeSchema = zodEnumFromPrisma(ZoneSecretPurpose).describe(
  'What the zone secret authenticates to: SNMP_DEFAULT {community}, NETRIS_CREDENTIALS {address, username, password}, THANOS_CREDENTIALS {url, username, password}, SNMP_PDU and SNMP_SWITCH the zone SNMP default in the shape of its kind (SNMP_V3 or SNMP_V2C), REDISCLOUD_ZONE_ACL {redis_url, prefix, encryption_key}.',
);
export type ZoneSecretPurposeValue = z.infer<typeof ZoneSecretPurposeSchema>;

/** A `:version` path segment, capped at the int4 `version` column so an oversized one fails validation, not the query. */
export const SecretVersionParamSchema = z.coerce.number().int().positive().max(INT4_MAX);

/** Path fields naming one zone-secret version; each contract adds its own zoneId. */
export const ZoneSecretVersionParamFieldsSchema = z.object({
  purpose: ZoneSecretPurposeSchema,
  version: SecretVersionParamSchema.describe('1-based version within (zone, purpose).'),
});

export const SecretRevealRequestIdSchema = z
  .string()
  .uuid('requestId must be a valid UUID')
  .describe('Reveal request id returned by the reveal request.');

// telegraf expands a secret-store reference before it parses the file and has no escape for it (`$` is escaped by
// the renderer); mirrors literalConfigStringSchema in @repo/monitoring-common, which api-client does not import
const isLiteralConfigValue = (value: string): boolean => !hasTelegrafSecretReference(value);

// Blank is rejected, not trimmed: a trimmed value would no longer match the community configured on the device.
const SnmpCommunitySchema = z
  .string()
  .min(1)
  .max(255)
  // The `=== ''` branch leaves the min(1) message as the only issue for an empty value.
  .refine((value) => value === '' || value.trim().length > 0, 'SNMP community must not be blank')
  .refine(isLiteralConfigValue, TELEGRAF_SECRET_REFERENCE_MESSAGE);

// Keys the SNMP, Netris and Thanos consumers read; extra keys pass so callers can carry metadata.
const ZONE_SECRET_SHAPES: Record<Exclude<ZoneSecretPurposeValue, 'SNMP_PDU' | 'SNMP_SWITCH'>, z.ZodTypeAny> = {
  SNMP_DEFAULT: z.object({
    community: SnmpCommunitySchema.describe(`Zone-wide default SNMP community; ${TELEGRAF_SECRET_REFERENCE_MESSAGE}.`),
  }),
  NETRIS_CREDENTIALS: z.object({
    address: z.string().min(1).describe('Netris controller address.'),
    username: z.string().min(1).describe('Netris username.'),
    password: z.string().min(1).describe('Netris password.'),
  }),
  THANOS_CREDENTIALS: z.object({
    url: z.string().min(1).describe('Thanos query URL.'),
    username: z.string().min(1).describe('Thanos username.'),
    password: z.string().min(1).describe('Thanos password.'),
  }),
  REDISCLOUD_ZONE_ACL: z.object({
    redis_url: z
      .string()
      .min(1)
      .describe('Full redis[s]://user:pass@host:port URL the zone controller dials, ACL user embedded.'),
    prefix: z.string().min(1).describe('Redis key prefix the zone controller scopes its keys under; the zone id.'),
    encryption_key: z
      .string()
      .min(1)
      .describe('Symmetric key the zone controller uses to encrypt values before writing them.'),
  }),
};

/** Checks the zone-secret material carries the keys its purpose's consumer reads. */
export function refineZoneSecretMaterial(
  // Optional fields so schemas compiled without strictNullChecks (plugins-config) can pass their inferred body.
  body: { purpose?: ZoneSecretPurposeValue; kind?: DeviceSecretKindValue; secret?: Record<string, string> },
  ctx: z.RefinementCtx,
): void {
  if (!body.purpose) return;
  let shapeSchema: z.ZodTypeAny;
  if (body.purpose !== ZoneSecretPurpose.SNMP_PDU && body.purpose !== ZoneSecretPurpose.SNMP_SWITCH) {
    shapeSchema = ZONE_SECRET_SHAPES[body.purpose];
  } else {
    // the zone controller serves snmp defaults by kind, so the material must match the kind it is stored as
    const snmpKind = SnmpDeviceSecretKindSchema.safeParse(body.kind);
    if (!snmpKind.success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['kind'],
        message: `SNMP zone defaults must use kind ${SNMP_DEVICE_SECRET_KINDS.join(' or ')}`,
      });
      return;
    }
    shapeSchema = SNMP_SECRET_SCHEMAS[snmpKind.data];
  }
  const result = shapeSchema.safeParse(body.secret);
  for (const issue of result.success ? [] : result.error.issues) {
    ctx.addIssue({ ...issue, path: ['secret', ...issue.path] });
  }
}

export const SNMP_DEVICE_SECRET_KINDS = [DeviceSecretKind.SNMP_V3, DeviceSecretKind.SNMP_V2C] as const;
const SnmpDeviceSecretKindSchema = z.enum(SNMP_DEVICE_SECRET_KINDS);

export const DeviceSecretKindSchema = zodEnumFromPrisma(DeviceSecretKind).describe(
  'Decrypted shape: USER={user,pass}, KEY={public?,private}, TOKEN={token}, CERT={cert,key?}, SNMP_V3={user,authProtocol,authPass,privProtocol?,privPass?}, SNMP_V2C={community}.',
);
export type DeviceSecretKindValue = z.infer<typeof DeviceSecretKindSchema>;

/** The user a delegated secret operation is attributed to: the session user, or the API key's owner. */
export const SecretActorSchema = z.object({
  // Better Auth user IDs are opaque strings, not UUIDs.
  userId: z.string().min(1).describe('User the operation is attributed to: the session user or the API key owner.'),
  email: z.string().min(1).describe('That user’s email, echoed back as `createdBy`.'),
  apiKeyId: z
    .string()
    .min(1)
    .optional()
    .describe('Id of the API key the user authenticated with, if any; recorded in the audit payload.'),
});

/** Version metadata shared by every stored-secret listing; each owner narrows `purpose` and `kind`. */
export const SecretVersionFieldsSchema = z.object({
  version: z
    .number()
    .int()
    .positive()
    .describe('Monotonic version; current = highest non-invalidated for the purpose.'),
  createdAt: z.string().datetime().describe('When this version was written.'),
  createdBy: z.string().describe('Email of the user who wrote it (or user id when no email).'),
  invalidatedAt: z
    .string()
    .datetime()
    .nullable()
    .describe('Set when the sealing zone-key generation was superseded — the secret is unopenable and needs re-entry.'),
});

// The zone controller parses BMC/USER as exactly {user, pass}; anything looser breaks BMC operations at the zone controller.
const BmcUserSecretSchema = z
  .object({
    user: z.string().min(1).describe('BMC username.'),
    pass: z.string().min(1).describe('BMC password.'),
  })
  .strict();

// a BIOS setup password has no username, so it is a TOKEN and not a USER
const BiosPasswordSecretSchema = z.object({ token: z.string().min(1).describe('BIOS setup password.') }).strict();

export const SNMP_V3_AUTH_PROTOCOLS = ['MD5', 'SHA', 'SHA224', 'SHA256', 'SHA384', 'SHA512'] as const;
export const SNMP_V3_PRIV_PROTOCOLS = ['DES', 'AES128', 'AES256'] as const;

// security level follows from the fields: privProtocol set = authPriv, absent = authNoPriv
export const SnmpV3SecretSchema = z
  .object({
    user: z
      .string()
      .min(1)
      .max(32)
      .refine(isLiteralConfigValue, TELEGRAF_SECRET_REFERENCE_MESSAGE)
      .describe(`USM security name; ${TELEGRAF_SECRET_REFERENCE_MESSAGE}.`),
    authProtocol: z.enum(SNMP_V3_AUTH_PROTOCOLS).describe('USM authentication protocol.'),
    authPass: z.string().min(8).max(256).describe('Authentication passphrase (RFC 3414 minimum of 8 characters).'),
    privProtocol: z.enum(SNMP_V3_PRIV_PROTOCOLS).optional().describe('USM privacy protocol; omit for authNoPriv.'),
    privPass: z.string().min(8).max(256).optional().describe('Privacy passphrase; required with privProtocol.'),
  })
  .strict()
  .refine((secret) => (secret.privProtocol === undefined) === (secret.privPass === undefined), {
    message: 'privProtocol and privPass must be set together',
  });
export type SnmpV3Secret = z.infer<typeof SnmpV3SecretSchema>;

export const SnmpV2cSecretSchema = z
  .object({ community: SnmpCommunitySchema.describe(`SNMP v2c read community; ${TELEGRAF_SECRET_REFERENCE_MESSAGE}.`) })
  .strict()
  .describe('SNMP v2c community sealed as an SNMP/SNMP_V2C device secret.');
export type SnmpV2cSecret = z.infer<typeof SnmpV2cSecretSchema>;

// device roles the zone telegraf polls over SNMP; routers share the switch slug but have no profile yet.
// legacy NetworkSwitch devices are polled and reported under Switch
export const SNMP_POLLED_ROLES = ['PDU', 'Switch', 'NetworkSwitch'] as const satisfies readonly (
  | ZoneTelemetryDeviceRole
  | 'NetworkSwitch'
)[];

// the zone default each SNMP-polled role falls back to while the device has no SNMP secret of its own
export const ZONE_SNMP_DEFAULT_PURPOSES = {
  PDU: 'SNMP_PDU',
  Switch: 'SNMP_SWITCH',
  NetworkSwitch: 'SNMP_SWITCH',
} as const satisfies Record<(typeof SNMP_POLLED_ROLES)[number], ZoneSecretPurposeValue>;

export const ZoneSnmpCredentialsRequestSchema = z
  .object({
    roles: z
      .array(z.enum(SNMP_POLLED_ROLES))
      .min(1)
      .describe(
        'Device roles whose zone default the credentials become: PDUs, or switches (Switch and NetworkSwitch share one).',
      ),
    credentials: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('SNMP_V3').describe('SNMP v3 USM credentials.'), secret: SnmpV3SecretSchema }),
      z.object({ kind: z.literal('SNMP_V2C').describe('SNMP v2c community.'), secret: SnmpV2cSecretSchema }),
    ]),
  })
  .describe(
    'SNMP credentials to save as the zone default for the given roles; devices with their own SNMP secret keep it.',
  );
export type ZoneSnmpCredentialsRequest = z.infer<typeof ZoneSnmpCredentialsRequestSchema>;

export const ZoneSnmpCredentialsParamsSchema = z.object({
  zoneId: z.string().uuid('zoneId must be a valid UUID').describe('UUID of the zone whose SNMP default is set.'),
});

export const ZoneSnmpCredentialsResponseSchema = z.object({
  written: z.number().int().describe('Devices without their own SNMP secret that now use the zone default.'),
  failed: z
    .array(z.string())
    .describe(
      'Always empty: the default is one zone atom the zone controllers read, so there is no per-device push to fail. Kept for response compatibility.',
    ),
});

const SNMP_SECRET_SCHEMAS: Record<z.infer<typeof SnmpDeviceSecretKindSchema>, z.ZodTypeAny> = {
  SNMP_V3: SnmpV3SecretSchema,
  SNMP_V2C: SnmpV2cSecretSchema,
};

/** Pairs SNMP with the SNMP kinds and BIOS with TOKEN, and checks the SNMP, BMC/USER and BIOS material; other pairs stay free-form. */
export function refineDeviceSecretMaterial(
  // Optional fields so schemas compiled without strictNullChecks (plugins-config) can pass their inferred body.
  body: { purpose?: StoredDeviceSecretPurpose; kind?: DeviceSecretKindValue; secret?: Record<string, string> },
  ctx: z.RefinementCtx,
): void {
  const snmpKind = SnmpDeviceSecretKindSchema.safeParse(body.kind);
  if ((body.purpose === DeviceSecretPurpose.SNMP) !== snmpKind.success) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['kind'],
      message: `SNMP secrets must use kind ${SNMP_DEVICE_SECRET_KINDS.join(' or ')}, and those kinds only purpose SNMP`,
    });
    return;
  }
  if (body.purpose === DeviceSecretPurpose.BIOS && body.kind !== DeviceSecretKind.TOKEN) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['kind'], message: 'BIOS passwords must use kind TOKEN' });
    return;
  }
  const shapeSchema = snmpKind.success
    ? SNMP_SECRET_SCHEMAS[snmpKind.data]
    : body.purpose === DeviceSecretPurpose.BMC && body.kind === 'USER'
      ? BmcUserSecretSchema
      : body.purpose === DeviceSecretPurpose.BIOS
        ? BiosPasswordSecretSchema
        : null;
  if (!shapeSchema) return;
  const result = shapeSchema.safeParse(body.secret);
  for (const issue of result.success ? [] : result.error.issues) {
    ctx.addIssue({ ...issue, path: ['secret', ...issue.path] });
  }
}

export const DeviceSecretDeviceParamsSchema = z.object({
  deviceId: z.string().uuid('deviceId must be a valid UUID').describe('UUID of the Device whose secrets are managed.'),
});

export const DeviceSecretVersionParamsSchema = z.object({
  deviceId: z.string().uuid('deviceId must be a valid UUID').describe('UUID of the Device.'),
  purpose: PersistedDeviceSecretPurposeSchema,
  version: SecretVersionParamSchema.describe('1-based version within (device, purpose).'),
});

export const DeviceSecretRevealStatusParamsSchema = z.object({
  deviceId: z.string().uuid('deviceId must be a valid UUID').describe('UUID of the Device.'),
  requestId: z.string().uuid('requestId must be a valid UUID').describe('Reveal request id returned by the POST.'),
});

export const DeviceSecretVersionMetaSchema = SecretVersionFieldsSchema.extend({
  purpose: PersistedDeviceSecretPurposeSchema,
  kind: DeviceSecretKindSchema,
});

export const DeviceSecretVersionListSchema = z
  .array(DeviceSecretVersionMetaSchema)
  .describe('Secret version history for the device, newest first per purpose. Metadata only — no plaintext.');

/** The device-secret write body with the material rule attached, so no write path can declare one without it. */
export function deviceSecretWriteBodySchema<
  Purpose extends z.ZodType<StoredDeviceSecretPurpose>,
  Extra extends z.ZodRawShape,
>(purpose: Purpose, extra: Extra) {
  return z
    .object({
      purpose,
      kind: DeviceSecretKindSchema,
      secret: z
        .record(z.string())
        .describe(
          'Plaintext key/value material, shape per kind. BMC/USER must be exactly {user, pass}; SNMP takes SNMP_V2C {community} or SNMP_V3 {user, authProtocol, authPass, privProtocol?, privPass?}; BIOS takes TOKEN {token}. Sealed to the zone; never stored in the clear.',
        ),
      ...extra,
    })
    .superRefine(refineDeviceSecretMaterial);
}

export const DeviceSecretWriteRequestSchema = deviceSecretWriteBodySchema(PersistedDeviceSecretPurposeSchema, {});

/** Most items of each list one withdraw call takes; the plugin route and the hub binding share this bound. */
export const MAX_WITHDRAWN_ZONE_ATOMS = 5_000;

/** The atoms a soft-deleted zone left in its Redis keyspace, named by the caller since their rows are gone. */
export const WithdrawDeletedZoneAtomsBodySchema = z.object({
  deviceSecrets: z
    .array(
      z.object({ deviceId: z.string().uuid(), purpose: StoredDeviceSecretPurposeSchema, kind: DeviceSecretKindSchema }),
    )
    .max(MAX_WITHDRAWN_ZONE_ATOMS)
    .describe('Every device secret the zone held, any version: one sealed atom per device, purpose and kind.'),
  zoneSecretPurposes: z
    .array(ZoneSecretPurposeSchema)
    .max(MAX_WITHDRAWN_ZONE_ATOMS)
    .describe('Every zone secret purpose the zone held; its zone default atom is deleted.'),
  serverTokenDeviceIds: z
    .array(z.string().uuid())
    .max(MAX_WITHDRAWN_ZONE_ATOMS)
    .describe('Devices whose BROKKR_LIVE token the delete revoked; their server_token atom is deleted.'),
});
export type WithdrawDeletedZoneAtomsBody = z.infer<typeof WithdrawDeletedZoneAtomsBodySchema>;

export const DeviceSecretRevealRequestResponseSchema = z.object({
  requestId: z.string().uuid().describe('Poll the reveal-status endpoint with this id until status is ready.'),
  status: z.literal('pending').describe('The reveal was queued to the zone controller; poll for the result.'),
});

export const DeviceSecretRevealStatusResponseSchema = z
  .discriminatedUnion('status', [
    z.object({
      status: z
        .literal('pending')
        .describe('The zone controller round trip is still in flight, within 45 s of the request.'),
      secret: z.null().describe('Always null while pending.'),
    }),
    z.object({
      status: z.literal('ready').describe('Secret present and returned once.'),
      secret: z.record(z.string()).describe('The decrypted secret key/value material (returned once).'),
    }),
    z.object({
      status: z
        .literal('unavailable')
        .describe(
          'Terminal: the secret was already returned, the request expired with no reply (45 s), the reply could not be opened, or hub crypto is dormant. Request a new reveal to retry.',
        ),
      secret: z.null().describe('Always null when unavailable.'),
    }),
  ])
  .describe('Reveal-status result; `secret` is populated only on the ready variant.');

export const DeviceSecretAuditEventTypeSchema = zodEnumFromPrisma(DeviceSecretAuditEventType).describe(
  'The audited device-secret lifecycle event; REVEAL_DELIVERED is the disclosure point.',
);

export const DeviceSecretAuditActorTypeSchema = zodEnumFromPrisma(DeviceSecretActorType).describe(
  'Who performed the audited action.',
);

export const DeviceSecretAuditEventSchema = z.object({
  id: z.string().describe('UUID of the audit event row.'),
  deviceId: z.string().nullable().describe('Device the event concerns, or null for a device-less (ephemeral) event.'),
  zoneId: z.string().nullable().describe('Data center the event concerns when there is no device, else null.'),
  event: DeviceSecretAuditEventTypeSchema,
  purpose: DeviceSecretPurposeSchema.nullable().describe('Secret purpose the event concerns, if applicable.'),
  kind: DeviceSecretKindSchema.nullable().describe('Secret kind the event concerns, if applicable.'),
  version: z.number().int().nullable().describe('Secret version the event concerns, if applicable.'),
  actorType: DeviceSecretAuditActorTypeSchema,
  actor: z.string().nullable().describe('User id / zone controller id / null — not an FK. Kept raw for forensics.'),
  actorDisplay: z
    .string()
    .nullable()
    .describe(
      'Human-friendly actor label: user email for USER, data center name for the stored `BRIDGE` actor (a zone controller) when the actor id maps to a zone. Null when unresolved (e.g. deleted user) — fall back to the raw actor id.',
    ),
  requestId: z.string().nullable().describe('Reveal/dispatch correlation id, if applicable.'),
  createdAt: z.coerce.date().describe('When the event was recorded.'),
});
export type DeviceSecretAuditEvent = z.infer<typeof DeviceSecretAuditEventSchema>;

export const DeviceSecretAuditListResponseSchema = createPaginatedResponseSchema(DeviceSecretAuditEventSchema);
export type DeviceSecretAuditListResponse = z.infer<typeof DeviceSecretAuditListResponseSchema>;

export const DeviceSecretAuditQuerySchema = PaginationQuerySchema.omit({ filters: true });
export type DeviceSecretAuditQuery = z.infer<typeof DeviceSecretAuditQuerySchema>;
