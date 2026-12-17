import { INestApplicationContext, Logger } from '@nestjs/common';
import { isUniqueViolation, OrganizationMembershipRole, TenantType } from '@repo/database';
import { isSandbox } from '@repo/utils';
import { PrismaClient } from '../../prisma/prisma.client';
import { OPERATOR_POLICY, type OperatorPolicy } from '../authz/operator-policy';
import { BRAND_NAME } from '../branding';
import { operatorEmail, operatorOrgId, operatorOrgName, operatorPassword } from './operator-env';
import { seedAccount } from './seed-account';

const DEFAULT_ORG_ID = '00000000-0000-0000-0000-000000000000';
const DEFAULT_ORG_NAME = BRAND_NAME;
// SECURITY: a well-known login, created only on an operator org with no member, so an install that already has an operator never gains it.
const DEFAULT_ADMIN_EMAIL = 'admin@hydraos.local';
const DEFAULT_ADMIN_PASSWORD = 'hydraos';
const OPERATOR_TENANT_TYPE = TenantType.SupplyCustomer;
const DENIED_DESIGNATION = 'Operator policy denies designation (managed edition)';

type UndesignatedOrganization = 'present' | 'created' | 'restored';

export async function bootstrapInstanceOperator(app: INestApplicationContext): Promise<void> {
  const logger = new Logger('OperatorBootstrap');

  const policy = app.get<OperatorPolicy>(OPERATOR_POLICY);
  // Denied designation still needs the row for the automation key and SSO seed, without the flag or an Owner.
  if (!policy.isInstanceOperator({ isInstanceOperator: true })) {
    await ensureUndesignatedOperatorOrganization(app, logger);
    return;
  }

  const orgId = operatorOrgId(process.env) ?? DEFAULT_ORG_ID;
  const orgName = operatorOrgName(process.env) ?? DEFAULT_ORG_NAME;
  const configuredEmail = operatorEmail(process.env);
  const password = operatorPassword(process.env) ?? DEFAULT_ADMIN_PASSWORD;

  const prisma = app.get(PrismaClient);
  // Read before the transaction below demotes a previous operator org whose members still count.
  const operatorMember = configuredEmail
    ? null
    : await prisma.member.findFirst({
        where: { deletedAt: null, organization: { OR: [{ isInstanceOperator: true }, { id: orgId }] } },
        select: { organizationId: true },
      });

  // Partial-unique index allows one operator org — demote any prior holder in the same transaction in case HYDRAOS_OPERATOR_ORG_ID changed between boots.
  const org = await prisma.$transaction(async (tx) => {
    await tx.organization.updateMany({
      where: { isInstanceOperator: true, id: { not: orgId } },
      data: { isInstanceOperator: false },
    });
    return tx.organization.upsert({
      where: { id: orgId },
      update: { isInstanceOperator: true },
      create: {
        id: orgId,
        name: orgName,
        tenantType: OPERATOR_TENANT_TYPE,
        isInstanceOperator: true,
      },
    });
  });

  if (operatorMember) {
    logger.log(
      `Instance operator ready: org "${orgName}" (${org.id}), default admin not created because operator org ${operatorMember.organizationId} has a member`,
    );
    return;
  }

  const email = configuredEmail ?? DEFAULT_ADMIN_EMAIL;
  await seedAccount(prisma, {
    email,
    name: 'Admin',
    firstName: 'Admin',
    lastName: 'User',
    organizationId: org.id,
    role: OrganizationMembershipRole.Owner,
    password,
    rotateCredential: false,
  });

  logger.log(`Instance operator ready: org "${orgName}" (${org.id}), admin Owner ${email}`);
}

async function ensureUndesignatedOperatorOrganization(app: INestApplicationContext, logger: Logger): Promise<void> {
  // The sandbox seed names this row and does not rename an existing one.
  if (isSandbox(process.env)) {
    logger.log(`${DENIED_DESIGNATION} — sandbox seed creates the operator organization`);
    return;
  }

  const orgId = operatorOrgId(process.env);
  if (!orgId) {
    logger.log(`${DENIED_DESIGNATION} — HYDRAOS_OPERATOR_ORG_ID is unset, skipping operator organization`);
    return;
  }

  const orgName = operatorOrgName(process.env) ?? DEFAULT_ORG_NAME;
  const prisma = app.get(PrismaClient);
  const outcome = await ensureOperatorOrganizationRow(prisma, orgId, orgName);
  switch (outcome) {
    case 'created':
      logger.log(`${DENIED_DESIGNATION} — created operator organization "${orgName}" (${orgId})`);
      return;
    case 'restored':
      logger.log(`${DENIED_DESIGNATION} — restored operator organization ${orgId}`);
      return;
    case 'present':
      logger.log(`${DENIED_DESIGNATION} — operator organization ${orgId} is present`);
      return;
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}

async function ensureOperatorOrganizationRow(
  prisma: PrismaClient,
  orgId: string,
  orgName: string,
): Promise<UndesignatedOrganization> {
  const existing = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { deletedAt: true },
  });
  if (existing && !existing.deletedAt) return 'present';
  if (existing) {
    await prisma.organization.update({ where: { id: orgId }, data: { deletedAt: null } });
    return 'restored';
  }

  try {
    await prisma.organization.create({
      data: {
        id: orgId,
        name: orgName,
        tenantType: OPERATOR_TENANT_TYPE,
        isInstanceOperator: false,
      },
    });
    return 'created';
  } catch (error) {
    // Two replicas can pass the read and insert the same id.
    if (isUniqueViolation(error)) return 'present';
    throw error;
  }
}
