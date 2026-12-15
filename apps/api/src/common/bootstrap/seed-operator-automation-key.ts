import { INestApplicationContext, Logger } from '@nestjs/common';
import {
  API_KEY_PREFIX,
  API_KEY_RATE_LIMIT_MAX,
  API_KEY_RATE_LIMIT_WINDOW_MS,
  isGrantableApiKeyPermission,
  parseApiKeyPermissions,
  permissionKeysToRecord,
} from '@repo/auth';
import { membershipRoleForRole, permissionKey, RbacService, rolePermissionKeys } from '@repo/auth/rbac';
import { isUniqueViolation, type Prisma } from '@repo/database';
import { z } from 'zod';
import { PrismaClient } from '../../prisma/prisma.client';
import { getErrorMessage } from '../error-utils';
import { uuidv5 } from '../uuid-v5';
import { hashApiKey } from './api-key-hash';

export const OPERATOR_AUTOMATION_KEY_SEED_LIMIT_MS = 15_000;
export const OPERATOR_AUTOMATION_KEY_NAME = 'operator automation (environment)';
export const OPERATOR_AUTOMATION_USER_EMAIL = 'operator-automation@internal.brokkr';
export const EGRESS_READER_USER_EMAIL = 'egress-reader@internal.brokkr';
export const EGRESS_READER_PERMISSIONS: readonly string[] = ['zctrl-egress:read'];
const MIN_KEY_LENGTH = 40;
const KEY_PATTERN = new RegExp(`^${API_KEY_PREFIX}[A-Za-z0-9_-]+$`);

export interface SeededKeySpec {
  readonly label: string;
  readonly loggerName: string;
  readonly keyVariable: string;
  readonly permissionsSource: string;
  readonly keyName: string;
  readonly userEmail: string;
  readonly userName: string;
  readonly roleSlug: string;
  readonly roleName: string;
  readonly roleDescription: string;
  readonly holder: string;
  readonly slugConflictRemediation: string;
  readonly keyNamespace: string;
  readonly roleNamespace: string;
  readonly operatorScopeGranted: boolean;
}

export const OPERATOR_AUTOMATION_KEY: SeededKeySpec = {
  label: 'Operator automation key',
  loggerName: 'OperatorAutomationKeySeed',
  keyVariable: 'HYDRAOS_BOOTSTRAP_API_KEY',
  permissionsSource: 'HYDRAOS_BOOTSTRAP_API_KEY_PERMISSIONS',
  keyName: OPERATOR_AUTOMATION_KEY_NAME,
  userEmail: OPERATOR_AUTOMATION_USER_EMAIL,
  userName: 'Operator automation',
  roleSlug: 'hub-automation',
  roleName: 'Hub automation',
  roleDescription:
    'Managed by the hub for its automation API key. Each hub start restores this role and sets its permissions to the list in the hub environment.',
  holder: 'the automation service user',
  slugConflictRemediation: 'Archive that role, or name a role in HYDRAOS_BOOTSTRAP_API_KEY_ROLE',
  // Frozen: a new value gives every seeded key a new id, and the next start then creates a second row.
  keyNamespace: '3b0c6f52-8d1e-5a47-9c2b-7e4f1a6d9b08',
  // Frozen: a new value gives the role a new id, and the seed then refuses the role that holds the slug.
  roleNamespace: '5dc7a6a6-daae-4ec1-894c-491a82c2fc9f',
  // the scope is the list of the environment, which no staff session granted
  operatorScopeGranted: false,
};

export const EGRESS_READER_KEY: SeededKeySpec = {
  label: 'Egress reader key',
  loggerName: 'EgressReaderKeySeed',
  keyVariable: 'HYDRAOS_EGRESS_READER_API_KEY',
  permissionsSource: 'The egress reader permission list',
  keyName: 'egress reader (environment)',
  userEmail: EGRESS_READER_USER_EMAIL,
  userName: 'Egress reader',
  roleSlug: 'hub-egress-reader',
  roleName: 'Hub egress reader',
  roleDescription:
    'Managed by the hub for its egress reader API key. Each hub start restores this role and sets its permissions to zctrl-egress:read alone.',
  holder: 'the egress reader service user',
  slugConflictRemediation: 'Archive that role',
  keyNamespace: '5582f2c5-af33-40cd-8843-1dd3db4b8f2d',
  roleNamespace: 'e58124b2-c84f-404f-a97b-fa4f63fa564f',
  operatorScopeGranted: true,
};

export const SEEDED_SERVICE_USER_EMAILS: ReadonlySet<string> = new Set([
  OPERATOR_AUTOMATION_USER_EMAIL,
  EGRESS_READER_USER_EMAIL,
]);

const emptyToUndefined = (value: unknown) => (typeof value === 'string' && value.trim() === '' ? undefined : value);
const optionalText = z.preprocess(emptyToUndefined, z.string().trim().optional());
const requiredWith = (keyVariable: string) =>
  z.preprocess(emptyToUndefined, z.string({ required_error: `is required when ${keyVariable} is set` }).trim());
const requiredWithKey = requiredWith(OPERATOR_AUTOMATION_KEY.keyVariable);
const keyText = z
  .string()
  .trim()
  .regex(KEY_PATTERN, `must start with ${API_KEY_PREFIX} and hold only letters, digits, "-" and "_"`)
  .min(MIN_KEY_LENGTH, `must be at least ${MIN_KEY_LENGTH} characters long`);

const AutomationKeyPresenceSchema = z.object({ HYDRAOS_BOOTSTRAP_API_KEY: optionalText });

const AutomationKeyEnvSchema = z
  .object({
    HYDRAOS_BOOTSTRAP_API_KEY: keyText,
    HYDRAOS_BOOTSTRAP_API_KEY_PERMISSIONS: requiredWithKey
      .transform((raw) =>
        raw
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry !== ''),
      )
      .pipe(
        z
          .array(z.string().regex(/^[^:\s]+:[^:\s]+$/, 'must have the form resource:action'))
          .min(1, 'must list at least one permission'),
      ),
    HYDRAOS_BOOTSTRAP_API_KEY_ROLE: optionalText,
    HYDRAOS_OPERATOR_ORG_ID: requiredWithKey,
  })
  .transform((env) => ({
    spec: OPERATOR_AUTOMATION_KEY,
    apiKey: env.HYDRAOS_BOOTSTRAP_API_KEY,
    permissions: [...new Set(env.HYDRAOS_BOOTSTRAP_API_KEY_PERMISSIONS)].sort(),
    roleSlug: env.HYDRAOS_BOOTSTRAP_API_KEY_ROLE,
    organizationId: env.HYDRAOS_OPERATOR_ORG_ID,
  }));

export type SeededKeyConfig = z.infer<typeof AutomationKeyEnvSchema>;

const EgressReaderKeyPresenceSchema = z.object({ HYDRAOS_EGRESS_READER_API_KEY: optionalText });

const EgressReaderKeyEnvSchema = z
  .object({
    HYDRAOS_EGRESS_READER_API_KEY: keyText,
    HYDRAOS_OPERATOR_ORG_ID: requiredWith(EGRESS_READER_KEY.keyVariable),
  })
  .transform(
    (env): SeededKeyConfig => ({
      spec: EGRESS_READER_KEY,
      apiKey: env.HYDRAOS_EGRESS_READER_API_KEY,
      permissions: [...EGRESS_READER_PERMISSIONS],
      roleSlug: undefined,
      organizationId: env.HYDRAOS_OPERATOR_ORG_ID,
    }),
  );

function invalidEnvironment(label: string, error: z.ZodError): Error {
  const problems = error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`).join('; ');
  return new Error(`Invalid ${label.toLowerCase()} environment: ${problems}`);
}

/** Returns null when HYDRAOS_BOOTSTRAP_API_KEY is unset or empty: the seed is off and no other value is read. */
export function parseOperatorAutomationKeyEnv(env: NodeJS.ProcessEnv): SeededKeyConfig | null {
  if (!AutomationKeyPresenceSchema.parse(env).HYDRAOS_BOOTSTRAP_API_KEY) return null;
  const parsed = AutomationKeyEnvSchema.safeParse(env);
  if (parsed.success) return parsed.data;
  throw invalidEnvironment(OPERATOR_AUTOMATION_KEY.label, parsed.error);
}

/** Returns null when HYDRAOS_EGRESS_READER_API_KEY is unset or empty: the seed is off and no other value is read. */
export function parseEgressReaderKeyEnv(env: NodeJS.ProcessEnv): SeededKeyConfig | null {
  if (!EgressReaderKeyPresenceSchema.parse(env).HYDRAOS_EGRESS_READER_API_KEY) return null;
  const parsed = EgressReaderKeyEnvSchema.safeParse(env);
  if (parsed.success) return parsed.data;
  throw invalidEnvironment(EGRESS_READER_KEY.label, parsed.error);
}

// The api-key table has no unique name, so a fixed id is what makes a second replica's create collide.
export function seededKeyId(spec: SeededKeySpec, organizationId: string): string {
  return uuidv5(organizationId, spec.keyNamespace);
}

export function seededRoleId(spec: SeededKeySpec, organizationId: string): string {
  return uuidv5(organizationId, spec.roleNamespace);
}

export function operatorAutomationKeyId(organizationId: string): string {
  return seededKeyId(OPERATOR_AUTOMATION_KEY, organizationId);
}

export function operatorAutomationRoleId(organizationId: string): string {
  return seededRoleId(OPERATOR_AUTOMATION_KEY, organizationId);
}

type RoleState = 'configured' | 'created' | 'changed' | 'unchanged';

interface OtherHolders {
  members: number;
  pendingInvitations: number;
  ssoRoleMappings: number;
}

interface AutomationRole {
  id: string;
  slug: string;
  isSystem: boolean;
  state: RoleState;
  otherHolders?: OtherHolders;
}

type SeedResult =
  | { status: 'created-elsewhere' }
  | { status: 'created' | 'updated' | 'unchanged'; userId: string; role: AutomationRole };

interface SeedDeps {
  prisma: PrismaClient;
  rbac: Pick<
    RbacService,
    'listAllPermissions' | 'listOrganizationRoles' | 'isOwnerCapable' | 'withOwnerLock' | 'resolvePermissionRecords'
  >;
}

function assertSeedablePermissions(deps: SeedDeps, config: SeededKeyConfig): void {
  // the key belongs to the operator organization, so its catalog is the operator audience view
  const known = new Set(
    deps.rbac
      .listAllPermissions({ operatorAudience: true })
      .map(({ resource, action }) => permissionKey(resource, action)),
  );
  const unknown = config.permissions.filter((permission) => !known.has(permission));
  if (unknown.length > 0) {
    throw new Error(`${config.spec.permissionsSource} names unknown permissions: ${unknown.join(', ')}`);
  }
  const ungrantable = config.permissions.filter((permission) => !isGrantableApiKeyPermission(permission));
  if (ungrantable.length > 0) {
    throw new Error(
      `${config.spec.permissionsSource} names permissions no API key can hold: ${ungrantable.join(', ')}`,
    );
  }
}

async function requireOperatorOrganization(prisma: PrismaClient, organizationId: string): Promise<void> {
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { deletedAt: true },
  });
  if (!organization || organization.deletedAt) {
    throw new Error(`Operator organization ${organizationId} does not exist yet`);
  }
}

async function configuredRole(deps: SeedDeps, config: SeededKeyConfig, roleSlug: string): Promise<AutomationRole> {
  const candidates = (await deps.rbac.listOrganizationRoles(config.organizationId)).filter(
    (candidate) => candidate.slug === roleSlug,
  );
  const role = candidates.find((candidate) => candidate.organizationId !== null) ?? candidates[0];
  if (!role) {
    throw new Error(`HYDRAOS_BOOTSTRAP_API_KEY_ROLE "${roleSlug}" is not a role of the operator organization`);
  }
  if (role.isOwnerCapable) {
    throw new Error(`HYDRAOS_BOOTSTRAP_API_KEY_ROLE "${roleSlug}" is owner-capable; a service user cannot hold it`);
  }
  const held = new Set(rolePermissionKeys(role));
  const missing = config.permissions.filter((permission) => !held.has(permission));
  if (missing.length > 0) {
    throw new Error(`Role "${roleSlug}" does not hold: ${missing.join(', ')}`);
  }
  return { id: role.id, slug: role.slug, isSystem: role.isSystem, state: 'configured' };
}

async function countOtherHolders(
  tx: Prisma.TransactionClient,
  roleId: string,
  userEmail: string,
): Promise<OtherHolders | undefined> {
  const members = await tx.member.count({
    where: { assignedRoleId: roleId, deletedAt: null, user: { email: { not: userEmail } } },
  });
  const pendingInvitations = await tx.invitation.count({
    where: { assignedRoleId: roleId, status: 'pending', expiresAt: { gt: new Date() } },
  });
  const ssoRoleMappings = await tx.ssoRoleMapping.count({ where: { internalRoleId: roleId } });
  return members + pendingInvitations + ssoRoleMappings > 0
    ? { members, pendingInvitations, ssoRoleMappings }
    : undefined;
}

function otherHoldersText(spec: SeededKeySpec, { members, pendingInvitations, ssoRoleMappings }: OtherHolders): string {
  return `The role "${spec.roleSlug}" is for ${spec.holder} alone, and others hold it (members=${members} pendingInvitations=${pendingInvitations} ssoRoleMappings=${ssoRoleMappings})`;
}

async function seedOwnedRole(
  deps: SeedDeps,
  tx: Prisma.TransactionClient,
  config: SeededKeyConfig,
): Promise<AutomationRole> {
  if (deps.rbac.isOwnerCapable(config.permissions)) {
    throw new Error(`${config.spec.permissionsSource} is an owner-capable set; a service user cannot hold it`);
  }
  const { organizationId, spec } = config;
  const id = seededRoleId(spec, organizationId);
  const metadata = {
    name: spec.roleName,
    slug: spec.roleSlug,
    description: spec.roleDescription,
    archivedAt: null,
  };

  // a member can create a role with this slug and wait for the seed to give it the listed permissions
  const slugHolder = await tx.organizationMemberRole.findUnique({
    where: { slug_organizationId: { slug: metadata.slug, organizationId } },
    select: { id: true },
  });
  if (slugHolder && slugHolder.id !== id) {
    throw new Error(
      `The operator organization has a role with the slug "${metadata.slug}" that the hub did not create (${slugHolder.id}); the hub does not write to it. ${spec.slugConflictRemediation}`,
    );
  }
  const records = await deps.rbac.resolvePermissionRecords(config.permissions, tx);
  const keyById = new Map(records.map((record) => [record.id, permissionKey(record.resource, record.action)]));
  const listPosition = (permissionId: string) => config.permissions.indexOf(keyById.get(permissionId));
  const wanted = [...keyById.keys()].sort((a, b) => listPosition(a) - listPosition(b));
  const stored = await tx.organizationMemberRole.findUnique({
    where: { id },
    select: {
      name: true,
      slug: true,
      description: true,
      archivedAt: true,
      organizationId: true,
      isSystem: true,
      rolePermissions: { select: { permissionId: true } },
    },
  });
  const role = { id, slug: metadata.slug, isSystem: false };

  if (!stored) {
    await tx.organizationMemberRole.create({
      data: {
        id,
        name: metadata.name,
        slug: metadata.slug,
        description: metadata.description,
        isSystem: false,
        organizationId,
        rolePermissions: { create: wanted.map((permissionId) => ({ permissionId })) },
      },
    });
    return { ...role, state: 'created' };
  }

  if (stored.organizationId !== organizationId || stored.isSystem) {
    throw new Error(`The role ${id} is not a custom role of the operator organization; the hub does not write to it`);
  }
  const restored =
    stored.name !== metadata.name ||
    stored.slug !== metadata.slug ||
    stored.description !== metadata.description ||
    stored.archivedAt !== null;
  const held = new Set(stored.rolePermissions.map(({ permissionId }) => permissionId));
  const dropped = [...held].filter((permissionId) => !wanted.includes(permissionId));
  const added = wanted.filter((permissionId) => !held.has(permissionId));
  const otherHolders = await countOtherHolders(tx, id, spec.userEmail);
  // a person who holds the role would get each permission that the list adds
  if (added.length > 0 && otherHolders) {
    const addedKeys = added.map((permissionId) => keyById.get(permissionId));
    throw new Error(
      `${otherHoldersText(spec, otherHolders)}; the hub does not add ${addedKeys.join(', ')} to it. Give each of them another role`,
    );
  }
  if (restored) {
    await tx.organizationMemberRole.update({ where: { id }, data: metadata });
  }
  if (dropped.length > 0) {
    await tx.rolePermission.deleteMany({ where: { roleId: id, permissionId: { in: dropped } } });
  }
  if (added.length > 0) {
    await tx.rolePermission.createMany({
      data: added.map((permissionId) => ({ roleId: id, permissionId })),
      skipDuplicates: true,
    });
  }
  const state = restored || dropped.length > 0 || added.length > 0 ? 'changed' : 'unchanged';
  return { ...role, state, otherHolders };
}

function resolveRole(deps: SeedDeps, tx: Prisma.TransactionClient, config: SeededKeyConfig): Promise<AutomationRole> {
  return config.roleSlug === undefined
    ? seedOwnedRole(deps, tx, config)
    : configuredRole(deps, config, config.roleSlug);
}

async function ensureServiceUser(
  tx: Prisma.TransactionClient,
  spec: SeededKeySpec,
  organizationId: string,
  role: { id: string; slug: string; isSystem: boolean },
): Promise<{ userId: string; changed: boolean }> {
  const membership = {
    organizationId,
    role: membershipRoleForRole(role),
    assignedRoleId: role.id,
  };

  const user = await tx.user.findUnique({
    where: { email: spec.userEmail },
    select: { id: true, kind: true },
  });
  if (!user) {
    const created = await tx.user.create({
      data: {
        email: spec.userEmail,
        emailVerified: true,
        name: spec.userName,
        kind: 'Service',
      },
    });
    await tx.member.create({ data: { userId: created.id, ...membership } });
    return { userId: created.id, changed: true };
  }
  if (user.kind !== 'Service') {
    throw new Error(`The address ${spec.userEmail} belongs to a user that is not a service user`);
  }

  const member = await tx.member.findUnique({
    where: { userId_organizationId: { userId: user.id, organizationId } },
    select: { id: true, assignedRoleId: true, deletedAt: true },
  });
  if (!member) {
    await tx.member.create({ data: { userId: user.id, ...membership } });
    return { userId: user.id, changed: true };
  }
  if (member.assignedRoleId !== role.id || member.deletedAt) {
    await tx.member.update({
      where: { id: member.id },
      data: { role: membership.role, assignedRoleId: role.id, deletedAt: null },
    });
    return { userId: user.id, changed: true };
  }
  return { userId: user.id, changed: false };
}

async function ensureApiKey(
  tx: Prisma.TransactionClient,
  config: SeededKeyConfig,
  userId: string,
): Promise<'created' | 'updated' | 'unchanged'> {
  const id = seededKeyId(config.spec, config.organizationId);
  const wanted = {
    key: hashApiKey(config.apiKey),
    permissions: JSON.stringify(permissionKeysToRecord(config.permissions)),
    userId,
    organizationId: config.organizationId,
    enabled: true,
    operatorScopeGranted: config.spec.operatorScopeGranted,
  };

  const existing = await tx.apiKey.findUnique({
    where: { id },
    select: {
      key: true,
      permissions: true,
      userId: true,
      organizationId: true,
      enabled: true,
      operatorScopeGranted: true,
    },
  });
  if (!existing) {
    await tx.apiKey.create({
      data: {
        id,
        name: config.spec.keyName,
        start: API_KEY_PREFIX,
        prefix: API_KEY_PREFIX,
        rateLimitEnabled: true,
        rateLimitTimeWindow: API_KEY_RATE_LIMIT_WINDOW_MS,
        rateLimitMax: API_KEY_RATE_LIMIT_MAX,
        ...wanted,
      },
    });
    return 'created';
  }

  const sameScope = parseApiKeyPermissions(existing.permissions).sort().join(',') === config.permissions.join(',');
  if (
    existing.key === wanted.key &&
    sameScope &&
    existing.userId === userId &&
    existing.organizationId === config.organizationId &&
    existing.enabled &&
    existing.operatorScopeGranted === config.spec.operatorScopeGranted
  ) {
    return 'unchanged';
  }
  await tx.apiKey.update({ where: { id }, data: wanted });
  return 'updated';
}

async function reconcile(deps: SeedDeps, config: SeededKeyConfig): Promise<SeedResult> {
  assertSeedablePermissions(deps, config);
  await requireOperatorOrganization(deps.prisma, config.organizationId);
  try {
    // one transaction, under the lock that a role grant to a member or an invitation takes
    return await deps.rbac.withOwnerLock(config.organizationId, async (tx) => {
      const role = await resolveRole(deps, tx, config);
      const { userId, changed } = await ensureServiceUser(tx, config.spec, config.organizationId, role);
      const keyStatus = await ensureApiKey(tx, config, userId);
      const holderChanged = changed || role.state === 'created' || role.state === 'changed';
      return { status: keyStatus === 'unchanged' && holderChanged ? 'updated' : keyStatus, userId, role };
    });
  } catch (error) {
    if (isUniqueViolation(error)) return { status: 'created-elsewhere' };
    throw error;
  }
}

function withoutKey(message: string, env: NodeJS.ProcessEnv, spec: SeededKeySpec): string {
  const key = env[spec.keyVariable]?.trim();
  return key ? message.replaceAll(key, '[redacted]') : message;
}

async function seedKeyFromEnv(
  app: INestApplicationContext,
  env: NodeJS.ProcessEnv,
  spec: SeededKeySpec,
  parse: (env: NodeJS.ProcessEnv) => SeededKeyConfig | null,
): Promise<void> {
  const logger = new Logger(spec.loggerName);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const config = parse(env);
    if (!config) return;

    const seed = reconcile({ prisma: app.get(PrismaClient), rbac: app.get(RbacService) }, config);
    const limit = new Promise<'limit'>((resolve) => {
      timer = setTimeout(() => resolve('limit'), OPERATOR_AUTOMATION_KEY_SEED_LIMIT_MS);
    });

    const report = (result: SeedResult) => {
      if (result.status === 'created-elsewhere') {
        logger.log(`${spec.label} was created by another replica; nothing to do`);
        return;
      }
      logger.log(
        `${spec.label} ${result.status} org=${config.organizationId} user=${result.userId}` +
          ` role=${result.role.slug} (${result.role.state}) roleId=${result.role.id}` +
          ` permissions=[${config.permissions.join(',')}]`,
      );
      if (result.role.otherHolders) {
        logger.warn(
          `${otherHoldersText(spec, result.role.otherHolders)}; the hub adds no permission to the role while they hold it. Give each of them another role`,
        );
      }
    };

    const result = await Promise.race([seed, limit]);
    if (result === 'limit') {
      // Nothing cancels the seed, so it can still end later; the handlers log that end and keep a late failure out of unhandledRejection.
      seed.then(report).catch((error: unknown) => {
        logger.warn(`${spec.label} seed failed after its time limit: ${withoutKey(getErrorMessage(error), env, spec)}`);
      });
      logger.error(
        `${spec.label} seed did not finish in ${OPERATOR_AUTOMATION_KEY_SEED_LIMIT_MS / 1000} s; the hub continues to boot`,
      );
      return;
    }
    report(result);
  } catch (error) {
    logger.error(
      `${spec.label} seed failed; the hub continues to boot: ${withoutKey(getErrorMessage(error), env, spec)}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Stores the automation API key from HYDRAOS_BOOTSTRAP_API_KEY for a service user of the operator organization; a no-op without a key. Never rejects and returns within OPERATOR_AUTOMATION_KEY_SEED_LIMIT_MS. */
export function seedOperatorAutomationKey(
  app: INestApplicationContext,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  return seedKeyFromEnv(app, env, OPERATOR_AUTOMATION_KEY, parseOperatorAutomationKeyEnv);
}

/** Stores the egress reader API key from HYDRAOS_EGRESS_READER_API_KEY, scoped to zctrl-egress:read alone; a no-op without a key. Never rejects. */
export function seedEgressReaderKey(app: INestApplicationContext, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return seedKeyFromEnv(app, env, EGRESS_READER_KEY, parseEgressReaderKeyEnv);
}
